mod support;

use std::{
    path::Path,
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    error::{CoreResult, ErrorKind},
    model::{EngineOptions, Status},
    read::{GixAdapter, RepoHandle},
    stop::Stop,
};
use support::Fixture;

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(30))
}

/// Native status inside the byte-manifest window of `path`.
fn native_with(path: &Path, stop: Stop) -> CoreResult<Status> {
    native_in(path, path, stop)
}

fn native_in(path: &Path, manifest_root: &Path, stop: Stop) -> CoreResult<Status> {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let before = support::bytes_manifest(manifest_root);
    let result = engine
        .submit(path, token(), move |ctx| ctx.handle().status(&stop))
        .and_then(|pending| pending.wait());
    assert_eq!(
        before,
        support::bytes_manifest(manifest_root),
        "status changed repository bytes"
    );
    result
}

fn native(path: &Path) -> Status {
    native_with(path, token()).unwrap()
}

/// Git oracle counted the same way (one porcelain line each, renames as delete plus
/// add). Runs after the native manifest window.
fn oracle(f: &Fixture, dir: &Path) -> Status {
    let output = f
        .git_command(&[
            "status",
            "--porcelain=v1",
            "-z",
            "--ignore-submodules=dirty",
            "--no-renames",
        ])
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .unwrap();
    assert!(output.status.success());
    let mut status = Status {
        staged: 0,
        modified: 0,
        untracked: 0,
        conflicts: 0,
    };
    let raw = String::from_utf8(output.stdout).unwrap();
    let mut fields = raw.split('\0').filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        let (x, y) = (field.as_bytes()[0], field.as_bytes()[1]);
        match (x, y) {
            (b'?', b'?') => status.untracked += 1,
            (b'!', b'!') => {}
            (b'D', b'D') | (b'A', b'A') | (b'U', _) | (_, b'U') => status.conflicts += 1,
            _ => {
                if b"MADRCT".contains(&x) {
                    status.staged += 1;
                }
                if b"MDTA".contains(&y) {
                    status.modified += 1;
                }
                if x == b'R' || x == b'C' {
                    fields.next(); // original path of a rename/copy
                }
            }
        }
    }
    status
}

/// Which of the four kinds are present; counts are checked against git separately.
fn flags(staged: bool, modified: bool, untracked: bool, conflicts: bool) -> [bool; 4] {
    [staged, modified, untracked, conflicts]
}
fn present(s: &Status) -> [bool; 4] {
    [
        s.staged > 0,
        s.modified > 0,
        s.untracked > 0,
        s.conflicts > 0,
    ]
}

fn base(f: &Fixture) {
    f.write("file", b"aaaa\n");
    f.write("other", b"other\n");
    f.git(&["add", "."]);
    f.commit("base");
}

fn check(f: &Fixture, expected: [bool; 4]) {
    let got = native(f.path());
    assert_eq!(got, oracle(f, f.path()), "native counts differ from git");
    assert_eq!(present(&got), expected);
}

#[test]
fn clean_checkout_is_clean() {
    let f = Fixture::new();
    base(&f);
    check(&f, flags(false, false, false, false));
}

#[test]
fn same_size_content_modification_is_detected() {
    let f = Fixture::new();
    base(&f);
    f.write("file", b"bbbb\n");
    check(&f, flags(false, true, false, false));
}

#[test]
fn metadata_only_touch_is_clean_and_never_rewrites_the_index() {
    let f = Fixture::new();
    base(&f);
    std::thread::sleep(Duration::from_millis(1100));
    f.write("file", b"aaaa\n");
    check(&f, flags(false, false, false, false));
}

#[test]
fn staged_only_and_unstaged_only_edits_are_distinct() {
    let f = Fixture::new();
    base(&f);
    f.write("file", b"staged\n");
    f.git(&["add", "file"]);
    check(&f, flags(true, false, false, false));
    f.write("other", b"unstaged\n");
    check(&f, flags(true, true, false, false));
}

#[test]
fn untracked_and_ignored_files() {
    let f = Fixture::new();
    f.write(".gitignore", b"*.log\n");
    base(&f);
    f.write("debug.log", b"ignored\n");
    check(&f, flags(false, false, false, false));
    f.write("new/file", b"untracked\n");
    check(&f, flags(false, false, true, false));
}

#[test]
fn staged_deletion_and_rename_are_staged() {
    let f = Fixture::new();
    base(&f);
    f.git(&["rm", "--quiet", "other"]);
    check(&f, flags(true, false, false, false));
    f.git(&["mv", "file", "renamed"]);
    check(&f, flags(true, false, false, false));
}

#[test]
fn conflicts_are_reported_only_as_conflicts() {
    let f = Fixture::new();
    base(&f);
    f.git(&["checkout", "--quiet", "-b", "theirs"]);
    f.write("file", b"theirs\n");
    f.git(&["commit", "--quiet", "-am", "theirs"]);
    f.git(&["checkout", "--quiet", "develop"]);
    f.write("file", b"ours\n");
    f.git(&["commit", "--quiet", "-am", "ours"]);
    let merge = f
        .git_command(&["merge", "--quiet", "theirs"])
        .output()
        .unwrap();
    assert!(!merge.status.success(), "fixture merge must conflict");
    check(&f, flags(false, false, false, true));
}

#[test]
fn symlink_target_change_is_a_modification() {
    let f = Fixture::new();
    std::os::unix::fs::symlink("file", f.path().join("link")).unwrap();
    base(&f);
    std::fs::remove_file(f.path().join("link")).unwrap();
    std::os::unix::fs::symlink("other", f.path().join("link")).unwrap();
    check(&f, flags(false, true, false, false));
}

#[test]
fn gitlink_checkout_movement_is_modified_but_child_dirt_is_not_folded_in() {
    let f = Fixture::new();
    let child = f.init_at("child");
    let c1 = f.commit_at(&child, "c1");
    f.write(
        ".gitmodules",
        b"[submodule \"child\"]\n\tpath = child\n\turl = ../child\n",
    );
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &c1, "child");
    f.commit("root");
    // Child content is dirty but HEAD still matches the gitlink: parent stays clean,
    // and the nested checkout is not an untracked directory.
    f.write("child/scratch", b"dirty child\n");
    check(&f, flags(false, false, false, false));
    // Child HEAD moves: the parent sees a modified gitlink.
    f.commit_at(&child, "c2");
    check(&f, flags(false, true, false, false));
    // The child's own status still shows its untracked file.
    assert_eq!(present(&native(&child)), flags(false, false, true, false));
}

#[test]
fn external_helpers_never_run_and_active_filters_make_status_unavailable() {
    let f = Fixture::new();
    base(&f);
    let command = "printf forbidden > helper-executed; cat";
    for key in [
        "filter.sentinel.clean",
        "filter.sentinel.smudge",
        "filter.sentinel.process",
        "core.fsmonitor",
        "diff.sentinel.textconv",
    ] {
        f.git(&["config", key, command]);
    }
    // Configured but unused drivers leave status supported.
    f.write("file", b"changed\n");
    assert_eq!(present(&native(f.path())), flags(false, true, false, false));
    assert!(!f.path().join("helper-executed").exists());
    // An indexed path selecting the driver cannot be compared without running it.
    // Worktree attributes apply directly; staging them would let fixture Git itself
    // run the configured fsmonitor command and create the marker.
    f.write(".gitattributes", b"file filter=sentinel\n");
    assert!(!f.path().join("helper-executed").exists());
    let error = native_with(f.path(), token()).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Unsupported);
    assert!(error.message.contains("external conversion"), "{error}");
    assert!(!f.path().join("helper-executed").exists());
}

#[test]
fn cancellation_and_deadline_are_honoured_before_any_work() {
    let f = Fixture::new();
    base(&f);
    f.write("file", b"changed\n");
    let cancelled = token();
    cancelled.cancel();
    assert_eq!(
        native_with(f.path(), cancelled).unwrap_err().kind,
        ErrorKind::Cancelled
    );
    let expired = Stop::new(Instant::now());
    assert_eq!(
        native_with(f.path(), expired).unwrap_err().kind,
        ErrorKind::Deadline
    );
}

#[test]
fn bare_and_missing_worktrees_are_not_reported_clean() {
    let f = Fixture::new();
    base(&f);
    let bare = f.path().join("bare.git");
    f.git(&["clone", "--quiet", "--bare", ".", bare.to_str().unwrap()]);
    assert_eq!(
        native_with(&bare, token()).unwrap_err().kind,
        ErrorKind::Unsupported
    );
    let missing = f.path().join("does-not-exist");
    assert!(native_in(&missing, f.path(), token()).is_err());
}

#[test]
fn counts_match_git_porcelain_lines() {
    let f = Fixture::new();
    for name in ["a", "b", "c", "d", "e"] {
        f.write(name, b"one\n");
    }
    f.git(&["add", "."]);
    f.commit("base");
    // Three unstaged edits, one of them also staged with a further edit.
    for name in ["a", "b", "c"] {
        f.write(name, b"two\n");
    }
    f.git(&["add", "c"]);
    f.write("c", b"three\n");
    // Two staged changes: a deletion and a new file.
    f.git(&["rm", "--quiet", "d"]);
    f.write("new", b"new\n");
    f.git(&["add", "new"]);
    // Two untracked files and one untracked directory with two files (one entry).
    f.write("u1", b"u\n");
    f.write("u2", b"u\n");
    f.write("dir/x", b"x\n");
    f.write("dir/y", b"y\n");
    let got = native(f.path());
    assert_eq!(got, oracle(&f, f.path()), "native counts differ from git");
    assert_eq!(
        (got.staged, got.modified, got.untracked, got.conflicts),
        (3, 3, 3, 0)
    );
}

/// The listed working changes match `git status --porcelain` path for path: staged
/// (X column), unstaged (Y column), untracked (`??`, collapsed directories with `/`).
#[test]
fn working_changes_list_the_same_paths_as_git_status() {
    use superwatch_core::model::WorkingChange;
    let f = Fixture::new();
    f.write("keep.txt", b"k\n");
    f.write("edit.txt", b"e\n");
    f.write("drop.txt", b"d\n");
    f.write("both.txt", b"b\n");
    f.git(&["add", "."]);
    f.commit("base");
    f.write("edit.txt", b"e2\n");
    std::fs::remove_file(f.path().join("drop.txt")).unwrap();
    f.write("added.txt", b"new\n");
    f.git(&["add", "added.txt"]);
    f.write("both.txt", b"b2\n");
    f.git(&["add", "both.txt"]);
    f.write("both.txt", b"b3\n");
    f.write("loose.txt", b"u\n");
    f.write("newdir/a.txt", b"a\n");
    f.write("newdir/b.txt", b"b\n");

    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let before = support::bytes_manifest(f.path());
    let read = engine
        .submit(f.path(), token(), move |ctx| {
            ctx.handle().working_changes(ctx.stop())
        })
        .and_then(|pending| pending.wait())
        .unwrap();
    assert_eq!(
        before,
        support::bytes_manifest(f.path()),
        "listing changed repository bytes"
    );
    assert_eq!(read.head, Some(f.git(&["rev-parse", "HEAD"])));
    assert!(!read.truncated);

    let porcelain = f.git(&["status", "--porcelain=v1", "--untracked-files=normal"]);
    let mut expected: Vec<(String, bool, bool)> = porcelain
        .lines()
        .map(|line| {
            let (x, y) = (line.as_bytes()[0], line.as_bytes()[1]);
            let path = line[3..].to_owned();
            if x == b'?' {
                (path, false, true)
            } else {
                (path, x != b' ', y != b' ')
            }
        })
        .collect();
    expected.sort();
    let mut native: Vec<(String, bool, bool)> = read
        .files
        .iter()
        .map(|f| (f.path.clone(), f.staged, f.unstaged))
        .collect();
    native.sort();
    assert_eq!(native, expected);

    let kind = |p: &str| read.files.iter().find(|f| f.path == p).unwrap().change;
    assert_eq!(kind("edit.txt"), WorkingChange::Modified);
    assert_eq!(kind("drop.txt"), WorkingChange::Deleted);
    assert_eq!(kind("added.txt"), WorkingChange::Added);
    assert_eq!(kind("both.txt"), WorkingChange::Modified);
    assert_eq!(kind("loose.txt"), WorkingChange::Untracked);
    assert_eq!(kind("newdir/"), WorkingChange::Untracked);
}

fn working(path: &Path) -> superwatch_core::read::WorkingChangesRead {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    engine
        .submit(path, token(), move |ctx| {
            ctx.handle().working_changes(ctx.stop())
        })
        .and_then(|pending| pending.wait())
        .unwrap()
}

/// B: a moved submodule is listed as a submodule entry (never a plain file).
#[test]
fn a_moved_gitlink_is_listed_as_a_submodule() {
    use superwatch_core::model::WorkingEntry;
    let f = Fixture::new();
    let child = f.init_at("child");
    let c1 = f.commit_at(&child, "c1");
    f.write(
        ".gitmodules",
        b"[submodule \"child\"]\n\tpath = child\n\turl = ../child\n",
    );
    f.write("plain.txt", b"p\n");
    f.git(&["add", ".gitmodules", "plain.txt"]);
    f.record_gitlink(f.path(), &c1, "child");
    f.commit("root");
    f.commit_at(&child, "c2");
    f.write("plain.txt", b"p2\n");
    let read = working(f.path());
    let find = |p: &str| {
        read.files
            .iter()
            .find(|w| w.path == p)
            .unwrap_or_else(|| panic!("{p} listed"))
    };
    assert_eq!(find("child").entry, WorkingEntry::Submodule);
    assert_eq!(find("plain.txt").entry, WorkingEntry::File);
}

/// C: names that are legal here (a colon second, a backslash) are listed and the
/// response still validates.
#[test]
fn unusual_but_legal_names_are_listed_and_valid() {
    use superwatch_core::model::{Validate, WorkingChanges};
    let f = Fixture::new();
    f.write("keep.txt", b"k\n");
    f.git(&["add", "."]);
    f.commit("base");
    f.write("a:b.txt", b"x\n");
    f.write("notes\\old.md", b"y\n");
    let read = working(f.path());
    let mut paths: Vec<&str> = read.files.iter().map(|w| w.path.as_str()).collect();
    paths.sort();
    assert_eq!(paths, ["a:b.txt", "notes\\old.md"]);
    let response = WorkingChanges {
        version: 1,
        generation: 1,
        repo_id: "r".into(),
        checkout_id: "r#main".into(),
        head: read.head.clone(),
        workdir: Some(".".into()),
        files: read.files.clone(),
        truncated: read.truncated,
    };
    response.validate().unwrap();
}

/// I: exactly the limit is complete; one more is truncated.
#[test]
fn truncated_means_more_than_the_limit_changed() {
    use superwatch_core::status::MAX_LISTED;
    for (count, truncated) in [(MAX_LISTED, false), (MAX_LISTED + 1, true)] {
        let f = Fixture::new();
        f.write("keep.txt", b"k\n");
        f.git(&["add", "."]);
        f.commit("base");
        for i in 0..count {
            f.write(&format!("u{i:05}.txt"), b"u\n");
        }
        let read = working(f.path());
        assert_eq!(read.truncated, truncated, "{count} changed paths");
        assert_eq!(read.files.len(), MAX_LISTED.min(count));
    }
}

/// Second review #5: a submodule in conflict (both sides moved it) is a submodule.
#[test]
fn a_conflicted_gitlink_is_listed_as_a_submodule() {
    use superwatch_core::model::{WorkingChange, WorkingEntry};
    let f = Fixture::new();
    let child = f.init_at("child");
    let base = f.commit_at(&child, "c-base");
    f.git_at(&child, &["checkout", "--quiet", "-b", "left"]);
    let left = f.commit_at(&child, "c-left");
    f.git_at(&child, &["checkout", "--quiet", "-b", "right", &base]);
    let right = f.commit_at(&child, "c-right");
    f.write(
        ".gitmodules",
        b"[submodule \"child\"]\n\tpath = child\n\turl = ../child\n",
    );
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &base, "child");
    f.commit("root");
    f.git(&["checkout", "--quiet", "-b", "theirs"]);
    f.record_gitlink(f.path(), &left, "child");
    f.commit("left");
    f.git(&["checkout", "--quiet", "develop"]);
    f.record_gitlink(f.path(), &right, "child");
    f.commit("right");
    // Divergent submodule commits cannot be merged: a gitlink conflict.
    let _ = f
        .git_command(&["merge", "--no-edit", "theirs"])
        .current_dir(f.path())
        .output();
    assert!(
        f.git(&["ls-files", "--unmerged"]).contains("child"),
        "the gitlink is in conflict"
    );
    let read = working(f.path());
    let child_entry = read
        .files
        .iter()
        .find(|w| w.path == "child")
        .expect("child listed");
    assert_eq!(child_entry.change, WorkingChange::Conflicted);
    assert_eq!(child_entry.entry, WorkingEntry::Submodule);
}
