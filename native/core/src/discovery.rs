//! Commit-specific submodule discovery, plus repositories on disk that no commit records.
//!
//! The root revision is resolved once. Every occurrence is expanded at the commit its
//! parent *records* (the gitlink), never at the child's live HEAD, and metadata comes
//! from the `.gitmodules` blob of that same commit, never from the working file.
//!
//! When the root is read at its live HEAD, every repository's folder is also scanned for
//! repositories no commit records (untracked or ignored, such as a cloned tool under
//! `vendor/`), a moved submodule's included. Those are read at their own HEAD, have no
//! pointer and no recording commit, and are scanned in turn. A past root revision is not
//! scanned: it shows what that commit recorded.
use crate::engine::{Ctx, Engine};
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::read::{
    parse_gitmodules, valid_component, CommitData, EntryKind, ReadAdapter, RepoHandle,
};
use crate::stop::Stop;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

pub const MAX_DEPTH: u32 = 5;
/// Tree entries visited per expanded commit. Shared subtrees make path counts grow
/// exponentially in crafted repositories; past this the gitlink list is incomplete.
pub const MAX_TREE_ENTRIES: usize = 1_000_000;
/// Occurrences across one discovery, matching the engine's repository limit.
pub const MAX_OCCURRENCES: usize = crate::model::MAX_REPOSITORIES as usize;
const MAX_GITMODULES_BYTES: usize = 1 << 20;
/// Directories read per scanned folder before the scan stops (reported as an issue).
pub const MAX_SCAN_DIRS: usize = 20_000;
/// Directory names never scanned for unrecorded repositories: Git's own, and dependency
/// or build output that holds many folders and no repositories worth showing.
const SKIPPED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "bower_components",
    ".pnpm-store",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".tox",
    ".gradle",
    ".next",
    ".cache",
];

#[derive(Debug, Clone)]
pub struct Occurrence {
    /// `.` for the root, otherwise the full slash-separated path from the root.
    pub relative_path: String,
    pub parent: Option<usize>,
    /// The parent commit whose tree recorded this occurrence's pointer.
    pub parent_commit: Option<String>,
    /// The recorded gitlink; `None` for the root.
    pub pointer: Option<String>,
    pub name: Option<String>,
    pub checkout: PathBuf,
    pub depth: u32,
    /// Set once the checkout was opened.
    pub common_dir: Option<PathBuf>,
    /// Metadata of the selected commit (root revision or recorded pointer).
    pub commit: Option<Arc<CommitData>>,
    pub issues: Vec<CoreError>,
}

#[derive(Debug, Clone)]
pub struct Discovery {
    pub root_commit: String,
    pub occurrences: Vec<Occurrence>,
}

/// One child, relative to that repository: recorded by a commit (with its pointer), or
/// found on disk with no pointer (read at its own HEAD).
#[derive(Debug, Clone)]
pub struct ChildRecord {
    pub path: String,
    pub pointer: Option<String>,
    pub name: Option<String>,
    pub checkout: CoreResult<PathBuf>,
    pub issues: Vec<CoreError>,
}

#[derive(Debug, Clone)]
pub struct Expansion {
    pub common_dir: PathBuf,
    pub commit: Arc<CommitData>,
    pub children: Vec<ChildRecord>,
    pub issues: Vec<CoreError>,
    /// Whether its folder was scanned for unrecorded repositories (its children are).
    pub scanned: bool,
}

#[derive(Debug, Clone)]
pub struct ExpandRequest {
    pub checkout: PathBuf,
    /// The commit to expand at; `None` is the checkout's live HEAD.
    pub commit: Option<String>,
    pub is_root: bool,
    /// Scan the folder for unrecorded repositories: what the parent did; `None` (the
    /// root) decides by whether it is read at its live HEAD.
    pub scan: Option<bool>,
}

fn join(parent: &str, child: &str) -> String {
    if parent == "." {
        child.to_owned()
    } else {
        format!("{parent}/{child}")
    }
}

/// Breadth-first traversal over expansions. `expand` receives one wave of
/// independent requests so callers may run them in parallel.
pub fn walk(
    root_checkout: PathBuf,
    root_commit: String,
    mut expand: impl FnMut(&[ExpandRequest]) -> Vec<CoreResult<Expansion>>,
) -> CoreResult<Vec<Occurrence>> {
    let mut occurrences = vec![Occurrence {
        relative_path: ".".into(),
        parent: None,
        parent_commit: None,
        pointer: None,
        name: None,
        checkout: root_checkout,
        depth: 0,
        common_dir: None,
        commit: None,
        issues: Vec::new(),
    }];
    let mut selected = vec![Some(root_commit)];
    // Whether each occurrence's parent scanned its folder (the root decides itself).
    let mut scans = vec![None];
    let mut ancestors: Vec<Vec<(PathBuf, String)>> = vec![Vec::new()];
    let mut wave = vec![0usize];
    while !wave.is_empty() {
        let requests: Vec<_> = wave
            .iter()
            .map(|&i| ExpandRequest {
                checkout: occurrences[i].checkout.clone(),
                commit: selected[i].clone(),
                is_root: i == 0,
                scan: scans[i],
            })
            .collect();
        let results = expand(&requests);
        let mut next = Vec::new();
        for (&i, result) in wave.iter().zip(results) {
            let expansion = match result {
                Ok(expansion) => expansion,
                Err(error) if error.kind.is_interruption() || i == 0 => return Err(error),
                Err(error) => {
                    occurrences[i].issues.push(error);
                    continue;
                }
            };
            // An unrecorded repository is read at its HEAD: that is its selected commit.
            selected[i] = Some(expansion.commit.oid.clone());
            let key = (expansion.common_dir.clone(), expansion.commit.oid.clone());
            let occurrence = &mut occurrences[i];
            occurrence.common_dir = Some(expansion.common_dir);
            occurrence.commit = Some(expansion.commit);
            occurrence.issues.extend(expansion.issues);
            if ancestors[i].contains(&key) {
                occurrence.issues.push(CoreError::new(
                    ErrorKind::Corrupt,
                    format!(
                        "submodule cycle: {} at {} repeats an ancestor",
                        key.0.display(),
                        key.1
                    ),
                ));
                continue;
            }
            if expansion.children.is_empty() {
                continue;
            }
            if occurrence.depth >= MAX_DEPTH {
                occurrence.issues.push(CoreError::new(
                    ErrorKind::DepthLimit,
                    format!("submodules below depth {MAX_DEPTH} are not followed"),
                ));
                continue;
            }
            if occurrences.len() + expansion.children.len() > MAX_OCCURRENCES {
                occurrences[i].issues.push(CoreError::new(
                    ErrorKind::DepthLimit,
                    format!(
                        "more than {MAX_OCCURRENCES} repository occurrences; children not followed"
                    ),
                ));
                continue;
            }
            let occurrence = &occurrences[i];
            let (parent_path, depth) = (occurrence.relative_path.clone(), occurrence.depth);
            let scanned = expansion.scanned;
            let mut chain = ancestors[i].clone();
            chain.push(key);
            for child in expansion.children {
                let mut issues = child.issues;
                let checkout = match child.checkout {
                    Ok(path) => Some(path),
                    Err(error) => {
                        issues.push(error);
                        None
                    }
                };
                let index = occurrences.len();
                occurrences.push(Occurrence {
                    relative_path: join(&parent_path, &child.path),
                    parent: Some(i),
                    // Only a recorded child has a recording commit.
                    parent_commit: child.pointer.as_ref().and(selected[i].clone()),
                    pointer: child.pointer.clone(),
                    name: child.name,
                    checkout: checkout.clone().unwrap_or_default(),
                    depth: depth + 1,
                    common_dir: None,
                    commit: None,
                    issues,
                });
                selected.push(child.pointer);
                scans.push(Some(scanned));
                ancestors.push(chain.clone());
                if checkout.is_some() {
                    next.push(index);
                }
            }
        }
        wave = next;
    }
    Ok(occurrences)
}

/// Recorded gitlinks as (full relative path, pointer).
type Gitlinks = Vec<(String, String)>;

/// Every mode-160000 entry in the tree, with full relative paths.
fn gitlinks<H: RepoHandle>(
    handle: &H,
    stop: &Stop,
    root_tree: &str,
    issues: &mut Vec<CoreError>,
) -> CoreResult<(Gitlinks, Option<(EntryKind, String)>)> {
    let mut found = Vec::new();
    let mut gitmodules = None;
    let mut pending = vec![(String::new(), root_tree.to_owned())];
    let mut visited = 0usize;
    while let Some((prefix, tree)) = pending.pop() {
        stop.check()?;
        let entries = handle.tree_entries(&tree)?;
        visited += entries.len();
        if visited > MAX_TREE_ENTRIES {
            issues.push(CoreError::new(
                ErrorKind::DepthLimit,
                format!(
                    "tree walk stopped after {MAX_TREE_ENTRIES} entries; gitlinks are incomplete"
                ),
            ));
            break;
        }
        for entry in entries {
            let Ok(name) = String::from_utf8(entry.name.clone()) else {
                issues.push(CoreError::new(
                    ErrorKind::Encoding,
                    format!("tree entry under {prefix:?} is not UTF-8; skipped"),
                ));
                continue;
            };
            if !valid_component(&entry.name) {
                issues.push(CoreError::new(
                    ErrorKind::PathEscape,
                    format!("tree entry {name:?} under {prefix:?} is not a valid path component"),
                ));
                continue;
            }
            let path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            match entry.kind {
                EntryKind::Tree => pending.push((path, entry.oid)),
                EntryKind::Commit => found.push((path, entry.oid)),
                kind if prefix.is_empty() && name == ".gitmodules" => {
                    gitmodules = Some((kind, entry.oid));
                }
                _ => {}
            }
        }
    }
    found.sort();
    Ok((found, gitmodules))
}

/// The checkout location for a recorded child, refusing any symlinked component.
fn child_checkout(workdir: Option<&Path>, relative: &str) -> CoreResult<PathBuf> {
    let workdir = workdir.ok_or_else(|| {
        CoreError::new(
            ErrorKind::Uninitialized,
            "parent repository has no worktree",
        )
    })?;
    let mut current = workdir.to_path_buf();
    for component in relative.split('/') {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(CoreError::new(
                    ErrorKind::PathEscape,
                    format!("checkout path {relative} passes through a symlink"),
                ))
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Ok(workdir.join(relative))
}

/// Repositories in `workdir` that no commit records: every folder whose own listing
/// has an entry named exactly `.git` that is a Git directory (a `HEAD` file and an
/// `objects` folder), as slash-separated paths relative to `workdir`. Not entered:
/// `recorded` paths (submodules, expanded from their gitlinks), a found repository (it
/// is scanned when it is expanded), symlinks, any `.git` in any letter case, and
/// SKIPPED_DIRS. A folder with a `.git` *file* is a linked worktree or an absorbed
/// submodule: a checkout of its repository, neither listed nor entered. Reads
/// directories only.
fn unrecorded(
    workdir: &Path,
    recorded: &HashMap<&str, ()>,
    stop: &Stop,
    issues: &mut Vec<CoreError>,
) -> CoreResult<Vec<String>> {
    let mut found = Vec::new();
    let mut pending = vec![(workdir.to_path_buf(), String::new())];
    let mut read = 0usize;
    while let Some((dir, prefix)) = pending.pop() {
        stop.check()?;
        read += 1;
        if read > MAX_SCAN_DIRS {
            issues.push(CoreError::new(
                ErrorKind::DepthLimit,
                format!(
                    "folder scan stopped after {MAX_SCAN_DIRS} directories; repositories no commit records may be missing"
                ),
            ));
            break;
        }
        // An unreadable directory is skipped, as Git skips what it cannot read.
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut folders = Vec::new();
        let mut repository = false;
        let mut checkout = false;
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name == ".git" {
                if kind.is_dir() {
                    let git = entry.path();
                    repository = git.join("HEAD").is_file() && git.join("objects").is_dir();
                } else if kind.is_file() {
                    checkout = true;
                }
                continue;
            }
            // Symlinks are never followed (they may leave the root); files are not folders.
            if !kind.is_dir() {
                continue;
            }
            if name.eq_ignore_ascii_case(".git") || SKIPPED_DIRS.contains(&name.as_str()) {
                continue;
            }
            let path = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if !recorded.contains_key(path.as_str()) {
                folders.push((entry.path(), path));
            }
        }
        // Below the scanned folder (not the scanned one itself): a repository is found
        // and scanned when it is expanded; a `.git` file marks a linked worktree or an
        // absorbed submodule, a checkout whose folder is its repository's, not ours.
        if !prefix.is_empty() && repository {
            found.push(prefix);
            continue;
        }
        if !prefix.is_empty() && checkout {
            continue;
        }
        pending.extend(folders);
    }
    found.sort();
    Ok(found)
}

/// Expand one occurrence on its own repository worker, at `commit` or (None) its HEAD.
pub fn expand_occurrence<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    commit: Option<&str>,
    scan: Option<bool>,
) -> CoreResult<Expansion> {
    let handle = ctx.handle();
    if handle.identity().workdir.as_deref() != Some(ctx.requested_path()) {
        return Err(CoreError::new(
            ErrorKind::Uninitialized,
            format!("{} is not a checkout root", ctx.requested_path().display()),
        ));
    }
    let head = handle.resolve_commit("HEAD");
    let commit = match (commit, &head) {
        (Some(commit), _) => commit.to_owned(),
        (None, Ok(head)) => head.clone(),
        // A repository just created (`git init`) has nothing to show yet.
        (None, Err(_)) => {
            return Err(CoreError::new(
                ErrorKind::Unborn,
                "no commit yet: this repository has no commit at HEAD",
            ))
        }
    };
    let data = ctx.commit(&commit)?;
    let commit = commit.as_str();
    let mut issues = Vec::new();
    let (links, gitmodules) = gitlinks(handle, ctx.stop(), &data.tree, &mut issues)?;
    ctx.stop().check()?;

    // Metadata parsing is independent of tree reconciliation.
    let metadata: Option<Result<Vec<_>, CoreError>> = match gitmodules {
        None => None,
        Some((EntryKind::Link, _)) => Some(Err(CoreError::new(
            ErrorKind::Corrupt,
            "symlinked .gitmodules is ignored, as Git does",
        ))),
        Some((_, oid)) => Some(
            handle
                .blob(&oid, MAX_GITMODULES_BYTES)
                .and_then(|bytes| parse_gitmodules(&bytes)),
        ),
    };
    let mut names_by_path: HashMap<String, Vec<String>> = HashMap::new();
    let metadata_note = match &metadata {
        None => Some("no .gitmodules entry for this gitlink".to_owned()),
        Some(Err(error)) => {
            issues.push(error.clone());
            Some(format!("metadata unavailable: {}", error.message))
        }
        Some(Ok(entries)) => {
            for entry in entries {
                match &entry.path {
                    Ok(path) => names_by_path
                        .entry(path.clone())
                        .or_default()
                        .push(entry.name.clone()),
                    Err(error) => issues.push(error.clone()),
                }
            }
            None
        }
    };
    let recorded: HashMap<&str, ()> = links.iter().map(|(p, _)| (p.as_str(), ())).collect();
    let mut orphaned: Vec<_> = names_by_path
        .iter()
        .filter(|(path, _)| !recorded.contains_key(path.as_str()))
        .collect();
    orphaned.sort();
    for (path, names) in orphaned {
        issues.push(CoreError::new(
            ErrorKind::Corrupt,
            format!(
                ".gitmodules path {path} (submodule {}) has no gitlink in commit {commit}",
                names.join(", ")
            ),
        ));
    }

    let workdir = handle.identity().workdir.clone();
    // The root scans when it is read as it is now (a past revision shows only what it
    // recorded), and everything below follows it, a moved submodule included.
    let live = head.as_deref().ok() == Some(data.oid.as_str());
    let scanned = scan.unwrap_or(live) && workdir.is_some();
    // A moved submodule's folder is its HEAD's: what HEAD records is a submodule too.
    let head_links = match (&head, scanned && !live) {
        (Ok(head), true) => {
            let tree = ctx.commit(head)?.tree.clone();
            gitlinks(handle, ctx.stop(), &tree, &mut Vec::new())?.0
        }
        _ => Vec::new(),
    };
    let mut skip = recorded.clone();
    skip.extend(head_links.iter().map(|(p, _)| (p.as_str(), ())));
    let found = match (&workdir, scanned) {
        (Some(dir), true) => unrecorded(dir, &skip, ctx.stop(), &mut issues)?,
        _ => Vec::new(),
    };
    let mut children: Vec<ChildRecord> = links
        .into_iter()
        .map(|(path, pointer)| {
            let mut child_issues = Vec::new();
            let name = match (&metadata_note, names_by_path.get(&path)) {
                (Some(note), _) => {
                    child_issues.push(CoreError::new(ErrorKind::Corrupt, note.clone()));
                    None
                }
                (None, None) => {
                    child_issues.push(CoreError::new(
                        ErrorKind::Corrupt,
                        "no .gitmodules entry for this gitlink",
                    ));
                    None
                }
                (None, Some(names)) => {
                    if names.len() > 1 {
                        child_issues.push(CoreError::new(
                            ErrorKind::Corrupt,
                            format!(
                                "duplicate .gitmodules entries for {path}: {}",
                                names.join(", ")
                            ),
                        ));
                    }
                    names.first().cloned()
                }
            };
            ChildRecord {
                checkout: child_checkout(workdir.as_deref(), &path),
                path,
                pointer: Some(pointer),
                name,
                issues: child_issues,
            }
        })
        .collect();
    children.extend(found.into_iter().map(|path| ChildRecord {
        checkout: child_checkout(workdir.as_deref(), &path),
        path,
        pointer: None,
        name: None,
        issues: Vec::new(),
    }));
    Ok(Expansion {
        common_dir: handle.identity().common_dir.clone(),
        commit: data,
        children,
        issues,
        scanned,
    })
}

fn as_uninitialized(error: CoreError) -> CoreError {
    match error.kind {
        ErrorKind::InvalidRoot | ErrorKind::Uninitialized => CoreError::new(
            ErrorKind::Uninitialized,
            format!("checkout missing or not initialized: {}", error.message),
        ),
        _ => error,
    }
}

/// Resolve `revision` once in the root checkout and discover every recorded occurrence.
pub fn discover<A: ReadAdapter>(
    engine: &Engine<A>,
    root: &Path,
    revision: &str,
    stop: &Stop,
) -> CoreResult<Discovery> {
    let rev = revision.to_owned();
    let root_commit = engine
        .submit(root, stop.clone(), move |ctx| {
            ctx.handle().resolve_commit(&rev)
        })?
        .wait()?;
    let root_checkout = engine.adapter().canonical(root)?;
    let occurrences = walk(root_checkout, root_commit.clone(), |requests| {
        let pending: Vec<_> = requests
            .iter()
            .map(|request| {
                let (commit, scan) = (request.commit.clone(), request.scan);
                engine.submit(&request.checkout, stop.clone(), move |ctx| {
                    expand_occurrence(ctx, commit.as_deref(), scan)
                })
            })
            .collect();
        pending
            .into_iter()
            .zip(requests)
            .map(|(pending, request)| {
                let result = pending.and_then(|p| p.wait());
                if request.is_root {
                    result
                } else {
                    result.map_err(as_uninitialized)
                }
            })
            .collect()
    })?;
    Ok(Discovery {
        root_commit,
        occurrences,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commit(oid: &str) -> Arc<CommitData> {
        Arc::new(CommitData {
            oid: oid.into(),
            parents: vec![],
            time: 0,
            subject: String::new(),
            tree: String::new(),
            author: String::new(),
            author_time: 0,
        })
    }

    fn child(path: &str, pointer: &str, checkout: &str) -> ChildRecord {
        ChildRecord {
            path: path.into(),
            pointer: Some(pointer.into()),
            name: Some(path.into()),
            checkout: Ok(PathBuf::from(checkout)),
            issues: vec![],
        }
    }

    #[test]
    fn a_repeated_identity_and_commit_on_the_ancestor_chain_is_a_cycle() {
        // /x at A records "loop" -> A again through a view sharing /x's common dir.
        let occurrences = walk("/x".into(), "A".into(), |requests| {
            requests
                .iter()
                .map(|r| {
                    Ok(Expansion {
                        common_dir: "/x/.git".into(),
                        commit: commit(r.commit.as_deref().unwrap_or("HEAD")),
                        children: vec![child(
                            "loop",
                            "A",
                            &format!("{}/loop", r.checkout.display()),
                        )],
                        issues: vec![],
                        scanned: false,
                    })
                })
                .collect()
        })
        .unwrap();
        let paths: Vec<_> = occurrences
            .iter()
            .map(|o| o.relative_path.as_str())
            .collect();
        assert_eq!(paths, [".", "loop"]);
        assert!(occurrences[1]
            .issues
            .iter()
            .any(|i| i.message.contains("cycle")));
    }

    #[test]
    fn too_many_occurrences_stop_following_children() {
        let occurrences = walk("/root".into(), "R".into(), |requests| {
            requests
                .iter()
                .map(|r| {
                    let children = (0..MAX_OCCURRENCES)
                        .map(|i| child(&format!("m{i}"), "S", &format!("/root/m{i}")))
                        .collect();
                    Ok(Expansion {
                        common_dir: "/root/.git".into(),
                        commit: commit(r.commit.as_deref().unwrap_or("HEAD")),
                        children,
                        issues: vec![],
                        scanned: false,
                    })
                })
                .collect()
        })
        .unwrap();
        assert_eq!(occurrences.len(), 1);
        assert!(occurrences[0]
            .issues
            .iter()
            .any(|i| i.kind == ErrorKind::DepthLimit));
    }

    #[test]
    fn two_independent_occurrences_of_one_repository_are_not_a_cycle() {
        let occurrences = walk("/root".into(), "R".into(), |requests| {
            requests
                .iter()
                .map(|r| {
                    let children = if r.is_root {
                        vec![child("a", "S", "/root/a"), child("b", "S", "/root/b")]
                    } else {
                        vec![]
                    };
                    let common = if r.is_root {
                        "/root/.git"
                    } else {
                        "/shared/.git"
                    };
                    Ok(Expansion {
                        common_dir: common.into(),
                        commit: commit(r.commit.as_deref().unwrap_or("HEAD")),
                        children,
                        issues: vec![],
                        scanned: false,
                    })
                })
                .collect()
        })
        .unwrap();
        assert_eq!(occurrences.len(), 3);
        assert!(occurrences.iter().all(|o| o.issues.is_empty()));
    }
}
