//! Node-independent request service behind the addon.
//!
//! `admit` runs synchronously on the caller's (JS) thread: it bounds and parses the
//! request, rejects duplicates and registers the request's stop token, so a `cancel`
//! can never race ahead of a request it does not know yet. `execute` then runs on a
//! coordinator thread and blocks only on repository workers. Every outcome is a
//! version-one `NativeResponse` JSON string echoing the request ID and generation.
use crate::engine::Engine;
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::history::{read_history, ContinuationKey, ContinuationStore, HistoryRequest};
use crate::model::{
    parse_request, Capability, CommitDetails, EngineOptions, FileContent, HashFormat, History,
    HistoryMode, Issue, IssueCode, NativeRequest, NativeResponse, NativeResult, NativeSuccess,
    RootRegistration, WorkingChanges,
};
use crate::read::{GixAdapter, RepoHandle};
use crate::snapshot::{outline, snapshot, CheckoutTarget, SnapshotRequest};
use crate::stop::Stop;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

pub const MAX_REQUEST_BYTES: usize = 1 << 20;
pub const MAX_HISTORY_ROWS: u64 = 2_000;
pub const MAX_RADIUS: u64 = 500;
pub const MAX_SCAN_LIMIT: u64 = 200_000;
pub const MAX_DEADLINE_MS: u64 = 10 * 60 * 1000;
const ADMIN_DEADLINE: Duration = Duration::from_secs(30);
const CONTINUATIONS: usize = 256;

struct Root {
    path: PathBuf,
    /// Checkout targets of the latest published snapshot and its generation.
    latest: Option<(u64, HashMap<String, CheckoutTarget>)>,
}

/// A request that passed admission and is registered for cancellation.
pub struct Admitted {
    request_id: String,
    request: NativeRequest,
    stop: Stop,
}

pub struct Service {
    engine: Engine<GixAdapter>,
    roots: Mutex<HashMap<String, Root>>,
    next_root: AtomicU64,
    active: Mutex<HashMap<String, Stop>>,
    continuations: ContinuationStore,
    closed: AtomicBool,
}

fn generation_of(request: &NativeRequest) -> u64 {
    match request {
        NativeRequest::RegisterRoot { generation, .. }
        | NativeRequest::ReleaseRoot { generation, .. }
        | NativeRequest::Snapshot { generation, .. }
        | NativeRequest::History { generation, .. }
        | NativeRequest::CommitDetails { generation, .. }
        | NativeRequest::FileContent { generation, .. }
        | NativeRequest::WorkingChanges { generation, .. } => *generation,
    }
}

fn response(request_id: &str, generation: u64, result: NativeResult) -> String {
    serde_json::to_string(&NativeResponse {
        version: 1,
        request_id: request_id.to_owned(),
        generation,
        result,
    })
    .unwrap_or_else(|e| {
        format!(
            r#"{{"version":1,"requestId":"","generation":0,"ok":false,"error":{{"code":"corrupt","message":"cannot encode response: {e}"}}}}"#
        )
    })
}

pub fn failure(
    request_id: &str,
    generation: u64,
    code: IssueCode,
    message: impl Into<String>,
) -> String {
    response(
        request_id,
        generation,
        NativeResult::Failure(Issue {
            code,
            message: message.into(),
        }),
    )
}

fn invalid(message: impl Into<String>) -> CoreError {
    CoreError::new(ErrorKind::InvalidRequest, message)
}

impl Service {
    pub fn new(options: &EngineOptions) -> CoreResult<Self> {
        Ok(Self {
            engine: Engine::new(GixAdapter, options)?,
            roots: Mutex::new(HashMap::new()),
            next_root: AtomicU64::new(0),
            active: Mutex::new(HashMap::new()),
            continuations: ContinuationStore::new(CONTINUATIONS),
            closed: AtomicBool::new(false),
        })
    }

    /// Synchronous admission. `Err` carries a complete failure response.
    pub fn admit(&self, request_id: &str, input: &str) -> Result<Admitted, String> {
        let reject =
            |generation, code, message: &str| Err(failure(request_id, generation, code, message));
        if self.closed.load(Ordering::Acquire) {
            return reject(0, IssueCode::Cancelled, "engine disposed");
        }
        if request_id.is_empty() || request_id.len() > 128 {
            return reject(
                0,
                IssueCode::InvalidRequest,
                "request ID must be 1-128 characters",
            );
        }
        if input.len() > MAX_REQUEST_BYTES {
            return reject(0, IssueCode::InvalidRequest, "request exceeds 1 MiB");
        }
        let request = match parse_request(input) {
            Ok(request) => request,
            Err(error) => return reject(0, IssueCode::InvalidRequest, &error.to_string()),
        };
        let generation = generation_of(&request);
        let deadline = match &request {
            NativeRequest::Snapshot { deadline_ms, .. }
            | NativeRequest::History { deadline_ms, .. }
            | NativeRequest::CommitDetails { deadline_ms, .. }
            | NativeRequest::FileContent { deadline_ms, .. }
            | NativeRequest::WorkingChanges { deadline_ms, .. } => {
                if *deadline_ms > MAX_DEADLINE_MS {
                    return reject(
                        generation,
                        IssueCode::InvalidRequest,
                        "deadlineMs exceeds 10 minutes",
                    );
                }
                Duration::from_millis(*deadline_ms)
            }
            _ => ADMIN_DEADLINE,
        };
        let stop = Stop::new(Instant::now() + deadline);
        let mut active = self.active.lock().map_err(|_| {
            failure(
                request_id,
                generation,
                IssueCode::Corrupt,
                "request registry poisoned",
            )
        })?;
        if active.contains_key(request_id) {
            return reject(
                generation,
                IssueCode::InvalidRequest,
                "duplicate active request ID",
            );
        }
        active.insert(request_id.to_owned(), stop.clone());
        Ok(Admitted {
            request_id: request_id.to_owned(),
            request,
            stop,
        })
    }

    /// Run an admitted request to completion; always returns a response.
    pub fn execute(&self, admitted: Admitted) -> String {
        let Admitted {
            request_id,
            request,
            stop,
        } = admitted;
        let generation = generation_of(&request);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.dispatch(&request, &stop)
        }));
        if let Ok(mut active) = self.active.lock() {
            active.remove(&request_id);
        }
        let result = match outcome {
            Ok(Ok(success)) => NativeResult::Success(success),
            Ok(Err(error)) => NativeResult::Failure(error.to_issue()),
            Err(_) => NativeResult::Failure(Issue {
                code: IssueCode::Corrupt,
                message: "native request panicked".into(),
            }),
        };
        response(&request_id, generation, result)
    }

    /// Drop an admitted request that will never execute (e.g. the queue was full).
    pub fn forget(&self, request_id: &str) {
        if let Ok(mut active) = self.active.lock() {
            if let Some(stop) = active.remove(request_id) {
                stop.cancel();
            }
        }
    }

    /// Idempotent; unknown or finished IDs are ignored.
    pub fn cancel(&self, request_id: &str) {
        if let Ok(active) = self.active.lock() {
            if let Some(stop) = active.get(request_id) {
                stop.cancel();
            }
        }
    }

    /// Reject new requests, cancel active ones and release engine state without joining.
    pub fn dispose(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(active) = self.active.lock() {
            for stop in active.values() {
                stop.cancel();
            }
        }
        if let Ok(mut roots) = self.roots.lock() {
            roots.clear();
        }
        self.engine.dispose();
    }

    pub fn active_requests(&self) -> usize {
        self.active.lock().map(|a| a.len()).unwrap_or(0)
    }

    fn dispatch(&self, request: &NativeRequest, stop: &Stop) -> CoreResult<NativeSuccess> {
        // A request queued before disposal must report cancellation, not the empty
        // registry that disposal leaves behind.
        stop.check()?;
        match request {
            NativeRequest::RegisterRoot { path, .. } => self.register(path, stop),
            NativeRequest::ReleaseRoot { root_id, .. } => {
                let removed = self
                    .roots
                    .lock()
                    .map_err(|_| CoreError::new(ErrorKind::Corrupt, "root registry poisoned"))?
                    .remove(root_id);
                match removed {
                    Some(_) => Ok(NativeSuccess::ReleaseRoot { data: () }),
                    None => Err(CoreError::new(
                        ErrorKind::InvalidRoot,
                        format!("unknown root {root_id}"),
                    )),
                }
            }
            NativeRequest::Snapshot {
                generation,
                root_id,
                revision,
                policies,
                quick,
                ..
            } => {
                let path = self.root_path(root_id)?;
                let request = SnapshotRequest {
                    generation: *generation,
                    root_id: root_id.clone(),
                    revision: revision.clone(),
                    policies: policies.clone(),
                };
                if *quick {
                    let data = outline(&self.engine, &path, &request, stop)?;
                    return Ok(NativeSuccess::Snapshot { data });
                }
                let result = snapshot(&self.engine, &path, &request, stop)?;
                if let Ok(mut roots) = self.roots.lock() {
                    if let Some(root) = roots.get_mut(root_id) {
                        root.latest = Some((*generation, result.targets));
                    }
                }
                Ok(NativeSuccess::Snapshot {
                    data: result.snapshot,
                })
            }
            NativeRequest::History {
                generation,
                root_id,
                repo_id,
                checkout_id,
                mode,
                count,
                radius,
                scan_limit,
                continuation,
                ..
            } => self.history(
                *generation,
                root_id,
                repo_id,
                checkout_id,
                *mode,
                (*count, *radius, *scan_limit),
                continuation.as_deref(),
                stop,
            ),
            NativeRequest::CommitDetails {
                generation,
                root_id,
                repo_id,
                checkout_id,
                oid,
                base,
                ..
            } => self.commit_details(
                *generation,
                root_id,
                (repo_id, checkout_id),
                oid,
                base.as_deref(),
                stop,
            ),
            NativeRequest::FileContent {
                generation,
                root_id,
                repo_id,
                checkout_id,
                oid,
                path,
                ..
            } => self.file_content(
                *generation,
                root_id,
                (repo_id, checkout_id),
                oid,
                path,
                stop,
            ),
            NativeRequest::WorkingChanges {
                generation,
                root_id,
                repo_id,
                checkout_id,
                ..
            } => self.working_changes(*generation, root_id, (repo_id, checkout_id), stop),
        }
    }

    fn root_path(&self, root_id: &str) -> CoreResult<PathBuf> {
        self.roots
            .lock()
            .map_err(|_| CoreError::new(ErrorKind::Corrupt, "root registry poisoned"))?
            .get(root_id)
            .map(|r| r.path.clone())
            .ok_or_else(|| {
                CoreError::new(ErrorKind::InvalidRoot, format!("unknown root {root_id}"))
            })
    }

    fn register(&self, path: &str, stop: &Stop) -> CoreResult<NativeSuccess> {
        let canonical = std::fs::canonicalize(path)
            .map_err(|e| CoreError::new(ErrorKind::InvalidRoot, format!("{path}: {e}")))?;
        let requested = canonical.clone();
        let format = self
            .engine
            .submit(&canonical, stop.clone(), move |ctx| {
                if ctx.identity().workdir.as_deref() != Some(requested.as_path()) {
                    return Err(CoreError::new(
                        ErrorKind::InvalidRoot,
                        format!("{} is not a repository root", requested.display()),
                    ));
                }
                Ok(ctx.handle().object_format())
            })?
            .wait()
            .map_err(|e| match e.kind {
                ErrorKind::Uninitialized => CoreError::new(ErrorKind::InvalidRoot, e.message),
                _ => e,
            })?;
        let root_id = format!("root-{}", self.next_root.fetch_add(1, Ordering::AcqRel) + 1);
        self.roots
            .lock()
            .map_err(|_| CoreError::new(ErrorKind::Corrupt, "root registry poisoned"))?
            .insert(
                root_id.clone(),
                Root {
                    path: canonical,
                    latest: None,
                },
            );
        Ok(NativeSuccess::RegisterRoot {
            data: RootRegistration {
                root_id,
                hash_formats: vec![if format == "sha256" {
                    HashFormat::Sha256
                } else {
                    HashFormat::Sha1
                }],
                capabilities: vec![
                    Capability::Snapshot,
                    Capability::History,
                    Capability::Worktrees,
                    Capability::CommitDetails,
                    Capability::FileContent,
                    Capability::WorkingChanges,
                ],
            },
        })
    }

    /// `path` relative to the root as a slash-separated path (`.` for the root), or
    /// `None` when it is outside the root or not plain UTF-8.
    fn relative_to_root(&self, root_id: &str, path: &std::path::Path) -> Option<String> {
        let root = self.roots.lock().ok()?.get(root_id)?.path.clone();
        let root = root.canonicalize().ok()?;
        let path = path.canonicalize().ok()?;
        let rest = path.strip_prefix(&root).ok()?;
        let parts: Option<Vec<&str>> = rest
            .components()
            .map(|c| match c {
                std::path::Component::Normal(name) => name.to_str(),
                _ => None,
            })
            .collect();
        let parts = parts?;
        Some(if parts.is_empty() {
            ".".to_owned()
        } else {
            parts.join("/")
        })
    }

    /// The checkout of the current snapshot generation a follow-up read targets.
    fn target(
        &self,
        generation: u64,
        root_id: &str,
        repo_id: &str,
        checkout_id: &str,
    ) -> CoreResult<CheckoutTarget> {
        let roots = self
            .roots
            .lock()
            .map_err(|_| CoreError::new(ErrorKind::Corrupt, "root registry poisoned"))?;
        let root = roots.get(root_id).ok_or_else(|| {
            CoreError::new(ErrorKind::InvalidRoot, format!("unknown root {root_id}"))
        })?;
        let (latest, targets) = root.latest.as_ref().ok_or_else(|| {
            CoreError::new(
                ErrorKind::ChangedDuringRead,
                "no snapshot for this root yet",
            )
        })?;
        if *latest != generation {
            return Err(CoreError::new(
                ErrorKind::ChangedDuringRead,
                format!("generation {generation} is not the current snapshot {latest}"),
            ));
        }
        targets
            .get(checkout_id)
            .filter(|t| t.repo_id == repo_id)
            .cloned()
            .ok_or_else(|| invalid(format!("unknown checkout {checkout_id} in {repo_id}")))
    }

    fn commit_details(
        &self,
        generation: u64,
        root_id: &str,
        (repo_id, checkout_id): (&str, &str),
        oid: &str,
        base: Option<&str>,
        stop: &Stop,
    ) -> CoreResult<NativeSuccess> {
        let target = self.target(generation, root_id, repo_id, checkout_id)?;
        let wanted = oid.to_owned();
        let base = base.map(str::to_owned);
        let read = self
            .engine
            .submit(&target.path, stop.clone(), move |ctx| {
                ctx.handle()
                    .commit_details(&wanted, base.as_deref(), ctx.stop())
            })?
            .wait()?;
        Ok(NativeSuccess::CommitDetails {
            data: Box::new(CommitDetails {
                version: 1,
                generation,
                repo_id: repo_id.to_owned(),
                checkout_id: checkout_id.to_owned(),
                oid: oid.to_owned(),
                parents: read.parents,
                author: read.author,
                committer: read.committer,
                message: read.message,
                compared_to: read.compared_to,
                files: read.files,
                files_truncated: read.files_truncated,
            }),
        })
    }

    fn working_changes(
        &self,
        generation: u64,
        root_id: &str,
        (repo_id, checkout_id): (&str, &str),
        stop: &Stop,
    ) -> CoreResult<NativeSuccess> {
        let target = self.target(generation, root_id, repo_id, checkout_id)?;
        let workdir = self.relative_to_root(root_id, &target.path);
        let read = self
            .engine
            .submit(&target.path, stop.clone(), move |ctx| {
                ctx.handle().working_changes(ctx.stop())
            })?
            .wait()?;
        Ok(NativeSuccess::WorkingChanges {
            data: Box::new(WorkingChanges {
                version: 1,
                generation,
                repo_id: repo_id.to_owned(),
                checkout_id: checkout_id.to_owned(),
                head: read.head,
                workdir,
                files: read.files,
                truncated: read.truncated,
            }),
        })
    }

    fn file_content(
        &self,
        generation: u64,
        root_id: &str,
        (repo_id, checkout_id): (&str, &str),
        oid: &str,
        path: &str,
        stop: &Stop,
    ) -> CoreResult<NativeSuccess> {
        let target = self.target(generation, root_id, repo_id, checkout_id)?;
        let (wanted, at) = (oid.to_owned(), path.to_owned());
        let read = self
            .engine
            .submit(&target.path, stop.clone(), move |ctx| {
                ctx.handle().file_content(&wanted, &at, ctx.stop())
            })?
            .wait()?;
        Ok(NativeSuccess::FileContent {
            data: Box::new(FileContent {
                version: 1,
                generation,
                repo_id: repo_id.to_owned(),
                checkout_id: checkout_id.to_owned(),
                oid: oid.to_owned(),
                path: path.to_owned(),
                entry: read.entry,
                binary: read.binary,
                size: read.size,
                text: read.text,
                truncated: read.truncated,
            }),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn history(
        &self,
        generation: u64,
        root_id: &str,
        repo_id: &str,
        checkout_id: &str,
        mode: HistoryMode,
        (count, radius, scan_limit): (u64, u64, u64),
        continuation: Option<&str>,
        stop: &Stop,
    ) -> CoreResult<NativeSuccess> {
        if count == 0 || count > MAX_HISTORY_ROWS {
            return Err(invalid(format!("count must be 1..={MAX_HISTORY_ROWS}")));
        }
        if radius > MAX_RADIUS {
            return Err(invalid(format!("radius must be at most {MAX_RADIUS}")));
        }
        if scan_limit == 0 || scan_limit > MAX_SCAN_LIMIT {
            return Err(invalid(format!("scanLimit must be 1..={MAX_SCAN_LIMIT}")));
        }
        let target = self.target(generation, root_id, repo_id, checkout_id)?;
        let key = ContinuationKey {
            root_id: root_id.to_owned(),
            repo_id: repo_id.to_owned(),
            checkout_id: checkout_id.to_owned(),
            generation,
            mode,
        };
        let (captured_tips, cursor) = match continuation {
            Some(token) => {
                let (tips, cursor) = self.continuations.resume(token, &key)?;
                (Some(tips), cursor)
            }
            None => (None, 0),
        };
        let request = HistoryRequest {
            mode,
            count: cursor + count as usize,
            radius: radius as usize,
            scan_limit: scan_limit as usize,
            pointer: target.pointer.clone(),
            base_ref: target.base_ref.clone(),
            captured_tips,
        };
        let read = self
            .engine
            .submit(&target.path, stop.clone(), move |ctx| {
                read_history(ctx, &request)
            })?
            .wait()?;
        let next =
            (mode == HistoryMode::Recent && read.collected > read.commits.len()).then(|| {
                self.continuations
                    .issue(key, read.tips.clone(), read.commits.len())
            });
        Ok(NativeSuccess::History {
            data: History {
                version: 1,
                generation,
                repo_id: repo_id.to_owned(),
                checkout_id: checkout_id.to_owned(),
                mode,
                commits: read.commits,
                pointer_oid: read.pointer_oid,
                checkout_oid: read.checkout_oid,
                boundary: read.boundary,
                frontier: read.frontier,
                continuation: next,
            },
        })
    }
}
