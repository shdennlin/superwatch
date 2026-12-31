//! Generation-consistent superproject snapshots.
//!
//! The coordinator runs on the calling thread, never inside a repository worker:
//! discovery waves, worktree enumeration and per-checkout summaries are submitted to
//! the engine and awaited here. Each checkout job captures a fingerprint (metadata
//! stat, refs and HEAD) before reading; after all jobs finish, every fingerprint is
//! read again. A mismatch retries the whole snapshot once; a second mismatch fails with
//! `ChangedDuringRead` instead of publishing a mix of two repository states.
use crate::discovery::{discover, Occurrence};
use crate::engine::{Ctx, Engine};
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{
    Checkout, CheckoutKind, Field, Issue, IssueCode, Pointer, Policy, Removal, Repository,
    Snapshot, Status, Validate,
};
use crate::read::{HeadState, ReadAdapter, RepoHandle};
use crate::repository::{summarize, CheckoutSummary, SummaryPolicy};
use crate::stop::Stop;
use crate::worktrees::{clone_in, enumerate, WorktreeRecord};
use std::{
    collections::{hash_map::DefaultHasher, HashMap},
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub const DEFAULT_BASE: &str = "origin/develop";

#[derive(Debug, Clone)]
pub struct SnapshotRequest {
    pub generation: u64,
    pub root_id: String,
    pub revision: String,
    pub policies: Vec<Policy>,
}

/// Where a snapshot checkout lives, for follow-up history requests. Browser requests
/// carry checkout IDs from a current snapshot. Snapshots show each checkout's path for
/// display only; a path never comes back from the browser as a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutTarget {
    pub path: PathBuf,
    pub repo_id: String,
    pub pointer: Option<String>,
    pub base_ref: String,
}

#[derive(Debug, Clone)]
pub struct SnapshotResult {
    pub snapshot: Snapshot,
    pub targets: HashMap<String, CheckoutTarget>,
}

/// Test seam: called at phase boundaries with the attempt number (0 or 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Discovered,
    CheckoutsRead,
}

/// The configured integration base of an occurrence, or the default.
fn policy_for<'a>(policies: &'a [Policy], path: &str) -> &'a str {
    policies
        .iter()
        .find(|p| p.relative_path == path)
        .map(|p| p.base.as_str())
        .unwrap_or(DEFAULT_BASE)
}

fn unavailable<T>(reason: IssueCode, message: impl Into<String>) -> Field<T> {
    Field::Unavailable {
        reason,
        message: message.into(),
    }
}

fn error_field<T>(error: &CoreError) -> Field<T> {
    let reason = error.kind.issue_code();
    match error.kind {
        ErrorKind::Shallow | ErrorKind::DepthLimit | ErrorKind::MissingObject => {
            Field::Incomplete {
                reason,
                message: error.message.clone(),
            }
        }
        _ => unavailable(reason, error.message.clone()),
    }
}

/// UTC `YYYY-MM-DDTHH:MM:SSZ` without a date library (civil-from-days).
pub fn iso_utc(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let secs = seconds.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        secs / 3_600,
        secs % 3_600 / 60,
        secs % 60
    )
}

/// Metadata stat plus every ref target and HEAD: any external change alters it.
fn fingerprint<A: ReadAdapter>(ctx: &Ctx<'_, A>) -> CoreResult<u64> {
    let handle = ctx.handle();
    let mut hasher = DefaultHasher::new();
    handle.fingerprint().hash(&mut hasher);
    for record in handle.references()? {
        record.name.hash(&mut hasher);
        format!("{:?}", record.target.as_ref().map_err(|e| e.kind)).hash(&mut hasher);
    }
    format!("{:?}", handle.checkout()?.head).hash(&mut hasher);
    Ok(hasher.finish())
}

struct CheckoutRead {
    removal: Option<Removal>,
    fingerprint: u64,
    summary: CheckoutSummary,
    status: Field<Status>,
}

fn read_checkout<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    pointer: Option<&str>,
    base: &str,
    kind: CheckoutKind,
) -> CoreResult<CheckoutRead> {
    let fingerprint = fingerprint(ctx)?;
    // Everything but the file walk depends on Git data and the settings alone: kept until
    // one of them changes. Stashes and the branch's log are not in the fingerprint.
    let mut key = DefaultHasher::new();
    (fingerprint, pointer, base, kind == CheckoutKind::Clone).hash(&mut key);
    ctx.handle()
        .reflog("refs/stash")?
        .map(|log| log.len())
        .hash(&mut key);
    if let HeadState::Branch { name, .. } = ctx.handle().checkout()?.head {
        ctx.handle()
            .reflog(&name)?
            .map(|log| log.len())
            .hash(&mut key);
    }
    let key = key.finish();
    let summary = ctx
        .derived("summary", key, || {
            summarize(
                ctx,
                SummaryPolicy {
                    pointer,
                    base_ref: base,
                },
            )
            .map(Some)
        })?
        .expect("a summary is always made");
    // A linked checkout's walk also collects what it ignores: removal would delete it.
    let read = if kind == CheckoutKind::Main {
        ctx.handle().status(ctx.stop()).map(|status| (status, None))
    } else {
        ctx.handle()
            .status_and_ignored(ctx.stop())
            .map(|(status, ignored)| (status, Some(ignored)))
    };
    let (status, ignored) = match read {
        Ok((status, ignored)) => (Field::Exact { value: status }, ignored),
        Err(error) if error.kind.is_interruption() => return Err(error),
        Err(error) => (error_field(&error), None),
    };
    let removal = match ignored {
        Some(ignored) => ctx
            .derived("removal", key, || {
                crate::removal::read(
                    ctx,
                    kind == CheckoutKind::Clone,
                    Vec::new(),
                    summary.base.exact().map(|b| b.oid.as_str()),
                )
            })?
            // The ignored files are this walk's, never a kept one.
            .map(|facts| crate::removal::with_ignored((*facts).clone(), ignored)),
        None => None,
    };
    Ok(CheckoutRead {
        removal,
        fingerprint,
        summary: (*summary).clone(),
        status,
    })
}

fn interrupted(error: CoreError) -> CoreResult<CoreError> {
    if error.kind.is_interruption() {
        Err(error)
    } else {
        Ok(error)
    }
}

/// The checkout directory as display text. Lossy for non-UTF-8 names, which only
/// affects the tooltip, never identity.
fn display_path(path: &CoreResult<PathBuf>) -> Option<String> {
    path.as_ref().ok().map(|p| p.to_string_lossy().into_owned())
}

/// A row for a checkout that could not be read: only registration metadata.
fn unreadable_checkout(
    id: String,
    repo_id: &str,
    record: &WorktreeRecord,
    error: &CoreError,
) -> Checkout {
    let (branch, head) = match &record.meta.checkout {
        Ok(read) => match &read.head {
            HeadState::Branch { name, oid } => (
                Field::Exact {
                    value: name.strip_prefix("refs/heads/").unwrap_or(name).to_owned(),
                },
                Field::Exact { value: oid.clone() },
            ),
            HeadState::Detached { oid } => (
                unavailable(IssueCode::Detached, "HEAD is detached"),
                Field::Exact { value: oid.clone() },
            ),
            HeadState::Unborn { .. } => (
                unavailable(IssueCode::Unborn, "HEAD is unborn"),
                unavailable(IssueCode::Unborn, "HEAD is unborn"),
            ),
        },
        Err(e) => (error_field(e), error_field(e)),
    };
    Checkout {
        removal: None,
        id,
        repo_id: repo_id.to_owned(),
        label: record.label.clone(),
        path: display_path(&record.meta.path),
        kind: record.kind,
        branch,
        head,
        head_time: error_field(error),
        status: error_field(error),
        upstream: error_field(error),
        base: error_field(error),
        locked: record.meta.locked,
        prunable: record.meta.prunable,
        mismatch: error_field(error),
        pointer_counts: error_field(error),
        unpushed: error_field(error),
        pull_requests: error_field(error),
        web: None,
    }
}

struct Attempt {
    result: SnapshotResult,
    fingerprints: Vec<(PathBuf, u64)>,
}

fn attempt<A: ReadAdapter>(
    engine: &Engine<A>,
    root: &Path,
    request: &SnapshotRequest,
    stop: &Stop,
    hook: &mut dyn FnMut(Phase, usize),
    number: usize,
) -> CoreResult<Attempt> {
    let discovery = discover(engine, root, &request.revision, stop)?;
    hook(Phase::Discovered, number);
    stop.check()?;

    // Worktrees per opened occurrence (each common dir once per occurrence).
    let mut worktree_sets = Vec::with_capacity(discovery.occurrences.len());
    for occurrence in &discovery.occurrences {
        let set = match &occurrence.common_dir {
            Some(_) => match enumerate(engine, &occurrence.checkout, stop) {
                Ok(set) => Ok(set),
                Err(error) => Err(interrupted(error)?),
            },
            None => Err(CoreError::new(
                ErrorKind::Uninitialized,
                "repository checkout is not available",
            )),
        };
        worktree_sets.push(set);
    }

    // Submodules initialized inside linked checkouts of their parent. Parents come first,
    // so a clone's own submodules are found from it.
    let mut clones: Vec<Vec<WorktreeRecord>> = Vec::with_capacity(discovery.occurrences.len());
    for occurrence in &discovery.occurrences {
        let mut found: Vec<WorktreeRecord> = Vec::new();
        if let (Some(parent), Some(_)) = (occurrence.parent, &occurrence.pointer) {
            let above = &discovery.occurrences[parent].relative_path;
            let inside = if above == "." {
                occurrence.relative_path.as_str()
            } else {
                &occurrence.relative_path[above.len() + 1..]
            };
            let registered = worktree_sets[parent].iter().flat_map(|set| &set.records);
            for holder in registered.chain(&clones[parent]) {
                if holder.kind == CheckoutKind::Main {
                    continue;
                }
                let Ok(path) = holder.status_path() else {
                    continue;
                };
                if let Some(mut clone) = clone_in(engine, holder, &path.join(inside), stop)? {
                    // A worktree and a clone of the parent may share a name.
                    while found.iter().any(|other| other.key == clone.key) {
                        clone.key.push('+');
                    }
                    found.push(clone);
                }
            }
        }
        clones.push(found);
    }

    // Fan out every readable checkout, then wait outside the workers.
    struct Pending<'a> {
        occurrence: usize,
        record: &'a WorktreeRecord,
        job: CoreResult<crate::engine::Pending<CheckoutRead>>,
        path: Option<PathBuf>,
    }
    let mut pending = Vec::new();
    for (index, (occurrence, set)) in discovery.occurrences.iter().zip(&worktree_sets).enumerate() {
        let base = policy_for(&request.policies, &occurrence.relative_path);
        // A submodule missing from the main tree can still have clones.
        let registered = set.iter().flat_map(|set| &set.records);
        for record in registered.chain(&clones[index]) {
            let (job, path) = match record.status_path() {
                Ok(path) => {
                    let pointer = occurrence.pointer.clone();
                    let base = base.to_owned();
                    let kind = record.kind;
                    let job = engine.submit(path, stop.clone(), move |ctx| {
                        read_checkout(ctx, pointer.as_deref(), &base, kind)
                    });
                    (job, Some(path.to_owned()))
                }
                Err(error) => (Err(error), None),
            };
            pending.push(Pending {
                occurrence: index,
                record,
                job,
                path,
            });
        }
    }
    let mut reads: Vec<(
        usize,
        &WorktreeRecord,
        CoreResult<CheckoutRead>,
        Option<PathBuf>,
    )> = Vec::new();
    for item in pending {
        let result = item.job.and_then(|job| job.wait());
        if let Err(error) = &result {
            if error.kind.is_interruption() {
                return Err(error.clone());
            }
        }
        reads.push((item.occurrence, item.record, result, item.path));
    }
    // Branches nothing has checked out, read in each repository's first checkout. All are
    // submitted before any is awaited: one repository need not wait for another.
    let jobs: Vec<_> = discovery
        .occurrences
        .iter()
        .zip(&worktree_sets)
        .map(|(occurrence, set)| {
            let set = set.as_ref().ok()?;
            let held: Vec<String> = set
                .records
                .iter()
                .filter_map(|record| match &record.meta.checkout.as_ref().ok()?.head {
                    HeadState::Branch { name, .. } | HeadState::Unborn { branch: name } => {
                        Some(name.clone())
                    }
                    HeadState::Detached { .. } => None,
                })
                .collect();
            let base = policy_for(&request.policies, &occurrence.relative_path).to_owned();
            Some(
                engine.submit(&occurrence.checkout, stop.clone(), move |ctx| {
                    let mut key = DefaultHasher::new();
                    (fingerprint(ctx)?, &held, &base).hash(&mut key);
                    let found = ctx.derived("loose", key.finish(), || {
                        crate::removal::loose_branches(ctx, &held, &base).map(Some)
                    })?;
                    Ok(found
                        .map(|branches| (*branches).clone())
                        .unwrap_or_default())
                }),
            )
        })
        .collect();
    let mut loose = Vec::with_capacity(jobs.len());
    for job in jobs {
        loose.push(match job.map(|job| job.and_then(|job| job.wait())) {
            Some(Ok(branches)) => branches,
            Some(Err(error)) => {
                interrupted(error)?;
                Vec::new()
            }
            None => Vec::new(),
        });
    }
    hook(Phase::CheckoutsRead, number);
    stop.check()?;

    let mut fingerprints = Vec::new();
    let mut targets = HashMap::new();
    let mut repositories = Vec::with_capacity(discovery.occurrences.len());
    for (index, occurrence) in discovery.occurrences.iter().enumerate() {
        let repo_id = occurrence.relative_path.clone();
        let base = policy_for(&request.policies, &occurrence.relative_path);
        let mut issues: Vec<Issue> = occurrence.issues.iter().map(CoreError::to_issue).collect();
        if let Err(error) = &worktree_sets[index] {
            if occurrence.common_dir.is_some() {
                issues.push(error.to_issue());
            }
        }
        let mut checkouts = Vec::new();
        let mut ancestor = None;
        for (_, record, read, path) in reads.iter().filter(|(o, ..)| *o == index) {
            let id = format!("{repo_id}#{}", record.key);
            match read {
                Ok(read) => {
                    if record.kind == CheckoutKind::Main || ancestor.is_none() {
                        ancestor = read.summary.ancestor.clone().or(ancestor);
                    }
                    let path = path.clone().expect("readable checkouts have paths");
                    let display = display_path(&Ok(path.clone()));
                    fingerprints.push((path.clone(), read.fingerprint));
                    targets.insert(
                        id.clone(),
                        CheckoutTarget {
                            path,
                            repo_id: repo_id.clone(),
                            pointer: occurrence.pointer.clone(),
                            base_ref: base.to_owned(),
                        },
                    );
                    let s = &read.summary;
                    checkouts.push(Checkout {
                        removal: read.removal.clone(),
                        id,
                        repo_id: repo_id.clone(),
                        label: record.label.clone(),
                        path: display,
                        kind: record.kind,
                        branch: s.branch.clone(),
                        head: s.head.clone(),
                        head_time: s.head_time.clone(),
                        status: read.status.clone(),
                        upstream: s.upstream.clone(),
                        base: s.base.clone(),
                        locked: record.meta.locked,
                        prunable: record.meta.prunable,
                        mismatch: s.mismatch.clone(),
                        pointer_counts: s.pointer_counts.clone(),
                        unpushed: s.unpushed.clone(),
                        pull_requests: s.pull_requests.clone(),
                        web: s.web.clone(),
                    });
                }
                Err(error) => checkouts.push(unreadable_checkout(id, &repo_id, record, error)),
            }
        }
        repositories.push(Repository {
            loose_branches: std::mem::take(&mut loose[index]),
            last_fetch: occurrence.common_dir.as_deref().and_then(last_fetch),
            id: repo_id,
            parent_id: occurrence
                .parent
                .map(|p| discovery.occurrences[p].relative_path.clone()),
            relative_path: occurrence.relative_path.clone(),
            parent_commit: occurrence.parent_commit.clone(),
            pointer: pointer_field(occurrence, ancestor),
            checkouts,
            issues,
        });
    }

    let taken = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    let snapshot = Snapshot {
        version: 1,
        generation: request.generation,
        root_id: request.root_id.clone(),
        revision: request.revision.clone(),
        resolved_revision: discovery.root_commit.clone(),
        taken_at: iso_utc(taken),
        repositories,
        local_only: true,
        partial: false,
    };
    snapshot.validate().map_err(|e| {
        CoreError::new(
            ErrorKind::Corrupt,
            format!("snapshot violates contract: {e}"),
        )
    })?;
    Ok(Attempt {
        result: SnapshotResult { snapshot, targets },
        fingerprints,
    })
}

fn pointer_field(occurrence: &Occurrence, ancestor: Option<Field<bool>>) -> Option<Field<Pointer>> {
    let oid = occurrence.pointer.as_ref()?;
    Some(match &occurrence.commit {
        Some(commit) => Field::Exact {
            value: Pointer {
                oid: oid.clone(),
                subject: commit.subject.clone(),
                date: iso_utc(commit.time),
                ancestor: ancestor.unwrap_or_else(|| {
                    unavailable(IssueCode::Uninitialized, "no readable checkout to compare")
                }),
            },
        },
        None => {
            let cause = occurrence
                .issues
                .first()
                .map(|i| (i.kind.issue_code(), i.message.clone()))
                .unwrap_or((IssueCode::Uninitialized, "not readable".into()));
            unavailable(cause.0, format!("pointer {oid}: {}", cause.1))
        }
    })
}

/// Re-read every captured fingerprint; true if all are unchanged.
fn unchanged<A: ReadAdapter>(
    engine: &Engine<A>,
    fingerprints: &[(PathBuf, u64)],
    stop: &Stop,
) -> CoreResult<bool> {
    let jobs: Vec<_> = fingerprints
        .iter()
        .map(|(path, _)| engine.submit(path, stop.clone(), |ctx| fingerprint(ctx)))
        .collect();
    let mut same = true;
    for ((_, before), job) in fingerprints.iter().zip(jobs) {
        match job.and_then(|job| job.wait()) {
            Ok(now) => same &= now == *before,
            Err(error) if error.kind.is_interruption() => return Err(error),
            Err(_) => same = false,
        }
    }
    Ok(same)
}

/// The newest `FETCH_HEAD`: each worktree has its own, beside the shared one.
fn last_fetch(common_dir: &Path) -> Option<i64> {
    let worktrees = std::fs::read_dir(common_dir.join("worktrees"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path());
    std::iter::once(common_dir.to_path_buf())
        .chain(worktrees)
        .filter_map(|dir| {
            std::fs::metadata(dir.join("FETCH_HEAD"))
                .ok()?
                .modified()
                .ok()
        })
        .filter_map(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|age| age.as_secs() as i64)
        .max()
}

/// The shape of a snapshot without reading any checkout: enough to draw the rows while the
/// real one is read. It carries no history targets.
pub fn outline<A: ReadAdapter>(
    engine: &Engine<A>,
    root: &Path,
    request: &SnapshotRequest,
    stop: &Stop,
) -> CoreResult<Snapshot> {
    let discovery = discover(engine, root, &request.revision, stop)?;
    let pending = CoreError::new(ErrorKind::Unsupported, "still reading");
    let mut repositories = Vec::with_capacity(discovery.occurrences.len());
    for occurrence in &discovery.occurrences {
        stop.check()?;
        let repo_id = occurrence.relative_path.clone();
        let set = match &occurrence.common_dir {
            Some(_) => match enumerate(engine, &occurrence.checkout, stop) {
                Ok(set) => Some(set),
                Err(error) => {
                    interrupted(error)?;
                    None
                }
            },
            None => None,
        };
        let checkouts = set
            .iter()
            .flat_map(|set| &set.records)
            .map(|record| {
                let id = format!("{repo_id}#{}", record.key);
                unreadable_checkout(id, &repo_id, record, &pending)
            })
            .collect();
        repositories.push(Repository {
            loose_branches: Vec::new(),
            last_fetch: None,
            id: repo_id,
            parent_id: occurrence
                .parent
                .map(|p| discovery.occurrences[p].relative_path.clone()),
            relative_path: occurrence.relative_path.clone(),
            parent_commit: occurrence.parent_commit.clone(),
            pointer: pointer_field(occurrence, None),
            checkouts,
            issues: Vec::new(),
        });
    }
    let taken = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default();
    let snapshot = Snapshot {
        version: 1,
        generation: request.generation,
        root_id: request.root_id.clone(),
        revision: request.revision.clone(),
        resolved_revision: discovery.root_commit.clone(),
        taken_at: iso_utc(taken),
        repositories,
        local_only: true,
        partial: true,
    };
    snapshot.validate().map_err(|e| {
        CoreError::new(
            ErrorKind::Corrupt,
            format!("snapshot violates contract: {e}"),
        )
    })?;
    Ok(snapshot)
}

pub fn snapshot<A: ReadAdapter>(
    engine: &Engine<A>,
    root: &Path,
    request: &SnapshotRequest,
    stop: &Stop,
) -> CoreResult<SnapshotResult> {
    snapshot_with_hook(engine, root, request, stop, &mut |_, _| {})
}

pub fn snapshot_with_hook<A: ReadAdapter>(
    engine: &Engine<A>,
    root: &Path,
    request: &SnapshotRequest,
    stop: &Stop,
    hook: &mut dyn FnMut(Phase, usize),
) -> CoreResult<SnapshotResult> {
    for number in 0..2 {
        let attempt = attempt(engine, root, request, stop, hook, number)?;
        if unchanged(engine, &attempt.fingerprints, stop)? {
            return Ok(attempt.result);
        }
    }
    Err(CoreError::new(
        ErrorKind::ChangedDuringRead,
        "repositories changed during two consecutive reads",
    ))
}

#[cfg(test)]
mod tests {
    use super::iso_utc;

    #[test]
    fn iso_dates_match_known_instants() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(iso_utc(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(iso_utc(-1), "1969-12-31T23:59:59Z");
    }
}
