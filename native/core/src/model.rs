//! Platform-independent version-one JSON contracts and pure input validation.
//!
//! Deserialize establishes the wire shape. Call `validate` on constructed/deserialized
//! values, or use the `parse_*` boundaries to check shape and semantics together.
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fmt,
};

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const MAX_CACHE_BUDGET_BYTES: u64 = 1_073_741_824;
pub const MAX_REPOSITORIES: u64 = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContractError {
    pub field: String,
    pub reason: String,
}
impl ContractError {
    fn new(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            field: field.into(),
            reason: reason.into(),
        }
    }
}
impl fmt::Display for ContractError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.field, self.reason)
    }
}
impl std::error::Error for ContractError {}

pub trait Validate {
    fn validate(&self) -> Result<(), ContractError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueCode {
    Uninitialized,
    MissingObject,
    MissingRef,
    Shallow,
    Unborn,
    Detached,
    Deadline,
    Cancelled,
    DepthLimit,
    Encoding,
    InvalidPath,
    InvalidRoot,
    InvalidRevision,
    InvalidRequest,
    PathEscape,
    Unsupported,
    Corrupt,
    Io,
    ChangedDuringRefresh,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase", deny_unknown_fields)]
pub enum Field<T> {
    Exact { value: T },
    Incomplete { reason: IssueCode, message: String },
    Unavailable { reason: IssueCode, message: String },
}
impl<T> Field<T> {
    pub fn exact(&self) -> Option<&T> {
        match self {
            Self::Exact { value } => Some(value),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Counts {
    pub r#ref: String,
    pub oid: String,
    pub ahead: u64,
    pub behind: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
/// Working-tree status as counts, like the lines of `git status --porcelain
/// --no-renames`: staged changes, unstaged modifications, untracked entries (an
/// untracked directory counts once) and conflicted paths.
pub struct Status {
    pub staged: u64,
    pub modified: u64,
    pub untracked: u64,
    pub conflicts: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Commit {
    pub oid: String,
    pub parents: Vec<String>,
    pub time: i64,
    pub subject: String,
    pub refs: Vec<String>,
    pub author: String,
    pub author_time: i64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Signature {
    pub name: String,
    pub email: String,
    /// Seconds since the epoch.
    pub time: i64,
    /// Offset from UTC in seconds, as recorded.
    pub offset: i64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum EntryType {
    File,
    Link,
    Submodule,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileChange {
    /// Slash-separated path in the commit's tree (lossy UTF-8, display only).
    pub path: String,
    pub change: ChangeKind,
    pub entry: EntryType,
    /// Line counts; `null` when binary, too large, a submodule or over the budget.
    #[serde(deserialize_with = "required_nullable")]
    pub additions: Option<u64>,
    #[serde(deserialize_with = "required_nullable")]
    pub deletions: Option<u64>,
    pub binary: bool,
}
/// Kind of tree entry a file-content read found at a path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ContentEntry {
    File,
    Link,
    Submodule,
    /// The path does not exist in that commit (an added or deleted side).
    Missing,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileContent {
    pub version: u64,
    pub generation: u64,
    pub repo_id: String,
    pub checkout_id: String,
    pub oid: String,
    pub path: String,
    pub entry: ContentEntry,
    pub binary: bool,
    /// Size of the stored object in bytes (0 when missing).
    pub size: u64,
    /// UTF-8 text (lossy); `null` when binary, missing or too large to read.
    #[serde(deserialize_with = "required_nullable")]
    pub text: Option<String>,
    /// `text` holds only the beginning of the file.
    pub truncated: bool,
}
/// The changed paths of one checkout's working tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkingChanges {
    pub version: u64,
    pub generation: u64,
    pub repo_id: String,
    pub checkout_id: String,
    /// HEAD's commit when the changes were read (`null` before the first commit).
    #[serde(deserialize_with = "required_nullable")]
    pub head: Option<String>,
    /// The checkout's directory relative to the root (`.` for the root itself), or
    /// `null` when it lies outside the root (a worktree elsewhere).
    #[serde(deserialize_with = "required_nullable")]
    pub workdir: Option<String>,
    pub files: Vec<WorkingFile>,
    /// More paths changed than are listed.
    pub truncated: bool,
}
/// Longest file text sent to the host, in UTF-16 units (the TypeScript decoder limit).
pub const MAX_CONTENT_UNITS: usize = 4_200_000;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitDetails {
    pub version: u64,
    pub generation: u64,
    pub repo_id: String,
    pub checkout_id: String,
    pub oid: String,
    pub parents: Vec<String>,
    pub author: Signature,
    pub committer: Signature,
    pub message: String,
    #[serde(deserialize_with = "required_nullable")]
    pub compared_to: Option<String>,
    pub files: Vec<FileChange>,
    pub files_truncated: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pointer {
    pub oid: String,
    pub subject: String,
    pub date: String,
    pub ancestor: Field<bool>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckoutKind {
    Main,
    Worktree,
    /// A submodule initialized inside a linked worktree of its parent: a clone with its
    /// own objects and branches, not a worktree of this repository.
    Clone,
}
/// Portable reference to a checkout inside a repository occurrence. Runtime checkout
/// IDs are machine-specific; exported pages store only this selector, and a linked
/// worktree selector must be mapped to a destination registration on import.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum CheckoutSelector {
    Main,
    Worktree {
        registration: String,
    },
    /// Named after the checkout of the parent repository that holds it.
    Clone {
        label: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Unpushed {
    pub warning: bool,
    pub count: u64,
    pub recent: Vec<Commit>,
    pub more: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Removal {
    /// A remote-tracking ref contains HEAD.
    pub head_on_remote: bool,
    /// A worktree with no commit of its own: a new branch, or a detached HEAD.
    pub fresh: bool,
    /// Of a clone only: what goes with its own Git directory.
    pub stashes: u64,
    pub unpushed_branches: u64,
    /// Ignored paths no build would recreate (the first few; the count is complete).
    pub ignored: Vec<String>,
    pub ignored_count: u64,
    /// Every commit the base lacks is in it as another commit with the same patch.
    pub patch_merged: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LooseBranch {
    pub name: String,
    /// Its newest commit; empty when the branch does not point at one.
    pub tip: String,
    /// Its commits are in the integration base (themselves, or as the same patches).
    pub merged: bool,
}

/// A working-tree change kind, as `git status` shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkingChange {
    Added,
    Modified,
    Deleted,
    Untracked,
    Conflicted,
}
/// What a working-tree path is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkingEntry {
    File,
    Submodule,
}
/// One changed path of a working tree: staged (HEAD to index) and/or unstaged (index
/// to working tree). An untracked directory ends with `/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkingFile {
    pub path: String,
    pub change: WorkingChange,
    /// A submodule (gitlink) is its checkout's commit, not a file on disk to diff.
    pub entry: WorkingEntry,
    pub staged: bool,
    pub unstaged: bool,
}
/// How far the checkout is from the recorded pointer: commits only HEAD reaches
/// (`ahead`) and only the pointer reaches (`behind`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PointerCounts {
    pub ahead: u64,
    pub behind: u64,
}
/// A pull request merged into the base, recognised from a first-parent commit subject
/// (`Merge pull request #82 from …` or a squash subject ending in `(#82)`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PullRequestMerge {
    pub number: u64,
    pub subject: String,
    pub oid: String,
    pub time: i64,
}
/// The newest merged pull requests on the base's first-parent line, from local objects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PullRequests {
    pub recent: Vec<PullRequestMerge>,
    /// First-parent commits examined.
    pub scanned: u64,
}
/// A hosted repository named by a remote URL (`host`/`owner`/`name`); credentials and
/// anything else in the URL are dropped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WebRemote {
    pub host: String,
    pub owner: String,
    pub name: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Checkout {
    /// What removing this checkout would lose; absent for the main one and when unreadable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removal: Option<Removal>,
    pub id: String,
    pub repo_id: String,
    pub label: String,
    /// Checkout directory, for display only. The browser never sends it back: requests
    /// carry checkout IDs. `None` when the directory is not known.
    #[serde(deserialize_with = "required_nullable")]
    pub path: Option<String>,
    pub kind: CheckoutKind,
    pub branch: Field<String>,
    pub head: Field<String>,
    /// Committer time (seconds since the epoch) of HEAD's commit, for the last update.
    pub head_time: Field<i64>,
    pub status: Field<Status>,
    pub upstream: Field<Counts>,
    pub base: Field<Counts>,
    pub locked: bool,
    pub prunable: bool,
    pub mismatch: Field<bool>,
    /// HEAD against the recorded pointer; unsupported for the root.
    pub pointer_counts: Field<PointerCounts>,
    pub unpushed: Field<Unpushed>,
    pub pull_requests: Field<PullRequests>,
    /// The hosted repository of the base's remote, or of `origin`.
    #[serde(deserialize_with = "required_nullable")]
    pub web: Option<WebRemote>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Issue {
    pub code: IssueCode,
    pub message: String,
}

// Nullable fields are required on the wire: missing and explicit null differ.
fn required_nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Repository {
    /// Local branches that no checkout of this repository has checked out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub loose_branches: Vec<LooseBranch>,
    /// When a fetch last ran in any worktree of this repository (seconds since the
    /// epoch); absent when it never has, as after a plain clone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_fetch: Option<i64>,
    pub id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub parent_id: Option<String>,
    pub relative_path: String,
    #[serde(deserialize_with = "required_nullable")]
    pub parent_commit: Option<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub pointer: Option<Field<Pointer>>,
    pub checkouts: Vec<Checkout>,
    pub issues: Vec<Issue>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    pub version: u64,
    pub generation: u64,
    pub root_id: String,
    pub revision: String,
    pub resolved_revision: String,
    pub taken_at: String,
    pub repositories: Vec<Repository>,
    pub local_only: bool,
    /// An outline: everything but branches and HEADs is still to be read.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistoryMode {
    Recent,
    Pointer,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HistoryBoundary {
    Complete,
    ScanLimit,
    Shallow,
    MissingObject,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct History {
    pub version: u64,
    pub generation: u64,
    pub repo_id: String,
    pub checkout_id: String,
    pub mode: HistoryMode,
    pub commits: Vec<Commit>,
    #[serde(deserialize_with = "required_nullable")]
    pub pointer_oid: Option<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub checkout_oid: Option<String>,
    pub boundary: HistoryBoundary,
    pub frontier: Vec<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub continuation: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub relative_path: String,
    pub base: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EngineOptions {
    pub version: u64,
    #[serde(default = "default_workers")]
    pub workers: u64,
    #[serde(default = "default_cache_budget")]
    pub cache_budget_bytes: u64,
    #[serde(default = "default_max_repositories")]
    pub max_repositories: u64,
}
fn default_workers() -> u64 {
    4
}
fn default_cache_budget() -> u64 {
    134_217_728
}
fn default_max_repositories() -> u64 {
    32
}
impl Default for EngineOptions {
    fn default() -> Self {
        Self {
            version: 1,
            workers: default_workers(),
            cache_budget_bytes: default_cache_budget(),
            max_repositories: default_max_repositories(),
        }
    }
}

// Repeat the tiny header in variants instead of flattening: deny_unknown_fields
// then checks every field against exactly the selected operation's schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum NativeRequest {
    RegisterRoot {
        version: u64,
        generation: u64,
        path: String,
    },
    ReleaseRoot {
        version: u64,
        generation: u64,
        root_id: String,
    },
    Snapshot {
        version: u64,
        generation: u64,
        root_id: String,
        revision: String,
        policies: Vec<Policy>,
        deadline_ms: u64,
        /// Only repositories, checkouts, branches and HEADs, to draw before the rest is read.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        quick: bool,
    },
    History {
        version: u64,
        generation: u64,
        root_id: String,
        repo_id: String,
        checkout_id: String,
        mode: HistoryMode,
        count: u64,
        radius: u64,
        scan_limit: u64,
        deadline_ms: u64,
        #[serde(deserialize_with = "required_nullable")]
        continuation: Option<String>,
    },
    CommitDetails {
        version: u64,
        generation: u64,
        root_id: String,
        repo_id: String,
        checkout_id: String,
        oid: String,
        /// Compare against this commit instead of the first parent.
        #[serde(deserialize_with = "required_nullable")]
        base: Option<String>,
        deadline_ms: u64,
    },
    FileContent {
        version: u64,
        generation: u64,
        root_id: String,
        repo_id: String,
        checkout_id: String,
        oid: String,
        path: String,
        deadline_ms: u64,
    },
    WorkingChanges {
        version: u64,
        generation: u64,
        root_id: String,
        repo_id: String,
        checkout_id: String,
        deadline_ms: u64,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HashFormat {
    Sha1,
    Sha256,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Capability {
    Snapshot,
    History,
    Worktrees,
    CommitDetails,
    FileContent,
    WorkingChanges,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootRegistration {
    pub root_id: String,
    pub hash_formats: Vec<HashFormat>,
    pub capabilities: Vec<Capability>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum NativeSuccess {
    RegisterRoot { data: RootRegistration },
    ReleaseRoot { data: () },
    Snapshot { data: Snapshot },
    History { data: History },
    CommitDetails { data: Box<CommitDetails> },
    FileContent { data: Box<FileContent> },
    WorkingChanges { data: Box<WorkingChanges> },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeResult {
    Success(NativeSuccess),
    Failure(Issue),
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeResponse {
    pub version: u64,
    pub request_id: String,
    pub generation: u64,
    pub result: NativeResult,
}

impl Serialize for NativeResponse {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::Error;
        let mut object = match &self.result {
            NativeResult::Success(success) => {
                serde_json::to_value(success).map_err(S::Error::custom)?
            }
            NativeResult::Failure(error) => serde_json::json!({"error":error}),
        };
        object["version"] = self.version.into();
        object["requestId"] = self.request_id.clone().into();
        object["generation"] = self.generation.into();
        object["ok"] = matches!(self.result, NativeResult::Success(_)).into();
        object.serialize(serializer)
    }
}
impl<'de> Deserialize<'de> for NativeResponse {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let mut object = Value::deserialize(deserializer)?;
        let map = object
            .as_object_mut()
            .ok_or_else(|| D::Error::custom("response must be an object"))?;
        let ok = map
            .remove("ok")
            .and_then(|value| value.as_bool())
            .ok_or_else(|| D::Error::custom("ok must be a boolean"))?;
        let version = map
            .remove("version")
            .and_then(|value| value.as_u64())
            .ok_or_else(|| D::Error::custom("version must be an unsigned integer"))?;
        let generation = map
            .remove("generation")
            .and_then(|value| value.as_u64())
            .ok_or_else(|| D::Error::custom("generation must be an unsigned integer"))?;
        let request_id = map
            .remove("requestId")
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or_else(|| D::Error::custom("requestId must be a string"))?;
        let result = if ok {
            NativeResult::Success(serde_json::from_value(object).map_err(D::Error::custom)?)
        } else {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Failure {
                error: Issue,
            }
            NativeResult::Failure(
                serde_json::from_value::<Failure>(object)
                    .map_err(D::Error::custom)?
                    .error,
            )
        };
        Ok(Self {
            version,
            request_id,
            generation,
            result,
        })
    }
}

fn version(version: u64) -> Result<(), ContractError> {
    if version == 1 {
        Ok(())
    } else {
        Err(ContractError::new(
            "version",
            "only contract version 1 is supported",
        ))
    }
}
fn safe(value: u64, field: &str) -> Result<(), ContractError> {
    if value <= MAX_SAFE_INTEGER {
        Ok(())
    } else {
        Err(ContractError::new(
            field,
            "must be a nonnegative JavaScript-safe integer",
        ))
    }
}
pub fn validate_oid(value: &str, field: &str) -> Result<(), ContractError> {
    if matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(ContractError::new(
            field,
            "must be a full 40- or 64-character hexadecimal object ID",
        ))
    }
}
pub fn validate_relative_path(value: &str, field: &str) -> Result<(), ContractError> {
    if value == "." {
        return Ok(());
    }
    if value.is_empty()
        || value.contains(['\\', '\0'])
        || value.starts_with('/')
        || value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || value.as_bytes().get(1) == Some(&b':')
    {
        Err(ContractError::new(
            field,
            "must be '.' or a relative slash-separated path without escapes",
        ))
    } else {
        Ok(())
    }
}
/// A path inside a repository's tree as git stores it: relative, slash-separated, no
/// empty, `.` or `..` part, no NUL. Unlike `validate_relative_path` (paths the host
/// joins with the root), backslashes and a colon are allowed: both are legal in file
/// names here, and git lists such files.
pub fn validate_tree_path(value: &str, field: &str) -> Result<(), ContractError> {
    // The same 4096 UTF-16 unit limit as the TypeScript decoder.
    if value.is_empty()
        || value.encode_utf16().count() > 4096
        || value.contains('\0')
        || value.starts_with('/')
        || value
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        Err(ContractError::new(
            field,
            "must be a relative slash-separated path in the tree",
        ))
    } else {
        Ok(())
    }
}
fn counts(value: &Counts, field: &str) -> Result<(), ContractError> {
    validate_oid(&value.oid, &format!("{field}.oid"))?;
    safe(value.ahead, &format!("{field}.ahead"))?;
    safe(value.behind, &format!("{field}.behind"))
}
/// The TypeScript decoder's string limits, in UTF-16 code units.
pub const MAX_SHORT_TEXT_UNITS: usize = 4_096;
pub const MAX_TEXT_UNITS: usize = 65_536;

fn text_limit(value: &str, max: usize, field: &str) -> Result<(), ContractError> {
    if value.encode_utf16().count() > max {
        Err(ContractError::new(
            field,
            format!("must be at most {max} UTF-16 code units"),
        ))
    } else {
        Ok(())
    }
}
fn commits(values: &[Commit], field: &str) -> Result<(), ContractError> {
    for (i, value) in values.iter().enumerate() {
        let path = format!("{field}[{i}]");
        text_limit(&value.subject, MAX_TEXT_UNITS, &format!("{path}.subject"))?;
        text_limit(
            &value.author,
            MAX_SHORT_TEXT_UNITS,
            &format!("{path}.author"),
        )?;
        validate_oid(&value.oid, &format!("{path}.oid"))?;
        for (j, parent) in value.parents.iter().enumerate() {
            validate_oid(parent, &format!("{path}.parents[{j}]"))?;
        }
        for (field, time) in [("time", value.time), ("authorTime", value.author_time)] {
            if time.unsigned_abs() > MAX_SAFE_INTEGER {
                return Err(ContractError::new(
                    format!("{path}.{field}"),
                    "must be a signed JavaScript-safe integer",
                ));
            }
        }
    }
    Ok(())
}
impl Validate for Snapshot {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        safe(self.generation, "generation")?;
        validate_oid(&self.resolved_revision, "resolvedRevision")?;
        if !self.local_only {
            return Err(ContractError::new("localOnly", "must be true"));
        }
        let root_count = self
            .repositories
            .iter()
            .filter(|repo| repo.parent_id.is_none())
            .count();
        if root_count != 1 {
            return Err(ContractError::new(
                "repositories",
                "must contain exactly one parentless root repository",
            ));
        }
        let mut repositories = HashMap::new();
        let mut occurrence_paths = HashSet::new();
        let mut checkout_ids = HashSet::new();
        for (i, repo) in self.repositories.iter().enumerate() {
            if repositories.insert(repo.id.as_str(), repo).is_some() {
                return Err(ContractError::new(
                    format!("repositories[{i}].id"),
                    "duplicate repository ID",
                ));
            }
            if !occurrence_paths.insert(repo.relative_path.as_str()) {
                return Err(ContractError::new(
                    format!("repositories[{i}].relativePath"),
                    "duplicate full repository occurrence path",
                ));
            }
        }
        for (i, repo) in self.repositories.iter().enumerate() {
            let path = format!("repositories[{i}]");
            validate_relative_path(&repo.relative_path, &format!("{path}.relativePath"))?;
            if let Some(parent) = &repo.parent_id {
                let parent = repositories.get(parent.as_str()).ok_or_else(|| {
                    ContractError::new(
                        format!("{path}.parentId"),
                        "must refer to an existing repository",
                    )
                })?;
                if repo.relative_path == "." {
                    return Err(ContractError::new(
                        format!("{path}.relativePath"),
                        "only the root may use '.'",
                    ));
                }
                // Each non-root parent edge must shorten the full occurrence
                // path at a component boundary. With one root and no missing
                // parents, this rules out self-links/cycles and guarantees all
                // nodes reach that root without a recursive ancestor walk.
                if parent.relative_path != "."
                    && !repo
                        .relative_path
                        .strip_prefix(&parent.relative_path)
                        .is_some_and(|suffix| suffix.starts_with('/') && suffix.len() > 1)
                {
                    return Err(ContractError::new(
                        format!("{path}.relativePath"),
                        "must be a proper descendant of the parent's full occurrence path",
                    ));
                }
            } else {
                if repo.relative_path != "." {
                    return Err(ContractError::new(
                        format!("{path}.relativePath"),
                        "the root path must be '.'",
                    ));
                }
                if repo.pointer.is_some() {
                    return Err(ContractError::new(
                        format!("{path}.pointer"),
                        "the root pointer must be null",
                    ));
                }
            }
            if let Some(oid) = &repo.parent_commit {
                validate_oid(oid, &format!("{path}.parentCommit"))?;
            }
            if let Some(pointer) = repo.pointer.as_ref().and_then(Field::exact) {
                validate_oid(&pointer.oid, &format!("{path}.pointer.value.oid"))?;
            }
            for (j, checkout) in repo.checkouts.iter().enumerate() {
                let path = format!("{path}.checkouts[{j}]");
                if !checkout_ids.insert(checkout.id.as_str()) {
                    return Err(ContractError::new(
                        format!("{path}.id"),
                        "duplicate checkout ID within snapshot",
                    ));
                }
                if checkout.repo_id != repo.id {
                    return Err(ContractError::new(
                        format!("{path}.repoId"),
                        "checkout owner must match its repository",
                    ));
                }
                if let Some(head) = checkout.head.exact() {
                    validate_oid(head, &format!("{path}.head.value"))?;
                }
                if let Some(value) = checkout.upstream.exact() {
                    counts(value, &format!("{path}.upstream.value"))?;
                }
                if let Some(value) = checkout.base.exact() {
                    counts(value, &format!("{path}.base.value"))?;
                }
                if let Some(value) = checkout.unpushed.exact() {
                    safe(value.count, &format!("{path}.unpushed.value.count"))?;
                    safe(value.more, &format!("{path}.unpushed.value.more"))?;
                    commits(&value.recent, &format!("{path}.unpushed.value.recent"))?;
                }
                if let Some(value) = checkout.pointer_counts.exact() {
                    safe(value.ahead, &format!("{path}.pointerCounts.value.ahead"))?;
                    safe(value.behind, &format!("{path}.pointerCounts.value.behind"))?;
                }
                if let Some(value) = checkout.pull_requests.exact() {
                    safe(value.scanned, &format!("{path}.pullRequests.value.scanned"))?;
                    for (k, pr) in value.recent.iter().enumerate() {
                        let at = format!("{path}.pullRequests.value.recent[{k}]");
                        safe(pr.number, &format!("{at}.number"))?;
                        text_limit(&pr.subject, MAX_TEXT_UNITS, &format!("{at}.subject"))?;
                        validate_oid(&pr.oid, &format!("{at}.oid"))?;
                        if pr.time.unsigned_abs() > MAX_SAFE_INTEGER {
                            return Err(ContractError::new(
                                format!("{at}.time"),
                                "must be a signed JavaScript-safe integer",
                            ));
                        }
                    }
                }
                if let Some(web) = &checkout.web {
                    for (field, value) in [
                        ("host", &web.host),
                        ("owner", &web.owner),
                        ("name", &web.name),
                    ] {
                        if !crate::pulls::web_part(value, field == "host") {
                            return Err(ContractError::new(
                                format!("{path}.web.{field}"),
                                "must be a plain host or path segment",
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    }
}
impl Validate for History {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        safe(self.generation, "generation")?;
        commits(&self.commits, "commits")?;
        if let Some(oid) = &self.pointer_oid {
            validate_oid(oid, "pointerOid")?;
        }
        if let Some(oid) = &self.checkout_oid {
            validate_oid(oid, "checkoutOid")?;
        }
        for (i, oid) in self.frontier.iter().enumerate() {
            validate_oid(oid, &format!("frontier[{i}]"))?;
        }
        Ok(())
    }
}
impl Validate for CommitDetails {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        safe(self.generation, "generation")?;
        validate_oid(&self.oid, "oid")?;
        for (i, parent) in self.parents.iter().enumerate() {
            validate_oid(parent, &format!("parents[{i}]"))?;
        }
        if let Some(oid) = &self.compared_to {
            validate_oid(oid, "comparedTo")?;
        }
        text_limit(&self.message, MAX_TEXT_UNITS, "message")?;
        for (field, signature) in [("author", &self.author), ("committer", &self.committer)] {
            text_limit(
                &signature.name,
                MAX_SHORT_TEXT_UNITS,
                &format!("{field}.name"),
            )?;
            text_limit(
                &signature.email,
                MAX_SHORT_TEXT_UNITS,
                &format!("{field}.email"),
            )?;
            if signature.time.unsigned_abs() > MAX_SAFE_INTEGER {
                return Err(ContractError::new(
                    format!("{field}.time"),
                    "must be a signed JavaScript-safe integer",
                ));
            }
        }
        for (i, file) in self.files.iter().enumerate() {
            text_limit(&file.path, MAX_TEXT_UNITS, &format!("files[{i}].path"))?;
            for (field, value) in [("additions", file.additions), ("deletions", file.deletions)] {
                if let Some(value) = value {
                    safe(value, &format!("files[{i}].{field}"))?;
                }
            }
        }
        Ok(())
    }
}
impl Validate for WorkingChanges {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        safe(self.generation, "generation")?;
        if let Some(head) = &self.head {
            validate_oid(head, "head")?;
        }
        if let Some(workdir) = &self.workdir {
            validate_relative_path(workdir, "workdir")?;
        }
        if self.files.len() > crate::status::MAX_LISTED {
            return Err(ContractError::new("files", "too many entries"));
        }
        for (i, file) in self.files.iter().enumerate() {
            // An untracked directory is listed as `dir/`.
            let path = file.path.strip_suffix('/').unwrap_or(&file.path);
            validate_tree_path(path, &format!("files[{i}].path"))?;
            if path == "." {
                return Err(ContractError::new(
                    format!("files[{i}].path"),
                    "must not be the root",
                ));
            }
        }
        Ok(())
    }
}
impl Validate for FileContent {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        safe(self.generation, "generation")?;
        safe(self.size, "size")?;
        validate_oid(&self.oid, "oid")?;
        validate_tree_path(&self.path, "path")?;
        if let Some(text) = &self.text {
            text_limit(text, MAX_CONTENT_UNITS, "text")?;
        }
        Ok(())
    }
}
impl Validate for EngineOptions {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        for (field, value, maximum) in [
            ("workers", self.workers, 4),
            (
                "cacheBudgetBytes",
                self.cache_budget_bytes,
                MAX_CACHE_BUDGET_BYTES,
            ),
            ("maxRepositories", self.max_repositories, MAX_REPOSITORIES),
        ] {
            if !(1..=maximum).contains(&value) {
                return Err(ContractError::new(
                    field,
                    format!("must be an integer in 1..={maximum}"),
                ));
            }
        }
        Ok(())
    }
}
impl Validate for NativeRequest {
    fn validate(&self) -> Result<(), ContractError> {
        let (v, generation) = match self {
            Self::RegisterRoot {
                version,
                generation,
                ..
            }
            | Self::ReleaseRoot {
                version,
                generation,
                ..
            }
            | Self::Snapshot {
                version,
                generation,
                ..
            }
            | Self::History {
                version,
                generation,
                ..
            }
            | Self::CommitDetails {
                version,
                generation,
                ..
            }
            | Self::FileContent {
                version,
                generation,
                ..
            }
            | Self::WorkingChanges {
                version,
                generation,
                ..
            } => (*version, *generation),
        };
        version(v)?;
        safe(generation, "generation")?;
        match self {
            Self::Snapshot {
                policies,
                deadline_ms,
                ..
            } => {
                safe(*deadline_ms, "deadlineMs")?;
                for (i, policy) in policies.iter().enumerate() {
                    validate_relative_path(
                        &policy.relative_path,
                        &format!("policies[{i}].relativePath"),
                    )?;
                }
            }
            Self::History {
                count,
                radius,
                scan_limit,
                deadline_ms,
                ..
            } => {
                for (field, value) in [
                    ("count", count),
                    ("radius", radius),
                    ("scanLimit", scan_limit),
                    ("deadlineMs", deadline_ms),
                ] {
                    safe(*value, field)?;
                }
            }
            Self::CommitDetails {
                oid,
                base,
                deadline_ms,
                ..
            } => {
                validate_oid(oid, "oid")?;
                if let Some(base) = base {
                    validate_oid(base, "base")?;
                }
                safe(*deadline_ms, "deadlineMs")?;
            }
            Self::FileContent {
                oid,
                path,
                deadline_ms,
                ..
            } => {
                validate_oid(oid, "oid")?;
                safe(*deadline_ms, "deadlineMs")?;
                if path == "." {
                    return Err(ContractError::new("path", "must name a file, not the root"));
                }
                // A path in the commit's tree: legal names may hold `\` or `:`.
                validate_tree_path(path, "path")?;
            }
            Self::WorkingChanges { deadline_ms, .. } => {
                safe(*deadline_ms, "deadlineMs")?;
            }
            _ => {}
        }
        Ok(())
    }
}
impl Validate for NativeResponse {
    fn validate(&self) -> Result<(), ContractError> {
        version(self.version)?;
        safe(self.generation, "generation")?;
        match &self.result {
            NativeResult::Success(NativeSuccess::Snapshot { data }) => data.validate(),
            NativeResult::Success(NativeSuccess::History { data }) => data.validate(),
            NativeResult::Success(NativeSuccess::CommitDetails { data }) => data.validate(),
            NativeResult::Success(NativeSuccess::FileContent { data }) => data.validate(),
            NativeResult::Success(NativeSuccess::WorkingChanges { data }) => data.validate(),
            _ => Ok(()),
        }
    }
}

// Check numeric leaf types with their full field path before serde, which otherwise
// reports an unsigned integer type error without a nested field location. Integral
// JSON decimals (1.0) are normalized because they are JavaScript-safe integers too.
fn normalize_numbers(value: &mut Value, path: &str, key: &str) -> Result<(), ContractError> {
    let nullable_oid = matches!(
        key,
        "parentCommit" | "pointerOid" | "checkoutOid" | "comparedTo"
    );
    let oid = key == "oid" || key == "resolvedRevision" || path.ends_with(".head.value");
    if (oid || nullable_oid) && !(nullable_oid && value.is_null()) {
        let oid = value
            .as_str()
            .ok_or_else(|| ContractError::new(path, "object ID must be a hexadecimal string"))?;
        validate_oid(oid, path)?;
    }
    if matches!(key, "parents" | "frontier") {
        let values = value.as_array().ok_or_else(|| {
            ContractError::new(path, "must be an array of full object ID strings")
        })?;
        for (i, value) in values.iter().enumerate() {
            let field = format!("{path}[{i}]");
            let oid = value.as_str().ok_or_else(|| {
                ContractError::new(&field, "object ID must be a hexadecimal string")
            })?;
            validate_oid(oid, &field)?;
        }
    }
    let unsigned = matches!(
        key,
        "version"
            | "generation"
            | "ahead"
            | "behind"
            | "count"
            | "more"
            | "workers"
            | "cacheBudgetBytes"
            | "maxRepositories"
            | "deadlineMs"
            | "radius"
            | "scanLimit"
            | "additions"
            | "deletions"
            | "size"
    );
    let nullable_count = matches!(key, "additions" | "deletions") && value.is_null();
    let signed = matches!(key, "time" | "authorTime" | "offset");
    if (unsigned && !nullable_count) || signed {
        let number = value
            .as_f64()
            .ok_or_else(|| ContractError::new(path, "must be a JavaScript-safe integer number"))?;
        if !number.is_finite()
            || number.fract() != 0.0
            || number.abs() > MAX_SAFE_INTEGER as f64
            || (unsigned && number < 0.0)
        {
            return Err(ContractError::new(
                path,
                "must be a JavaScript-safe integer in the permitted signed/unsigned range",
            ));
        }
        *value = if unsigned {
            Value::from(number as u64)
        } else {
            Value::from(number as i64)
        };
    }
    match value {
        Value::Object(map) => {
            for (key, value) in map {
                normalize_numbers(value, &format!("{path}.{key}"), key)?;
            }
        }
        Value::Array(values) => {
            for (i, value) in values.iter_mut().enumerate() {
                normalize_numbers(value, &format!("{path}[{i}]"), "")?;
            }
        }
        _ => {}
    }
    Ok(())
}
fn parse<T: DeserializeOwned + Validate>(input: &str, field: &str) -> Result<T, ContractError> {
    let mut value: Value = serde_json::from_str(input)
        .map_err(|error| ContractError::new(field, error.to_string()))?;
    normalize_numbers(&mut value, field, "")?;
    let value: T = serde_json::from_value(value)
        .map_err(|error| ContractError::new(field, error.to_string()))?;
    value.validate()?;
    Ok(value)
}
pub fn parse_snapshot(input: &str) -> Result<Snapshot, ContractError> {
    parse(input, "snapshot")
}
pub fn parse_history(input: &str) -> Result<History, ContractError> {
    parse(input, "history")
}
pub fn parse_request(input: &str) -> Result<NativeRequest, ContractError> {
    parse(input, "request")
}
pub fn parse_options(input: &str) -> Result<EngineOptions, ContractError> {
    parse(input, "options")
}
pub fn parse_response(input: &str) -> Result<NativeResponse, ContractError> {
    parse(input, "response")
}
