mod support;

use std::{
    path::Path,
    time::{Duration, Instant},
};
use superwatch_core::{
    discovery::{discover, Discovery, Occurrence},
    engine::Engine,
    error::ErrorKind,
    model::EngineOptions,
    read::GixAdapter,
    stop::Stop,
};
use support::Fixture;

fn run(root: &Path, revision: &str) -> Discovery {
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let stop = Stop::new(Instant::now() + Duration::from_secs(30));
    let before = support::bytes_manifest(root);
    let result = discover(&engine, root, revision, &stop).unwrap();
    assert_eq!(
        before,
        support::bytes_manifest(root),
        "discovery wrote files"
    );
    result
}

fn occurrence<'a>(d: &'a Discovery, path: &str) -> &'a Occurrence {
    d.occurrences
        .iter()
        .find(|o| o.relative_path == path)
        .unwrap_or_else(|| panic!("no occurrence {path}: {:#?}", paths(d)))
}

fn paths(d: &Discovery) -> Vec<&str> {
    d.occurrences
        .iter()
        .map(|o| o.relative_path.as_str())
        .collect()
}

fn has_issue(o: &Occurrence, kind: ErrorKind, text: &str) -> bool {
    o.issues
        .iter()
        .any(|i| i.kind == kind && i.message.contains(text))
}

fn modules(entries: &[(&str, &str)]) -> Vec<u8> {
    entries
        .iter()
        .map(|(name, path)| format!("[submodule \"{name}\"]\n\tpath = {path}\n\turl = ../{name}\n"))
        .collect::<String>()
        .into_bytes()
}

/// Root records child c1; child c1 records helper g1. The live child checkout is at
/// c2, which records helper g2 and an extra module, so live discovery is observable.
struct Nested {
    f: Fixture,
    r1: String,
    r2: String,
    c1: String,
    c2: String,
    g1: String,
}

fn nested() -> Nested {
    let f = Fixture::new();
    let child = f.init_at("services/api");
    let helper = f.init_at("services/api/tools/helper");
    let g1 = f.commit_at(&helper, "g1");
    f.write(
        "services/api/.gitmodules",
        &modules(&[("helper", "tools/helper")]),
    );
    f.git_at(&child, &["add", ".gitmodules"]);
    f.record_gitlink(&child, &g1, "tools/helper");
    let c1 = f.commit_at(&child, "c1");
    let g2 = f.commit_at(&helper, "g2");
    f.write(
        "services/api/.gitmodules",
        &modules(&[("helper", "tools/helper"), ("extra", "tools/extra")]),
    );
    f.git_at(&child, &["add", ".gitmodules"]);
    f.record_gitlink(&child, &g2, "tools/helper");
    f.record_gitlink(&child, &g2, "tools/extra");
    let c2 = f.commit_at(&child, "c2");
    f.write(".gitmodules", &modules(&[("api", "services/api")]));
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &c1, "services/api");
    let r1 = f.commit("r1");
    f.record_gitlink(f.path(), &c2, "services/api");
    let r2 = f.commit("r2");
    Nested {
        f,
        r1,
        r2,
        c1,
        c2,
        g1,
    }
}

#[test]
fn historical_root_and_nested_pointers_come_from_recorded_commits() {
    let n = nested();
    let d = run(n.f.path(), &n.r1);
    assert_eq!(d.root_commit, n.r1);
    assert_eq!(
        paths(&d),
        [".", "services/api", "services/api/tools/helper"]
    );
    let root = occurrence(&d, ".");
    assert_eq!(
        (root.parent, root.pointer.as_deref(), root.depth),
        (None, None, 0)
    );
    let api = occurrence(&d, "services/api");
    assert_eq!(api.parent, Some(0));
    assert_eq!(api.parent_commit.as_deref(), Some(n.r1.as_str()));
    assert_eq!(api.pointer.as_deref(), Some(n.c1.as_str()));
    assert_eq!(api.name.as_deref(), Some("api"));
    assert_eq!(api.commit.as_ref().unwrap().subject, "c1");
    let helper = occurrence(&d, "services/api/tools/helper");
    assert_eq!(helper.parent, Some(1));
    assert_eq!(helper.parent_commit.as_deref(), Some(n.c1.as_str()));
    assert_eq!(helper.pointer.as_deref(), Some(n.g1.as_str()));
    assert_eq!(helper.depth, 2);
    assert!(
        d.occurrences.iter().all(|o| o.issues.is_empty()),
        "{:#?}",
        d.occurrences
    );
}

#[test]
fn head_revision_follows_the_newer_recorded_pointer() {
    let n = nested();
    let d = run(n.f.path(), "HEAD");
    assert_eq!(d.root_commit, n.r2);
    assert_eq!(
        occurrence(&d, "services/api").pointer.as_deref(),
        Some(n.c2.as_str())
    );
    // The extra module is recorded at c2 but has no checkout.
    let extra = occurrence(&d, "services/api/tools/extra");
    assert!(
        has_issue(extra, ErrorKind::Uninitialized, ""),
        "{:#?}",
        extra.issues
    );
}

#[test]
fn gitlink_without_metadata_stays_visible_with_a_diagnostic() {
    let f = Fixture::new();
    let lib = f.init_at("lib/x");
    let x = f.commit_at(&lib, "x");
    f.record_gitlink(f.path(), &x, "lib/x");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    let o = occurrence(&d, "lib/x");
    assert_eq!(o.pointer.as_deref(), Some(x.as_str()));
    assert!(
        has_issue(o, ErrorKind::Corrupt, "no .gitmodules entry"),
        "{:#?}",
        o.issues
    );
}

#[test]
fn repository_without_submodules_has_only_the_root() {
    let f = Fixture::new();
    f.write("file", b"x\n");
    f.git(&["add", "file"]);
    f.commit("plain");
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), ["."]);
    assert!(d.occurrences[0].issues.is_empty());
}

#[test]
fn missing_checkout_and_missing_recorded_object_are_explicit() {
    let f = Fixture::new();
    let present = f.init_at("present");
    f.commit_at(&present, "present");
    let foreign = f.commit("foreign");
    f.write(
        ".gitmodules",
        &modules(&[("absent", "absent"), ("present", "present")]),
    );
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &foreign, "absent");
    // `foreign` is a root commit: it does not exist inside the `present` repository.
    f.record_gitlink(f.path(), &foreign, "present");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    let absent = occurrence(&d, "absent");
    assert!(
        has_issue(absent, ErrorKind::Uninitialized, ""),
        "{:#?}",
        absent.issues
    );
    let present = occurrence(&d, "present");
    assert!(
        has_issue(present, ErrorKind::MissingObject, ""),
        "{:#?}",
        present.issues
    );
    assert!(present.commit.is_none());
}

#[test]
fn metadata_path_without_gitlink_is_reported_on_the_parent() {
    let f = Fixture::new();
    f.write(".gitmodules", &modules(&[("ghost", "ghost/path")]));
    f.git(&["add", ".gitmodules"]);
    f.commit("root");
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), ["."]);
    assert!(has_issue(
        &d.occurrences[0],
        ErrorKind::Corrupt,
        "ghost/path"
    ));
}

#[test]
fn space_and_unicode_paths_are_preserved() {
    let f = Fixture::new();
    let child = f.init_at("services/我的 api");
    let c = f.commit_at(&child, "unicode");
    f.write(".gitmodules", &modules(&[("u", "services/我的 api")]));
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &c, "services/我的 api");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    let o = occurrence(&d, "services/我的 api");
    assert_eq!(o.pointer.as_deref(), Some(c.as_str()));
    assert!(o.issues.is_empty(), "{:#?}", o.issues);
}

#[test]
fn malformed_metadata_keeps_gitlinks_visible() {
    let f = Fixture::new();
    let child = f.init_at("child");
    let c = f.commit_at(&child, "child");
    f.write(".gitmodules", b"[submodule \"child\"\n\tpath child\n");
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &c, "child");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    assert!(has_issue(
        &d.occurrences[0],
        ErrorKind::Corrupt,
        "malformed"
    ));
    let o = occurrence(&d, "child");
    assert_eq!(o.pointer.as_deref(), Some(c.as_str()));
    assert!(
        has_issue(o, ErrorKind::Corrupt, "metadata"),
        "{:#?}",
        o.issues
    );
}

#[test]
fn duplicate_metadata_paths_are_diagnosed() {
    let f = Fixture::new();
    let child = f.init_at("child");
    let c = f.commit_at(&child, "child");
    f.write(
        ".gitmodules",
        &modules(&[("one", "child"), ("two", "child")]),
    );
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &c, "child");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    let o = occurrence(&d, "child");
    assert!(
        has_issue(o, ErrorKind::Corrupt, "duplicate"),
        "{:#?}",
        o.issues
    );
}

#[test]
fn escaping_metadata_and_symlinked_checkouts_are_rejected() {
    let f = Fixture::new();
    let outside = f.init_at("elsewhere/repo");
    let o_commit = f.commit_at(&outside, "outside");
    std::os::unix::fs::symlink(f.path().join("elsewhere"), f.path().join("link")).unwrap();
    f.write(
        ".gitmodules",
        &modules(&[("escape", "../escape"), ("linked", "link/repo")]),
    );
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &o_commit, "link/repo");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    assert!(
        has_issue(&d.occurrences[0], ErrorKind::PathEscape, "escape"),
        "{:#?}",
        d.occurrences[0].issues
    );
    let linked = occurrence(&d, "link/repo");
    assert!(
        has_issue(linked, ErrorKind::PathEscape, "symlink"),
        "{:#?}",
        linked.issues
    );
    assert!(
        linked.common_dir.is_none(),
        "symlinked checkout must not be opened"
    );
}

#[test]
fn uninitialized_directory_never_discovers_the_parent() {
    let f = Fixture::new();
    let root_commit = f.commit("seed");
    std::fs::create_dir_all(f.path().join("empty")).unwrap();
    f.write(".gitmodules", &modules(&[("empty", "empty")]));
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &root_commit, "empty");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    let o = occurrence(&d, "empty");
    assert!(
        has_issue(o, ErrorKind::Uninitialized, ""),
        "{:#?}",
        o.issues
    );
    assert!(o.common_dir.is_none());
    assert!(
        o.commit.is_none(),
        "the root's commit must not be read through the empty dir"
    );
}

#[test]
fn depth_five_is_a_recorded_boundary() {
    let f = Fixture::new();
    let levels = 6;
    let dirs: Vec<_> = (1..=levels)
        .map(|depth| f.init_at(&vec!["n"; depth].join("/")))
        .collect();
    let mut below = f.commit_at(&dirs[levels - 1], "level 6");
    for dir in dirs[..levels - 1].iter().rev() {
        f.record_gitlink(dir, &below, "n");
        below = f.commit_at(dir, "level");
    }
    f.record_gitlink(f.path(), &below, "n");
    f.commit("root");
    let d = run(f.path(), "HEAD");
    let deepest = d.occurrences.iter().map(|o| o.depth).max().unwrap();
    assert_eq!(deepest, 5);
    let boundary = occurrence(&d, "n/n/n/n/n");
    assert!(
        has_issue(boundary, ErrorKind::DepthLimit, ""),
        "{:#?}",
        boundary.issues
    );
}

/// Build a tree with `git mktree`, which (unlike update-index) does not refuse
/// dangerous names, so crafted repositories can be reproduced.
fn mktree(f: &Fixture, entries: &[String]) -> String {
    let mut command = f.git_command(&["mktree"]);
    command
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped());
    let mut child = command.spawn().unwrap();
    use std::io::Write;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(entries.join("\n").as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn commit_tree(f: &Fixture, tree: &str) -> String {
    let commit = f.git(&["commit-tree", tree, "-m", "crafted"]);
    f.git(&["update-ref", "refs/heads/develop", &commit]);
    commit
}

#[test]
fn crafted_dot_git_components_are_rejected_and_not_opened() {
    let f = Fixture::new();
    let nested = f.init_at("sub/.GIT");
    let inner = f.commit_at(&nested, "inside a dot git");
    let sub = mktree(&f, &[format!("160000 commit {inner}\t.GIT")]);
    let root = mktree(&f, &[format!("040000 tree {sub}\tsub")]);
    commit_tree(&f, &root);
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), ["."], "{:#?}", d.occurrences);
    assert!(
        has_issue(&d.occurrences[0], ErrorKind::PathEscape, ".GIT"),
        "{:#?}",
        d.occurrences[0].issues
    );
}

#[test]
fn exponentially_shared_subtrees_hit_the_entry_cap() {
    let f = Fixture::new();
    let blob = f.git(&["hash-object", "-w", "--stdin"]);
    let mut tree = mktree(&f, &[format!("100644 blob {blob}\tleaf")]);
    for _ in 0..20 {
        tree = mktree(
            &f,
            &[
                format!("040000 tree {tree}\ta"),
                format!("040000 tree {tree}\tb"),
            ],
        );
    }
    commit_tree(&f, &tree);
    let d = run(f.path(), "HEAD");
    assert!(
        has_issue(&d.occurrences[0], ErrorKind::DepthLimit, "entries"),
        "{:#?}",
        d.occurrences[0].issues
    );
}

// ---- repositories on disk that no commit records -------------------------------------

/// A root with one commit and a `.gitignore`.
fn plain_root(ignore: &str) -> Fixture {
    let f = Fixture::new();
    f.write(".gitignore", ignore.as_bytes());
    f.git(&["add", ".gitignore"]);
    f.commit("root");
    f
}

#[test]
fn untracked_and_ignored_nested_repositories_are_discovered_at_their_head() {
    let f = plain_root("vendor/\n");
    let tools = f.init_at("tools/a");
    let tools_head = f.commit_at(&tools, "a");
    let vendor = f.init_at("vendor/b");
    let vendor_head = f.commit_at(&vendor, "b");
    let d = run(f.path(), "HEAD");
    for (path, head) in [("tools/a", &tools_head), ("vendor/b", &vendor_head)] {
        let o = occurrence(&d, path);
        assert_eq!(o.parent, Some(0), "{path} hangs under the root");
        assert_eq!(o.pointer, None, "{path} has no recorded pointer");
        assert_eq!(o.parent_commit, None, "{path} is recorded by no commit");
        assert_eq!(
            o.commit.as_ref().map(|c| c.oid.as_str()),
            Some(head.as_str())
        );
        assert!(o.issues.is_empty(), "{path}: {:?}", o.issues);
    }
}

#[test]
fn heavy_directories_linked_worktrees_and_symlinks_are_not_scanned() {
    let f = plain_root("node_modules/\n.worktrees/\n");
    let x = f.init_at("node_modules/pkg");
    f.commit_at(&x, "x");
    let outside = f.init_at("tools/real");
    f.commit_at(&outside, "real");
    // A linked worktree of the root inside it: a `.git` file, already one of its checkouts.
    f.git(&["worktree", "add", "--quiet", ".worktrees/wt", "-b", "wt"]);
    std::os::unix::fs::symlink(&outside, f.path().join("link")).unwrap();
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), [".", "tools/real"]);
}

#[test]
fn an_unrecorded_repository_inside_another_is_that_ones_child() {
    let f = plain_root("");
    let a = f.init_at("a");
    f.commit_at(&a, "a");
    let b = f.init_at("a/deep/b");
    f.commit_at(&b, "b");
    let d = run(f.path(), "HEAD");
    let index_a = d
        .occurrences
        .iter()
        .position(|o| o.relative_path == "a")
        .unwrap();
    assert_eq!(occurrence(&d, "a").parent, Some(0));
    assert_eq!(occurrence(&d, "a/deep/b").parent, Some(index_a));
}

#[test]
fn a_recorded_submodule_is_listed_once_and_a_historical_revision_lists_only_what_it_recorded() {
    let f = plain_root("");
    let first = f.git(&["rev-parse", "HEAD"]);
    let child = f.init_at("lib");
    let pointer = f.commit_at(&child, "lib");
    f.write(".gitmodules", &modules(&[("lib", "lib")]));
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &pointer, "lib");
    f.commit("record lib");
    let extra = f.init_at("tools/x");
    f.commit_at(&extra, "x");
    let now = run(f.path(), "HEAD");
    assert_eq!(paths(&now), [".", "lib", "tools/x"]);
    assert_eq!(
        occurrence(&now, "lib").pointer.as_deref(),
        Some(pointer.as_str())
    );
    // The first commit recorded nothing: that is all it shows.
    let then = run(f.path(), &first);
    assert_eq!(paths(&then), ["."]);
}

// ---- review of 30095bb..6fc726e ------------------------------------------------------

#[test]
fn review_1_a_linked_worktree_is_not_entered_so_its_clones_are_not_extra_repositories() {
    let f = plain_root("vendor/\n.worktrees/\n");
    let a = f.init_at("vendor/a");
    f.commit_at(&a, "a");
    f.git(&[
        "worktree",
        "add",
        "--quiet",
        ".worktrees/feature",
        "-b",
        "feature",
    ]);
    // The same tool cloned inside the worktree: that checkout's, not the root's.
    let inside = f.init_at(".worktrees/feature/vendor/a");
    f.commit_at(&inside, "a2");
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), [".", "vendor/a"]);
}

/// Root records `lib`; `lib` ignores `tools/`, which holds a cloned repository.
fn submodule_with_a_clone(f: &Fixture) -> std::path::PathBuf {
    let lib = f.init_at("lib");
    f.write("lib/.gitignore", b"tools/\n");
    f.git_at(&lib, &["add", ".gitignore"]);
    let pointer = f.commit_at(&lib, "lib");
    let x = f.init_at("lib/tools/x");
    f.commit_at(&x, "x");
    f.write(".gitmodules", &modules(&[("lib", "lib")]));
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &pointer, "lib");
    f.commit("record lib");
    lib
}

#[test]
fn review_2_a_moved_submodule_still_shows_the_repositories_in_its_folder() {
    let f = Fixture::new();
    let lib = submodule_with_a_clone(&f);
    assert!(paths(&run(f.path(), "HEAD")).contains(&"lib/tools/x"));
    f.commit_at(&lib, "new work in lib"); // lib moves away from its recorded pointer
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), [".", "lib", "lib/tools/x"]);
}

#[test]
fn review_2_a_moved_submodule_does_not_list_its_own_newer_submodule_as_unrecorded() {
    // lib's recorded commit has no submodules; its newer HEAD records `sub`, an
    // old-style checkout with a `.git` directory. That is a submodule, not a clone.
    let f = Fixture::new();
    let lib = f.init_at("lib");
    let pointer = f.commit_at(&lib, "lib");
    let sub = f.init_at("lib/sub");
    let sub_head = f.commit_at(&sub, "sub");
    f.write("lib/.gitmodules", &modules(&[("sub", "sub")]));
    f.git_at(&lib, &["add", ".gitmodules"]);
    f.record_gitlink(&lib, &sub_head, "sub");
    f.commit_at(&lib, "record sub");
    f.write(".gitmodules", &modules(&[("lib", "lib")]));
    f.git(&["add", ".gitmodules"]);
    f.record_gitlink(f.path(), &pointer, "lib");
    f.commit("record lib");
    let d = run(f.path(), "HEAD");
    assert_eq!(paths(&d), [".", "lib"]);
}

#[test]
fn review_3_a_new_repository_with_no_commit_says_so() {
    let f = plain_root("");
    f.init_at("tools/new");
    let d = run(f.path(), "HEAD");
    let o = occurrence(&d, "tools/new");
    assert!(
        has_issue(o, ErrorKind::Unborn, "no commit yet"),
        "{:#?}",
        o.issues
    );
    assert!(
        !o.issues.iter().any(|i| i.message.contains("rev-spec")),
        "{:#?}",
        o.issues
    );
}
