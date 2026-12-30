mod support;

use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    error::{CoreResult, ErrorKind},
    model::ContentEntry,
    model::{ChangeKind, EngineOptions, EntryType},
    read::{
        CommitDetailsRead, FileContentRead, GixAdapter, RepoHandle, MAX_CONTENT_BYTES,
        MAX_STAT_BLOB_BYTES,
    },
    service::Service,
    stop::Stop,
};
use support::Fixture;

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(30))
}

/// Native details inside a byte-manifest window: the read must not change any file.
fn details_with(path: &Path, oid: &str, stop: Stop) -> CoreResult<CommitDetailsRead> {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let before = support::bytes_manifest(path);
    let wanted = oid.to_owned();
    let result = engine
        .submit(path, token(), move |ctx| {
            ctx.handle().commit_details(&wanted, None, &stop)
        })
        .and_then(|pending| pending.wait());
    assert_eq!(
        before,
        support::bytes_manifest(path),
        "details changed repository bytes"
    );
    result
}

fn details(path: &Path, oid: &str) -> CommitDetailsRead {
    details_with(path, oid, token()).unwrap()
}

type Stat = (Option<u64>, Option<u64>);

/// `git diff --numstat` against the first parent (or the empty tree), no renames,
/// histogram algorithm, no textconv. Binary files report `-`.
fn oracle(f: &Fixture, oid: &str) -> BTreeMap<String, Stat> {
    let parents = f.git(&["rev-list", "--parents", "-n", "1", oid]);
    let base = parents
        .split(' ')
        .nth(1)
        .map(str::to_owned)
        .unwrap_or_else(|| f.git(&["hash-object", "-t", "tree", "/dev/null"]));
    let out = f.git(&[
        "diff",
        "--numstat",
        "--no-renames",
        "--histogram",
        "--no-textconv",
        "--no-ext-diff",
        "--ignore-submodules=none",
        &base,
        oid,
    ]);
    out.lines()
        .map(|line| {
            let mut parts = line.splitn(3, '\t');
            let add = parts.next().unwrap().parse().ok();
            let del = parts.next().unwrap().parse().ok();
            (parts.next().unwrap().to_owned(), (add, del))
        })
        .collect()
}

fn native_stats(read: &CommitDetailsRead) -> BTreeMap<String, Stat> {
    read.files
        .iter()
        .map(|f| (f.path.clone(), (f.additions, f.deletions)))
        .collect()
}

#[test]
fn signatures_message_and_root_commit_files_match_git() {
    let f = Fixture::new();
    f.write("a.txt", b"one\ntwo\nthree\n");
    f.write("dir/nested/b.txt", b"b\n");
    f.git(&["add", "."]);
    f.git(&[
        "-c",
        "user.name=Ada Lovelace",
        "-c",
        "user.email=ada@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Root subject\n\nBody line one\nBody line two\n",
    ]);
    let oid = f.git(&["rev-parse", "HEAD"]);
    let read = details(f.path(), &oid);
    assert_eq!(read.author.name, "Ada Lovelace");
    assert_eq!(read.author.email, "ada@example.invalid");
    assert_eq!(
        read.author.time.to_string(),
        f.git(&["log", "-1", "--format=%at", &oid])
    );
    assert_eq!(
        read.committer.time.to_string(),
        f.git(&["log", "-1", "--format=%ct", &oid])
    );
    assert_eq!(read.message, "Root subject\n\nBody line one\nBody line two");
    assert!(read.parents.is_empty());
    assert_eq!(read.compared_to, None);
    assert!(read.files.iter().all(|f| f.change == ChangeKind::Added));
    assert_eq!(native_stats(&read), oracle(&f, &oid));
}

#[test]
fn modified_deleted_binary_link_large_and_submodule_changes_match_git() {
    let f = Fixture::new();
    f.write("a.txt", b"one\ntwo\nthree\nfour\n");
    f.write("gone.txt", b"x\ny\n");
    f.write("image.bin", b"PNG\0\x01\x02");
    f.write("big.txt", &[b'a'; 10]);
    f.git(&["add", "."]);
    f.commit("base");
    let sub = f.commit("sub tip");
    f.write("a.txt", b"one\nTWO\nthree\nfour\nfive\nsix\n");
    std::fs::remove_file(f.path().join("gone.txt")).unwrap();
    f.write("image.bin", b"PNG\0\x09");
    f.write("new/added.txt", b"hello\n");
    let mut big = b"line\n".repeat(MAX_STAT_BLOB_BYTES / 5 + 10);
    big.push(b'\n');
    f.write("big.txt", &big);
    #[cfg(unix)]
    std::os::unix::fs::symlink("a.txt", f.path().join("link")).unwrap();
    f.git(&["add", "-A"]);
    f.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{sub},vendor/mod"),
    ]);
    let oid = f.commit("change everything");
    let read = details(f.path(), &oid);
    let by_path: BTreeMap<_, _> = read.files.iter().map(|f| (f.path.as_str(), f)).collect();

    assert_eq!(by_path["gone.txt"].change, ChangeKind::Deleted);
    assert_eq!(by_path["new/added.txt"].change, ChangeKind::Added);
    assert_eq!(by_path["a.txt"].change, ChangeKind::Modified);
    assert!(by_path["image.bin"].binary);
    assert_eq!(by_path["vendor/mod"].entry, EntryType::Submodule);
    assert_eq!(
        (
            by_path["vendor/mod"].additions,
            by_path["vendor/mod"].deletions
        ),
        (None, None)
    );
    // Over the per-blob limit: listed, but not counted.
    assert_eq!(
        (by_path["big.txt"].additions, by_path["big.txt"].deletions),
        (None, None)
    );
    #[cfg(unix)]
    assert_eq!(by_path["link"].entry, EntryType::Link);

    let mut expected = oracle(&f, &oid);
    // Git counts the large file and reports submodules as one-line changes; the native
    // read deliberately leaves both uncounted.
    expected.insert("big.txt".into(), (None, None));
    expected.insert("vendor/mod".into(), (None, None));
    assert_eq!(native_stats(&read), expected);
    assert_eq!(
        read.compared_to.as_deref(),
        Some(f.git(&["rev-parse", &format!("{oid}^")]).as_str())
    );
}

#[test]
fn merge_commits_compare_against_the_first_parent() {
    let f = Fixture::new();
    f.write("shared.txt", b"base\n");
    f.git(&["add", "."]);
    f.commit("base");
    f.git(&["switch", "--quiet", "-c", "side"]);
    f.write("side.txt", b"side\n");
    f.git(&["add", "."]);
    f.commit("side work");
    f.git(&["switch", "--quiet", "develop"]);
    f.write("main.txt", b"main\nmore\n");
    f.git(&["add", "."]);
    f.commit("main work");
    f.git(&["merge", "--quiet", "--no-ff", "--no-edit", "side"]);
    let merge = f.git(&["rev-parse", "HEAD"]);
    let read = details(f.path(), &merge);
    assert_eq!(read.parents.len(), 2);
    assert_eq!(read.compared_to.as_deref(), Some(read.parents[0].as_str()));
    assert_eq!(native_stats(&read), oracle(&f, &merge));
    assert_eq!(native_stats(&read).keys().collect::<Vec<_>>(), ["side.txt"]);
}

#[test]
fn missing_non_commit_and_cancelled_reads_fail_cleanly() {
    let f = Fixture::new();
    f.write("a.txt", b"a\n");
    f.git(&["add", "."]);
    f.commit("one");
    let blob = f.git(&["rev-parse", "HEAD:a.txt"]);
    let missing = "0".repeat(40);
    assert_eq!(
        details_with(f.path(), &missing, token()).unwrap_err().kind,
        ErrorKind::MissingObject
    );
    assert_eq!(
        details_with(f.path(), &blob, token()).unwrap_err().kind,
        ErrorKind::InvalidRevision
    );
    let head = f.git(&["rev-parse", "HEAD"]);
    let expired = Stop::new(Instant::now());
    assert!(details_with(f.path(), &head, expired)
        .unwrap_err()
        .kind
        .is_interruption());
}

fn call(service: &Service, id: &str, request: Value) -> Value {
    let admitted = service.admit(id, &request.to_string()).unwrap();
    serde_json::from_str(&service.execute(admitted)).unwrap()
}

#[test]
fn the_service_serves_details_only_for_the_current_generation() {
    let f = Fixture::new();
    f.write("a.txt", b"a\n");
    f.git(&["add", "."]);
    let oid = f.commit("one");
    let service = Service::new(&EngineOptions::default()).unwrap();
    let registered = call(
        &service,
        "r",
        json!({"version":1,"generation":0,"op":"registerRoot","path":f.path()}),
    );
    assert!(registered["data"]["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("commitDetails")));
    let root = registered["data"]["rootId"].as_str().unwrap().to_owned();
    let snapshot = call(
        &service,
        "s",
        json!({"version":1,"generation":4,"op":"snapshot","rootId":root,
        "revision":"HEAD","policies":[],"deadlineMs":30000}),
    );
    let repo = &snapshot["data"]["repositories"][0];
    let (repo_id, checkout_id) = (repo["id"].clone(), repo["checkouts"][0]["id"].clone());
    let request = |generation: u64| {
        json!({"version":1,"generation":generation,"op":"commitDetails","rootId":root,
        "repoId":repo_id,"checkoutId":checkout_id,"oid":oid,"base":null,"deadlineMs":30000})
    };
    let ok = call(&service, "d", request(4));
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["data"]["files"][0]["path"], "a.txt");
    assert_eq!(ok["data"]["files"][0]["additions"], 1);
    superwatch_core::model::parse_response(&ok.to_string()).unwrap();
    let stale = call(&service, "d2", request(3));
    assert_eq!(stale["error"]["code"], "changedDuringRefresh", "{stale}");
    let bad = service.admit(
        "d3",
        &json!({"version":1,"generation":4,"op":"commitDetails","rootId":root,
        "repoId":repo_id,"checkoutId":checkout_id,"oid":"HEAD","base":null,"deadlineMs":30000})
        .to_string(),
    );
    assert!(bad.is_err());
}

#[test]
fn oversized_author_names_and_subjects_are_clipped_so_responses_still_decode() {
    let f = Fixture::new();
    f.write("a.txt", b"a\n");
    f.git(&["add", "."]);
    let name = "名".repeat(5_000);
    let subject = "s".repeat(70_000);
    f.git(&[
        "-c",
        &format!("user.name={name}"),
        "commit",
        "--quiet",
        "-m",
        &subject,
    ]);
    let oid = f.git(&["rev-parse", "HEAD"]);
    let read = details(f.path(), &oid);
    assert!(read.author.name.encode_utf16().count() <= 4096);
    assert!(read.author.name.ends_with('…'));

    let service = Service::new(&EngineOptions::default()).unwrap();
    let root = call(
        &service,
        "r",
        json!({"version":1,"generation":0,"op":"registerRoot","path":f.path()}),
    )["data"]["rootId"]
        .as_str()
        .unwrap()
        .to_owned();
    let snapshot = call(
        &service,
        "s",
        json!({"version":1,"generation":1,"op":"snapshot","rootId":root,
        "revision":"HEAD","policies":[],"deadlineMs":30000}),
    );
    let repo = &snapshot["data"]["repositories"][0];
    let history = call(
        &service,
        "h",
        json!({"version":1,"generation":1,"op":"history","rootId":root,
        "repoId":repo["id"],"checkoutId":repo["checkouts"][0]["id"],"mode":"recent","count":5,"radius":0,
        "scanLimit":100,"deadlineMs":30000,"continuation":null}),
    );
    assert_eq!(history["ok"], true);
    // The response passes the same limits the TypeScript decoder enforces.
    superwatch_core::model::parse_response(&history.to_string()).unwrap();
    let commit = &history["data"]["commits"][0];
    assert!(commit["author"].as_str().unwrap().encode_utf16().count() <= 4096);
    assert!(commit["subject"].as_str().unwrap().encode_utf16().count() <= 65_536);
}

fn content(path: &Path, oid: &str, at: &str) -> CoreResult<FileContentRead> {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let before = support::bytes_manifest(path);
    let (wanted, file) = (oid.to_owned(), at.to_owned());
    let result = engine
        .submit(path, token(), move |ctx| {
            ctx.handle().file_content(&wanted, &file, &token())
        })
        .and_then(|pending| pending.wait());
    assert_eq!(
        before,
        support::bytes_manifest(path),
        "file content changed repository bytes"
    );
    result
}

#[test]
fn file_content_matches_git_for_files_links_submodules_and_missing_paths() {
    let f = Fixture::new();
    f.write("dir/a.txt", "héllo\nwörld\n".as_bytes());
    f.write("image.bin", b"PNG\0\x01");
    f.git(&["add", "."]);
    let sub = f.commit("one");
    #[cfg(unix)]
    std::os::unix::fs::symlink("dir/a.txt", f.path().join("link")).unwrap();
    f.git(&["add", "-A"]);
    f.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("160000,{sub},vendor/mod"),
    ]);
    let oid = f.commit("two");

    let text = content(f.path(), &oid, "dir/a.txt").unwrap();
    assert_eq!(text.entry, ContentEntry::File);
    assert_eq!(
        text.text.as_deref().unwrap(),
        f.git(&["cat-file", "-p", &format!("{oid}:dir/a.txt")]) + "\n"
    );
    assert_eq!(
        text.size.to_string(),
        f.git(&["cat-file", "-s", &format!("{oid}:dir/a.txt")])
    );
    assert!(!text.truncated && !text.binary);

    let binary = content(f.path(), &oid, "image.bin").unwrap();
    assert!(binary.binary);
    assert_eq!(binary.text, None);

    let module = content(f.path(), &oid, "vendor/mod").unwrap();
    assert_eq!(module.entry, ContentEntry::Submodule);
    assert_eq!(
        module.text.as_deref(),
        Some(format!("Subproject commit {sub}\n").as_str())
    );

    #[cfg(unix)]
    {
        let link = content(f.path(), &oid, "link").unwrap();
        assert_eq!(link.entry, ContentEntry::Link);
        assert_eq!(link.text.as_deref(), Some("dir/a.txt"));
    }
    // The older commit has no such path: an added file's left side.
    let gone = content(f.path(), &sub, "vendor/mod").unwrap();
    assert_eq!(gone.entry, ContentEntry::Missing);
    assert_eq!(gone.text, None);
    assert_eq!(
        content(f.path(), &oid, "dir/nope.txt").unwrap().entry,
        ContentEntry::Missing
    );
    assert_eq!(
        content(f.path(), &oid, "dir").unwrap_err().kind,
        ErrorKind::InvalidRequest,
        "a directory is not a file"
    );
}

#[test]
fn large_file_content_is_cut_at_a_character_boundary() {
    let f = Fixture::new();
    let big = "名".repeat(MAX_CONTENT_BYTES / 3 + 100);
    f.write("big.txt", big.as_bytes());
    f.git(&["add", "."]);
    let oid = f.commit("big");
    let read = content(f.path(), &oid, "big.txt").unwrap();
    assert!(read.truncated);
    let text = read.text.unwrap();
    assert!(text.len() <= MAX_CONTENT_BYTES);
    assert!(big.starts_with(&text));
    assert_eq!(read.size, big.len() as u64);
}

#[test]
fn file_content_requests_reject_escaping_paths_and_need_the_current_generation() {
    let f = Fixture::new();
    f.write("a.txt", b"a\n");
    // Legal names that the working-tree list shows (second review, finding 3).
    f.write("a:b.txt", b"colon\n");
    f.write("notes\\old.md", b"backslash\n");
    f.git(&["add", "."]);
    let oid = f.commit("one");
    let service = Service::new(&EngineOptions::default()).unwrap();
    let registered = call(
        &service,
        "r",
        json!({"version":1,"generation":0,"op":"registerRoot","path":f.path()}),
    );
    assert!(registered["data"]["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("fileContent")));
    let root = registered["data"]["rootId"].as_str().unwrap().to_owned();
    let snapshot = call(
        &service,
        "s",
        json!({"version":1,"generation":2,"op":"snapshot","rootId":root,
        "revision":"HEAD","policies":[],"deadlineMs":30000}),
    );
    let repo = &snapshot["data"]["repositories"][0];
    let request = |generation: u64, path: &str| {
        json!({"version":1,"generation":generation,"op":"fileContent",
        "rootId":root,"repoId":repo["id"],"checkoutId":repo["checkouts"][0]["id"],"oid":oid,"path":path,"deadlineMs":30000})
    };
    let ok = call(&service, "c", request(2, "a.txt"));
    assert_eq!(ok["data"]["text"], "a\n", "{ok}");
    superwatch_core::model::parse_response(&ok.to_string()).unwrap();
    for (name, text) in [("a:b.txt", "colon\n"), ("notes\\old.md", "backslash\n")] {
        let read = call(&service, "n", request(2, name));
        assert_eq!(read["data"]["text"], text, "{name}: {read}");
        superwatch_core::model::parse_response(&read.to_string()).unwrap();
    }
    for bad in ["../a.txt", "/etc/passwd", ".", "a//b", ""] {
        assert!(
            service.admit("x", &request(2, bad).to_string()).is_err(),
            "{bad} must be rejected"
        );
    }
    let stale = call(&service, "c2", request(1, "a.txt"));
    assert_eq!(stale["error"]["code"], "changedDuringRefresh");
}

#[test]
fn comparing_two_commits_matches_git_diff_between_them() {
    let f = Fixture::new();
    f.write("a.txt", b"one\ntwo\n");
    f.write("gone.txt", b"bye\n");
    f.git(&["add", "."]);
    let first = f.commit("first");
    f.write("a.txt", b"one\n2\nthree\n");
    f.git(&["rm", "--quiet", "gone.txt"]);
    f.git(&["add", "."]);
    f.commit("second");
    f.write("new.txt", b"n\n");
    f.git(&["add", "."]);
    let third = f.commit("third");
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let (wanted, base) = (third.clone(), first.clone());
    let read = engine
        .submit(f.path(), token(), move |ctx| {
            ctx.handle()
                .commit_details(&wanted, Some(&base), ctx.stop())
        })
        .and_then(|pending| pending.wait())
        .unwrap();
    assert_eq!(read.compared_to.as_deref(), Some(first.as_str()));
    let out = f.git(&[
        "diff",
        "--numstat",
        "--no-renames",
        "--histogram",
        "--no-textconv",
        "--no-ext-diff",
        &first,
        &third,
    ]);
    let oracle: BTreeMap<String, Stat> = out
        .lines()
        .map(|line| {
            let mut parts = line.splitn(3, '\t');
            let add = parts.next().unwrap().parse().ok();
            let del = parts.next().unwrap().parse().ok();
            (parts.next().unwrap().to_owned(), (add, del))
        })
        .collect();
    assert_eq!(native_stats(&read), oracle);
    assert_eq!(oracle.len(), 3);
}

#[test]
fn the_service_lists_working_changes_with_a_root_relative_workdir() {
    let f = Fixture::new();
    f.write("a.txt", b"a\n");
    f.git(&["add", "."]);
    f.commit("one");
    f.write("a.txt", b"b\n");
    f.write("new.txt", b"n\n");
    let service = Service::new(&EngineOptions::default()).unwrap();
    let registered = call(
        &service,
        "r",
        json!({"version":1,"generation":0,"op":"registerRoot","path":f.path()}),
    );
    assert!(registered["data"]["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("workingChanges")));
    let root = registered["data"]["rootId"].as_str().unwrap().to_owned();
    let snapshot = call(
        &service,
        "s",
        json!({"version":1,"generation":2,"op":"snapshot","rootId":root,
        "revision":"HEAD","policies":[],"deadlineMs":30000}),
    );
    let repo = &snapshot["data"]["repositories"][0];
    let (repo_id, checkout_id) = (repo["id"].clone(), repo["checkouts"][0]["id"].clone());
    let request = |generation: u64| {
        json!({"version":1,"generation":generation,"op":"workingChanges","rootId":root,
        "repoId":repo_id,"checkoutId":checkout_id,"deadlineMs":30000})
    };
    let ok = call(&service, "w", request(2));
    assert_eq!(ok["ok"], true, "{ok}");
    assert_eq!(ok["data"]["workdir"], ".");
    let paths: Vec<&str> = ok["data"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, ["a.txt", "new.txt"]);
    superwatch_core::model::parse_response(&ok.to_string()).unwrap();
    let stale = call(&service, "w2", request(1));
    assert_eq!(stale["error"]["code"], "changedDuringRefresh", "{stale}");
}
