//! Engine registry and bounded coordinator pools.
//!
//! Each engine owns a `Service` and a small pool of coordinator threads. Coordinators
//! block on repository workers, never on libuv's thread pool, so the extension host's
//! file I/O is not starved. The registry mutex is held only to clone an `Arc`.
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};
use superwatch_core::{model::EngineOptions, service::Service};

/// Coordinator threads per engine and queued requests beyond them.
const COORDINATORS: usize = 4;
const QUEUE: usize = 64;

type Job = Box<dyn FnOnce() + Send>;

pub struct Host {
    pub service: Arc<Service>,
    queue: Mutex<Option<mpsc::SyncSender<Job>>>,
    threads: Mutex<Vec<thread::JoinHandle<()>>>,
}

impl Host {
    fn new(options: &EngineOptions) -> Result<Self, String> {
        let service = Arc::new(Service::new(options).map_err(|e| e.to_string())?);
        let (tx, rx) = mpsc::sync_channel::<Job>(QUEUE);
        let rx = Arc::new(Mutex::new(rx));
        let mut threads = Vec::with_capacity(COORDINATORS);
        for index in 0..COORDINATORS {
            let rx = rx.clone();
            let thread = thread::Builder::new()
                .name(format!("superwatch-coordinator-{index}"))
                .spawn(move || loop {
                    let job = match rx.lock() {
                        Ok(rx) => rx.recv(),
                        Err(_) => return,
                    };
                    match job {
                        Ok(job) => job(),
                        Err(_) => return,
                    }
                })
                .map_err(|e| format!("spawn coordinator: {e}"))?;
            threads.push(thread);
        }
        Ok(Self {
            service,
            queue: Mutex::new(Some(tx)),
            threads: Mutex::new(threads),
        })
    }

    /// Queue `job`; `Err` returns it if the engine is closed or the queue is full.
    pub fn schedule(&self, job: Job) -> Result<(), Job> {
        let queue = match self.queue.lock() {
            Ok(queue) => queue,
            Err(_) => return Err(job),
        };
        match queue.as_ref() {
            Some(tx) => tx.try_send(job).map_err(|e| match e {
                mpsc::TrySendError::Full(job) | mpsc::TrySendError::Disconnected(job) => job,
            }),
            None => Err(job),
        }
    }

    /// Cancel everything, stop accepting work and wait for coordinators to drain.
    /// Blocking: call from a background thread, never the JS thread.
    pub fn shutdown(&self) {
        self.service.dispose();
        if let Ok(mut queue) = self.queue.lock() {
            queue.take();
        }
        let threads = self
            .threads
            .lock()
            .map(|mut t| std::mem::take(&mut *t))
            .unwrap_or_default();
        for thread in threads {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
pub struct Registry {
    next: AtomicU64,
    engines: Mutex<HashMap<String, Arc<Host>>>,
}

impl Registry {
    pub fn create(&self, options: &EngineOptions) -> Result<String, String> {
        let host = Arc::new(Host::new(options)?);
        let id = format!("engine-{}", self.next.fetch_add(1, Ordering::AcqRel) + 1);
        self.engines
            .lock()
            .map_err(|_| "engine registry poisoned".to_owned())?
            .insert(id.clone(), host);
        Ok(id)
    }

    /// Clone the engine's `Arc` and release the lock before any native work.
    pub fn get(&self, id: &str) -> Result<Arc<Host>, String> {
        self.engines
            .lock()
            .map_err(|_| "engine registry poisoned".to_owned())?
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown or disposed engine {id}"))
    }

    pub fn remove(&self, id: &str) -> Result<Arc<Host>, String> {
        self.engines
            .lock()
            .map_err(|_| "engine registry poisoned".to_owned())?
            .remove(id)
            .ok_or_else(|| format!("unknown or disposed engine {id}"))
    }
}
