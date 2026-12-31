//! What removing a linked checkout would lose, by the rules of a careful cleanup script.
mod support;

use std::{
    path::Path,
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    model::{Checkout, EngineOptions, Removal},
    read::GixAdapter,
    snapshot::{snapshot, SnapshotRequest},
    stop::Stop,
};
use support::Fixture;

fn checkouts(top: &Path, repo: &str) -> Vec<Checkout> {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let request = SnapshotRequest {
        generation: 1,
        root_id: "root-1".into(),
        revision: "HEAD".into(),
        policies: vec![],
    };
    let stop = Stop::new(Instant::now() + Duration::from_secs(60));
    let result = snapshot(&engine, top, &request, &stop).unwrap();
    let found = result
        .snapshot
        .repositories
        .into_iter()
        .find(|r| r.relative_path == repo)
        .unwrap();
    found.checkouts
}

fn removal(list: &[Checkout], label: &str) -> Removal {
    let checkout = list.iter().find(|c| c.label == label).unwrap();
    checkout.removal.clone().expect("a linked checkout is read")
}

#[test]
fn a_worktree_says_whether_it_is_new_what_it_ignores_and_whether_its_patches_landed() {
    let fx = Fixture::new();
    let top = fx.init_at("top");
    std::fs::write(top.join(".gitignore"), "*.log\nnode_modules/\n").unwrap();
    std::fs::write(top.join("a.txt"), "one\ntwo\nthree\n").unwrap();
    fx.git_at(&top, &["add", "."]);
    fx.git_at(&top, &["commit", "--quiet", "-m", "first"]);
    let add = |branch: &str| {
        fx.git_at(
            &top,
            &[
                "worktree",
                "add",
                "--quiet",
                "-b",
                branch,
                &format!("../{branch}"),
            ],
        );
        fx.path().join(branch)
    };

    let new = add("new");
    std::fs::write(new.join("notes.log"), "kept nowhere else").unwrap();
    std::fs::create_dir_all(new.join("node_modules/x")).unwrap();
    std::fs::write(new.join("node_modules/x/y.js"), "rebuilt").unwrap();

    let landed = add("landed");
    std::fs::write(landed.join("a.txt"), "one\nTWO\nthree\n").unwrap();
    fx.git_at(&landed, &["commit", "--quiet", "-am", "shout"]);
    // The same patch reaches the base as another commit, on top of an unrelated one.
    std::fs::write(top.join("b.txt"), "b\n").unwrap();
    fx.git_at(&top, &["add", "b.txt"]);
    fx.git_at(&top, &["commit", "--quiet", "-m", "unrelated"]);
    fx.git_at(&top, &["cherry-pick", "landed"]);
    fx.git_at(&top, &["update-ref", "refs/remotes/origin/develop", "HEAD"]);

    let open = add("open");
    fx.commit_at(&open, "not anywhere yet");
    fx.git_at(
        &open,
        &["commit", "--quiet", "--allow-empty", "-m", "still not"],
    );
    std::fs::write(open.join("a.txt"), "other\n").unwrap();
    fx.git_at(&open, &["commit", "--quiet", "-am", "open work"]);

    let list = checkouts(&top, ".");
    assert_eq!(list[0].removal, None, "the main checkout is never removed");
    let new = removal(&list, "new");
    assert!(new.fresh, "no commit of its own: maybe work just started");
    assert_eq!(
        (new.ignored.clone(), new.ignored_count),
        (vec!["notes.log".to_owned()], 1)
    );
    let landed = removal(&list, "landed");
    assert!(!landed.fresh && landed.patch_merged && !landed.head_on_remote);
    let open = removal(&list, "open");
    assert!(!open.fresh && !open.patch_merged && !open.head_on_remote);
}

#[test]
fn a_clone_says_what_only_it_holds_stashes_and_other_branches() {
    let fx = Fixture::new();
    let library = fx.init_at("library");
    std::fs::write(library.join("f"), "f\n").unwrap();
    fx.git_at(&library, &["add", "f"]);
    fx.git_at(&library, &["commit", "--quiet", "-m", "library"]);
    let top = fx.init_at("top");
    let allow = |dir: &Path, args: &[&str]| {
        fx.git_at(
            dir,
            &[&["-c", "protocol.file.allow=always"][..], args].concat(),
        );
    };
    allow(
        &top,
        &[
            "submodule",
            "add",
            "--quiet",
            library.to_str().unwrap(),
            "core",
        ],
    );
    fx.git_at(&top, &["commit", "--quiet", "-m", "record core"]);
    fx.git_at(&top, &["worktree", "add", "--quiet", "--detach", "../eval"]);
    let eval = fx.path().join("eval");
    allow(&eval, &["submodule", "update", "--quiet", "--init"]);
    let inside = eval.join("core");

    let untouched = removal(&checkouts(&top, "core"), "eval");
    assert!(
        untouched.head_on_remote && !untouched.fresh,
        "as the update left it"
    );
    assert_eq!((untouched.stashes, untouched.unpushed_branches), (0, 0));

    fx.git_at(&inside, &["checkout", "--quiet", "-b", "side"]);
    fx.commit_at(&inside, "only on a side branch");
    fx.git_at(
        &inside,
        &["checkout", "--quiet", "--detach", "origin/develop"],
    );
    std::fs::write(inside.join("f"), "changed\n").unwrap();
    fx.git_at(&inside, &["stash", "push", "--quiet"]);

    let held = removal(&checkouts(&top, "core"), "eval");
    assert_eq!((held.stashes, held.unpushed_branches), (1, 1));
}

#[test]
fn a_repository_lists_the_local_branches_no_checkout_holds() {
    let fx = Fixture::new();
    let top = fx.init_at("top");
    fx.commit_at(&top, "first");
    fx.git_at(&top, &["update-ref", "refs/remotes/origin/develop", "HEAD"]);
    fx.git_at(&top, &["branch", "done"]);
    fx.git_at(&top, &["checkout", "--quiet", "-b", "half-done"]);
    fx.commit_at(&top, "work");
    fx.git_at(&top, &["checkout", "--quiet", "develop"]);
    fx.git_at(
        &top,
        &["worktree", "add", "--quiet", "-b", "held", "../held"],
    );

    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let request = SnapshotRequest {
        generation: 1,
        root_id: "root-1".into(),
        revision: "HEAD".into(),
        policies: vec![],
    };
    let stop = Stop::new(Instant::now() + Duration::from_secs(60));
    let result = snapshot(&engine, &top, &request, &stop).unwrap();
    let listed: Vec<_> = result.snapshot.repositories[0]
        .loose_branches
        .iter()
        .map(|b| (b.name.as_str(), b.merged))
        .collect();
    // `develop` is checked out in the main folder and `held` in its worktree.
    assert_eq!(listed, [("done", true), ("half-done", false)]);
    assert_eq!(
        result.snapshot.repositories[0].loose_branches[1].tip,
        fx.git_at(&top, &["rev-parse", "half-done"])
    );
}

#[test]
fn a_repository_says_when_it_was_last_fetched_from_any_of_its_worktrees() {
    let fx = Fixture::new();
    let origin = fx.init_at("origin");
    fx.commit_at(&origin, "first");
    let top = fx.init_at("top");
    fx.commit_at(&top, "first");
    let last_fetch = || {
        let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
        let request = SnapshotRequest {
            generation: 1,
            root_id: "root-1".into(),
            revision: "HEAD".into(),
            policies: vec![],
        };
        let stop = Stop::new(Instant::now() + Duration::from_secs(60));
        let result = snapshot(&engine, &top, &request, &stop).unwrap();
        result.snapshot.repositories[0].last_fetch
    };
    assert_eq!(last_fetch(), None, "never fetched");

    fx.git_at(
        &top,
        &["worktree", "add", "--quiet", "-b", "side", "../side"],
    );
    let allow = ["-c", "protocol.file.allow=always", "fetch", "--quiet"];
    let from = origin.to_str().unwrap();
    // A fetch run inside a linked worktree writes that worktree's own FETCH_HEAD.
    fx.git_at(&fx.path().join("side"), &[&allow[..], &[from]].concat());
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let fetched = last_fetch().expect("fetched in a linked worktree");
    assert!((now - fetched).abs() < 120, "{fetched} is not about {now}");
}
