//! Bounded, merge-aware history for the graph view.
//!
//! Recent mode starts from every local branch, remote-tracking ref and commit-peeling
//! tag plus the checkout HEAD. Pointer mode starts only from the recorded pointer and
//! the integration base; the checkout is marked if it was collected, never injected.
//! Commits are collected newest-first up to the scan budget, then ordered
//! child-before-parent. Rows are always a prefix of that order, so the UI can lay out
//! lanes before cropping to the requested window.
use crate::engine::Ctx;
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{Commit, HistoryBoundary, HistoryMode};
use crate::read::{CommitData, HeadState, ReadAdapter, RepoHandle};
use crate::topology;
use std::{
    collections::{BTreeSet, BinaryHeap, HashMap, HashSet},
    sync::{Arc, Mutex},
};

/// Suggested scan budget; separate from exact comparison budgets.
pub const DEFAULT_SCAN_LIMIT: usize = 20_000;
pub const DEFAULT_RECENT_ROWS: usize = 20;
pub const DEFAULT_RADIUS: usize = 5;

#[derive(Debug, Clone)]
pub struct HistoryRequest {
    pub mode: HistoryMode,
    /// Recent mode: rows to return.
    pub count: usize,
    /// Pointer mode: rows above and below the pointer row.
    pub radius: usize,
    pub scan_limit: usize,
    /// Recorded pointer; required for pointer mode.
    pub pointer: Option<String>,
    pub base_ref: String,
    /// Tips captured by an earlier page; reused verbatim when continuing.
    pub captured_tips: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryRead {
    /// A prefix of the child-before-parent order.
    pub commits: Vec<Commit>,
    pub pointer_oid: Option<String>,
    pub checkout_oid: Option<String>,
    pub boundary: HistoryBoundary,
    /// Parents referenced by returned history but not collected.
    pub frontier: Vec<String>,
    /// Tip commit IDs used, for continuation.
    pub tips: Vec<String>,
    /// Number of collected rows available for this tip set (≥ `commits.len()`).
    pub collected: usize,
    pub issues: Vec<CoreError>,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Queued {
    time: i64,
    oid: String,
}

struct Collected {
    commits: Vec<Arc<CommitData>>,
    frontier: BTreeSet<String>,
    boundary: HistoryBoundary,
}

fn collect<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    tips: &[String],
    scan_limit: usize,
    shallow: &HashSet<String>,
) -> CoreResult<Collected> {
    let mut queue = BinaryHeap::new();
    let mut queued = HashSet::new();
    let mut commits = Vec::new();
    let mut frontier = BTreeSet::new();
    let (mut missing, mut cut) = (false, false);
    let mut push = |oid: &str,
                    queue: &mut BinaryHeap<Queued>,
                    frontier: &mut BTreeSet<String>,
                    missing: &mut bool|
     -> CoreResult<()> {
        if !queued.insert(oid.to_owned()) {
            return Ok(());
        }
        match ctx.commit(oid) {
            Ok(data) => queue.push(Queued {
                time: data.time,
                oid: data.oid.clone(),
            }),
            Err(error) if error.kind.is_interruption() => return Err(error),
            Err(error) if error.kind == ErrorKind::MissingObject => {
                *missing = true;
                frontier.insert(oid.to_owned());
            }
            Err(error) => return Err(error),
        }
        Ok(())
    };
    for tip in tips {
        push(tip, &mut queue, &mut frontier, &mut missing)?;
    }
    while let Some(Queued { oid, .. }) = queue.pop() {
        ctx.stop().check()?;
        if commits.len() == scan_limit {
            // Sentinel: something is still queued past the budget.
            queue.push(Queued { time: 0, oid });
            break;
        }
        let data = ctx.commit(&oid)?;
        if shallow.contains(&oid) {
            cut = true;
            frontier.extend(data.parents.iter().cloned());
        } else {
            for parent in &data.parents {
                push(parent, &mut queue, &mut frontier, &mut missing)?;
            }
        }
        commits.push(data);
    }
    let over_budget = !queue.is_empty();
    let collected: HashSet<&str> = commits.iter().map(|c| c.oid.as_str()).collect();
    if over_budget {
        for commit in &commits {
            for parent in &commit.parents {
                if !collected.contains(parent.as_str()) {
                    frontier.insert(parent.clone());
                }
            }
        }
    }
    let boundary = if over_budget {
        HistoryBoundary::ScanLimit
    } else if missing {
        HistoryBoundary::MissingObject
    } else if cut {
        HistoryBoundary::Shallow
    } else {
        HistoryBoundary::Complete
    };
    Ok(Collected {
        commits,
        frontier,
        boundary,
    })
}

/// Recent-mode tips (refs + HEAD) or pointer-mode tips (pointer + base).
fn tips_for<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    request: &HistoryRequest,
    head: Option<&str>,
    issues: &mut Vec<CoreError>,
) -> CoreResult<Vec<String>> {
    let handle = ctx.handle();
    let mut tips = Vec::new();
    match request.mode {
        HistoryMode::Recent => {
            for record in handle.references()? {
                match record.target {
                    Ok(oid) => tips.push(oid),
                    Err(error) => issues.push(error),
                }
            }
            tips.extend(head.map(str::to_owned));
        }
        HistoryMode::Pointer => {
            let pointer = request.pointer.clone().ok_or_else(|| {
                CoreError::new(
                    ErrorKind::Unsupported,
                    "pointer mode needs a recorded pointer; the root offers recent mode only",
                )
            })?;
            tips.push(pointer);
            match handle.resolve_ref(&request.base_ref) {
                Ok((_, oid)) => tips.push(oid),
                Err(error) if error.kind.is_interruption() => return Err(error),
                Err(error) => issues.push(error),
            }
        }
    }
    let mut seen = HashSet::new();
    tips.retain(|oid| seen.insert(oid.clone()));
    Ok(tips)
}

pub fn read_history<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    request: &HistoryRequest,
) -> CoreResult<HistoryRead> {
    ctx.stop().check()?;
    let handle = ctx.handle();
    let checkout = handle.checkout()?;
    let head = match &checkout.head {
        HeadState::Branch { oid, .. } | HeadState::Detached { oid } => Some(oid.clone()),
        HeadState::Unborn { .. } => None,
    };
    let mut issues = Vec::new();
    let tips = match &request.captured_tips {
        Some(tips) => tips.clone(),
        None => tips_for(ctx, request, head.as_deref(), &mut issues)?,
    };
    let shallow = handle.shallow_boundary()?;
    let collected = collect(ctx, &tips, request.scan_limit, &shallow)?;

    let refs: Vec<_> = handle.references()?;
    let mut decorations: HashMap<String, Vec<String>> = HashMap::new();
    for record in refs {
        if let Ok(oid) = record.target {
            decorations.entry(oid).or_default().push(record.name);
        }
    }

    let by_oid: HashMap<&str, &CommitData> = collected
        .commits
        .iter()
        .map(|c| (c.oid.as_str(), c.as_ref()))
        .collect();
    let refs_view: Vec<&CommitData> = collected.commits.iter().map(|c| c.as_ref()).collect();
    let ordered = topology::order(&refs_view);

    let rows = match request.mode {
        HistoryMode::Recent => request.count.min(ordered.len()),
        HistoryMode::Pointer => {
            let pointer = request.pointer.as_deref().unwrap_or_default();
            match ordered.iter().position(|oid| oid == pointer) {
                // Prefix through `radius` rows below the pointer; the UI crops above.
                Some(row) => (row + request.radius + 1).min(ordered.len()),
                // Pointer outside the scan: metadata only, no unrelated graph.
                None => 0,
            }
        }
    };
    let commits = ordered[..rows]
        .iter()
        .map(|oid| {
            let data = by_oid[oid.as_str()];
            let mut refs = decorations.get(oid).cloned().unwrap_or_default();
            refs.sort();
            Commit {
                oid: data.oid.clone(),
                parents: data.parents.clone(),
                time: data.time,
                subject: data.subject.clone(),
                refs,
                author: data.author.clone(),
                author_time: data.author_time,
            }
        })
        .collect();
    let checkout_oid = head.filter(|oid| by_oid.contains_key(oid.as_str()));
    Ok(HistoryRead {
        commits,
        pointer_oid: request.pointer.clone(),
        checkout_oid,
        boundary: collected.boundary,
        frontier: collected.frontier.into_iter().collect(),
        tips,
        collected: ordered.len(),
        issues,
    })
}

// ---- continuation tokens -------------------------------------------------------

/// Everything a continuation is valid for. A token from another generation, mode,
/// root, repository or checkout is rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinuationKey {
    pub root_id: String,
    pub repo_id: String,
    pub checkout_id: String,
    pub generation: u64,
    pub mode: HistoryMode,
}

#[derive(Debug, Clone)]
struct Continuation {
    key: ContinuationKey,
    tips: Vec<String>,
    cursor: usize,
}

/// Engine-owned token store. Tokens are opaque counters: no paths or graph state.
pub struct ContinuationStore {
    capacity: usize,
    inner: Mutex<StoreInner>,
}

#[derive(Default)]
struct StoreInner {
    next: u64,
    tick: u64,
    entries: HashMap<String, (u64, Continuation)>,
}

impl ContinuationStore {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            inner: Mutex::new(StoreInner::default()),
        }
    }

    pub fn issue(&self, key: ContinuationKey, tips: Vec<String>, cursor: usize) -> String {
        let mut inner = self.inner.lock().unwrap();
        inner.next += 1;
        inner.tick += 1;
        let token = format!("c{:016x}", inner.next);
        let tick = inner.tick;
        inner
            .entries
            .insert(token.clone(), (tick, Continuation { key, tips, cursor }));
        while inner.entries.len() > self.capacity {
            let oldest = inner
                .entries
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(token, _)| token.clone())
                .unwrap();
            inner.entries.remove(&oldest);
        }
        token
    }

    /// Captured tips and cursor for `token`, if it belongs to exactly `key`.
    pub fn resume(&self, token: &str, key: &ContinuationKey) -> CoreResult<(Vec<String>, usize)> {
        let inner = self.inner.lock().unwrap();
        let (_, continuation) = inner.entries.get(token).ok_or_else(|| {
            CoreError::new(
                ErrorKind::ChangedDuringRead,
                "unknown or expired continuation",
            )
        })?;
        if continuation.key != *key {
            return Err(CoreError::new(
                ErrorKind::ChangedDuringRead,
                "continuation belongs to another generation, mode or checkout",
            ));
        }
        Ok((continuation.tips.clone(), continuation.cursor))
    }
}
