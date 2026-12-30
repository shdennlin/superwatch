mod support;

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::Engine,
    error::ErrorKind,
    model::{CheckoutKind, CheckoutSelector, EngineOptions},
    read::{GixAdapter, HeadState},
    stop::Stop,
    worktrees::{enumerate, enumerate_all, WorktreeSet},
};
use support::Fixture;

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(30))
}

fn engine() -> Engine<GixAdapter> {
    Engine::new(GixAdapter, &EngineOptions::default()).unwrap()
}

/// One parsed `git worktree list --porcelain -z` record.
#[derive(Debug, Default, PartialEq)]
struct OracleEntry {
    head: Option<String>,
    branch: Option<String>,
    detached: bool,
    bare: bool,
    locked: Option<String>,
    prunable: bool,
}

fn oracle(f: &Fixture) -> BTreeMap<PathBuf, OracleEntry> {
    let raw = f.git(&["worktree", "list", "--porcelain", "-z"]);
    let mut entries = BTreeMap::new();
    let mut current: Option<(PathBuf, OracleEntry)> = None;
    for field in raw.split('\0') {
        if field.is_empty() {
            if let Some((path, entry)) = current.take() {
                entries.insert(path, entry);
            }
            continue;
        }
        let (key, value) = field.split_once(' ').unwrap_or((field, ""));
        if key == "worktree" {
            // Removed checkouts cannot be canonicalized; keep Git's spelling then.
            let path = fs::canonicalize(value).unwrap_or_else(|_| PathBuf::from(value));
            current = Some((path, OracleEntry::default()));
            continue;
        }
        let entry = &mut current.as_mut().unwrap().1;
        match key {
            "HEAD" => entry.head = Some(value.to_owned()),
            "branch" => entry.branch = Some(value.to_owned()),
            "detached" => entry.detached = true,
            "bare" => entry.bare = true,
            "locked" => entry.locked = Some(value.to_owned()),
            "prunable" => entry.prunable = true,
            _ => {}
        }
    }
    if let Some((path, entry)) = current {
        entries.insert(path, entry);
    }
    entries
}

struct Layout {
    f: Fixture,
    _outside: tempfile::TempDir,
    feature: PathBuf,
    detached: PathBuf,
    locked: PathBuf,
    removed: PathBuf,
}

fn layout() -> Layout {
    let f = Fixture::new();
    let base = f.commit("base");
    let outside = tempfile::Builder::new()
        .prefix("superwatch outside ")
        .tempdir()
        .unwrap();
    let feature = outside.path().join("feature checkout");
    let detached = outside.path().join("detached");
    let locked = outside.path().join("locked");
    let removed = outside.path().join("removed");
    let add = |args: &[&str]| {
        let mut full = vec!["worktree", "add", "--quiet"];
        full.extend_from_slice(args);
        f.git(&full);
    };
    add(&["-b", "feature", feature.to_str().unwrap()]);
    add(&["--detach", detached.to_str().unwrap(), &base]);
    add(&["-b", "locked-branch", locked.to_str().unwrap()]);
    f.git(&[
        "worktree",
        "lock",
        "--reason",
        "offline disk",
        locked.to_str().unwrap(),
    ]);
    add(&["-b", "removed-branch", removed.to_str().unwrap()]);
    let feature_commit = f.commit_at(&feature, "feature work");
    assert_ne!(feature_commit, base);
    // Fixture-only mutation: delete the checkout but keep its registration.
    let removed_canonical = fs::canonicalize(&removed).unwrap();
    fs::remove_dir_all(&removed).unwrap();
    Layout {
        feature: fs::canonicalize(&feature).unwrap(),
        detached: fs::canonicalize(&detached).unwrap(),
        locked: fs::canonicalize(&locked).unwrap(),
        removed: removed_canonical,
        _outside: outside,
        f,
    }
}

fn read_only<T>(paths: &[&Path], probe: impl FnOnce() -> T) -> T {
    let before: Vec<_> = paths.iter().map(|p| support::bytes_manifest(p)).collect();
    let value = probe();
    let after: Vec<_> = paths.iter().map(|p| support::bytes_manifest(p)).collect();
    assert_eq!(before, after, "enumeration changed repository bytes");
    value
}

fn by_path(set: &WorktreeSet) -> BTreeMap<PathBuf, &superwatch_core::worktrees::WorktreeRecord> {
    set.records
        .iter()
        .map(|r| {
            let path = r.meta.path.clone().unwrap_or_else(|_| {
                // Missing checkouts keep the registered location from the oracle.
                PathBuf::new()
            });
            (path, r)
        })
        .collect()
}

#[test]
fn records_match_git_registrations_and_lock_prune_state() {
    let l = layout();
    let main = fs::canonicalize(l.f.path()).unwrap();
    let set = read_only(&[l.f.path(), l._outside.path()], || {
        enumerate(&engine(), l.f.path(), &token()).unwrap()
    });
    let expected = oracle(&l.f);
    assert_eq!(set.records.len(), expected.len());

    let records = by_path(&set);
    for (path, oracle_entry) in &expected {
        if *path == l.removed {
            continue;
        }
        let record = records
            .get(path)
            .unwrap_or_else(|| panic!("missing {path:?} in {records:#?}"));
        assert_eq!(
            record.meta.locked,
            oracle_entry.locked.is_some(),
            "{path:?}"
        );
        assert_eq!(record.meta.prunable, oracle_entry.prunable, "{path:?}");
        assert_eq!(record.meta.bare, oracle_entry.bare, "{path:?}");
        let checkout = record.meta.checkout.as_ref().unwrap();
        match (&checkout.head, &oracle_entry.branch) {
            (HeadState::Branch { name, oid }, Some(branch)) => {
                assert_eq!(name, branch);
                assert_eq!(Some(oid.as_str()), oracle_entry.head.as_deref());
            }
            (HeadState::Detached { oid }, None) => {
                assert!(oracle_entry.detached);
                assert_eq!(Some(oid.as_str()), oracle_entry.head.as_deref());
            }
            other => panic!("{path:?}: {other:?} vs {oracle_entry:?}"),
        }
    }

    let main_record = records[&main];
    assert_eq!(
        (main_record.key.as_str(), main_record.kind),
        ("main", CheckoutKind::Main)
    );
    assert_eq!(main_record.selector, CheckoutSelector::Main);
    let locked = records[&l.locked];
    assert_eq!(locked.meta.lock_reason.as_deref(), Some("offline disk"));
    assert!(!locked.meta.prunable, "a lock suppresses pruning");
}

#[test]
fn main_and_linked_share_common_identity_but_not_private_dirs() {
    let l = layout();
    let set = enumerate(&engine(), l.f.path(), &token()).unwrap();
    let records = by_path(&set);
    let feature = records[&l.feature];
    let main = records[&fs::canonicalize(l.f.path()).unwrap()];
    assert_eq!(feature.kind, CheckoutKind::Worktree);
    // Git derives the registration name from the directory, replacing the space.
    assert_eq!(feature.key, "worktree/feature-checkout");
    assert_eq!(
        feature.selector,
        CheckoutSelector::Worktree {
            registration: "feature-checkout".into()
        }
    );
    assert_ne!(feature.meta.git_dir, main.meta.git_dir);
    assert_ne!(feature.key, main.key);
    // Enumerating from the linked checkout yields the same repository set.
    let from_linked = enumerate(&engine(), &l.feature, &token()).unwrap();
    assert_eq!(from_linked.common_dir, set.common_dir);
    assert_eq!(from_linked.records.len(), set.records.len());
}

#[test]
fn removed_checkout_stays_a_prunable_unavailable_row() {
    let l = layout();
    let set = enumerate(&engine(), l.f.path(), &token()).unwrap();
    let removed = set
        .get("worktree/removed")
        .expect("registration remains a row");
    assert!(removed.meta.prunable);
    assert_eq!(
        removed.meta.path.as_ref().unwrap_err().kind,
        ErrorKind::Uninitialized
    );
    assert_eq!(
        removed.status_path().unwrap_err().kind,
        ErrorKind::Uninitialized
    );
    // HEAD is still readable from the private Git directory.
    assert!(matches!(
        removed.meta.checkout.as_ref().unwrap().head,
        HeadState::Branch { ref name, .. } if name == "refs/heads/removed-branch"
    ));
}

#[test]
fn outside_root_registration_is_accepted_and_unregistered_paths_are_rejected() {
    let l = layout();
    let set = enumerate(&engine(), l.f.path(), &token()).unwrap();
    assert_eq!(
        set.resolve(&l.feature).unwrap().key,
        "worktree/feature-checkout"
    );
    assert_eq!(set.resolve(&l.detached).unwrap().key, "worktree/detached");
    // An imported path that is a repository but not a registered checkout.
    let stranger = l._outside.path().join("stranger");
    l.f.git(&[
        "clone",
        "--quiet",
        l.f.path().to_str().unwrap(),
        stranger.to_str().unwrap(),
    ]);
    assert_eq!(
        set.resolve(&stranger).unwrap_err().kind,
        ErrorKind::InvalidRoot
    );
    // A subdirectory of a registered checkout is not itself registered.
    fs::create_dir_all(l.feature.join("sub")).unwrap();
    assert_eq!(
        set.resolve(&l.feature.join("sub")).unwrap_err().kind,
        ErrorKind::InvalidRoot
    );
}

#[test]
fn bare_repository_has_a_main_entry_without_status() {
    let l = layout();
    let bare = l._outside.path().join("bare.git");
    l.f.git(&[
        "clone",
        "--quiet",
        "--bare",
        l.f.path().to_str().unwrap(),
        bare.to_str().unwrap(),
    ]);
    let set = enumerate(&engine(), &bare, &token()).unwrap();
    assert_eq!(set.records.len(), 1);
    assert!(set.records[0].meta.bare);
    assert_eq!(
        set.records[0].status_path().unwrap_err().kind,
        ErrorKind::Unsupported
    );
}

#[test]
fn enumerating_main_and_linked_paths_lists_the_repository_once() {
    let l = layout();
    let other = Fixture::new();
    other.commit("other");
    let engine = engine();
    let (sets, indices) = enumerate_all(
        &engine,
        &[
            l.f.path().to_owned(),
            l.feature.clone(),
            other.path().to_owned(),
        ],
        &token(),
    );
    assert_eq!(sets.len(), 2);
    let indices: Vec<_> = indices.into_iter().map(Result::unwrap).collect();
    assert_eq!(indices, [0, 0, 1]);
}

#[test]
fn enumeration_does_not_traverse_nested_modules_of_worktrees() {
    let l = layout();
    let nested = l.f.init_at("feature-nested-probe");
    l.f.commit_at(&nested, "nested");
    let set = enumerate(&engine(), l.f.path(), &token()).unwrap();
    assert!(set.records.iter().all(|r| r
        .meta
        .path
        .as_ref()
        .map_or(true, |p| !p.ends_with("feature-nested-probe"))));
}
