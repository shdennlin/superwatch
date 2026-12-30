mod support;

use std::{
    cell::Cell,
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    error::ErrorKind,
    model::{EngineOptions, Field, IssueCode, Repository, Snapshot},
    read::GixAdapter,
    snapshot::{snapshot, snapshot_with_hook, Phase, SnapshotRequest},
    stop::Stop,
};
use support::{superproject, Fixture, Superproject};

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(60))
}

fn request() -> SnapshotRequest {
    SnapshotRequest {
        generation: 7,
        root_id: "root-1".into(),
        revision: "HEAD".into(),
        policies: vec![],
    }
}

fn engine() -> Engine<GixAdapter> {
    Engine::new(GixAdapter, &EngineOptions::default()).unwrap()
}

fn repo<'a>(s: &'a Snapshot, path: &str) -> &'a Repository {
    s.repositories
        .iter()
        .find(|r| r.relative_path == path)
        .unwrap_or_else(|| panic!("no repository {path}"))
}

/// Snapshots compared without the wall-clock field.
fn comparable(mut s: Snapshot) -> Snapshot {
    s.taken_at.clear();
    s
}

fn take(sp: &Superproject, engine: &Engine<GixAdapter>) -> Snapshot {
    snapshot(engine, sp.path(), &request(), &token())
        .unwrap()
        .snapshot
}

#[test]
fn twelve_module_snapshot_has_every_occurrence_and_isolates_failures() {
    let sp = superproject();
    let result = snapshot(&engine(), sp.path(), &request(), &token()).unwrap();
    let s = &result.snapshot;
    assert_eq!((s.version, s.generation, s.local_only), (1, 7, true));
    assert_eq!(s.root_id, "root-1");
    // Root + 12 recorded modules + 1 nested module.
    assert_eq!(s.repositories.len(), 14);

    let root = repo(s, ".");
    assert_eq!(root.parent_id, None);
    assert_eq!(root.pointer, None);

    let nested = repo(s, "services/m03/script/tools");
    assert_eq!(nested.parent_id.as_deref(), Some("services/m03"));

    let m02 = repo(s, "services/m02");
    assert_eq!(m02.checkouts.len(), 2, "main + outside linked worktree");
    // Each readable checkout says when its HEAD commit was made (for the Overview's last update).
    for checkout in &m02.checkouts {
        assert!(
            checkout.head_time.exact().is_some_and(|t| *t > 0),
            "{}",
            checkout.id
        );
    }
    // Display paths travel with each readable checkout; they are never requests.
    for checkout in &m02.checkouts {
        let path = checkout
            .path
            .as_deref()
            .expect("readable checkout has a path");
        assert!(std::path::Path::new(path).is_absolute(), "{path}");
    }
    let linked = m02
        .checkouts
        .iter()
        .find(|c| c.kind == superwatch_core::model::CheckoutKind::Worktree)
        .expect("linked worktree");
    assert_eq!(
        std::fs::canonicalize(&sp.worktree).unwrap(),
        std::path::Path::new(linked.path.as_deref().unwrap())
    );

    let m04 = &repo(s, "services/m04").checkouts[0];
    assert_eq!(m04.branch.exact().map(String::as_str), Some("feature"));
    let base = m04.base.exact().unwrap();
    assert_eq!((base.ahead, base.behind), (2, 1));
    assert!(m04.unpushed.exact().unwrap().warning);

    let m01 = repo(s, "services/m01");
    match m01.pointer.as_ref().unwrap() {
        Field::Exact { value } => {
            assert_eq!(value.subject, "m01 recorded");
            assert_eq!(value.ancestor, Field::Exact { value: true });
        }
        other => panic!("{other:?}"),
    }

    let m12 = repo(s, "tools/m12");
    assert!(m12.checkouts.is_empty());
    assert!(m12
        .issues
        .iter()
        .any(|i| i.code == IssueCode::Uninitialized));
    assert!(matches!(
        m12.pointer,
        Some(Field::Unavailable {
            reason: IssueCode::Uninitialized,
            ..
        })
    ));

    for repository in &s.repositories {
        for checkout in &repository.checkouts {
            if checkout.head.exact().is_some() {
                assert!(result.targets.contains_key(&checkout.id), "{}", checkout.id);
            }
        }
    }
}

#[test]
fn one_external_change_during_the_read_is_retried_into_a_consistent_snapshot() {
    let sp = superproject();
    let m01 = sp.module("services/m01");
    let changed = Cell::new(None);
    let result = snapshot_with_hook(
        &engine(),
        sp.path(),
        &request(),
        &token(),
        &mut |phase, n| {
            if phase == Phase::CheckoutsRead && n == 0 {
                changed.set(Some(sp.f.commit_at(&m01, "external commit")));
            }
        },
    )
    .unwrap();
    let head = repo(&result.snapshot, "services/m01").checkouts[0]
        .head
        .clone();
    assert_eq!(
        head,
        Field::Exact {
            value: changed.take().unwrap()
        }
    );
}

#[test]
fn repeated_changes_fail_instead_of_mixing_states() {
    let sp = superproject();
    let m01 = sp.module("services/m01");
    let error = snapshot_with_hook(
        &engine(),
        sp.path(),
        &request(),
        &token(),
        &mut |phase, n| {
            if phase == Phase::CheckoutsRead {
                sp.f.commit_at(&m01, &format!("external {n}"));
            }
        },
    )
    .unwrap_err();
    assert_eq!(error.kind, ErrorKind::ChangedDuringRead);
}

#[test]
fn cancellation_during_each_stage_aborts() {
    for stage in [Phase::Discovered, Phase::CheckoutsRead] {
        let sp = superproject();
        let stop = token();
        let error = snapshot_with_hook(&engine(), sp.path(), &request(), &stop, &mut |phase, _| {
            if phase == stage {
                stop.cancel();
            }
        })
        .unwrap_err();
        assert_eq!(error.kind, ErrorKind::Cancelled, "{stage:?}");
    }
}

#[test]
fn repeated_focus_cycles_are_stable_and_see_external_changes() {
    let sp = superproject();
    let engine = engine();
    let first = comparable(take(&sp, &engine));
    for _ in 0..2 {
        assert_eq!(comparable(take(&sp, &engine)), first);
    }

    // Index: a staged file appears in the next snapshot.
    sp.f.write("services/m05/new", b"x\n");
    sp.f.git_at(&sp.module("services/m05"), &["add", "new"]);
    // Config + refs: m06 gains a tracked upstream.
    let m06 = sp.module("services/m06");
    sp.f.git_at(
        &m06,
        &["remote", "add", "origin", "https://invalid.invalid/offline"],
    );
    sp.f.git_at(&m06, &["config", "branch.develop.remote", "origin"]);
    sp.f.git_at(
        &m06,
        &["config", "branch.develop.merge", "refs/heads/develop"],
    );
    let head = sp.f.git_at(&m06, &["rev-parse", "HEAD"]);
    sp.f.git_at(&m06, &["update-ref", "refs/remotes/origin/develop", &head]);
    // Packs: repacking m07 must not change any result.
    sp.f.git_at(&sp.module("tools/m07"), &["gc", "--quiet"]);
    // Shallow: m08 history is cut at its only commit's parent boundary.
    let m08 = sp.module("tools/m08");
    let m08_head = sp.f.git_at(&m08, &["rev-parse", "HEAD"]);
    sp.f.commit_at(&m08, "after shallow point");
    sp.f.write("tools/m08/.git/shallow", format!("{m08_head}\n").as_bytes());

    let next = take(&sp, &engine);
    let status = repo(&next, "services/m05").checkouts[0]
        .status
        .exact()
        .unwrap()
        .clone();
    assert!(status.staged > 0);
    assert_eq!(
        repo(&next, "services/m06").checkouts[0]
            .upstream
            .exact()
            .map(|u| u.r#ref.as_str()),
        Some("refs/remotes/origin/develop")
    );
    assert_eq!(
        repo(&next, "tools/m07").checkouts[0],
        repo(&first, "tools/m07").checkouts[0]
    );
    assert!(matches!(
        repo(&next, "tools/m08").checkouts[0].base,
        Field::Incomplete {
            reason: IssueCode::Shallow,
            ..
        }
    ));
}

#[test]
fn tiny_caches_and_handle_eviction_give_identical_results() {
    let sp = superproject();
    let tiny = Engine::new(
        GixAdapter,
        &EngineOptions {
            workers: 1,
            cache_budget_bytes: 1,
            max_repositories: 1,
            ..EngineOptions::default()
        },
    )
    .unwrap();
    let small = comparable(take(&sp, &tiny));
    let normal = comparable(take(&sp, &engine()));
    assert_eq!(small, normal);
    assert!(superwatch_core::engine::Metrics::get(&tiny.metrics().evictions) > 0);
}

#[test]
fn disposed_engine_refuses_snapshots() {
    let sp = superproject();
    let engine = engine();
    engine.dispose();
    let error = snapshot(&engine, sp.path(), &request(), &token()).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Cancelled);
}

#[test]
fn a_repository_no_commit_records_is_in_the_snapshot_without_a_pointer() {
    let f = Fixture::new();
    f.commit("root");
    let tool = f.init_at("tools/a");
    let head = f.commit_at(&tool, "a");
    let s = snapshot(&engine(), f.path(), &request(), &token())
        .unwrap()
        .snapshot;
    let a = repo(&s, "tools/a");
    assert_eq!(a.parent_id.as_deref(), Some("."));
    assert_eq!(a.parent_commit, None);
    assert_eq!(a.pointer, None);
    assert_eq!(a.checkouts.len(), 1);
    match &a.checkouts[0].head {
        Field::Exact { value } => assert_eq!(value, &head),
        other => panic!("head not read: {other:?}"),
    }
}

#[test]
fn a_submodule_initialized_inside_a_linked_worktree_is_listed_as_a_clone() {
    let fx = Fixture::new();
    let library = fx.init_at("library");
    let first = fx.commit_at(&library, "library first");
    let top = fx.init_at("top");
    let allow = ["-c", "protocol.file.allow=always"];
    let add = |dir: &std::path::Path, args: &[&str]| fx.git_at(dir, &[&allow[..], args].concat());
    add(
        &top,
        &[
            "submodule",
            "add",
            "--quiet",
            library.to_str().unwrap(),
            "libs/core",
        ],
    );
    fx.git_at(&top, &["commit", "--quiet", "-m", "record core"]);
    fx.git_at(&top, &["worktree", "add", "--quiet", "--detach", "../eval"]);
    let eval = fx.path().join("eval");
    add(&eval, &["submodule", "update", "--quiet", "--init"]);
    let inside = eval.join("libs/core");
    let only_here = fx.commit_at(&inside, "only in the clone");
    // A worktree of the submodule itself, for contrast: listed once, as a worktree.
    fx.git_at(
        &top.join("libs/core"),
        &["worktree", "add", "--quiet", "--detach", "../../../extra"],
    );

    let engine = engine();
    let result = snapshot(&engine, &top, &request(), &token()).unwrap();
    let core = repo(&result.snapshot, "libs/core");
    let listed: Vec<_> = core.checkouts.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(
        listed,
        [
            "libs/core#main",
            "libs/core#worktree/extra",
            "libs/core#clone/eval"
        ]
    );
    let clone = &core.checkouts[2];
    assert_eq!(clone.kind, superwatch_core::model::CheckoutKind::Clone);
    assert_eq!(clone.label, "eval");
    assert_eq!(clone.head.exact(), Some(&only_here));
    assert_eq!(
        clone.mismatch.exact(),
        Some(&true),
        "compared with the commit the root records ({first})"
    );
    assert_eq!(
        std::path::Path::new(clone.path.as_deref().unwrap()),
        std::fs::canonicalize(&inside).unwrap()
    );
    assert!(
        result.targets.contains_key("libs/core#clone/eval"),
        "its history can be asked for"
    );
}
