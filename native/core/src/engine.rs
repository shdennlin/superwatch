//! Persistent repository workers with bounded queues, stable affinity and caches.
//!
//! Each worker thread owns its repository handles (gix handles are not `Sync`), so a
//! repository is always served by the worker its canonical path hashes to. Jobs get a
//! [`Ctx`] for exactly one repository and cannot submit further jobs, which makes it
//! impossible for a worker to block waiting on a child job it would itself have to
//! run. Orchestration (discovery, fan-out, assembly) happens outside the workers.
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::EngineOptions;
use crate::read::{CommitData, ReadAdapter, RepoHandle, RepoIdentity};
use crate::stop::Stop;
use std::any::Any;
use std::{
    collections::{hash_map::DefaultHasher, BTreeMap, HashMap},
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
};

/// Per-worker queue depth. Submission blocks (back-pressure) when a queue is full;
/// submitters are native task threads, never the JS event loop.
const QUEUE_DEPTH: usize = 256;

#[derive(Debug, Default)]
pub struct Metrics {
    pub executed: AtomicU64,
    pub skipped: AtomicU64,
    pub active: AtomicU64,
    pub max_active: AtomicU64,
    pub opens: AtomicU64,
    pub reopens: AtomicU64,
    pub evictions: AtomicU64,
    pub commit_hits: AtomicU64,
    pub commit_misses: AtomicU64,
}

impl Metrics {
    pub fn get(counter: &AtomicU64) -> u64 {
        counter.load(Ordering::Acquire)
    }
}

/// Immutable commit metadata keyed by (common dir, oid), bounded by bytes, LRU.
struct CommitCache {
    capacity: u64,
    bytes: u64,
    tick: u64,
    entries: HashMap<(PathBuf, String), (Arc<CommitData>, u64)>,
    order: BTreeMap<u64, (PathBuf, String)>,
}

impl CommitCache {
    fn new(capacity: u64) -> Self {
        Self {
            capacity,
            bytes: 0,
            tick: 0,
            entries: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    fn get(&mut self, key: &(PathBuf, String)) -> Option<Arc<CommitData>> {
        let (value, used) = self.entries.get_mut(key)?;
        self.order.remove(used);
        self.tick += 1;
        *used = self.tick;
        self.order.insert(self.tick, key.clone());
        Some(value.clone())
    }

    fn insert(&mut self, key: (PathBuf, String), value: Arc<CommitData>) {
        let size = value.approx_bytes();
        if size > self.capacity || self.entries.contains_key(&key) {
            return;
        }
        while self.bytes + size > self.capacity {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            if let Some((old, _)) = self.entries.remove(&oldest) {
                self.bytes -= old.approx_bytes();
            }
        }
        self.tick += 1;
        self.order.insert(self.tick, key.clone());
        self.entries.insert(key, (value, self.tick));
        self.bytes += size;
    }
}

const MAX_DERIVED: usize = 4_096;

struct Shared<A: ReadAdapter> {
    adapter: A,
    commits: Mutex<CommitCache>,
    /// Per checkout or repository: what was last derived from its Git data, by its key.
    derived: Mutex<HashMap<(PathBuf, &'static str), (u64, Arc<dyn Any + Send + Sync>)>>,
    reused: AtomicU64,
    metrics: Metrics,
    closed: AtomicBool,
    live: Mutex<HashMap<u64, Stop>>,
    next_job: AtomicU64,
    handles_per_worker: usize,
    object_cache_bytes: usize,
}

/// What a job sees: one repository handle, its stop token and the shared caches.
pub struct Ctx<'a, A: ReadAdapter> {
    handle: &'a A::Handle,
    requested: &'a Path,
    stop: &'a Stop,
    shared: &'a Shared<A>,
}

impl<A: ReadAdapter> Ctx<'_, A> {
    pub fn handle(&self) -> &A::Handle {
        self.handle
    }

    pub fn identity(&self) -> &RepoIdentity {
        self.handle.identity()
    }

    /// The canonical path this job was submitted for.
    pub fn requested_path(&self) -> &Path {
        self.requested
    }

    pub fn stop(&self) -> &Stop {
        self.stop
    }

    /// What `make` derives from this checkout's Git data, kept until `key` changes. The key
    /// must cover everything it reads; `None` from `make` is not kept.
    pub fn derived<T: Any + Send + Sync>(
        &self,
        what: &'static str,
        key: u64,
        make: impl FnOnce() -> CoreResult<Option<T>>,
    ) -> CoreResult<Option<Arc<T>>> {
        let slot = (self.requested.to_owned(), what);
        let kept = self.shared.derived.lock().unwrap().get(&slot).cloned();
        if let Some((at, value)) = kept {
            if at == key {
                if let Ok(value) = value.downcast::<T>() {
                    self.shared.reused.fetch_add(1, Ordering::AcqRel);
                    return Ok(Some(value));
                }
            }
        }
        let Some(value) = make()?.map(Arc::new) else {
            return Ok(None);
        };
        self.stop.check()?;
        let mut derived = self.shared.derived.lock().unwrap();
        if derived.len() >= MAX_DERIVED {
            derived.clear();
        }
        derived.insert(slot, (key, value.clone()));
        Ok(Some(value))
    }

    /// Commit metadata through the shared immutable cache. Only a successful read
    /// that completed before cancellation/deadline is cached.
    pub fn commit(&self, oid: &str) -> CoreResult<Arc<CommitData>> {
        self.stop.check()?;
        let key = (self.identity().common_dir.clone(), oid.to_owned());
        if let Some(hit) = self.shared.commits.lock().unwrap().get(&key) {
            self.shared
                .metrics
                .commit_hits
                .fetch_add(1, Ordering::AcqRel);
            return Ok(hit);
        }
        self.shared
            .metrics
            .commit_misses
            .fetch_add(1, Ordering::AcqRel);
        let data = Arc::new(self.handle.commit(oid)?);
        self.stop.check()?;
        self.shared
            .commits
            .lock()
            .unwrap()
            .insert(key, data.clone());
        Ok(data)
    }
}

type Run<A> = Box<dyn for<'c> FnOnce(Result<&mut Ctx<'c, A>, CoreError>) + Send>;

struct Job<A: ReadAdapter> {
    id: u64,
    path: PathBuf,
    stop: Stop,
    run: Run<A>,
}

/// Result of a submitted job.
pub struct Pending<R> {
    rx: mpsc::Receiver<CoreResult<R>>,
}

impl<R> Pending<R> {
    pub fn wait(self) -> CoreResult<R> {
        self.rx
            .recv()
            .unwrap_or_else(|_| Err(CoreError::new(ErrorKind::Cancelled, "engine disposed")))
    }
}

/// Handles owned by one worker, LRU-limited. Several paths resolving to the same
/// identity share one handle, so duplicate views are counted once.
struct HandleCache<A: ReadAdapter> {
    tick: u64,
    by_path: HashMap<PathBuf, RepoIdentity>,
    entries: HashMap<RepoIdentity, (A::Handle, u64)>,
}

impl<A: ReadAdapter> HandleCache<A> {
    fn new() -> Self {
        Self {
            tick: 0,
            by_path: HashMap::new(),
            entries: HashMap::new(),
        }
    }

    fn get_or_open(&mut self, shared: &Shared<A>, path: &Path) -> CoreResult<&A::Handle> {
        self.tick += 1;
        let tick = self.tick;
        let cached = self.by_path.get(path).cloned();
        let identity = match cached {
            Some(identity) if self.entries.contains_key(&identity) => {
                let (handle, _) = &self.entries[&identity];
                if handle.fingerprint() != handle.opened_fingerprint() {
                    // Mutable metadata changed outside: drop the stale handle.
                    let fresh = shared.adapter.open_exact(path, shared.object_cache_bytes)?;
                    shared.metrics.reopens.fetch_add(1, Ordering::AcqRel);
                    let identity = fresh.identity().clone();
                    self.entries.remove(&identity);
                    self.entries.insert(identity.clone(), (fresh, tick));
                    identity
                } else {
                    identity
                }
            }
            _ => {
                let fresh = shared.adapter.open_exact(path, shared.object_cache_bytes)?;
                shared.metrics.opens.fetch_add(1, Ordering::AcqRel);
                let identity = fresh.identity().clone();
                self.entries
                    .entry(identity.clone())
                    .or_insert((fresh, tick));
                self.by_path.insert(path.to_owned(), identity.clone());
                identity
            }
        };
        self.entries.get_mut(&identity).unwrap().1 = tick;
        self.evict(shared, &identity);
        Ok(&self.entries[&identity].0)
    }

    fn evict(&mut self, shared: &Shared<A>, keep: &RepoIdentity) {
        while self.entries.len() > shared.handles_per_worker {
            let oldest = self
                .entries
                .iter()
                .filter(|(identity, _)| *identity != keep)
                .min_by_key(|(_, (_, used))| *used)
                .map(|(identity, _)| identity.clone());
            let Some(oldest) = oldest else { break };
            self.entries.remove(&oldest);
            self.by_path.retain(|_, identity| *identity != oldest);
            shared.metrics.evictions.fetch_add(1, Ordering::AcqRel);
        }
    }
}

fn worker_loop<A: ReadAdapter>(shared: Arc<Shared<A>>, rx: mpsc::Receiver<Job<A>>) {
    let mut handles = HandleCache::<A>::new();
    while let Ok(job) = rx.recv() {
        let Job {
            id,
            path,
            stop,
            run,
        } = job;
        let skip = if shared.closed.load(Ordering::Acquire) {
            Some(CoreError::new(ErrorKind::Cancelled, "engine disposed"))
        } else {
            stop.check().err()
        };
        if let Some(error) = skip {
            shared.metrics.skipped.fetch_add(1, Ordering::AcqRel);
            run(Err(error));
        } else {
            match handles.get_or_open(&shared, &path) {
                Err(error) => run(Err(error)),
                Ok(handle) => {
                    let active = shared.metrics.active.fetch_add(1, Ordering::AcqRel) + 1;
                    shared
                        .metrics
                        .max_active
                        .fetch_max(active, Ordering::AcqRel);
                    let mut ctx = Ctx {
                        handle,
                        requested: &path,
                        stop: &stop,
                        shared: &shared,
                    };
                    run(Ok(&mut ctx));
                    shared.metrics.active.fetch_sub(1, Ordering::AcqRel);
                    shared.metrics.executed.fetch_add(1, Ordering::AcqRel);
                }
            }
        }
        shared.live.lock().unwrap().remove(&id);
    }
    // Channel closed: handles drop here, on the worker thread that owns them.
}

pub struct Engine<A: ReadAdapter> {
    shared: Arc<Shared<A>>,
    senders: Mutex<Option<Vec<mpsc::SyncSender<Job<A>>>>>,
    threads: Mutex<Vec<thread::JoinHandle<()>>>,
}

impl<A: ReadAdapter> Engine<A> {
    /// `options` must already be validated (workers 1..=4 etc.).
    pub fn new(adapter: A, options: &EngineOptions) -> CoreResult<Self> {
        let workers = options.workers.clamp(1, 4) as usize;
        let max_repositories = options.max_repositories.max(1) as usize;
        // Engineering split of the byte budget: half for decoded commit metadata,
        // half spread across the gix object caches of the allowed handles.
        let budget = options.cache_budget_bytes.max(1);
        let shared = Arc::new(Shared {
            adapter,
            commits: Mutex::new(CommitCache::new(budget / 2)),
            derived: Mutex::default(),
            reused: AtomicU64::new(0),
            metrics: Metrics::default(),
            closed: AtomicBool::new(false),
            live: Mutex::new(HashMap::new()),
            next_job: AtomicU64::new(0),
            handles_per_worker: max_repositories.div_ceil(workers),
            object_cache_bytes: (budget / 2 / max_repositories as u64) as usize,
        });
        let mut senders = Vec::with_capacity(workers);
        let mut threads = Vec::with_capacity(workers);
        for index in 0..workers {
            let (tx, rx) = mpsc::sync_channel(QUEUE_DEPTH);
            let shared = shared.clone();
            let thread = thread::Builder::new()
                .name(format!("superwatch-repo-{index}"))
                .spawn(move || worker_loop(shared, rx))
                .map_err(|e| CoreError::new(ErrorKind::Io, format!("spawn worker: {e}")))?;
            senders.push(tx);
            threads.push(thread);
        }
        Ok(Self {
            shared,
            senders: Mutex::new(Some(senders)),
            threads: Mutex::new(threads),
        })
    }

    /// How many times derived data was reused instead of read again.
    pub fn reused(&self) -> u64 {
        self.shared.reused.load(Ordering::Acquire)
    }

    pub fn metrics(&self) -> &Metrics {
        &self.shared.metrics
    }

    pub fn adapter(&self) -> &A {
        &self.shared.adapter
    }

    pub fn cached_commits(&self) -> usize {
        self.shared.commits.lock().unwrap().entries.len()
    }

    /// Queue `f` on the worker that owns `path`'s repository.
    pub fn submit<R, F>(&self, path: &Path, stop: Stop, f: F) -> CoreResult<Pending<R>>
    where
        R: Send + 'static,
        F: for<'c> FnOnce(&mut Ctx<'c, A>) -> CoreResult<R> + Send + 'static,
    {
        if self.shared.closed.load(Ordering::Acquire) {
            return Err(CoreError::new(ErrorKind::Cancelled, "engine disposed"));
        }
        let path = self.shared.adapter.canonical(path)?;
        let (tx, rx) = mpsc::channel();
        let run: Run<A> = Box::new(move |ctx| {
            let _ = tx.send(ctx.and_then(f));
        });
        let id = self.shared.next_job.fetch_add(1, Ordering::AcqRel);
        self.shared.live.lock().unwrap().insert(id, stop.clone());
        let sender = {
            let senders = self.senders.lock().unwrap();
            let Some(senders) = senders.as_ref() else {
                self.shared.live.lock().unwrap().remove(&id);
                return Err(CoreError::new(ErrorKind::Cancelled, "engine disposed"));
            };
            let mut hasher = DefaultHasher::new();
            path.hash(&mut hasher);
            senders[(hasher.finish() % senders.len() as u64) as usize].clone()
        };
        sender
            .send(Job {
                id,
                path,
                stop,
                run,
            })
            .map_err(|_| CoreError::new(ErrorKind::Cancelled, "engine disposed"))?;
        Ok(Pending { rx })
    }

    /// Reject new jobs, cancel running and queued work, and let workers release
    /// their handles. Does not join threads, so it is safe on the JS event loop.
    pub fn dispose(&self) {
        self.shared.closed.store(true, Ordering::Release);
        for stop in self.shared.live.lock().unwrap().values() {
            stop.cancel();
        }
        self.senders.lock().unwrap().take();
    }

    /// Dispose and wait for every worker to exit. Never call on the JS event loop.
    pub fn shutdown_blocking(self) {
        self.dispose();
        let threads = std::mem::take(&mut *self.threads.lock().unwrap());
        for thread in threads {
            let _ = thread.join();
        }
    }
}

impl<A: ReadAdapter> Drop for Engine<A> {
    fn drop(&mut self) {
        self.dispose();
    }
}
