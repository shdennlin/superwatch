//! What removing a linked checkout would lose: the facts behind "can remove". The rules are
//! those of a careful cleanup script; the verdict is the caller's. Reads only.
use crate::engine::Ctx;
use crate::error::CoreResult;
use crate::model::{LooseBranch, Removal};
use crate::read::{HeadState, ReadAdapter, RepoHandle};
use crate::repository::{contains_commit, remote_contains};

/// Ignored paths that a build or an install recreates; never listed.
const REGENERABLE: &[&str] = &[
    "node_modules",
    ".svelte-kit",
    ".venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".import_linter_cache",
    "cache",
    "dist",
    "build",
    "target",
    "coverage.txt",
    "coverage.out",
    ".coverage",
    "htmlcov",
    ".DS_Store",
];
/// Ignored paths named; the count is complete.
const NAMED: usize = 5;

/// Branches listed per repository, and how many of them are compared patch by patch.
const MAX_BRANCHES: usize = 100;
const MAX_PATCH_CHECKS: usize = 30;

/// The local branches not in `held`, each said merged or not into `base_ref`. A branch whose
/// state cannot be read counts as not merged.
pub fn loose_branches<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    held: &[String],
    base_ref: &str,
) -> CoreResult<Vec<LooseBranch>> {
    let handle = ctx.handle();
    let base = match handle.resolve_ref(base_ref) {
        Ok((_, oid)) => Some(oid),
        Err(error) if error.kind.is_interruption() => return Err(error),
        Err(_) => None,
    };
    let mut found = Vec::new();
    let mut checks = 0;
    for record in handle.references()? {
        if !record.name.starts_with("refs/heads/") || held.contains(&record.name) {
            continue;
        }
        if found.len() == MAX_BRANCHES {
            break;
        }
        let mut merged = false;
        if let (Some(base), Ok(tip)) = (&base, &record.target) {
            merged = contains_commit(ctx, base, tip)?;
            if !merged && checks < MAX_PATCH_CHECKS {
                checks += 1;
                merged = match handle.patches_landed(tip, base, ctx.stop()) {
                    Ok(landed) => landed,
                    Err(error) if error.kind.is_interruption() => return Err(error),
                    Err(_) => false,
                };
            }
        }
        found.push(LooseBranch {
            name: record.name["refs/heads/".len()..].to_owned(),
            tip: record.target.unwrap_or_default(),
            merged,
        });
    }
    Ok(found)
}

/// The ignored paths worth naming out of `ignored`: those nothing would rebuild.
fn kept_nowhere_else(ignored: Vec<String>) -> (Vec<String>, u64) {
    let mut kept: Vec<String> = ignored
        .into_iter()
        .map(|path| path.trim_end_matches('/').to_owned())
        .filter(|path| {
            let name = path.rsplit('/').next().unwrap_or(path);
            !REGENERABLE.contains(&name)
        })
        .collect();
    kept.sort();
    let count = kept.len() as u64;
    kept.truncate(NAMED);
    (kept, count)
}

/// `facts` read without the ignored paths, with those of the latest walk.
pub fn with_ignored(mut facts: Removal, ignored: Vec<String>) -> Removal {
    (facts.ignored, facts.ignored_count) = kept_nowhere_else(ignored);
    facts
}

/// Read the facts for the checkout of `ctx`. `own_repository` marks a clone, whose stashes
/// and other branches go with it. `ignored` is what its status walk found; `base` is the
/// commit of its integration base, when readable. `None` when any fact could not be read:
/// an unknown must not read as safe.
pub fn read<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    own_repository: bool,
    ignored: Vec<String>,
    base: Option<&str>,
) -> CoreResult<Option<Removal>> {
    match facts(ctx, own_repository, ignored, base) {
        Ok(facts) => Ok(facts),
        Err(error) if error.kind.is_interruption() => Err(error),
        Err(_) => Ok(None),
    }
}

fn facts<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    own_repository: bool,
    ignored: Vec<String>,
    base: Option<&str>,
) -> CoreResult<Option<Removal>> {
    let handle = ctx.handle();
    let (branch, head) = match handle.checkout()?.head {
        HeadState::Branch { name, oid } => (Some(name), oid),
        HeadState::Detached { oid } => (None, oid),
        HeadState::Unborn { .. } => return Ok(None),
    };
    let Ok(head_on_remote) = remote_contains(ctx, &head)? else {
        return Ok(None);
    };
    // A worktree that never had a commit of its own may be work just started: every line of
    // its branch's log only says the branch was made. A detached one is held too. A clone
    // is what updating a submodule leaves, detached; its branches are checked below.
    let fresh = !own_repository
        && match &branch {
            None => true,
            Some(name) => handle
                .reflog(name)?
                .unwrap_or_default()
                .iter()
                .all(|line| line.starts_with("branch: ")),
        };
    let mut stashes = 0;
    let mut unpushed_branches = 0;
    if own_repository {
        // A stash ref without a log still holds one.
        stashes = handle
            .reflog("refs/stash")?
            .map_or(0, |log| log.len().max(1)) as u64;
        for record in handle.references()? {
            if !record.name.starts_with("refs/heads/") {
                continue;
            }
            let Ok(tip) = record.target else {
                return Ok(None);
            };
            match remote_contains(ctx, &tip)? {
                Ok(true) => {}
                Ok(false) => unpushed_branches += 1,
                Err(_) => return Ok(None),
            }
        }
    }
    let patch_merged = match base {
        Some(base) => handle.patches_landed(&head, base, ctx.stop())?,
        None => false,
    };
    let (ignored, ignored_count) = kept_nowhere_else(ignored);
    Ok(Some(Removal {
        head_on_remote,
        fresh,
        stashes,
        unpushed_branches,
        ignored,
        ignored_count,
        patch_merged,
    }))
}
