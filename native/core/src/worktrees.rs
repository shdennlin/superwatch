//! Registered worktrees of one repository, enumerated without touching registrations.
//!
//! Main and linked checkouts share a common Git directory but each has its own private
//! Git dir, HEAD, branch, index and status. Only registered checkouts are accepted;
//! an arbitrary imported path is rejected. Enumeration never runs discovery, so the
//! nested modules of every worktree are not traversed.
use crate::engine::Engine;
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{CheckoutKind, CheckoutSelector};
use crate::read::{ReadAdapter, RepoHandle, WorktreeMeta};
use crate::stop::Stop;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct WorktreeRecord {
    /// Unique within the repository: `main` or `worktree/<registration>`.
    pub key: String,
    pub kind: CheckoutKind,
    /// Display name only; never used as identity.
    pub label: String,
    pub selector: CheckoutSelector,
    pub meta: WorktreeMeta,
}

impl WorktreeRecord {
    /// A checkout directory that exists and can carry a status. Bare entries and
    /// missing directories cannot.
    pub fn status_path(&self) -> CoreResult<&Path> {
        if self.meta.bare {
            return Err(CoreError::new(
                ErrorKind::Unsupported,
                "bare repository has no worktree status",
            ));
        }
        self.meta.path.as_deref().map_err(Clone::clone)
    }
}

#[derive(Debug, Clone)]
pub struct WorktreeSet {
    pub common_dir: PathBuf,
    pub records: Vec<WorktreeRecord>,
}

impl WorktreeSet {
    /// Accept only a registered checkout path of this repository.
    pub fn resolve(&self, path: &Path) -> CoreResult<&WorktreeRecord> {
        let canonical = std::fs::canonicalize(path).map_err(|e| {
            CoreError::new(ErrorKind::InvalidRoot, format!("{}: {e}", path.display()))
        })?;
        self.records
            .iter()
            .find(|r| r.meta.path.as_ref().is_ok_and(|p| *p == canonical))
            .ok_or_else(|| {
                CoreError::new(
                    ErrorKind::InvalidRoot,
                    format!("{} is not a registered checkout", canonical.display()),
                )
            })
    }

    pub fn get(&self, key: &str) -> Option<&WorktreeRecord> {
        self.records.iter().find(|r| r.key == key)
    }
}

fn record(meta: WorktreeMeta) -> WorktreeRecord {
    match meta.registration.clone() {
        None => WorktreeRecord {
            key: "main".into(),
            kind: CheckoutKind::Main,
            label: "main".into(),
            selector: CheckoutSelector::Main,
            meta,
        },
        Some(registration) => WorktreeRecord {
            key: format!("worktree/{registration}"),
            kind: CheckoutKind::Worktree,
            label: registration.clone(),
            selector: CheckoutSelector::Worktree { registration },
            meta,
        },
    }
}

/// The submodule clone at `path`, inside `holder` (a linked checkout of the parent
/// repository). `None` unless it is a checkout whose Git directory is `holder`'s own
/// `modules/` one: a worktree of the submodule is already registered with it.
pub fn clone_in<A: ReadAdapter>(
    engine: &Engine<A>,
    holder: &WorktreeRecord,
    path: &Path,
    stop: &Stop,
) -> CoreResult<Option<WorktreeRecord>> {
    let Ok(path) = std::fs::canonicalize(path) else {
        return Ok(None);
    };
    // Every `.git` of an initialized submodule is a file naming its Git directory.
    if !path.join(".git").is_file() {
        return Ok(None);
    }
    let opened = engine
        .submit(&path, stop.clone(), |ctx| {
            let main = ctx.handle().worktrees()?.into_iter().next();
            Ok((ctx.identity().clone(), main))
        })
        .and_then(|pending| pending.wait());
    let (identity, main) = match opened {
        Ok(opened) => opened,
        Err(error) if error.kind.is_interruption() => return Err(error),
        Err(_) => return Ok(None),
    };
    if !identity
        .common_dir
        .starts_with(holder.meta.git_dir.join("modules"))
        || identity.workdir.as_deref() != Some(path.as_path())
    {
        return Ok(None);
    }
    Ok(main.map(|mut meta| {
        meta.path = Ok(path);
        let label = holder.label.clone();
        WorktreeRecord {
            key: format!("clone/{label}"),
            kind: CheckoutKind::Clone,
            label: label.clone(),
            selector: CheckoutSelector::Clone { label },
            meta,
        }
    }))
}

/// Enumerate the checkouts of the repository that owns `checkout`.
pub fn enumerate<A: ReadAdapter>(
    engine: &Engine<A>,
    checkout: &Path,
    stop: &Stop,
) -> CoreResult<WorktreeSet> {
    engine
        .submit(checkout, stop.clone(), |ctx| {
            let metas = ctx.handle().worktrees()?;
            ctx.stop().check()?;
            Ok(WorktreeSet {
                common_dir: ctx.identity().common_dir.clone(),
                records: metas.into_iter().map(record).collect(),
            })
        })?
        .wait()
}

/// Enumerate several checkouts, enumerating each common Git directory once.
/// Returns the distinct sets and, per input, the index of its set.
pub fn enumerate_all<A: ReadAdapter>(
    engine: &Engine<A>,
    checkouts: &[PathBuf],
    stop: &Stop,
) -> (Vec<WorktreeSet>, Vec<CoreResult<usize>>) {
    let identities: Vec<_> = checkouts
        .iter()
        .map(|path| {
            engine.submit(path, stop.clone(), |ctx| {
                Ok(ctx.handle().identity().common_dir.clone())
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|pending| pending.and_then(|p| p.wait()))
        .collect();
    let mut sets: Vec<WorktreeSet> = Vec::new();
    let mut indices = Vec::with_capacity(checkouts.len());
    for (path, identity) in checkouts.iter().zip(identities) {
        let index = identity.and_then(|common| {
            if let Some(found) = sets.iter().position(|s| s.common_dir == common) {
                return Ok(found);
            }
            sets.push(enumerate(engine, path, stop)?);
            Ok(sets.len() - 1)
        });
        indices.push(index);
    }
    (sets, indices)
}
