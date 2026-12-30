//! A later snapshot reuses what only Git data decides, and never what files decide.
mod support;

use std::{
    path::Path,
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    model::{Checkout, EngineOptions},
    read::GixAdapter,
    snapshot::{snapshot, SnapshotRequest},
    stop::Stop,
};
use support::Fixture;

#[test]
fn unchanged_checkouts_are_reused_and_every_change_is_still_seen() {
    let fx = Fixture::new();
    let top = fx.init_at("top");
    std::fs::write(top.join(".gitignore"), "*.log\n").unwrap();
    std::fs::write(top.join("a.txt"), "a\n").unwrap();
    fx.git_at(&top, &["add", "."]);
    fx.git_at(&top, &["commit", "--quiet", "-m", "first"]);
    fx.git_at(&top, &["update-ref", "refs/remotes/origin/develop", "HEAD"]);
    fx.git_at(
        &top,
        &["worktree", "add", "--quiet", "-b", "work", "../work"],
    );
    let work = fx.path().join("work");
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let read = |top: &Path| -> Checkout {
        let request = SnapshotRequest {
            generation: 1,
            root_id: "root-1".into(),
            revision: "HEAD".into(),
            policies: vec![],
        };
        let stop = Stop::new(Instant::now() + Duration::from_secs(60));
        let result = snapshot(&engine, top, &request, &stop).unwrap();
        result.snapshot.repositories[0].checkouts[1].clone()
    };

    let first = read(&top);
    let hits = engine.reused();
    let again = read(&top);
    assert_eq!(again, first);
    assert!(
        engine.reused() > hits,
        "nothing changed: the Git-derived part is reused"
    );

    // Files leave Git's data alone: they must be walked every time.
    std::fs::write(work.join("a.txt"), "changed\n").unwrap();
    std::fs::write(work.join("notes.log"), "kept nowhere else").unwrap();
    let edited = read(&top);
    assert_eq!(edited.status.exact().unwrap().modified, 1);
    assert_eq!(edited.removal.unwrap().ignored, ["notes.log"]);

    fx.git_at(&work, &["commit", "--quiet", "-am", "more"]);
    let committed = read(&top);
    assert_eq!(committed.base.exact().unwrap().ahead, 1);
    assert!(!committed.removal.unwrap().head_on_remote);

    fx.git_at(&work, &["update-ref", "refs/remotes/origin/work", "HEAD"]);
    assert!(read(&top).removal.unwrap().head_on_remote);

    // A branch no checkout holds appears, and leaves once the base has it.
    let loose = || {
        let request = SnapshotRequest {
            generation: 1,
            root_id: "root-1".into(),
            revision: "HEAD".into(),
            policies: vec![],
        };
        let stop = Stop::new(Instant::now() + Duration::from_secs(60));
        let result = snapshot(&engine, &top, &request, &stop).unwrap();
        result.snapshot.repositories[0].loose_branches.clone()
    };
    assert!(loose().is_empty());
    fx.git_at(&top, &["branch", "later", "work"]);
    assert_eq!(loose()[0].name, "later");
    assert!(!loose()[0].merged);
    fx.git_at(&top, &["update-ref", "refs/remotes/origin/develop", "work"]);
    assert!(loose()[0].merged);
}

#[test]
fn an_outline_names_every_checkout_with_its_branch_and_nothing_else() {
    let fx = Fixture::new();
    let top = fx.init_at("top");
    fx.commit_at(&top, "first");
    fx.git_at(
        &top,
        &["worktree", "add", "--quiet", "-b", "work", "../work"],
    );
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let request = SnapshotRequest {
        generation: 1,
        root_id: "root-1".into(),
        revision: "HEAD".into(),
        policies: vec![],
    };
    let stop = Stop::new(Instant::now() + Duration::from_secs(60));
    let outline = superwatch_core::snapshot::outline(&engine, &top, &request, &stop).unwrap();
    assert!(outline.partial);
    let branches: Vec<_> = outline.repositories[0]
        .checkouts
        .iter()
        .map(|c| c.branch.exact().cloned().unwrap())
        .collect();
    assert_eq!(branches, ["develop", "work"]);
    assert!(outline.repositories[0].checkouts[1]
        .status
        .exact()
        .is_none());
}
