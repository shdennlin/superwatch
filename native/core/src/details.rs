//! Commit details: author/committer, full message and the file changes against the
//! first parent with added/removed line counts.
//!
//! Everything is read from the object database. Blobs are compared as stored: no
//! clean/smudge filters, attributes, textconv drivers or external helpers run, so a
//! count can differ from `git diff --stat` for filtered files. Renames are reported as
//! a deletion plus an addition. Work is bounded by file, blob and total-byte limits
//! and checks the stop token between files.
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{ChangeKind, ContentEntry, EntryType, FileChange, Signature};
use crate::read::{
    clip, parse_oid, CommitDetailsRead, FileContentRead, MAX_CONTENT_BYTES,
    MAX_CONTENT_OBJECT_BYTES, MAX_DETAIL_FILES, MAX_LINE_CHARS, MAX_MESSAGE_BYTES, MAX_NAME_CHARS,
    MAX_STAT_BLOB_BYTES, MAX_STAT_TOTAL_BYTES,
};
use crate::stop::Stop;
use gix::diff::blob::{sources::byte_lines, Algorithm, Diff, InternedInput};
use gix::diff::tree::recorder::Change;
use gix::objs::tree::EntryMode;

fn corrupt(context: &str, error: impl std::fmt::Display) -> CoreError {
    CoreError::new(ErrorKind::Corrupt, format!("{context}: {error}"))
}

fn signature(value: gix::actor::SignatureRef<'_>) -> Signature {
    let value = value.trim();
    let time = value.time().unwrap_or_default();
    Signature {
        name: clip(value.name, MAX_NAME_CHARS),
        email: clip(value.email, MAX_NAME_CHARS),
        time: time.seconds,
        offset: i64::from(time.offset),
    }
}

/// Message as UTF-8 (lossy), cut at a character boundary when over the limit.
fn message(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let text = text.trim_end();
    if text.len() <= MAX_MESSAGE_BYTES {
        return text.to_owned();
    }
    let mut end = MAX_MESSAGE_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n…", &text[..end])
}

fn entry_type(mode: EntryMode) -> Option<EntryType> {
    if mode.is_tree() {
        None
    } else if mode.is_commit() {
        Some(EntryType::Submodule)
    } else if mode.is_link() {
        Some(EntryType::Link)
    } else {
        Some(EntryType::File)
    }
}

/// Git's heuristic: a NUL byte in the first 8000 bytes means binary.
fn is_binary(data: &[u8]) -> bool {
    data.iter().take(8000).any(|&b| b == 0)
}

/// One changed non-tree entry, before line counting.
struct Pending {
    path: String,
    change: ChangeKind,
    entry: EntryType,
    before: Option<gix::ObjectId>,
    after: Option<gix::ObjectId>,
    countable: bool,
}

impl Pending {
    fn push(
        out: &mut Vec<Pending>,
        path: &[u8],
        change: ChangeKind,
        mode: EntryMode,
        before: Option<gix::ObjectId>,
        after: Option<gix::ObjectId>,
    ) {
        if let Some(entry) = entry_type(mode) {
            out.push(Pending {
                path: clip(path, MAX_LINE_CHARS),
                change,
                entry,
                before,
                after,
                countable: entry != EntryType::Submodule,
            });
        }
    }
}

struct Budget {
    remaining: usize,
}

/// Bytes of a blob for counting, or `None` when it is too large or over the budget.
fn blob_for_stats(
    repo: &gix::Repository,
    id: gix::ObjectId,
    budget: &mut Budget,
) -> CoreResult<Option<Vec<u8>>> {
    let header = repo
        .find_header(id)
        .map_err(|e| CoreError::new(ErrorKind::MissingObject, format!("blob {id}: {e}")))?;
    let size = usize::try_from(header.size()).unwrap_or(usize::MAX);
    if size > MAX_STAT_BLOB_BYTES || size > budget.remaining {
        return Ok(None);
    }
    budget.remaining -= size;
    let object = repo
        .find_object(id)
        .map_err(|e| CoreError::new(ErrorKind::MissingObject, format!("blob {id}: {e}")))?;
    Ok(Some(object.detach().data))
}

/// (additions, deletions, binary) for one changed file.
fn line_counts(
    repo: &gix::Repository,
    before: Option<gix::ObjectId>,
    after: Option<gix::ObjectId>,
    budget: &mut Budget,
) -> CoreResult<(Option<u64>, Option<u64>, bool)> {
    let load = |id: Option<gix::ObjectId>, budget: &mut Budget| -> CoreResult<Option<Vec<u8>>> {
        match id {
            None => Ok(Some(Vec::new())),
            Some(id) => blob_for_stats(repo, id, budget),
        }
    };
    let (Some(old), Some(new)) = (load(before, budget)?, load(after, budget)?) else {
        return Ok((None, None, false));
    };
    if is_binary(&old) || is_binary(&new) {
        return Ok((None, None, true));
    }
    let input = InternedInput::new(byte_lines(&old), byte_lines(&new));
    let diff = Diff::compute(Algorithm::Histogram, &input);
    Ok((
        Some(u64::from(diff.count_additions())),
        Some(u64::from(diff.count_removals())),
        false,
    ))
}

fn tree_bytes(repo: &gix::Repository, commit: &gix::Commit<'_>) -> CoreResult<Vec<u8>> {
    let id = commit.tree_id().map_err(|e| corrupt("commit tree", e))?;
    let tree = repo
        .find_object(id)
        .map_err(|e| CoreError::new(ErrorKind::MissingObject, format!("tree {id}: {e}")))?;
    Ok(tree.detach().data)
}

/// Details of `oid` with its file changes against `base` when given (comparing two
/// commits), otherwise against its first parent.
pub fn read_details(
    repo: &gix::Repository,
    oid: &str,
    base: Option<&str>,
    stop: &Stop,
) -> CoreResult<CommitDetailsRead> {
    stop.check()?;
    let id = parse_oid(oid)?;
    let commit = repo
        .try_find_object(id)
        .map_err(|e| corrupt(&format!("read {oid}"), e))?
        .ok_or_else(|| CoreError::new(ErrorKind::MissingObject, format!("missing {oid}")))?
        .try_into_commit()
        .map_err(|_| {
            CoreError::new(ErrorKind::InvalidRevision, format!("{oid} is not a commit"))
        })?;
    let author = signature(commit.author().map_err(|e| corrupt("commit author", e))?);
    let committer = signature(
        commit
            .committer()
            .map_err(|e| corrupt("commit committer", e))?,
    );
    let text = message(
        commit
            .message_raw()
            .map_err(|e| corrupt("commit message", e))?,
    );
    let parents: Vec<String> = commit.parent_ids().map(|p| p.to_string()).collect();

    let kind = repo.object_hash();
    let new_tree = tree_bytes(repo, &commit)?;
    let first_parent = match base {
        Some(base) => Some(parse_oid(base)?),
        None => commit.parent_ids().next().map(|p| p.detach()),
    };
    let old_tree = match first_parent {
        Some(parent) => {
            let parent = repo
                .find_object(parent)
                .map_err(|e| {
                    CoreError::new(ErrorKind::MissingObject, format!("base {parent}: {e}"))
                })?
                .try_into_commit()
                .map_err(|_| {
                    CoreError::new(ErrorKind::InvalidRevision, "the base is not a commit")
                })?;
            tree_bytes(repo, &parent)?
        }
        None => Vec::new(),
    };
    stop.check()?;
    let mut recorder = gix::diff::tree::Recorder::default();
    gix::diff::tree(
        gix::objs::TreeRefIter::from_bytes(&old_tree, kind),
        gix::objs::TreeRefIter::from_bytes(&new_tree, kind),
        gix::diff::tree::State::default(),
        &repo.objects,
        &mut recorder,
    )
    .map_err(|e| corrupt("diff trees", e))?;

    let mut changes: Vec<Pending> = Vec::new();
    for change in recorder.records {
        match change {
            Change::Addition {
                entry_mode,
                oid,
                path,
                ..
            } => Pending::push(
                &mut changes,
                &path,
                ChangeKind::Added,
                entry_mode,
                None,
                Some(oid),
            ),
            Change::Deletion {
                entry_mode,
                oid,
                path,
                ..
            } => Pending::push(
                &mut changes,
                &path,
                ChangeKind::Deleted,
                entry_mode,
                Some(oid),
                None,
            ),
            Change::Modification {
                previous_entry_mode,
                previous_oid,
                entry_mode,
                oid,
                path,
            } => match (previous_entry_mode.is_tree(), entry_mode.is_tree()) {
                // Directory contents are reported through their own entries.
                (true, true) => {}
                // A directory replaced by a file, or the reverse: only the non-tree side.
                (true, false) => Pending::push(
                    &mut changes,
                    &path,
                    ChangeKind::Added,
                    entry_mode,
                    None,
                    Some(oid),
                ),
                (false, true) => Pending::push(
                    &mut changes,
                    &path,
                    ChangeKind::Deleted,
                    previous_entry_mode,
                    Some(previous_oid),
                    None,
                ),
                (false, false) => {
                    let before = (!previous_entry_mode.is_commit()).then_some(previous_oid);
                    Pending::push(
                        &mut changes,
                        &path,
                        ChangeKind::Modified,
                        entry_mode,
                        before,
                        Some(oid),
                    );
                    if let Some(last) = changes.last_mut() {
                        // A submodule turned into a file (or back) has no comparable text.
                        last.countable &= !previous_entry_mode.is_commit();
                    }
                }
            },
        }
    }
    changes.sort_by(|a, b| a.path.cmp(&b.path));
    let files_truncated = changes.len() > MAX_DETAIL_FILES;
    changes.truncate(MAX_DETAIL_FILES);

    let mut budget = Budget {
        remaining: MAX_STAT_TOTAL_BYTES,
    };
    let mut files = Vec::with_capacity(changes.len());
    for Pending {
        path,
        change,
        entry,
        before,
        after,
        countable,
    } in changes
    {
        stop.check()?;
        let (additions, deletions, binary) = if countable {
            line_counts(repo, before, after, &mut budget)?
        } else {
            (None, None, false)
        };
        files.push(FileChange {
            path,
            change,
            entry,
            additions,
            deletions,
            binary,
        });
    }
    Ok(CommitDetailsRead {
        parents,
        author,
        committer,
        message: text,
        compared_to: first_parent.map(|p| p.to_string()),
        files,
        files_truncated,
    })
}

/// Text of `bytes`, cut to at most `MAX_CONTENT_BYTES` at a character boundary.
fn content_text(bytes: &[u8]) -> (String, bool) {
    let text = String::from_utf8_lossy(bytes);
    if text.len() <= MAX_CONTENT_BYTES {
        return (text.into_owned(), false);
    }
    let mut end = MAX_CONTENT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_owned(), true)
}

/// The entry at `path` (slash-separated, already validated) in commit `oid`.
pub fn read_file(
    repo: &gix::Repository,
    oid: &str,
    path: &str,
    stop: &Stop,
) -> CoreResult<FileContentRead> {
    stop.check()?;
    let id = parse_oid(oid)?;
    let commit = repo
        .try_find_object(id)
        .map_err(|e| corrupt(&format!("read {oid}"), e))?
        .ok_or_else(|| CoreError::new(ErrorKind::MissingObject, format!("missing {oid}")))?
        .try_into_commit()
        .map_err(|_| {
            CoreError::new(ErrorKind::InvalidRevision, format!("{oid} is not a commit"))
        })?;
    let tree = commit.tree().map_err(|e| corrupt("commit tree", e))?;
    let entry = tree
        .lookup_entry(path.split('/'))
        .map_err(|e| corrupt(&format!("look up {path}"), e))?;
    let Some(entry) = entry else {
        return Ok(FileContentRead {
            entry: ContentEntry::Missing,
            binary: false,
            size: 0,
            text: None,
            truncated: false,
        });
    };
    let mode = entry.mode();
    if mode.is_tree() {
        return Err(CoreError::new(
            ErrorKind::InvalidRequest,
            format!("{path} is a directory in {oid}"),
        ));
    }
    let object_id = entry.object_id();
    if mode.is_commit() {
        // A gitlink records a commit of another repository; show what Git shows.
        return Ok(FileContentRead {
            entry: ContentEntry::Submodule,
            binary: false,
            size: 0,
            text: Some(format!("Subproject commit {object_id}\n")),
            truncated: false,
        });
    }
    stop.check()?;
    let header = repo
        .find_header(object_id)
        .map_err(|e| CoreError::new(ErrorKind::MissingObject, format!("blob {object_id}: {e}")))?;
    let size = header.size();
    let entry_kind = if mode.is_link() {
        ContentEntry::Link
    } else {
        ContentEntry::File
    };
    if size > MAX_CONTENT_OBJECT_BYTES {
        return Ok(FileContentRead {
            entry: entry_kind,
            binary: false,
            size,
            text: None,
            truncated: true,
        });
    }
    let data = repo
        .find_object(object_id)
        .map_err(|e| CoreError::new(ErrorKind::MissingObject, format!("blob {object_id}: {e}")))?
        .detach()
        .data;
    if is_binary(&data) {
        return Ok(FileContentRead {
            entry: entry_kind,
            binary: true,
            size,
            text: None,
            truncated: false,
        });
    }
    let (text, truncated) = content_text(&data);
    Ok(FileContentRead {
        entry: entry_kind,
        binary: false,
        size,
        text: Some(text),
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_detection_and_message_limit() {
        assert!(is_binary(b"a\0b"));
        assert!(!is_binary(b"plain text\n"));
        let long = "名".repeat(MAX_MESSAGE_BYTES);
        let cut = message(long.as_bytes());
        assert!(cut.len() <= MAX_MESSAGE_BYTES + 4);
        assert!(cut.ends_with('…'));
        assert_eq!(message(b"subject\n\nbody\n\n"), "subject\n\nbody");
    }

    #[test]
    fn names_and_lines_are_clipped_by_characters() {
        assert_eq!(clip("短い".as_bytes(), 5), "短い");
        let long = "😀".repeat(MAX_NAME_CHARS + 5);
        let cut = clip(long.as_bytes(), MAX_NAME_CHARS);
        assert_eq!(cut.chars().count(), MAX_NAME_CHARS + 1);
        assert!(cut.encode_utf16().count() < 4096);
        let path = "a/".repeat(MAX_LINE_CHARS);
        assert!(clip(path.as_bytes(), MAX_LINE_CHARS).encode_utf16().count() < 65_536);
    }
}
