//! Whether commits already landed as other commits with the same patches, as `git cherry`
//! tells it: each patch is its files' added and removed lines with three lines of context,
//! white space ignored. Anything doubtful is "not landed".
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::stop::Stop;
use gix::diff::blob::{sources::byte_lines, Algorithm, Diff, InternedInput};
use std::collections::{hash_map::DefaultHasher, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{LazyLock, Mutex};

/// Commits looked at on either side; beyond these the answer is "not landed".
const MAX_AHEAD: usize = 100;
const MAX_BASE: usize = 500;
const MAX_FILES: usize = 200;
const MAX_BLOB_BYTES: u64 = 1 << 20;
/// Blob bytes one `landed` call may load; past it only identical changes still match.
const MAX_TOTAL_BYTES: u64 = 32 << 20;
const CONTEXT: u32 = 3;

/// Answers kept by (head, base). Two commit IDs fix both histories, so an answer never
/// changes; without this every snapshot compared the same patches again.
static ANSWERS: LazyLock<Mutex<HashMap<(String, String), bool>>> = LazyLock::new(Mutex::default);
const MAX_ANSWERS: usize = 4_096;

fn corrupt(what: &str, error: impl std::fmt::Display) -> CoreError {
    CoreError::new(ErrorKind::Corrupt, format!("{what}: {error}"))
}

/// Commits reachable from `tip` and not from `hidden`, merges left out; `None` past `limit`.
fn only_in(
    repo: &gix::Repository,
    tip: gix::ObjectId,
    hidden: gix::ObjectId,
    limit: usize,
    stop: &Stop,
) -> CoreResult<Option<Vec<gix::ObjectId>>> {
    let walk = repo
        .rev_walk([tip])
        .with_hidden([hidden])
        .all()
        .map_err(|e| corrupt("walk commits", e))?;
    let mut found = Vec::new();
    for (seen, info) in walk.enumerate() {
        stop.check()?;
        if seen > limit {
            return Ok(None);
        }
        let info = info.map_err(|e| corrupt("walk commits", e))?;
        if info.parent_ids.len() < 2 {
            found.push(info.id);
        }
    }
    Ok(Some(found))
}

/// A blob's text, or `None` when it is binary, too large or over `budget`. The size comes
/// from the header: a small compressed object may inflate to far more than we would hold.
fn text_of(
    repo: &gix::Repository,
    id: Option<gix::ObjectId>,
    budget: &mut u64,
) -> CoreResult<Option<Vec<u8>>> {
    let Some(id) = id else {
        return Ok(Some(Vec::new()));
    };
    let size = repo.find_header(id).map_err(|e| corrupt("blob", e))?.size();
    if size > MAX_BLOB_BYTES || size > *budget {
        return Ok(None);
    }
    *budget -= size;
    let object = repo.find_object(id).map_err(|e| corrupt("blob", e))?;
    let data = object.detach().data;
    let binary = data.iter().take(8_000).any(|&b| b == 0);
    Ok((!binary).then_some(data))
}

fn squeeze(line: &[u8], into: &mut impl Hasher) {
    for &byte in line.iter().filter(|b| !b.is_ascii_whitespace()) {
        into.write_u8(byte);
    }
    into.write_u8(b'\n');
}

/// The patch identity of one commit against its first parent; `None` when it changes
/// nothing or too much to compare.
fn patch_id(
    repo: &gix::Repository,
    id: gix::ObjectId,
    budget: &mut u64,
    stop: &Stop,
) -> CoreResult<Option<u64>> {
    let commit = repo.find_commit(id).map_err(|e| corrupt("commit", e))?;
    let new = commit.tree().map_err(|e| corrupt("tree", e))?;
    let old = match commit.parent_ids().next() {
        Some(parent) => repo
            .find_commit(parent.detach())
            .map_err(|e| corrupt("parent", e))?
            .tree()
            .map_err(|e| corrupt("tree", e))?,
        None => repo.empty_tree(),
    };
    let mut recorder = gix::diff::tree::Recorder::default();
    gix::diff::tree(
        gix::objs::TreeRefIter::from_bytes(&old.data, repo.object_hash()),
        gix::objs::TreeRefIter::from_bytes(&new.data, repo.object_hash()),
        gix::diff::tree::State::default(),
        &repo.objects,
        &mut recorder,
    )
    .map_err(|e| corrupt("diff trees", e))?;

    use gix::diff::tree::recorder::Change;
    // (path, mode, before, after) of every changed entry that is not a directory.
    let mut files = Vec::new();
    for change in recorder.records {
        let entry = match change {
            Change::Addition {
                entry_mode,
                oid,
                path,
                ..
            } => (path, entry_mode, None, Some(oid)),
            Change::Deletion {
                entry_mode,
                oid,
                path,
                ..
            } => (path, entry_mode, Some(oid), None),
            Change::Modification {
                previous_oid,
                entry_mode,
                oid,
                path,
                ..
            } => (path, entry_mode, Some(previous_oid), Some(oid)),
        };
        if !entry.1.is_tree() {
            files.push(entry);
        }
    }
    if files.is_empty() || files.len() > MAX_FILES {
        return Ok(None);
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = DefaultHasher::new();
    for (path, mode, before, after) in files {
        stop.check()?;
        path.hash(&mut hasher);
        mode.value().hash(&mut hasher);
        let texts = if mode.is_commit() {
            None
        } else {
            text_of(repo, before, budget)?.zip(text_of(repo, after, budget)?)
        };
        // A submodule, a binary or a huge file: only the very same change matches.
        let Some((old, new)) = texts else {
            (before, after).hash(&mut hasher);
            continue;
        };
        let input = InternedInput::new(byte_lines(&old), byte_lines(&new));
        let mut diff = Diff::compute(Algorithm::Histogram, &input);
        diff.postprocess_lines(&input);
        for hunk in diff.hunks() {
            let line = |token: &gix::diff::blob::Token| input.interner[*token];
            let lead = hunk.before.start.saturating_sub(CONTEXT)..hunk.before.start;
            let trail = hunk.before.end..(hunk.before.end + CONTEXT).min(input.before.len() as u32);
            for (mark, side, range) in [
                (b' ', &input.before, lead),
                (b'-', &input.before, hunk.before.clone()),
                (b'+', &input.after, hunk.after.clone()),
                (b' ', &input.before, trail),
            ] {
                for token in &side[range.start as usize..range.end as usize] {
                    hasher.write_u8(mark);
                    squeeze(line(token), &mut hasher);
                }
            }
        }
    }
    Ok(Some(hasher.finish()))
}

/// Whether every commit of `head` that `base` lacks has its patch in `base` already.
pub fn landed(repo: &gix::Repository, head: &str, base: &str, stop: &Stop) -> CoreResult<bool> {
    let key = (head.to_owned(), base.to_owned());
    if let Some(&answer) = ANSWERS.lock().unwrap().get(&key) {
        return Ok(answer);
    }
    // Only an answer is kept: an interrupted or failed read is tried again.
    let answer = compare(repo, head, base, stop)?;
    let mut answers = ANSWERS.lock().unwrap();
    if answers.len() >= MAX_ANSWERS {
        answers.clear();
    }
    answers.insert(key, answer);
    Ok(answer)
}

fn compare(repo: &gix::Repository, head: &str, base: &str, stop: &Stop) -> CoreResult<bool> {
    let parse =
        |oid: &str| gix::ObjectId::from_hex(oid.as_bytes()).map_err(|e| corrupt("commit id", e));
    let (head, base) = (parse(head)?, parse(base)?);
    let Some(ahead) = only_in(repo, head, base, MAX_AHEAD, stop)? else {
        return Ok(false);
    };
    if ahead.is_empty() {
        return Ok(false);
    }
    let mut budget = MAX_TOTAL_BYTES;
    let mut wanted = HashSet::new();
    for id in ahead {
        match patch_id(repo, id, &mut budget, stop)? {
            Some(patch) => wanted.insert(patch),
            None => return Ok(false),
        };
    }
    let Some(theirs) = only_in(repo, base, head, MAX_BASE, stop)? else {
        return Ok(false);
    };
    for id in theirs {
        if let Some(patch) = patch_id(repo, id, &mut budget, stop)? {
            wanted.remove(&patch);
            if wanted.is_empty() {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
