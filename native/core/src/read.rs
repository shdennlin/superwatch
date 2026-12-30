//! The read adapter seam. Every repository read goes through these traits so the
//! engine and query logic can be tested against an in-memory adapter, and the gix
//! implementation stays the only place that touches repository files.
use crate::error::{CoreError, CoreResult, ErrorKind};
use std::{
    collections::{hash_map::DefaultHasher, HashSet},
    fs,
    hash::{Hash, Hasher},
    path::{Path, PathBuf},
};

/// Canonical identity of one opened checkout. Linked worktrees share `common_dir`
/// with their main checkout but have their own `git_dir`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RepoIdentity {
    pub common_dir: PathBuf,
    pub git_dir: PathBuf,
    pub workdir: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeadState {
    Unborn { branch: String },
    Branch { name: String, oid: String },
    Detached { oid: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutRead {
    pub head: HeadState,
    /// Full name of the configured remote-tracking ref, if the branch has one.
    pub upstream: Option<String>,
}

/// A working tree's changed paths (see `status::working_changes`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkingChangesRead {
    /// HEAD's commit at the time of the read, if any.
    pub head: Option<String>,
    pub files: Vec<crate::model::WorkingFile>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitData {
    pub oid: String,
    pub parents: Vec<String>,
    pub time: i64,
    pub subject: String,
    pub tree: String,
    /// Author name (lossy UTF-8) and author time in seconds since the epoch.
    pub author: String,
    pub author_time: i64,
}

impl CommitData {
    /// Approximate retained size, used for the shared cache budget.
    pub fn approx_bytes(&self) -> u64 {
        let parents: usize = self.parents.iter().map(String::len).sum();
        (72 + self.oid.len() + parents + self.subject.len() + self.tree.len() + self.author.len())
            as u64
    }
}

/// Full metadata and first-parent file changes of one commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitDetailsRead {
    pub parents: Vec<String>,
    pub author: crate::model::Signature,
    pub committer: crate::model::Signature,
    pub message: String,
    /// Commit the file list is compared against: the first parent, or `None` for a root.
    pub compared_to: Option<String>,
    pub files: Vec<crate::model::FileChange>,
    /// More changed files exist than `files` lists.
    pub files_truncated: bool,
}

/// One path of one commit, read from objects only.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileContentRead {
    pub entry: crate::model::ContentEntry,
    pub binary: bool,
    pub size: u64,
    pub text: Option<String>,
    pub truncated: bool,
}

/// Text sent for one file (bytes); larger files are cut and marked truncated.
pub const MAX_CONTENT_BYTES: usize = 4 << 20;
/// Objects above this size are not loaded at all.
pub const MAX_CONTENT_OBJECT_BYTES: u64 = 64 << 20;

/// Limits for one commit-details read.
pub const MAX_DETAIL_FILES: usize = 1_000;
/// Blobs above this size (either side) get no line counts.
pub const MAX_STAT_BLOB_BYTES: usize = 2 << 20;
/// Total blob bytes read for line counts in one request.
pub const MAX_STAT_TOTAL_BYTES: usize = 32 << 20;
/// Stays below the 65,536-character string limit of the TypeScript decoder.
pub const MAX_MESSAGE_BYTES: usize = 60 << 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    Tree,
    Blob,
    BlobExecutable,
    Link,
    Commit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
    /// Raw name bytes from the tree object; never re-encoded lossily.
    pub name: Vec<u8>,
    pub kind: EntryKind,
    pub oid: String,
}

/// One `[submodule "<name>"]` section parsed from historical `.gitmodules` bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleEntry {
    pub name: String,
    /// The validated relative path, or why it is unusable.
    pub path: CoreResult<String>,
}

fn unsupported(operation: &str) -> CoreError {
    CoreError::new(
        ErrorKind::Unsupported,
        format!("{operation} not supported by this adapter"),
    )
}

/// A ref and the commit it peels to, or why it does not peel to a commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefRecord {
    pub name: String,
    pub target: CoreResult<String>,
}

/// Registration metadata for one checkout of a repository (main or linked).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeMeta {
    /// Name under `<common>/worktrees/`; `None` for the main checkout.
    pub registration: Option<String>,
    /// Checkout directory; for a bare main entry, the repository directory.
    pub path: CoreResult<PathBuf>,
    /// Private Git directory of this checkout.
    pub git_dir: PathBuf,
    pub bare: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    /// HEAD read from the private Git dir; works even if the directory is gone.
    pub checkout: CoreResult<CheckoutRead>,
}

/// Opaque change detector for mutable repository metadata.
pub type Fingerprint = u64;

pub trait ReadAdapter: Send + Sync + 'static {
    type Handle: RepoHandle;

    /// Canonical form of a selected checkout path; used for worker affinity.
    fn canonical(&self, path: &Path) -> CoreResult<PathBuf>;

    /// Open exactly this checkout. Never discovers an enclosing repository.
    fn open_exact(&self, path: &Path, object_cache_bytes: usize) -> CoreResult<Self::Handle>;
}

/// A handle lives on one worker thread; it does not need to be `Send`.
pub trait RepoHandle {
    fn identity(&self) -> &RepoIdentity;

    /// Current fingerprint of mutable metadata. When it differs from the value seen
    /// at open time, the engine reopens instead of serving stale config/refs.
    fn fingerprint(&self) -> Fingerprint;

    /// Fingerprint captured when this handle was opened.
    fn opened_fingerprint(&self) -> Fingerprint;

    /// Object hash of this repository: `sha1` or `sha256`.
    fn object_format(&self) -> &'static str {
        "sha1"
    }

    fn checkout(&self) -> CoreResult<CheckoutRead>;

    fn commit(&self, oid: &str) -> CoreResult<CommitData>;

    /// Resolve a revision string to a commit ID; blobs/trees are rejected.
    fn resolve_commit(&self, _revision: &str) -> CoreResult<String> {
        Err(unsupported("resolve_commit"))
    }

    /// Entries of one tree object, read from the object database only.
    fn tree_entries(&self, _tree: &str) -> CoreResult<Vec<TreeEntry>> {
        Err(unsupported("tree_entries"))
    }

    /// Resolve a ref name (full or DWIM short form) to (full name, commit ID).
    /// A missing ref is `MissingRef`; a ref not peeling to a commit is `InvalidRevision`.
    fn resolve_ref(&self, _name: &str) -> CoreResult<(String, String)> {
        Err(unsupported("resolve_ref"))
    }

    /// The configured URL of remote `name`, if any (`remote.<name>.url`).
    fn remote_url(&self, _name: &str) -> CoreResult<Option<String>> {
        Ok(None)
    }
    /// The working tree's changed paths, read like `status` (no writes, no helpers).
    fn working_changes(&self, _stop: &crate::stop::Stop) -> CoreResult<WorkingChangesRead> {
        Err(unsupported("working_changes"))
    }
    /// Staged/unstaged/untracked/conflict flags; never persists index updates and
    /// never runs external helpers.
    fn status(&self, _stop: &crate::stop::Stop) -> CoreResult<crate::model::Status> {
        Err(unsupported("status"))
    }

    /// `status`, with the ignored paths found on the way (a folder ignored whole is one).
    fn status_and_ignored(
        &self,
        _stop: &crate::stop::Stop,
    ) -> CoreResult<(crate::model::Status, Vec<String>)> {
        Err(unsupported("status_and_ignored"))
    }

    /// The messages of a ref's log, oldest first; `None` when there is no such ref.
    fn reflog(&self, _name: &str) -> CoreResult<Option<Vec<String>>> {
        Err(unsupported("reflog"))
    }

    /// Whether every commit of `head` missing from `base` landed there as the same patch.
    fn patches_landed(
        &self,
        _head: &str,
        _base: &str,
        _stop: &crate::stop::Stop,
    ) -> CoreResult<bool> {
        Err(unsupported("patches_landed"))
    }

    /// All local branches, remote-tracking refs and tags with peeled commit targets.
    fn references(&self) -> CoreResult<Vec<RefRecord>> {
        Err(unsupported("references"))
    }

    /// Commits listed in the shallow file; their parents are not available locally.
    fn shallow_boundary(&self) -> CoreResult<HashSet<String>> {
        Err(unsupported("shallow_boundary"))
    }

    /// The main checkout plus every registered linked worktree of this repository.
    fn worktrees(&self) -> CoreResult<Vec<WorktreeMeta>> {
        Err(unsupported("worktrees"))
    }

    /// Blob bytes, refusing objects larger than `max_bytes`.
    fn blob(&self, _oid: &str, _max_bytes: usize) -> CoreResult<Vec<u8>> {
        Err(unsupported("blob"))
    }

    /// Author, committer, full message and the file changes against the first parent,
    /// read from objects only (no filters, attributes, textconv or external helpers).
    /// With `base`, the changes are against that commit instead (comparing two).
    fn commit_details(
        &self,
        _oid: &str,
        _base: Option<&str>,
        _stop: &crate::stop::Stop,
    ) -> CoreResult<CommitDetailsRead> {
        Err(unsupported("commit_details"))
    }

    /// The content at `path` in commit `oid`, without filters, attributes or helpers.
    fn file_content(
        &self,
        _oid: &str,
        _path: &str,
        _stop: &crate::stop::Stop,
    ) -> CoreResult<FileContentRead> {
        Err(unsupported("file_content"))
    }
}

/// Whether `name` is a tree path component Git itself would accept on checkout:
/// rejects `.git` in any case/HFS/NTFS disguise, `.`/`..`, `/`, `\\` and NUL.
/// Windows device-name checks follow the host, like Git's `core.protectNTFS` defaults.
pub fn valid_component(name: &[u8]) -> bool {
    use gix::bstr::ByteSlice;
    // gix only treats backslash as a separator with Windows protection enabled;
    // reject it (and NUL) on every host so no platform can reinterpret the name.
    if name.contains(&b'\\') || name.contains(&0) {
        return false;
    }
    let options = gix::validate::path::component::Options {
        protect_windows: cfg!(windows),
        protect_hfs: true,
        protect_ntfs: true,
    };
    gix::validate::path::component(name.as_bstr(), None, options).is_ok()
}

/// Parse `.gitmodules` bytes as Git config data (no includes, nothing evaluated).
/// Returns the sections in file order; a whole-file parse failure is an error.
pub fn parse_gitmodules(bytes: &[u8]) -> CoreResult<Vec<ModuleEntry>> {
    let file = gix::submodule::File::from_bytes(bytes, None, &gix::config::File::default())
        .map_err(|e| io(ErrorKind::Corrupt, "malformed .gitmodules", e))?;
    let entries = file
        .names()
        .map(|name| {
            let path = match file.path(name) {
                Ok(path) => match String::from_utf8(path.to_vec()) {
                    Ok(path) => {
                        let trimmed = path.trim_end_matches('/').to_owned();
                        crate::model::validate_relative_path(&trimmed, "path")
                            .map(|_| trimmed)
                            .map_err(|_| {
                                CoreError::new(
                                    ErrorKind::PathEscape,
                                    format!(
                                        "submodule {name} path {path:?} escapes the repository"
                                    ),
                                )
                            })
                    }
                    Err(_) => Err(CoreError::new(
                        ErrorKind::Encoding,
                        format!("submodule {name} path is not UTF-8"),
                    )),
                },
                Err(e) => {
                    let text = e.to_string();
                    let kind = if text.contains("outside") || text.contains("relative") {
                        ErrorKind::PathEscape
                    } else {
                        ErrorKind::Corrupt
                    };
                    Err(io(kind, &format!("submodule {name} path"), text))
                }
            };
            ModuleEntry {
                name: name.to_string(),
                path,
            }
        })
        .collect();
    Ok(entries)
}

// ---- gix implementation ------------------------------------------------------

pub struct GixAdapter;

pub struct GixHandle {
    repo: gix::Repository,
    identity: RepoIdentity,
    opened: Fingerprint,
}

fn io(kind: ErrorKind, context: &str, error: impl std::fmt::Display) -> CoreError {
    CoreError::new(kind, format!("{context}: {error}"))
}

fn canonicalize(path: &Path) -> CoreResult<PathBuf> {
    fs::canonicalize(path).map_err(|e| io(ErrorKind::InvalidRoot, &path.display().to_string(), e))
}

/// Production open policy: keep repository/user/system config, attributes and
/// includes (they change status semantics) but never spawn the Git binary to
/// locate an installation config.
pub(crate) fn open_options() -> gix::open::Options {
    let mut permissions = gix::open::Permissions::default();
    permissions.config.git_binary = false;
    permissions.attributes.git_binary = false;
    gix::open::Options::default().permissions(permissions)
}

fn metadata_fingerprint(identity: &RepoIdentity) -> Fingerprint {
    let mut hasher = DefaultHasher::new();
    let files = [
        identity.git_dir.join("HEAD"),
        identity.git_dir.join("index"),
        identity.git_dir.join("config.worktree"),
        identity.common_dir.join("config"),
        identity.common_dir.join("packed-refs"),
        identity.common_dir.join("shallow"),
    ];
    for file in files {
        match fs::metadata(&file) {
            Ok(meta) => {
                meta.len().hash(&mut hasher);
                if let Ok(modified) = meta.modified() {
                    modified.hash(&mut hasher);
                }
            }
            Err(_) => u64::MAX.hash(&mut hasher),
        }
    }
    hasher.finish()
}

impl ReadAdapter for GixAdapter {
    type Handle = GixHandle;

    fn canonical(&self, path: &Path) -> CoreResult<PathBuf> {
        canonicalize(path)
    }

    fn open_exact(&self, path: &Path, object_cache_bytes: usize) -> CoreResult<GixHandle> {
        let requested = canonicalize(path)?;
        let mut repo = gix::open_opts(&requested, open_options()).map_err(|e| {
            io(
                ErrorKind::Uninitialized,
                &requested.display().to_string(),
                e,
            )
        })?;
        let git_dir = canonicalize(repo.git_dir())?;
        let workdir = repo.workdir().map(canonicalize).transpose()?;
        // Exact identity: the selected path must be the checkout root or the git dir.
        if workdir.as_deref() != Some(requested.as_path()) && git_dir != requested {
            return Err(CoreError::new(
                ErrorKind::InvalidRoot,
                format!("{} is not a repository root", requested.display()),
            ));
        }
        repo.object_cache_size(object_cache_bytes);
        let identity = RepoIdentity {
            common_dir: canonicalize(repo.common_dir())?,
            git_dir,
            workdir,
        };
        let opened = metadata_fingerprint(&identity);
        Ok(GixHandle {
            repo,
            identity,
            opened,
        })
    }
}

pub(crate) fn parse_oid(oid: &str) -> CoreResult<gix::ObjectId> {
    gix::ObjectId::from_hex(oid.as_bytes())
        .map_err(|e| io(ErrorKind::InvalidRevision, &format!("object ID {oid}"), e))
}

/// Longest display text sent for names and emails, in characters. Each character is at
/// most two UTF-16 units, so this stays below the 4,096-unit TypeScript limit.
pub const MAX_NAME_CHARS: usize = 1_000;
/// Longest subject or path, in characters; below the 65,536-unit string limit.
pub const MAX_LINE_CHARS: usize = 16_000;

/// Lossy UTF-8 text cut to at most `max` characters, marked with `…` when cut.
pub fn clip(bytes: &[u8], max: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    match text.char_indices().nth(max) {
        None => text.into_owned(),
        Some((end, _)) => format!("{}…", &text[..end]),
    }
}

fn subject(message: &[u8]) -> String {
    let line = message.split(|&b| b == b'\n').next().unwrap_or_default();
    let line = line.strip_suffix(b"\r").unwrap_or(line);
    clip(line, MAX_LINE_CHARS)
}

/// HEAD, branch and configured upstream of one opened repository.
fn checkout_of(repo: &gix::Repository) -> CoreResult<CheckoutRead> {
    let head = repo
        .head()
        .map_err(|e| io(ErrorKind::Corrupt, "read HEAD", e))?;
    let name = head.referent_name().map(|n| n.as_bstr().to_string());
    if head.is_unborn() {
        return Ok(CheckoutRead {
            head: HeadState::Unborn {
                branch: name.unwrap_or_default(),
            },
            upstream: None,
        });
    }
    let oid = head
        .id()
        .ok_or_else(|| CoreError::new(ErrorKind::Corrupt, "HEAD has no object ID"))?
        .to_string();
    let Some(name) = name.filter(|_| !head.is_detached()) else {
        return Ok(CheckoutRead {
            head: HeadState::Detached { oid },
            upstream: None,
        });
    };
    let upstream = match repo.find_reference(name.as_str()) {
        Ok(reference) => reference
            .remote_tracking_ref_name(gix::remote::Direction::Fetch)
            .and_then(Result::ok)
            .map(|n| n.as_bstr().to_string()),
        Err(_) => None,
    };
    Ok(CheckoutRead {
        head: HeadState::Branch { name, oid },
        upstream,
    })
}

fn bstring(value: &[u8], what: &str) -> CoreResult<String> {
    String::from_utf8(value.to_vec())
        .map_err(|_| CoreError::new(ErrorKind::Encoding, format!("{what} is not UTF-8")))
}

impl RepoHandle for GixHandle {
    fn identity(&self) -> &RepoIdentity {
        &self.identity
    }

    fn fingerprint(&self) -> Fingerprint {
        metadata_fingerprint(&self.identity)
    }

    fn opened_fingerprint(&self) -> Fingerprint {
        self.opened
    }

    fn object_format(&self) -> &'static str {
        match self.repo.object_hash() {
            gix::hash::Kind::Sha256 => "sha256",
            _ => "sha1",
        }
    }

    fn checkout(&self) -> CoreResult<CheckoutRead> {
        checkout_of(&self.repo)
    }

    fn commit(&self, oid: &str) -> CoreResult<CommitData> {
        let id = parse_oid(oid)?;
        let object = self
            .repo
            .try_find_object(id)
            .map_err(|e| io(ErrorKind::Corrupt, &format!("read {oid}"), e))?
            .ok_or_else(|| CoreError::new(ErrorKind::MissingObject, format!("missing {oid}")))?;
        let commit = object.try_into_commit().map_err(|_| {
            CoreError::new(ErrorKind::InvalidRevision, format!("{oid} is not a commit"))
        })?;
        let time = commit
            .time()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("commit time {oid}"), e))?
            .seconds;
        let message = commit
            .message_raw()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("commit message {oid}"), e))?;
        let tree = commit
            .tree_id()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("commit tree {oid}"), e))?;
        let author = commit
            .author()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("commit author {oid}"), e))?
            .trim();
        Ok(CommitData {
            oid: oid.to_owned(),
            parents: commit.parent_ids().map(|p| p.to_string()).collect(),
            time,
            subject: subject(message),
            tree: tree.to_string(),
            author: clip(author.name, MAX_NAME_CHARS),
            author_time: author.seconds(),
        })
    }

    fn resolve_commit(&self, revision: &str) -> CoreResult<String> {
        let id = self
            .repo
            .rev_parse_single(revision)
            .map_err(|e| io(ErrorKind::InvalidRevision, revision, e))?;
        let object = id
            .object()
            .map_err(|e| io(ErrorKind::MissingObject, revision, e))?;
        let commit = object
            .peel_to_commit()
            .map_err(|e| io(ErrorKind::InvalidRevision, revision, e))?;
        Ok(commit.id.to_string())
    }

    fn tree_entries(&self, tree: &str) -> CoreResult<Vec<TreeEntry>> {
        let id = parse_oid(tree)?;
        let object = self
            .repo
            .try_find_object(id)
            .map_err(|e| io(ErrorKind::Corrupt, &format!("read tree {tree}"), e))?
            .ok_or_else(|| {
                CoreError::new(ErrorKind::MissingObject, format!("missing tree {tree}"))
            })?;
        let tree_object = object
            .try_into_tree()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("{tree} is not a tree"), e))?;
        let mut entries = Vec::new();
        for entry in tree_object.iter() {
            let entry =
                entry.map_err(|e| io(ErrorKind::Corrupt, &format!("decode tree {tree}"), e))?;
            let kind = match entry.mode().kind() {
                gix::object::tree::EntryKind::Tree => EntryKind::Tree,
                gix::object::tree::EntryKind::Blob => EntryKind::Blob,
                gix::object::tree::EntryKind::BlobExecutable => EntryKind::BlobExecutable,
                gix::object::tree::EntryKind::Link => EntryKind::Link,
                gix::object::tree::EntryKind::Commit => EntryKind::Commit,
            };
            entries.push(TreeEntry {
                name: entry.filename().to_vec(),
                kind,
                oid: entry.oid().to_string(),
            });
        }
        Ok(entries)
    }

    fn resolve_ref(&self, name: &str) -> CoreResult<(String, String)> {
        let mut reference = self
            .repo
            .try_find_reference(name)
            .map_err(|e| io(ErrorKind::Corrupt, &format!("ref {name}"), e))?
            .ok_or_else(|| {
                CoreError::new(ErrorKind::MissingRef, format!("{name} does not exist"))
            })?;
        let full = reference.name().as_bstr().to_string();
        let commit = reference.peel_to_commit().map_err(|e| {
            io(
                ErrorKind::InvalidRevision,
                &format!("{full} is not a commit"),
                e,
            )
        })?;
        Ok((full, commit.id.to_string()))
    }

    fn status(&self, stop: &crate::stop::Stop) -> CoreResult<crate::model::Status> {
        crate::status::status(&self.repo, stop)
    }

    fn status_and_ignored(
        &self,
        stop: &crate::stop::Stop,
    ) -> CoreResult<(crate::model::Status, Vec<String>)> {
        crate::status::status_and_ignored(&self.repo, stop)
    }

    fn reflog(&self, name: &str) -> CoreResult<Option<Vec<String>>> {
        let found = self
            .repo
            .try_find_reference(name)
            .map_err(|e| io(ErrorKind::Corrupt, &format!("find {name}"), e))?;
        let Some(reference) = found else {
            return Ok(None);
        };
        let mut platform = reference.log_iter();
        let log = platform
            .all()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("log of {name}"), e))?;
        let mut messages = Vec::new();
        for line in log.into_iter().flatten() {
            let line = line.map_err(|e| io(ErrorKind::Corrupt, &format!("log of {name}"), e))?;
            messages.push(line.message.to_string());
        }
        Ok(Some(messages))
    }

    fn patches_landed(&self, head: &str, base: &str, stop: &crate::stop::Stop) -> CoreResult<bool> {
        crate::patches::landed(&self.repo, head, base, stop)
    }

    fn working_changes(&self, stop: &crate::stop::Stop) -> CoreResult<WorkingChangesRead> {
        crate::status::working_changes(&self.repo, stop)
    }

    fn remote_url(&self, name: &str) -> CoreResult<Option<String>> {
        if !valid_component(name.as_bytes()) {
            return Ok(None);
        }
        let config = self.repo.config_snapshot();
        Ok(config
            .string(format!("remote.{name}.url").as_str())
            .map(|value| value.to_string()))
    }

    fn references(&self) -> CoreResult<Vec<RefRecord>> {
        let platform = self
            .repo
            .references()
            .map_err(|e| io(ErrorKind::Corrupt, "list refs", e))?;
        let iter = platform
            .all()
            .map_err(|e| io(ErrorKind::Corrupt, "list refs", e))?;
        let mut records = Vec::new();
        for reference in iter {
            let mut reference = reference.map_err(|e| io(ErrorKind::Corrupt, "read ref", e))?;
            let name = reference.name().as_bstr().to_string();
            if !(name.starts_with("refs/heads/")
                || name.starts_with("refs/remotes/")
                || name.starts_with("refs/tags/"))
            {
                continue;
            }
            let target = reference
                .peel_to_commit()
                .map(|commit| commit.id.to_string())
                .map_err(|e| {
                    io(
                        ErrorKind::InvalidRevision,
                        &format!("{name} does not peel to a commit"),
                        e,
                    )
                });
            records.push(RefRecord { name, target });
        }
        records.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(records)
    }

    fn shallow_boundary(&self) -> CoreResult<HashSet<String>> {
        let commits = self
            .repo
            .shallow_commits()
            .map_err(|e| io(ErrorKind::Corrupt, "read shallow file", e))?;
        Ok(commits
            .map(|ids| ids.iter().map(|id| id.to_string()).collect())
            .unwrap_or_default())
    }

    fn worktrees(&self) -> CoreResult<Vec<WorktreeMeta>> {
        let main_repo;
        let main = if self.repo.worktree().is_some_and(|w| !w.is_main()) {
            main_repo = self
                .repo
                .main_repo()
                .map_err(|e| io(ErrorKind::Corrupt, "open main checkout", e))?;
            &main_repo
        } else {
            &self.repo
        };
        let bare = main.is_bare();
        let main_path = match main.workdir() {
            Some(dir) => canonicalize(dir),
            None => canonicalize(main.git_dir()),
        };
        let mut records = vec![WorktreeMeta {
            registration: None,
            path: main_path,
            git_dir: canonicalize(main.git_dir())?,
            bare,
            locked: false,
            lock_reason: None,
            prunable: false,
            checkout: checkout_of(main),
        }];
        let proxies = main
            .worktrees()
            .map_err(|e| io(ErrorKind::Corrupt, "list worktrees", e))?;
        for proxy in proxies {
            let registration = proxy
                .id()
                .map_err(|e| io(ErrorKind::Corrupt, "worktree id", e))
                .and_then(|id| bstring(id, "worktree id"))?;
            let path = proxy
                .base()
                .map_err(|e| {
                    io(
                        ErrorKind::Corrupt,
                        &format!("worktree {registration} location"),
                        e,
                    )
                })
                .and_then(|base| {
                    if base.is_dir() {
                        canonicalize(&base)
                    } else {
                        Err(CoreError::new(
                            ErrorKind::Uninitialized,
                            format!(
                                "worktree {registration} directory {} is missing",
                                base.display()
                            ),
                        ))
                    }
                });
            let git_dir = canonicalize(proxy.git_dir())?;
            let locked = proxy.is_locked();
            let lock_reason = proxy
                .lock_reason()
                .map(|r| String::from_utf8_lossy(&r).trim_end().to_owned());
            let prunable = proxy.is_prunable();
            let checkout = proxy
                .into_repo_with_possibly_inaccessible_worktree()
                .map_err(|e| io(ErrorKind::Corrupt, &format!("worktree {registration}"), e))
                .and_then(|repo| checkout_of(&repo));
            records.push(WorktreeMeta {
                registration: Some(registration),
                path,
                git_dir,
                bare: false,
                locked,
                lock_reason,
                prunable,
                checkout,
            });
        }
        Ok(records)
    }

    fn blob(&self, oid: &str, max_bytes: usize) -> CoreResult<Vec<u8>> {
        let id = parse_oid(oid)?;
        let header = self
            .repo
            .find_header(id)
            .map_err(|e| io(ErrorKind::MissingObject, &format!("blob {oid}"), e))?;
        if header.size() > max_bytes as u64 {
            return Err(CoreError::new(
                ErrorKind::Unsupported,
                format!("blob {oid} exceeds {max_bytes} bytes"),
            ));
        }
        let object = self
            .repo
            .find_object(id)
            .map_err(|e| io(ErrorKind::MissingObject, &format!("blob {oid}"), e))?;
        let blob = object
            .try_into_blob()
            .map_err(|e| io(ErrorKind::Corrupt, &format!("{oid} is not a blob"), e))?;
        Ok(blob.data.clone())
    }

    fn commit_details(
        &self,
        oid: &str,
        base: Option<&str>,
        stop: &crate::stop::Stop,
    ) -> CoreResult<CommitDetailsRead> {
        crate::details::read_details(&self.repo, oid, base, stop)
    }

    fn file_content(
        &self,
        oid: &str,
        path: &str,
        stop: &crate::stop::Stop,
    ) -> CoreResult<FileContentRead> {
        crate::details::read_file(&self.repo, oid, path, stop)
    }
}

#[cfg(test)]
mod component_tests {
    use super::valid_component;

    #[test]
    fn separators_nul_and_dot_git_disguises_are_rejected() {
        for bad in [
            &b"a\\b"[..],
            b"a\0b",
            b"..",
            b".",
            b"",
            b".git",
            b".GIT",
            b"a/b",
            b"git~1",
        ] {
            assert!(
                !valid_component(bad),
                "{:?} must be rejected",
                String::from_utf8_lossy(bad)
            );
        }
        for good in [&b"services"[..], "我的 api".as_bytes(), b"a.git", b"con"] {
            assert!(
                valid_component(good),
                "{:?} must be accepted",
                String::from_utf8_lossy(good)
            );
        }
    }
}
