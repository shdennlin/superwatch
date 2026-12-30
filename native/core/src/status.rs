//! Read-only staged/unstaged/untracked/conflict counts for one checkout.
//!
//! Composition selected by F4: synchronous `tree_index_status` then synchronous
//! `index_worktree_status`, both with a stop flag set before work starts. Never
//! persists index changes, and never runs external filters, fsmonitor, hooks or
//! credential/SSH helpers:
//!
//! 1. Preflight on the *unsanitized* effective config: if an indexed path selects a
//!    configured external filter or diff driver, status is unavailable (a converted
//!    comparison cannot be done without running the helper).
//! 2. Sanitize a clone of the cached repository in memory (the cached handle keeps its
//!    original config for the next preflight) and run status on the clone.
//!
//! Gitlinks: the parent reports a submodule as modified only when the child checkout's
//! HEAD differs from the index gitlink (Git's `--ignore-submodules=dirty`). The child's
//! own content status is reported on the child occurrence, never folded into the
//! parent, and a nested checkout is never reported as an untracked directory.
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{Status, WorkingChange, WorkingEntry, WorkingFile};
use crate::read::WorkingChangesRead;
use crate::stop::Stop;
use gix::bstr::{BStr, ByteSlice};
use std::{
    ops::ControlFlow,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

fn fail(context: &str) -> impl Fn(gix::Error) -> CoreError + '_ {
    move |error| CoreError::new(ErrorKind::Corrupt, format!("{context}: {error}"))
}

fn text<E: std::fmt::Display>(context: &'static str) -> impl Fn(E) -> CoreError {
    move |error| CoreError::new(ErrorKind::Corrupt, format!("{context}: {error}"))
}

/// Configured filter/diff drivers that would execute an external command.
fn external_drivers(repo: &gix::Repository) -> Vec<(&'static str, String)> {
    let config = repo.config_snapshot();
    let mut drivers = Vec::new();
    for (kind, keys) in [
        ("filter", &["clean", "smudge", "process"][..]),
        ("diff", &["command", "textconv"][..]),
    ] {
        for section in config
            .plumbing()
            .sections_by_name(kind)
            .into_iter()
            .flatten()
        {
            let external = keys.iter().any(|key| section.value(key).is_some());
            if let (true, Some(name)) = (external, section.header().subsection_name()) {
                drivers.push((kind, name.to_string()));
            }
        }
    }
    drivers
}

/// Fail if any indexed path selects an external driver. Also returns the paths of
/// conflicted entries, which Git reports only as unmerged (not as staged).
/// Conflicted paths, each with whether any of its stages is a gitlink (a submodule).
type Conflicts = std::collections::HashMap<Vec<u8>, bool>;

fn preflight(repo: &gix::Repository, stop: &Stop) -> CoreResult<Conflicts> {
    let drivers = external_drivers(repo);
    let index = repo.index_or_empty().map_err(fail("read index"))?;
    let mut conflicted = Conflicts::new();
    let worktree = repo
        .worktree()
        .ok_or_else(|| CoreError::new(ErrorKind::Unsupported, "bare repository has no status"))?;
    let mut attributes = worktree
        .attributes_only()
        .map_err(fail("load attributes"))?;
    let mut matches = attributes.selected_attribute_matches(["filter", "diff"]);
    for entry in index.entries() {
        stop.check()?;
        let path = entry.path(&index);
        if entry.stage_raw() != 0 {
            *conflicted.entry(path.to_vec()).or_default() |=
                entry.mode == gix::index::entry::Mode::COMMIT;
        }
        if drivers.is_empty() || entry.mode == gix::index::entry::Mode::COMMIT {
            continue;
        }
        matches.reset();
        attributes
            .at_entry(path, Some(entry.mode))
            .map_err(fail("match attributes"))?
            .matching_attributes(&mut matches);
        for assignment in matches.iter_selected().map(|m| m.assignment) {
            let Some(value) = assignment.state.as_bstr() else {
                continue;
            };
            if drivers.iter().any(|(kind, name)| {
                assignment.name.as_str() == *kind && value == name.as_bytes().as_bstr()
            }) {
                return Err(CoreError::new(
                    ErrorKind::Unsupported,
                    format!("external conversion unavailable for {path}"),
                ));
            }
        }
    }
    Ok(conflicted)
}

/// In-memory only: `SnapshotMut::commit` never writes configuration files.
fn sanitize(repo: &mut gix::Repository) -> CoreResult<()> {
    let mut config = repo.config_snapshot_mut();
    for kind in ["filter", "credential"] {
        let ids: Vec<_> = config
            .sections_and_ids_by_name(kind)
            .into_iter()
            .flatten()
            .map(|(_, id)| id)
            .collect();
        for id in ids {
            config.remove_section_by_id(id);
        }
    }
    let ids: Vec<_> = config
        .sections_and_ids_by_name("diff")
        .into_iter()
        .flatten()
        .map(|(_, id)| id)
        .collect();
    for id in ids {
        if let Some(mut section) = config.section_mut_by_id(id) {
            for key in ["command", "textconv", "external"] {
                while section.remove(key).is_some() {}
            }
        }
    }
    for (key, value) in [
        ("core.fsmonitor", "false"),
        ("core.hooksPath", "disabled-hooks"),
        ("core.sshCommand", ""),
        ("core.untrackedCache", "false"),
    ] {
        config
            .set_raw_value(key, value)
            .map_err(text("sanitize config"))?;
    }
    config.commit().map_err(fail("apply sanitized config"))?;
    Ok(())
}

/// Child gitlink status: only the child checkout's HEAD is read, through the same
/// exact, binary-free open policy as every other repository.
#[derive(Clone)]
struct GitlinkMovement {
    workdir: PathBuf,
}

impl gix::status::plumbing::index_as_worktree::traits::SubmoduleStatus for GitlinkMovement {
    type Output = ();

    fn status(&mut self, entry: &gix::index::Entry, rela_path: &BStr) -> gix::Result<Option<()>> {
        let Ok(path) = gix::path::from_bstr(rela_path) else {
            return Ok(None);
        };
        let checkout = self.workdir.join(path);
        // An absent or uninitialized checkout is clean, as in `git status`.
        let Ok(child) = gix::open_opts(&checkout, crate::read::open_options()) else {
            return Ok(None);
        };
        if child.workdir().map(|w| w.canonicalize().ok()) != Some(checkout.canonicalize().ok()) {
            return Ok(None);
        }
        Ok(match child.head_id() {
            Ok(head) if head.detach() == entry.id => None,
            Ok(_) => Some(()),
            Err(_) => None,
        })
    }
}

struct Collector<'a> {
    stop: &'a Stop,
    deadline_hit: &'a AtomicBool,
    flag: &'a AtomicBool,
    modified: u64,
    untracked: u64,
    /// When listing: (path, kind, entry) of each unstaged change and untracked entry.
    files: Option<Listed>,
    ignored: Option<Vec<String>>,
}

impl Collector<'_> {
    fn record(&mut self, path: &BStr, kind: WorkingChange, entry: WorkingEntry) {
        if let Some(files) = self.files.as_mut() {
            // One past the limit, so a truncated list can be told from a full one.
            if files.len() <= MAX_LISTED {
                files.push((path.to_vec(), kind, entry));
            }
        }
    }
}

impl<'index> gix::status::plumbing::index_as_worktree_with_renames::VisitEntry<'index>
    for Collector<'_>
{
    type ContentChange = ();
    type SubmoduleStatus = ();

    fn visit_entry(
        &mut self,
        entry: gix::status::plumbing::index_as_worktree_with_renames::Entry<'index, (), ()>,
    ) {
        use gix::status::plumbing::index_as_worktree::Change;
        use gix::status::plumbing::index_as_worktree::EntryStatus;
        use gix::status::plumbing::index_as_worktree_with_renames::Entry;
        match entry {
            Entry::Modification {
                status,
                rela_path,
                entry,
                ..
            } => match status {
                // Metadata-only stat refreshes are not changes and are never persisted.
                EntryStatus::NeedsUpdate(_) => {}
                // Conflicts are taken from index stages in the preflight.
                EntryStatus::Conflict { .. } => {}
                EntryStatus::Change(change) => {
                    self.modified += 1;
                    let kind = if matches!(change, Change::Removed) {
                        WorkingChange::Deleted
                    } else {
                        WorkingChange::Modified
                    };
                    let what = if entry.mode == gix::index::entry::Mode::COMMIT {
                        WorkingEntry::Submodule
                    } else {
                        WorkingEntry::File
                    };
                    self.record(rela_path, kind, what);
                }
                EntryStatus::IntentToAdd => {
                    self.modified += 1;
                    self.record(rela_path, WorkingChange::Added, WorkingEntry::File);
                }
            },
            Entry::DirectoryContents { entry, .. } => {
                if matches!(entry.status, gix::dir::entry::Status::Ignored(_)) {
                    if let Some(ignored) = &mut self.ignored {
                        ignored.push(String::from_utf8_lossy(&entry.rela_path).into_owned());
                    }
                }
                if entry.status == gix::dir::entry::Status::Untracked {
                    self.untracked += 1;
                    let mut path = entry.rela_path.to_vec();
                    // A collapsed untracked directory reads as `dir/`, as in git status.
                    if entry.disk_kind == Some(gix::dir::entry::Kind::Directory) {
                        path.push(b'/');
                    }
                    self.record(path.as_bstr(), WorkingChange::Untracked, WorkingEntry::File);
                }
            }
            Entry::Rewrite { .. } => {
                self.modified += 1;
                self.untracked += 1;
            }
        }
        // The deadline is not visible through the flag; translate it here.
        if self.stop.check().is_err() && !self.flag.load(Ordering::Acquire) {
            self.deadline_hit.store(true, Ordering::Release);
            self.flag.store(true, Ordering::Release);
        }
    }
}

/// At most this many changed paths are listed (the counts are always complete).
pub const MAX_LISTED: usize = 5_000;

pub(crate) fn status(cached: &gix::Repository, stop: &Stop) -> CoreResult<Status> {
    Ok(scan(cached, stop, false, None)?.0)
}

pub(crate) fn status_and_ignored(
    cached: &gix::Repository,
    stop: &Stop,
) -> CoreResult<(Status, Vec<String>)> {
    let mut ignored = Vec::new();
    let status = scan(cached, stop, false, Some(&mut ignored))?.0;
    Ok((status, ignored))
}

/// The working tree's changes, path by path: staged (HEAD to index), unstaged (index to
/// working tree), untracked and conflicted, each path once with its strongest state.
pub(crate) fn working_changes(
    cached: &gix::Repository,
    stop: &Stop,
) -> CoreResult<WorkingChangesRead> {
    let (_, files) = scan(cached, stop, true, None)?;
    let (staged, unstaged) = files.expect("listing was asked for");
    let mut out: std::collections::BTreeMap<String, WorkingFile> =
        std::collections::BTreeMap::new();
    for (path, change, kind, is_staged) in staged
        .into_iter()
        .map(|(p, c, k)| (p, c, k, true))
        .chain(unstaged.into_iter().map(|(p, c, k)| (p, c, k, false)))
    {
        let path = String::from_utf8_lossy(&path).into_owned();
        let entry = out.entry(path.clone()).or_insert(WorkingFile {
            path,
            change,
            entry: kind,
            staged: false,
            unstaged: false,
        });
        if kind == WorkingEntry::Submodule {
            entry.entry = WorkingEntry::Submodule;
        }
        if is_staged {
            entry.staged = true;
        } else {
            entry.unstaged = true;
        }
        // Conflicts win; otherwise the working tree's state is what a diff shows.
        if entry.change != WorkingChange::Conflicted
            && (!is_staged || change == WorkingChange::Conflicted)
        {
            entry.change = change;
        }
    }
    let truncated = out.len() > MAX_LISTED;
    let head = cached.head_id().ok().map(|id| id.to_string());
    Ok(WorkingChangesRead {
        head,
        files: out.into_values().take(MAX_LISTED).collect(),
        truncated,
    })
}

type Listed = Vec<(Vec<u8>, WorkingChange, WorkingEntry)>;

fn scan(
    cached: &gix::Repository,
    stop: &Stop,
    list: bool,
    ignored: Option<&mut Vec<String>>,
) -> CoreResult<(Status, Option<(Listed, Listed)>)> {
    stop.check()?;
    let conflicted = preflight(cached, stop)?;
    let mut repo = cached.clone();
    sanitize(&mut repo)?;
    stop.check()?;

    let index = repo.index_or_empty().map_err(fail("read index"))?;
    let tree = repo
        .head_tree_id_or_empty()
        .map_err(fail("read HEAD tree"))?;
    let mut staged: u64 = 0;
    let mut staged_files: Listed = Vec::new();
    repo.tree_index_status(
        &tree,
        &index,
        None,
        gix::status::tree_index::TrackRenames::Disabled,
        |change, _, _| {
            if stop.check().is_err() {
                return Ok(ControlFlow::Break(()));
            }
            let path = change.location();
            if !conflicted.contains_key(path.as_bytes()) {
                staged += 1;
                if list && staged_files.len() <= MAX_LISTED {
                    use gix::diff::index::ChangeRef;
                    let (kind, mode) = match &change {
                        ChangeRef::Addition { entry_mode, .. } => {
                            (WorkingChange::Added, *entry_mode)
                        }
                        ChangeRef::Deletion { entry_mode, .. } => {
                            (WorkingChange::Deleted, *entry_mode)
                        }
                        ChangeRef::Modification { entry_mode, .. } => {
                            (WorkingChange::Modified, *entry_mode)
                        }
                        ChangeRef::Rewrite { entry_mode, .. } => {
                            (WorkingChange::Modified, *entry_mode)
                        }
                    };
                    let what = if mode == gix::index::entry::Mode::COMMIT {
                        WorkingEntry::Submodule
                    } else {
                        WorkingEntry::File
                    };
                    staged_files.push((path.to_vec(), kind, what));
                }
            }
            Ok(ControlFlow::Continue(()))
        },
    )
    .map_err(text("compare HEAD with index"))?;
    stop.check()?;

    let workdir = repo
        .workdir()
        .ok_or_else(|| CoreError::new(ErrorKind::Unsupported, "bare repository has no status"))?
        .to_owned();
    let flag = stop.flag();
    let deadline_hit = AtomicBool::new(false);
    let mut collector = Collector {
        stop,
        deadline_hit: &deadline_hit,
        flag: &flag,
        modified: 0,
        untracked: 0,
        files: list.then(Vec::new),
        ignored: ignored.is_some().then(Vec::new),
    };
    let result = repo.index_worktree_status(
        &index,
        Vec::<gix::bstr::BString>::new(),
        &mut collector,
        gix::status::plumbing::index_as_worktree::traits::FastEq,
        GitlinkMovement { workdir },
        &mut gix::progress::Discard,
        &flag,
        gix::status::index_worktree::Options {
            // Tracked-file checks on one thread; the directory walk may add one more.
            thread_limit: Some(1),
            // An untracked directory is one entry, as `git status` shows it by default.
            dirwalk_options: Some(
                repo.dirwalk_options()
                    .map_err(fail("dirwalk options"))?
                    .emit_untracked(gix::dir::walk::EmissionMode::CollapseDirectory)
                    .emit_ignored(
                        ignored
                            .is_some()
                            .then_some(gix::dir::walk::EmissionMode::CollapseDirectory),
                    ),
            ),
            rewrites: None,
            ..Default::default()
        },
    );
    if deadline_hit.load(Ordering::Acquire) {
        return Err(CoreError::new(
            ErrorKind::Deadline,
            "deadline exceeded during status",
        ));
    }
    stop.check()?;
    result.map_err(text("compare index with worktree"))?;
    let status = Status {
        staged,
        modified: collector.modified,
        untracked: collector.untracked,
        conflicts: conflicted.len() as u64,
    };
    if let (Some(out), Some(found)) = (ignored, collector.ignored.take()) {
        *out = found;
    }
    let files = collector.files.take().map(|mut unstaged| {
        unstaged.extend(conflicted.iter().map(|(p, gitlink)| {
            let entry = if *gitlink {
                WorkingEntry::Submodule
            } else {
                WorkingEntry::File
            };
            (p.clone(), WorkingChange::Conflicted, entry)
        }));
        (staged_files, unstaged)
    });
    Ok((status, files))
}
