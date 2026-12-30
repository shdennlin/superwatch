mod support;

use std::{
    path::Path,
    time::{Duration, Instant},
};
use superwatch_core::{
    discovery::discover,
    engine::Engine,
    model::{EngineOptions, Field, IssueCode, Unpushed},
    read::GixAdapter,
    repository::{summarize, CheckoutSummary, SummaryPolicy},
    stop::Stop,
};
use support::Fixture;

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(30))
}

fn summary(path: &Path, pointer: Option<&str>, base: &str) -> CheckoutSummary {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let (pointer, base) = (pointer.map(str::to_owned), base.to_owned());
    let before = support::bytes_manifest(path);
    let result = engine
        .submit(path, token(), move |ctx| {
            summarize(
                ctx,
                SummaryPolicy {
                    pointer: pointer.as_deref(),
                    base_ref: &base,
                },
            )
        })
        .unwrap()
        .wait()
        .unwrap();
    assert_eq!(before, support::bytes_manifest(path), "summary wrote files");
    result
}

fn unpushed(s: &CheckoutSummary) -> &Unpushed {
    s.unpushed
        .exact()
        .unwrap_or_else(|| panic!("expected exact unpushed, got {:?}", s.unpushed))
}

fn linear(f: &Fixture, n: usize) -> Vec<String> {
    (0..n).map(|i| f.commit(&format!("c{i}"))).collect()
}

#[test]
fn checkout_at_the_pointer_never_warns_even_when_ahead_of_base() {
    let f = Fixture::new();
    let c = linear(&f, 3);
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[0]]);
    let s = summary(f.path(), Some(&c[2]), "origin/develop");
    assert_eq!(s.mismatch, Field::Exact { value: false });
    let u = unpushed(&s);
    assert_eq!((u.warning, u.count, u.more), (false, 2, 0));
    assert!(u.recent.is_empty());
}

#[test]
fn pushed_feature_tip_is_ahead_of_base_without_a_warning() {
    let f = Fixture::new();
    let base = f.commit("base");
    f.git(&["checkout", "--quiet", "-b", "feature"]);
    f.commit("f1");
    let tip = f.commit("f2");
    f.git(&["update-ref", "refs/remotes/origin/develop", &base]);
    f.git(&["update-ref", "refs/remotes/origin/feature", &tip]);
    let s = summary(f.path(), Some(&base), "origin/develop");
    assert_eq!(s.mismatch, Field::Exact { value: true });
    let u = unpushed(&s);
    assert_eq!((u.warning, u.count), (false, 2));
}

#[test]
fn different_checkout_already_on_base_has_zero_ahead_and_no_warning() {
    let f = Fixture::new();
    let c = linear(&f, 3);
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[2]]);
    f.git(&["checkout", "--quiet", "--detach", &c[1]]);
    let s = summary(f.path(), Some(&c[0]), "origin/develop");
    assert_eq!(s.mismatch, Field::Exact { value: true });
    let u = unpushed(&s);
    assert_eq!((u.warning, u.count), (false, 0));
}

#[test]
fn no_remote_refs_and_commits_ahead_warn_with_a_newest_first_preview() {
    let f = Fixture::new();
    let c = linear(&f, 3);
    f.git(&["branch", "base", &c[0]]);
    let s = summary(f.path(), Some(&c[0]), "base");
    let u = unpushed(&s);
    assert!(u.warning);
    assert_eq!(u.count, 2);
    let preview: Vec<_> = u.recent.iter().map(|r| r.oid.as_str()).collect();
    assert_eq!(preview, [c[2].as_str(), c[1].as_str()]);
    assert_eq!(u.recent[0].subject, "c2");
}

#[test]
fn incomplete_containment_makes_the_warning_unknown() {
    let f = Fixture::new();
    let c = linear(&f, 3);
    f.git(&["branch", "base", &c[0]]);
    // A remote-tracking ref on a separate line whose history is cut by a shallow boundary.
    f.git(&["checkout", "--quiet", "-b", "other", &c[0]]);
    let other = f.commit("other");
    f.git(&["checkout", "--quiet", "develop"]);
    f.git(&["update-ref", "refs/remotes/origin/other", &other]);
    f.write(".git/shallow", format!("{other}\n").as_bytes());
    let s = summary(f.path(), Some(&c[0]), "base");
    assert!(
        matches!(
            s.unpushed,
            Field::Incomplete {
                reason: IssueCode::Shallow,
                ..
            }
        ),
        "{:?}",
        s.unpushed
    );
}

#[test]
fn more_than_five_commits_preview_five_and_count_the_rest() {
    let f = Fixture::new();
    let c = linear(&f, 8);
    f.git(&["branch", "base", &c[0]]);
    let s = summary(f.path(), Some(&c[0]), "base");
    let u = unpushed(&s);
    assert_eq!((u.warning, u.count, u.more), (true, 7, 2));
    let preview: Vec<_> = u.recent.iter().map(|r| r.oid.clone()).collect();
    let expected: Vec<_> = (3..8).rev().map(|i| c[i].clone()).collect();
    assert_eq!(preview, expected);
    // The engine's order agrees with Git's topological order for this history.
    let git_order = f.git(&["rev-list", "--topo-order", "-n", "5", "base..HEAD"]);
    assert_eq!(git_order.lines().collect::<Vec<_>>(), expected);
}

#[test]
fn missing_base_leaves_unpushed_unavailable_but_mismatch_exact() {
    let f = Fixture::new();
    let c = linear(&f, 2);
    let s = summary(f.path(), Some(&c[0]), "origin/develop");
    assert_eq!(s.mismatch, Field::Exact { value: true });
    assert!(matches!(
        s.unpushed,
        Field::Unavailable {
            reason: IssueCode::MissingRef,
            ..
        }
    ));
}

#[test]
fn nested_pointer_comes_from_the_recorded_parent_commit() {
    let f = Fixture::new();
    let child = f.init_at("child");
    let c1 = f.commit_at(&child, "child c1");
    f.git_at(&child, &["branch", "base", &c1]);
    f.write(
        ".gitmodules",
        b"[submodule \"child\"]\n\tpath = child\n\turl = ../child\n",
    );
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &c1, "child");
    f.commit("root records c1");
    f.commit_at(&child, "child c2");
    let c3 = f.commit_at(&child, "child c3");

    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let d = discover(&engine, f.path(), "HEAD", &token()).unwrap();
    let occurrence = d
        .occurrences
        .iter()
        .find(|o| o.relative_path == "child")
        .unwrap();
    assert_eq!(occurrence.pointer.as_deref(), Some(c1.as_str()));
    let s = summary(&child, occurrence.pointer.as_deref(), "base");
    assert_eq!(s.head, Field::Exact { value: c3 });
    assert_eq!(s.mismatch, Field::Exact { value: true });
    assert_eq!(s.ancestor, Some(Field::Exact { value: true }));
    let u = unpushed(&s);
    assert_eq!((u.warning, u.count), (true, 2));
}

#[test]
fn the_branch_is_reported_literally_and_detached_head_as_a_state() {
    let f = Fixture::new();
    let c = linear(&f, 1);
    f.git(&["checkout", "--quiet", "-b", "main"]);
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[0]]);
    let s = summary(f.path(), Some(&c[0]), "origin/develop");
    assert_eq!(
        s.branch,
        Field::Exact {
            value: "main".into()
        }
    );
    f.git(&["checkout", "--quiet", "--detach", "HEAD"]);
    let s = summary(f.path(), Some(&c[0]), "origin/develop");
    assert!(matches!(
        s.branch,
        Field::Unavailable {
            reason: IssueCode::Detached,
            ..
        }
    ));
}

#[test]
fn root_has_no_pointer_verdicts_but_keeps_its_counts() {
    let f = Fixture::new();
    let c = linear(&f, 2);
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[0]]);
    let s = summary(f.path(), None, "origin/develop");
    assert_eq!(s.ancestor, None);
    assert!(matches!(
        s.mismatch,
        Field::Unavailable {
            reason: IssueCode::Unsupported,
            ..
        }
    ));
    assert!(matches!(
        s.unpushed,
        Field::Unavailable {
            reason: IssueCode::Unsupported,
            ..
        }
    ));
    assert_eq!(s.base.exact().map(|b| (b.ahead, b.behind)), Some((1, 0)));
}

#[test]
fn merged_pull_requests_come_from_first_parent_subjects_on_the_base() {
    let f = Fixture::new();
    f.commit("seed");
    f.git(&["checkout", "--quiet", "-b", "topic"]);
    f.commit("topic work (#3)");
    f.git(&["checkout", "--quiet", "-"]);
    f.git(&[
        "merge",
        "--quiet",
        "--no-ff",
        "-m",
        "Merge pull request #12 from example/topic",
        "topic",
    ]);
    f.commit("feat: squashed (#13)");
    let tip = f.commit("chore: no number");
    f.git(&["update-ref", "refs/remotes/upstream/develop", &tip]);
    f.git(&[
        "remote",
        "add",
        "upstream",
        "https://user:secret@github.com/Example/billing.git",
    ]);
    let s = summary(f.path(), None, "upstream/develop");
    let prs = s
        .pull_requests
        .exact()
        .unwrap_or_else(|| panic!("{:?}", s.pull_requests));
    // Newest first; the side branch's own subject is not on the first-parent line.
    let numbers: Vec<u64> = prs.recent.iter().map(|p| p.number).collect();
    assert_eq!(numbers, vec![13, 12]);
    assert_eq!(
        prs.recent[1].subject,
        "Merge pull request #12 from example/topic"
    );
    assert_eq!(prs.scanned, 4);
    let web = s.web.expect("the base remote names a hosted repository");
    assert_eq!(
        (web.host.as_str(), web.owner.as_str(), web.name.as_str()),
        ("github.com", "Example", "billing")
    );
}

#[test]
fn without_a_base_there_are_no_pull_requests_and_a_local_remote_has_no_web_name() {
    let f = Fixture::new();
    f.commit("seed");
    f.git(&["remote", "add", "origin", "/srv/git/billing.git"]);
    let s = summary(f.path(), None, "origin/develop");
    assert!(s.pull_requests.exact().is_none());
    assert_eq!(s.web, None);
}

fn pointer_counts(s: &CheckoutSummary) -> (u64, u64) {
    let c = s
        .pointer_counts
        .exact()
        .unwrap_or_else(|| panic!("expected exact pointer counts, got {:?}", s.pointer_counts));
    (c.ahead, c.behind)
}

#[test]
fn checkout_ahead_of_and_behind_the_pointer_is_counted_like_git_rev_list() {
    let f = Fixture::new();
    let c = linear(&f, 4);
    f.git(&["update-ref", "refs/remotes/origin/develop", &c[0]]);
    // HEAD three commits past the recorded pointer.
    let s = summary(f.path(), Some(&c[0]), "origin/develop");
    assert_eq!(pointer_counts(&s), (3, 0));
    let oracle = f.git(&[
        "rev-list",
        "--left-right",
        "--count",
        &format!("{}...HEAD", c[0]),
    ]);
    assert_eq!(oracle.split_whitespace().collect::<Vec<_>>(), ["0", "3"]);
    // Diverged: the pointer is on a side line the checkout does not contain.
    f.git(&["checkout", "--quiet", "-b", "side", &c[1]]);
    let side = f.commit("side work");
    f.git(&["checkout", "--quiet", "-"]);
    let s = summary(f.path(), Some(&side), "origin/develop");
    assert_eq!(pointer_counts(&s), (2, 1));
    // At the pointer: zero, without a second walk.
    let s = summary(f.path(), Some(&c[3]), "origin/develop");
    assert_eq!(pointer_counts(&s), (0, 0));
    // The root has no pointer.
    let s = summary(f.path(), None, "origin/develop");
    assert!(matches!(
        s.pointer_counts,
        Field::Unavailable {
            reason: IssueCode::Unsupported,
            ..
        }
    ));
}

#[test]
fn a_pointer_missing_from_the_clone_has_no_counts() {
    let f = Fixture::new();
    f.commit("seed");
    let s = summary(
        f.path(),
        Some("0123456789abcdef0123456789abcdef01234567"),
        "origin/develop",
    );
    assert!(matches!(
        s.pointer_counts,
        Field::Unavailable {
            reason: IssueCode::MissingObject,
            ..
        }
    ));
}
