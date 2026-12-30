mod support;

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    error::ErrorKind,
    history::{
        read_history, ContinuationKey, ContinuationStore, HistoryRead, HistoryRequest,
        DEFAULT_SCAN_LIMIT,
    },
    model::{EngineOptions, HistoryBoundary, HistoryMode},
    read::GixAdapter,
    stop::Stop,
};
use support::Fixture;

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(30))
}

fn recent(count: usize) -> HistoryRequest {
    HistoryRequest {
        mode: HistoryMode::Recent,
        count,
        radius: 5,
        scan_limit: DEFAULT_SCAN_LIMIT,
        pointer: None,
        base_ref: "origin/develop".into(),
        captured_tips: None,
    }
}

fn pointer(oid: &str, radius: usize, scan_limit: usize) -> HistoryRequest {
    HistoryRequest {
        mode: HistoryMode::Pointer,
        count: 20,
        radius,
        scan_limit,
        pointer: Some(oid.to_owned()),
        base_ref: "origin/develop".into(),
        captured_tips: None,
    }
}

fn read(f: &Fixture, request: HistoryRequest, stop: Stop) -> Result<HistoryRead, ErrorKind> {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let before = support::bytes_manifest(f.path());
    let result = engine
        .submit(f.path(), stop, move |ctx| read_history(ctx, &request))
        .unwrap()
        .wait()
        .map_err(|e| e.kind);
    assert_eq!(
        before,
        support::bytes_manifest(f.path()),
        "history wrote files"
    );
    result
}

fn ok(f: &Fixture, request: HistoryRequest) -> HistoryRead {
    let h = read(f, request, token()).unwrap();
    assert_invariants(f, &h);
    h
}

/// Every returned child precedes its returned parents, and parent lists match Git.
fn assert_invariants(f: &Fixture, h: &HistoryRead) {
    let row: HashMap<&str, usize> = h
        .commits
        .iter()
        .enumerate()
        .map(|(i, c)| (c.oid.as_str(), i))
        .collect();
    for (i, commit) in h.commits.iter().enumerate() {
        for parent in &commit.parents {
            if let Some(&p) = row.get(parent.as_str()) {
                assert!(i < p, "{} must precede parent {parent}", commit.oid);
            }
        }
        // Git presents shallow boundary commits as parentless; the engine keeps the
        // recorded parents (reported in the frontier) so continuation stubs can be drawn.
        let shallow = std::fs::read_to_string(f.path().join(".git/shallow")).unwrap_or_default();
        if shallow.lines().any(|line| line == commit.oid) {
            assert!(commit.parents.iter().all(|p| h.frontier.contains(p)));
            continue;
        }
        let git = f.git(&["rev-list", "--parents", "-n", "1", &commit.oid]);
        let parents: Vec<_> = git.split_whitespace().skip(1).collect();
        assert_eq!(commit.parents, parents, "parent list of {}", commit.oid);
    }
}

fn dated(f: &Fixture, subject: &str, epoch: i64) -> String {
    let date = format!("@{epoch} +0000");
    let output = f
        .git_command(&["commit", "--quiet", "--allow-empty", "-m", subject])
        .env("GIT_COMMITTER_DATE", &date)
        .env("GIT_AUTHOR_DATE", &date)
        .output()
        .unwrap();
    assert!(output.status.success());
    f.git(&["rev-parse", "HEAD"])
}

fn oids(h: &HistoryRead) -> Vec<&str> {
    h.commits.iter().map(|c| c.oid.as_str()).collect()
}

#[test]
fn linear_history_returns_twenty_newest_rows() {
    let f = Fixture::new();
    let c: Vec<_> = (0..25)
        .map(|i| dated(&f, &format!("c{i}"), 1_000 + i))
        .collect();
    let h = ok(&f, recent(20));
    assert_eq!(h.commits.len(), 20);
    assert_eq!(h.commits[0].oid, c[24]);
    assert_eq!(h.commits[19].oid, c[5]);
    assert_eq!(h.collected, 25);
    assert_eq!(h.boundary, HistoryBoundary::Complete);
    assert_eq!(h.checkout_oid.as_deref(), Some(c[24].as_str()));
    assert!(h.commits[0].refs.contains(&"refs/heads/develop".to_owned()));
}

#[test]
fn merges_side_branches_and_octopus_keep_every_parent() {
    let f = Fixture::new();
    let fork = dated(&f, "fork", 1_000);
    let mut sides = Vec::new();
    for name in ["a", "b", "c"] {
        f.git(&["checkout", "--quiet", "-b", name, &fork]);
        sides.push(dated(&f, name, 1_100));
    }
    f.git(&["checkout", "--quiet", "develop"]);
    dated(&f, "main", 1_200);
    let octopus = f
        .git_command(&[
            "merge", "--quiet", "--no-ff", "-m", "octopus", "a", "b", "c",
        ])
        .env("GIT_COMMITTER_DATE", "@1300 +0000")
        .env("GIT_AUTHOR_DATE", "@1300 +0000")
        .output()
        .unwrap();
    assert!(octopus.status.success());
    let h = ok(&f, recent(20));
    let merge = &h.commits[0];
    assert_eq!(merge.parents.len(), 4, "octopus keeps all parents");
    for side in &sides {
        assert!(oids(&h).contains(&side.as_str()));
    }
}

#[test]
fn skewed_clocks_never_put_an_ancestor_tip_ahead_of_its_child() {
    let f = Fixture::new();
    let parent = dated(&f, "parent with a future clock", 9_000);
    f.git(&["tag", "-a", "release", "-m", "tag on the ancestor", &parent]);
    let child = dated(&f, "child with an older clock", 1_000);
    let h = ok(&f, recent(20));
    assert_eq!(oids(&h), [child.as_str(), parent.as_str()]);
    assert!(h.commits[1].refs.contains(&"refs/tags/release".to_owned()));
}

#[test]
fn separate_components_and_tag_only_commits_are_included() {
    let f = Fixture::new();
    let main = dated(&f, "main", 1_000);
    f.git(&["checkout", "--quiet", "--orphan", "other"]);
    let other = dated(&f, "other root", 1_100);
    let tagged = dated(&f, "only reachable from a tag", 1_200);
    f.git(&["tag", "lonely", &tagged]);
    f.git(&["reset", "--quiet", "--hard", &other]);
    f.git(&["checkout", "--quiet", "develop"]);
    let h = ok(&f, recent(20));
    for oid in [&main, &other, &tagged] {
        assert!(oids(&h).contains(&oid.as_str()), "missing {oid}");
    }
}

#[test]
fn non_commit_tags_are_diagnosed_not_used_as_tips() {
    let f = Fixture::new();
    f.write("file", b"x\n");
    f.git(&["add", "file"]);
    dated(&f, "one", 1_000);
    let blob = f.git(&["rev-parse", "HEAD:file"]);
    f.git(&["tag", "-a", "blob-tag", "-m", "blob", &blob]);
    let h = ok(&f, recent(20));
    assert_eq!(h.commits.len(), 1);
    assert!(
        h.issues.iter().any(|i| i.message.contains("blob-tag")),
        "{:?}",
        h.issues
    );
}

#[test]
fn pointer_window_is_a_prefix_through_radius_rows_below_the_pointer() {
    let f = Fixture::new();
    let c: Vec<_> = (0..30)
        .map(|i| dated(&f, &format!("c{i}"), 1_000 + i))
        .collect();
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[29]]);
    let h = ok(&f, pointer(&c[10], 5, DEFAULT_SCAN_LIMIT));
    // Rows newest-first: c29 is row 0, c10 is row 19, prefix ends 5 rows below it.
    assert_eq!(h.commits.len(), 25);
    assert_eq!(h.commits[19].oid, c[10]);
    assert_eq!(h.commits.last().unwrap().oid, c[5]);
    assert_eq!(h.pointer_oid.as_deref(), Some(c[10].as_str()));
}

#[test]
fn pointer_mode_marks_but_never_injects_the_checkout() {
    let f = Fixture::new();
    let base = dated(&f, "base", 1_000);
    f.git(&["update-ref", "refs/remotes/origin/develop", &base]);
    f.git(&["checkout", "--quiet", "-b", "feature"]);
    let feature = dated(&f, "feature only", 2_000);
    let h = ok(&f, pointer(&base, 5, DEFAULT_SCAN_LIMIT));
    assert!(
        !oids(&h).contains(&feature.as_str()),
        "checkout injected as a tip"
    );
    assert_eq!(h.checkout_oid, None);
    // In recent mode the checkout HEAD is a tip.
    let h = ok(&f, recent(20));
    assert_eq!(h.checkout_oid.as_deref(), Some(feature.as_str()));
}

#[test]
fn old_pointer_outside_the_scan_budget_is_metadata_only() {
    let f = Fixture::new();
    let c: Vec<_> = (0..12)
        .map(|i| dated(&f, &format!("c{i}"), 1_000 + i))
        .collect();
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[11]]);
    let h = ok(&f, pointer(&c[0], 5, 4));
    assert!(h.commits.is_empty(), "no unrelated latest-history graph");
    assert_eq!(h.pointer_oid.as_deref(), Some(c[0].as_str()));
    assert_eq!(h.boundary, HistoryBoundary::ScanLimit);
    assert!(!h.frontier.is_empty());
}

#[test]
fn scan_limit_reports_frontier_parents() {
    let f = Fixture::new();
    let c: Vec<_> = (0..10)
        .map(|i| dated(&f, &format!("c{i}"), 1_000 + i))
        .collect();
    let mut request = recent(20);
    request.scan_limit = 3;
    let h = ok(&f, request);
    assert_eq!(h.commits.len(), 3);
    assert_eq!(h.boundary, HistoryBoundary::ScanLimit);
    assert_eq!(h.frontier, [c[6].clone()]);
}

#[test]
fn shallow_and_missing_parents_are_distinct_boundaries() {
    let f = Fixture::new();
    let c: Vec<_> = (0..4)
        .map(|i| dated(&f, &format!("c{i}"), 1_000 + i))
        .collect();
    f.write(".git/shallow", format!("{}\n", c[2]).as_bytes());
    let h = ok(&f, recent(20));
    assert_eq!(oids(&h), [c[3].as_str(), c[2].as_str()]);
    assert_eq!(h.boundary, HistoryBoundary::Shallow);
    assert_eq!(h.frontier, [c[1].clone()]);

    std::fs::remove_file(f.path().join(".git/shallow")).unwrap();
    std::fs::remove_file(
        f.path()
            .join(".git/objects")
            .join(&c[1][..2])
            .join(&c[1][2..]),
    )
    .unwrap();
    let h = read(&f, recent(20), token()).unwrap();
    assert_eq!(h.boundary, HistoryBoundary::MissingObject);
    assert_eq!(h.frontier, [c[1].clone()]);
    assert_eq!(oids(&h), [c[3].as_str(), c[2].as_str()]);
}

#[test]
fn root_has_no_pointer_mode() {
    let f = Fixture::new();
    dated(&f, "one", 1_000);
    let mut request = recent(20);
    request.mode = HistoryMode::Pointer;
    assert_eq!(
        read(&f, request, token()).unwrap_err(),
        ErrorKind::Unsupported
    );
}

#[test]
fn cancellation_stops_history() {
    let f = Fixture::new();
    dated(&f, "one", 1_000);
    let stop = token();
    stop.cancel();
    assert_eq!(
        read(&f, recent(20), stop).unwrap_err(),
        ErrorKind::Cancelled
    );
}

#[test]
fn continuation_reuses_captured_tips_and_rejects_another_generation_or_mode() {
    let f = Fixture::new();
    let c: Vec<_> = (0..30)
        .map(|i| dated(&f, &format!("c{i}"), 1_000 + i))
        .collect();
    let first = ok(&f, recent(20));
    let key = ContinuationKey {
        root_id: "root".into(),
        repo_id: ".".into(),
        checkout_id: "main".into(),
        generation: 1,
        mode: HistoryMode::Recent,
    };
    let store = ContinuationStore::new(8);
    let token_id = store.issue(key.clone(), first.tips.clone(), first.commits.len());
    assert!(!token_id.contains('/'), "tokens carry no paths");

    // A new external commit must not leak into the continued page.
    dated(&f, "after capture", 5_000);
    let (tips, cursor) = store.resume(&token_id, &key).unwrap();
    let mut more = recent(cursor + 20);
    more.captured_tips = Some(tips);
    let page = ok(&f, more);
    assert_eq!(page.commits.len(), 30);
    assert_eq!(page.commits[0].oid, c[29]);
    assert_eq!(&oids(&page)[..20], &oids(&first)[..]);

    let other_generation = ContinuationKey {
        generation: 2,
        ..key.clone()
    };
    assert_eq!(
        store.resume(&token_id, &other_generation).unwrap_err().kind,
        ErrorKind::ChangedDuringRead
    );
    let other_mode = ContinuationKey {
        mode: HistoryMode::Pointer,
        ..key
    };
    assert!(store.resume(&token_id, &other_mode).is_err());
}
