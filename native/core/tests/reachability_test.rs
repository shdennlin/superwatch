mod support;

use std::time::{Duration, Instant};
use superwatch_core::{
    engine::Engine,
    model::{Counts, EngineOptions, Field, IssueCode},
    reachability::{compare_checkout, Comparisons},
    read::{GixAdapter, RepoHandle},
    stop::Stop,
};
use support::Fixture;

const BASE: &str = "origin/develop";

fn compare(f: &Fixture, base: &str, pointer: Option<&str>) -> Comparisons {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let stop = Stop::new(Instant::now() + Duration::from_secs(30));
    let (base, pointer) = (base.to_owned(), pointer.map(str::to_owned));
    let before = support::bytes_manifest(f.path());
    let result = engine
        .submit(f.path(), stop, move |ctx| {
            let checkout = ctx.handle().checkout()?;
            compare_checkout(ctx, &checkout, &base, pointer.as_deref())
        })
        .unwrap()
        .wait()
        .unwrap();
    assert_eq!(
        before,
        support::bytes_manifest(f.path()),
        "comparison wrote files"
    );
    result
}

/// Git oracle: `rev-list --left-right --count HEAD...<ref>` prints "ahead\tbehind"
/// (left = only in HEAD, right = only in <ref>).
fn oracle_counts(f: &Fixture, other: &str) -> (u64, u64) {
    let out = f.git(&[
        "rev-list",
        "--left-right",
        "--count",
        &format!("HEAD...{other}"),
    ]);
    let mut parts = out.split_whitespace().map(|n| n.parse().unwrap());
    (parts.next().unwrap(), parts.next().unwrap())
}

/// Git oracle for ancestry: exit 0 = ancestor, 1 = not, anything else = error.
fn oracle_ancestor(f: &Fixture, pointer: &str, base: &str) -> Option<bool> {
    let status = f
        .git_command(&["merge-base", "--is-ancestor", pointer, base])
        .output()
        .unwrap()
        .status
        .code();
    match status {
        Some(0) => Some(true),
        Some(1) => Some(false),
        _ => None,
    }
}

fn exact_counts(field: &Field<Counts>) -> (u64, u64) {
    match field {
        Field::Exact { value } => (value.ahead, value.behind),
        other => panic!("expected exact counts, got {other:?}"),
    }
}

fn set_base(f: &Fixture, oid: &str) {
    f.git(&["update-ref", "refs/remotes/origin/develop", oid]);
}

fn track(f: &Fixture, branch: &str) {
    f.git(&["remote", "add", "origin", "https://invalid.invalid/offline"]);
    f.git(&["config", &format!("branch.{branch}.remote"), "origin"]);
    f.git(&[
        "config",
        &format!("branch.{branch}.merge"),
        &format!("refs/heads/{branch}"),
    ]);
}

fn assert_matches_git(f: &Fixture, result: &Comparisons, pointer: Option<&str>) {
    assert_eq!(exact_counts(&result.base), oracle_counts(f, BASE));
    if let Some(pointer) = pointer {
        let expected = oracle_ancestor(f, pointer, BASE).expect("oracle succeeds");
        assert_eq!(result.ancestor, Some(Field::Exact { value: expected }));
    }
}

#[test]
fn same_commit_is_zero_zero_and_its_own_ancestor() {
    let f = Fixture::new();
    let c = f.commit("one");
    set_base(&f, &c);
    let r = compare(&f, BASE, Some(&c));
    assert_eq!(exact_counts(&r.base), (0, 0));
    assert_matches_git(&f, &r, Some(&c));
}

#[test]
fn linear_ahead_and_behind_match_git() {
    let f = Fixture::new();
    let c1 = f.commit("c1");
    f.commit("c2");
    let c3 = f.commit("c3");
    set_base(&f, &c1);
    let r = compare(&f, BASE, Some(&c3));
    assert_eq!(exact_counts(&r.base), (2, 0));
    assert_matches_git(&f, &r, Some(&c3));
    // Behind: the base moves past HEAD.
    f.git(&["checkout", "--quiet", "-b", "old", &c1]);
    set_base(&f, &c3);
    let r = compare(&f, BASE, Some(&c1));
    assert_eq!(exact_counts(&r.base), (0, 2));
    assert_matches_git(&f, &r, Some(&c1));
}

#[test]
fn divergence_matches_git() {
    let f = Fixture::new();
    let fork = f.commit("fork");
    f.commit("mine 1");
    f.commit("mine 2");
    f.git(&["checkout", "--quiet", "-b", "theirs", &fork]);
    f.commit("theirs 1");
    f.commit("theirs 2");
    let theirs = f.commit("theirs 3");
    f.git(&["checkout", "--quiet", "develop"]);
    set_base(&f, &theirs);
    let r = compare(&f, BASE, Some(&fork));
    assert_eq!(exact_counts(&r.base), (2, 3));
    assert_matches_git(&f, &r, Some(&fork));
}

#[test]
fn pointer_on_a_merged_side_branch_is_an_ancestor() {
    let f = Fixture::new();
    let fork = f.commit("fork");
    f.git(&["checkout", "--quiet", "-b", "side", &fork]);
    let side = f.commit("side work");
    f.git(&["checkout", "--quiet", "develop"]);
    f.commit("main work");
    f.git(&["merge", "--quiet", "--no-ff", "-m", "merge side", "side"]);
    let merge = f.git(&["rev-parse", "HEAD"]);
    set_base(&f, &merge);
    // First-parent history of the merge does not contain `side`.
    let first_parent = f.git(&["rev-list", "--first-parent", &merge]);
    assert!(!first_parent.contains(&side));
    let r = compare(&f, BASE, Some(&side));
    assert_eq!(r.ancestor, Some(Field::Exact { value: true }));
    assert_matches_git(&f, &r, Some(&side));
}

#[test]
fn unrelated_histories_count_everything_and_are_not_ancestors() {
    let f = Fixture::new();
    let mine = f.commit("mine 1");
    f.commit("mine 2");
    f.git(&["checkout", "--quiet", "--orphan", "other"]);
    f.commit("other 1");
    let other = f.commit("other 2");
    f.git(&["checkout", "--quiet", "develop"]);
    set_base(&f, &other);
    let r = compare(&f, BASE, Some(&mine));
    assert_eq!(exact_counts(&r.base), (2, 2));
    assert_eq!(r.ancestor, Some(Field::Exact { value: false }));
    assert_matches_git(&f, &r, Some(&mine));
}

#[test]
fn synchronized_feature_upstream_and_diverged_develop_are_independent() {
    let f = Fixture::new();
    let fork = f.commit("fork");
    f.git(&["checkout", "--quiet", "-b", "feature"]);
    f.commit("feature 1");
    let feature = f.commit("feature 2");
    track(&f, "feature");
    f.git(&["update-ref", "refs/remotes/origin/feature", &feature]);
    f.git(&["checkout", "--quiet", "-b", "dev-tip", &fork]);
    let dev = f.commit("develop moved");
    f.git(&["checkout", "--quiet", "feature"]);
    set_base(&f, &dev);
    let r = compare(&f, BASE, None);
    match &r.upstream {
        Field::Exact { value } => {
            assert_eq!(value.r#ref, "refs/remotes/origin/feature");
            assert_eq!((value.ahead, value.behind), (0, 0));
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(exact_counts(&r.base), (2, 1));
    assert_eq!(
        exact_counts(&r.upstream),
        oracle_counts(&f, "origin/feature")
    );
    assert_eq!(r.ancestor, None, "root/no pointer has no ancestry verdict");
    assert_matches_git(&f, &r, None);
}

#[test]
fn missing_upstream_does_not_suppress_the_base_comparison() {
    let f = Fixture::new();
    let c = f.commit("one");
    f.commit("two");
    set_base(&f, &c);
    let r = compare(&f, BASE, None);
    assert!(matches!(
        r.upstream,
        Field::Unavailable {
            reason: IssueCode::MissingRef,
            ..
        }
    ));
    assert_eq!(exact_counts(&r.base), (1, 0));
}

#[test]
fn configured_but_absent_tracking_ref_is_missing_not_zero() {
    let f = Fixture::new();
    f.commit("one");
    track(&f, "develop");
    let r = compare(&f, "develop", None);
    assert!(matches!(
        r.upstream,
        Field::Unavailable {
            reason: IssueCode::MissingRef,
            ..
        }
    ));
}

#[test]
fn missing_base_makes_counts_and_ancestry_unavailable_without_fallback() {
    let f = Fixture::new();
    let c = f.commit("one");
    // A local `main` exists, but there is no automatic main/master fallback.
    f.git(&["branch", "main"]);
    let r = compare(&f, BASE, Some(&c));
    assert!(matches!(
        r.base,
        Field::Unavailable {
            reason: IssueCode::MissingRef,
            ..
        }
    ));
    assert!(matches!(
        r.ancestor,
        Some(Field::Unavailable {
            reason: IssueCode::MissingRef,
            ..
        })
    ));
}

#[test]
fn detached_and_unborn_heads_are_explicit() {
    let f = Fixture::new();
    let r = compare(&f, BASE, None);
    assert!(matches!(
        r.base,
        Field::Unavailable {
            reason: IssueCode::Unborn,
            ..
        }
    ));
    assert!(matches!(
        r.upstream,
        Field::Unavailable {
            reason: IssueCode::Unborn,
            ..
        }
    ));

    let c1 = f.commit("one");
    f.commit("two");
    set_base(&f, &c1);
    f.git(&["checkout", "--quiet", "--detach", "HEAD"]);
    let r = compare(&f, BASE, None);
    assert!(matches!(
        r.upstream,
        Field::Unavailable {
            reason: IssueCode::Detached,
            ..
        }
    ));
    assert_eq!(exact_counts(&r.base), (1, 0));
}

#[test]
fn shallow_boundary_makes_unproven_results_incomplete() {
    let f = Fixture::new();
    let c1 = f.commit("c1");
    let c2 = f.commit("c2");
    let c3 = f.commit("c3");
    let c4 = f.commit("c4");
    set_base(&f, &c4);
    f.git(&["checkout", "--quiet", "-b", "old", &c3]);
    f.write(".git/shallow", format!("{c2}\n").as_bytes());
    // Above the boundary on the base path: proven true.
    let r = compare(&f, BASE, Some(&c3));
    assert_eq!(r.ancestor, Some(Field::Exact { value: true }));
    // Counts need both complete sets, which the boundary prevents.
    assert!(matches!(
        r.base,
        Field::Incomplete {
            reason: IssueCode::Shallow,
            ..
        }
    ));
    // Below the boundary: cannot be proven either way.
    let r = compare(&f, BASE, Some(&c1));
    assert!(
        matches!(
            r.ancestor,
            Some(Field::Incomplete {
                reason: IssueCode::Shallow,
                ..
            })
        ),
        "{:?}",
        r.ancestor
    );
}

#[test]
fn missing_objects_are_incomplete_and_a_missing_pointer_is_unavailable() {
    let f = Fixture::new();
    f.commit("c1");
    let c2 = f.commit("c2");
    let c3 = f.commit("c3");
    set_base(&f, &c3);
    // Fixture-only corruption: delete the loose object of the middle commit.
    std::fs::remove_file(f.path().join(".git/objects").join(&c2[..2]).join(&c2[2..])).unwrap();
    // Git loads parents eagerly, so with c2 gone even "c3 is its own ancestor" is an
    // error (neither 0 nor 1). The engine proves true without reading c3's parents.
    assert_eq!(oracle_ancestor(&f, &c3, BASE), None);
    assert_eq!(
        oracle_ancestor(&f, "0000000000000000000000000000000000000001", BASE),
        None,
        "Git errors (not 0/1) for an unknown object"
    );
    let r = compare(&f, BASE, Some(&c3));
    assert!(matches!(
        r.base,
        Field::Incomplete {
            reason: IssueCode::MissingObject,
            ..
        }
    ));
    assert_eq!(
        r.ancestor,
        Some(Field::Exact { value: true }),
        "the tip itself is found"
    );
    let r = compare(&f, BASE, Some("0000000000000000000000000000000000000001"));
    assert!(matches!(
        r.ancestor,
        Some(Field::Unavailable {
            reason: IssueCode::MissingObject,
            ..
        })
    ));
}
