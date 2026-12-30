mod support;

use gix::bstr::ByteSlice;
use std::{
    fs,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use support::{bytes_manifest, Fixture};

fn open(path: &Path) -> gix::Repository {
    let mut permissions = gix::open::Permissions::isolated();
    permissions.config.git_binary = false;
    permissions.attributes.git_binary = false;
    gix::open_opts(
        path,
        gix::open::Options::isolated().permissions(permissions),
    )
    .unwrap()
}

#[test]
fn safe_status_reports_staged_unstaged_and_untracked_without_writes() {
    let fixture = Fixture::new();
    fixture.write("staged", b"old\n");
    fixture.write("unstaged", b"old\n");
    fixture.git(&["add", "."]);
    fixture.commit("status base");
    fixture.write("staged", b"new staged\n");
    fixture.git(&["add", "staged"]);
    fixture.write("unstaged", b"new unstaged\n");
    fixture.write("untracked", b"new\n");
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        let items = safe_status(&mut repo, Arc::new(AtomicBool::new(false))).unwrap();
        assert!(items
            .iter()
            .any(|item| matches!(item, gix::status::Item::TreeIndex(_))
                && item.location() == "staged".as_bytes().as_bstr()));
        for name in ["unstaged", "untracked"] {
            assert!(items
                .iter()
                .any(|item| matches!(item, gix::status::Item::IndexWorktree(_))
                    && item.location() == name.as_bytes().as_bstr()));
        }
    });
}

#[test]
fn external_helpers_are_never_run_and_active_conversion_is_explicitly_unavailable() {
    let fixture = Fixture::new();
    fixture.write("file", b"base\n");
    fixture.git(&["add", "file"]);
    fixture.commit("helper sentinel");
    let command = "printf forbidden > helper-executed; cat";
    for key in [
        "filter.sentinel.clean",
        "filter.sentinel.smudge",
        "filter.sentinel.process",
        "core.fsmonitor",
        "credential.helper",
        "diff.external",
        "diff.sentinel.command",
        "diff.sentinel.textconv",
        "core.sshCommand",
    ] {
        fixture.git(&["config", key, command]);
    }
    fixture.git(&["config", "filter.sentinel.required", "true"]);
    fixture.git(&[
        "config",
        "remote.origin.url",
        "https://invalid.invalid/offline",
    ]);
    fixture.git(&["config", "remote.origin.promisor", "true"]);
    fixture.git(&["config", "extensions.partialClone", "origin"]);
    // Unused driver must leave an ordinary clean repository supported.
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        assert!(safe_status(&mut repo, Arc::new(AtomicBool::new(false)))
            .unwrap()
            .is_empty());
        assert!(!fixture.path().join("helper-executed").exists());
    });
    fixture.write(".gitattributes", b"file filter=sentinel diff=sentinel\n");
    fixture.write("file", b"different content forces hashing\n");
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        let error = safe_status(&mut repo, Arc::new(AtomicBool::new(false))).unwrap_err();
        assert!(error.contains("external conversion unavailable"), "{error}");
        assert!(!fixture.path().join("helper-executed").exists());
    });
}

fn safe_status(
    repo: &mut gix::Repository,
    stop: Arc<AtomicBool>,
) -> Result<Vec<gix::status::Item>, String> {
    if stop.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    prepare_helper_free_status(repo, &stop)?;
    synchronous_status(repo, &stop, false)
}

struct StatusCollector<'a> {
    stop: &'a AtomicBool,
    cancel_on_first: bool,
    items: Vec<gix::status::Item>,
}

impl<'index> gix::status::plumbing::index_as_worktree_with_renames::VisitEntry<'index>
    for StatusCollector<'_>
{
    type ContentChange = ();
    type SubmoduleStatus = gix::submodule::Status;

    fn visit_entry(
        &mut self,
        entry: gix::status::plumbing::index_as_worktree_with_renames::Entry<
            'index,
            (),
            Self::SubmoduleStatus,
        >,
    ) {
        let item = gix::status::index_worktree::Item::from(entry);
        if item.summary().is_some() {
            self.items.push(gix::status::Item::IndexWorktree(item));
        }
        if self.cancel_on_first {
            self.stop.store(true, Ordering::Release);
        }
    }
}

fn synchronous_status(
    repo: &gix::Repository,
    stop: &AtomicBool,
    cancel_on_first: bool,
) -> Result<Vec<gix::status::Item>, String> {
    if stop.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    let index = repo.index_or_empty().map_err(|e| e.to_string())?;
    let tree = repo.head_tree_id_or_empty().map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    repo.tree_index_status(
        &tree,
        &index,
        None,
        gix::status::tree_index::TrackRenames::AsConfigured,
        |change, _, _| {
            if stop.load(Ordering::Acquire) {
                return Ok(std::ops::ControlFlow::Break(()));
            }
            items.push(gix::status::Item::TreeIndex(change.into_owned()));
            Ok(std::ops::ControlFlow::Continue(()))
        },
    )
    .map_err(|e| e.to_string())?;
    if stop.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    let mut collector = StatusCollector {
        stop,
        cancel_on_first,
        items,
    };
    let result = repo.index_worktree_status(
        &index,
        Vec::<gix::bstr::BString>::new(),
        &mut collector,
        gix::status::plumbing::index_as_worktree::traits::FastEq,
        gix::status::index_worktree::BuiltinSubmoduleStatus::new(
            repo.clone().into_sync(),
            gix::status::Submodule::default(),
        )
        .map_err(|e| e.to_string())?,
        &mut gix::progress::Discard,
        stop,
        gix::status::index_worktree::Options {
            thread_limit: Some(1),
            dirwalk_options: Some(repo.dirwalk_options().map_err(|e| e.to_string())?),
            ..Default::default()
        },
    );
    if stop.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    result.map_err(|e| e.to_string())?;
    Ok(collector.items)
}

// Capability composition only. Production integration and scheduling belong to F5+.
fn prepare_helper_free_status(repo: &mut gix::Repository, stop: &AtomicBool) -> Result<(), String> {
    prepare_helper_free_status_observing(repo, stop, || {})
}

fn prepare_helper_free_status_observing(
    repo: &mut gix::Repository,
    stop: &AtomicBool,
    mut observed_entry: impl FnMut(),
) -> Result<(), String> {
    let fail = |err: gix::Error| err.to_string();
    let drivers: Vec<_> = {
        let config = repo.config_snapshot();
        ["filter", "diff"]
            .into_iter()
            .flat_map(|kind| {
                config
                    .plumbing()
                    .sections_by_name(kind)
                    .into_iter()
                    .flatten()
                    .filter_map(move |section| {
                        let external = match kind {
                            "filter" => ["clean", "smudge", "process"]
                                .iter()
                                .any(|key| section.value(key).is_some()),
                            _ => ["command", "textconv"]
                                .iter()
                                .any(|key| section.value(key).is_some()),
                        };
                        external
                            .then(|| {
                                section
                                    .header()
                                    .subsection_name()
                                    .map(|name| (kind, name.to_owned()))
                            })
                            .flatten()
                    })
            })
            .collect()
    };
    {
        let index = repo.index_or_empty().map_err(fail)?;
        let worktree = repo.worktree().ok_or("status requires worktree")?;
        let mut attributes = worktree.attributes_only().map_err(fail)?;
        let mut matches = attributes.selected_attribute_matches(["filter", "diff"]);
        for entry in index.entries() {
            if stop.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            if entry.mode == gix::index::entry::Mode::COMMIT {
                return Err(
                    "submodule status requires separately sanitized child repository".into(),
                );
            }
            matches.reset();
            attributes
                .at_entry(entry.path(&index), Some(entry.mode))
                .map_err(fail)?
                .matching_attributes(&mut matches);
            for assignment in matches.iter_selected().map(|m| m.assignment) {
                if let Some(value) = assignment.state.as_bstr() {
                    if drivers.iter().any(|(kind, name)| {
                        assignment.name.as_str() == *kind && value == name.as_bstr()
                    }) {
                        return Err(format!(
                            "external conversion unavailable for {}",
                            entry.path(&index)
                        ));
                    }
                }
            }
            observed_entry();
        }
    }
    if stop.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    {
        let mut config = repo.config_snapshot_mut();
        for kind in ["filter", "credential"] {
            let ids: Vec<_> = config
                .sections_and_ids_by_name(kind)
                .into_iter()
                .flatten()
                .map(|(_, id)| id)
                .collect();
            for id in ids {
                config.remove_section_by_id(id);
            }
        }
        let ids: Vec<_> = config
            .sections_and_ids_by_name("diff")
            .into_iter()
            .flatten()
            .map(|(_, id)| id)
            .collect();
        for id in ids {
            let mut section = config.section_mut_by_id(id).unwrap();
            for key in ["command", "textconv", "external"] {
                while section.remove(key).is_some() {}
            }
        }
        for (key, value) in [
            ("core.fsmonitor", "false"),
            ("core.hooksPath", "disabled-hooks"),
            ("core.sshCommand", ""),
            ("core.untrackedCache", "false"),
        ] {
            config
                .set_raw_value(key, value)
                .map_err(|err| err.to_string())?;
        }
        config.commit().map_err(fail)?;
    }
    Ok(())
}

#[test]
fn synchronous_status_cancels_during_tracked_preflight_and_work_with_owned_lifetimes() {
    let fixture = Fixture::new();
    for i in 0..512 {
        fixture.write(&format!("tracked/{i:04}"), b"base\n");
    }
    fixture.git(&["add", "."]);
    fixture.commit("tracked cancellation");
    for i in 0..512 {
        fixture.write(&format!("tracked/{i:04}"), b"modified\n");
    }
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        let stop = Arc::new(AtomicBool::new(false));
        let mut seen = 0;
        let preflight = prepare_helper_free_status_observing(&mut repo, &stop, || {
            seen += 1;
            stop.store(true, Ordering::Release);
        });
        assert_eq!(preflight.unwrap_err(), "cancelled");
        assert_eq!(
            seen, 1,
            "preflight checks cancellation before each indexed path"
        );
        assert_eq!(
            synchronous_status(&repo, &stop, false).unwrap_err(),
            "cancelled"
        );
        stop.store(false, Ordering::Release);
        prepare_helper_free_status(&mut repo, &stop).unwrap();
        let started = std::time::Instant::now();
        let result = synchronous_status(&repo, &stop, true);
        assert_eq!(result.unwrap_err(), "cancelled");
        assert!(
            stop.load(Ordering::Acquire),
            "collector cancels only after receiving real work"
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(Arc::strong_count(&stop), 1);
        let weak = Arc::downgrade(&stop);
        drop(stop);
        assert!(weak.upgrade().is_none());
    });
}

#[test]
fn explicit_external_config_and_attributes_are_preserved_while_unused_filter_is_sanitized() {
    let fixture = Fixture::new();
    fixture.write("file", b"line\r\n");
    fixture.write(".git/global-attributes", b"file text\n");
    fixture.write(".git/global-excludes", b"ignored\n");
    fixture.write("ignored", b"ignore me\n");
    let config = format!("[core]\n autocrlf = true\n attributesFile = {}\n excludesFile = {}\n[filter \"unused\"]\n clean = printf forbidden > helper-executed; cat\n", fixture.path().join(".git/global-attributes").display(), fixture.path().join(".git/global-excludes").display());
    fixture.write(".git/global-config", config.as_bytes());
    let include = format!(
        "include.path={}",
        fixture.path().join(".git/global-config").display()
    );
    fixture.git(&["-c", &include, "add", "file"]);
    fixture.git(&[
        "-c",
        &include,
        "commit",
        "--quiet",
        "-m",
        "global-style config",
    ]);
    fixture.write("file", b"line\r\n");
    let oracle = fixture.git(&["-c", &include, "status", "--porcelain=v1"]);
    assert!(
        oracle.is_empty(),
        "oracle={oracle:?}; diff={:?}; attr={:?}; config={:?}",
        fixture.git(&["-c", &include, "diff", "--", "file"]),
        fixture.git(&["-c", &include, "check-attr", "-a", "--", "file"]),
        fixture.git(&["-c", &include, "config", "--get", "core.autocrlf"])
    );
    let configured_repo = || {
        let mut permissions = gix::open::Permissions::isolated();
        permissions.config.system = true;
        permissions.config.git_binary = false;
        permissions.attributes.git_binary = false;
        gix::open_opts(
            fixture.path(),
            gix::open::Options::isolated()
                .permissions(permissions)
                .system_config_path(fixture.path().join(".git/global-config")),
        )
        .unwrap()
    };
    read_only(&fixture, || {
        let mut repo = configured_repo();
        assert_eq!(repo.config_snapshot().boolean("core.autocrlf"), Some(true));
        let items = safe_status(&mut repo, Arc::new(AtomicBool::new(false))).unwrap();
        assert!(
            items.is_empty(),
            "merged config must remain semantically effective: {items:?}"
        );
        assert!(!fixture.path().join("helper-executed").exists());
    });
    fixture.write(".git/global-attributes", b"file text filter=unused\n");
    read_only(&fixture, || {
        let mut repo = configured_repo();
        assert!(safe_status(&mut repo, Arc::new(AtomicBool::new(false)))
            .unwrap_err()
            .contains("external conversion unavailable"));
        assert!(!fixture.path().join("helper-executed").exists());
    });
}

fn status_iter(repo: &gix::Repository, stop: Arc<AtomicBool>) -> Result<gix::status::Iter, String> {
    repo.status(gix::progress::Discard)
        .map_err(|e| e.to_string())?
        .should_interrupt_owned(stop)
        .index_worktree_options_mut(|options| options.thread_limit = Some(1))
        .untracked_files(gix::status::UntrackedFiles::Files)
        .into_iter(Vec::<gix::bstr::BString>::new())
        .map_err(|e| e.to_string())
}

#[test]
fn status_exposes_conflict_stages() {
    let fixture = Fixture::new();
    fixture.write("conflict", b"base\n");
    fixture.git(&["add", "."]);
    fixture.commit("base");
    fixture.git(&["checkout", "--quiet", "-b", "side"]);
    fixture.write("conflict", b"side\n");
    fixture.git(&["add", "."]);
    fixture.commit("side");
    fixture.git(&["checkout", "--quiet", "develop"]);
    fixture.write("conflict", b"main\n");
    fixture.git(&["add", "."]);
    fixture.commit("main");
    assert!(!fixture
        .git_command(&["merge", "--no-edit", "side"])
        .output()
        .unwrap()
        .status
        .success());
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        let items = safe_status(&mut repo, Arc::new(AtomicBool::new(false))).unwrap();
        assert!(items.iter().any(|item| matches!(item,
            gix::status::Item::IndexWorktree(gix::status::index_worktree::Item::Modification {
                status: gix::status::plumbing::index_as_worktree::EntryStatus::Conflict { entries, .. }, ..
            }) if entries.iter().all(Option::is_some)
        )));
    });
}

#[test]
fn owned_status_iterator_accepts_cancellation_on_this_fixture() {
    let fixture = Fixture::new();
    fixture.commit("cancel status");
    for i in 0..4096 {
        fixture.write(&format!("untracked/{i:04}"), b"data\n");
    }
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        let stop = Arc::new(AtomicBool::new(true));
        assert_eq!(
            safe_status(&mut repo, stop.clone()).unwrap_err(),
            "cancelled"
        );
        prepare_helper_free_status(&mut repo, &AtomicBool::new(false)).unwrap();
        // Set on the platform BEFORE into_iter/first next: producers start at into_iter.
        let mut cancelled = status_iter(&repo, stop.clone()).unwrap();
        let started = std::time::Instant::now();
        for _ in cancelled.by_ref() {}
        drop(cancelled);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        while Arc::strong_count(&stop) != 1 && started.elapsed() < std::time::Duration::from_secs(5)
        {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert_eq!(
            Arc::strong_count(&stop),
            1,
            "retire producers before reusing token"
        );
        stop.store(false, Ordering::Release);
        let weak = Arc::downgrade(&stop);
        let mut during = status_iter(&repo, stop.clone()).unwrap();
        assert!(during.next().unwrap().is_ok(), "status must actually begin");
        stop.store(true, Ordering::Release);
        let started = std::time::Instant::now();
        // Drain available items; cancellation can still return None on a receive
        // timeout without joining, so this exploratory probe also waits below.
        for _ in during.by_ref() {}
        drop(during);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        // This iterator can detach on a cancelled receive timeout. Wait only in
        // this exploratory probe; the synchronous path above needs no such wait.
        while Arc::strong_count(&stop) != 1 && started.elapsed() < std::time::Duration::from_secs(5)
        {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert_eq!(Arc::strong_count(&stop), 1);
        drop(stop);
        assert!(weak.upgrade().is_none());
    });
}

#[test]
fn built_in_crlf_attributes_and_excludes_remain_effective() {
    let fixture = Fixture::new();
    fixture.git(&["config", "core.autocrlf", "true"]);
    fixture.write(".gitattributes", b"file text eol=crlf\n");
    fixture.write("file", b"line\r\n");
    fixture.write(".git/info/exclude", b"ignored\n");
    fixture.git(&["add", "."]);
    fixture.commit("crlf");
    // Force a stat mismatch while retaining the required CRLF working representation.
    fixture.write("file", b"line\r\n");
    fixture.write("ignored", b"ignored\n");
    let oracle = fixture.git(&["status", "--porcelain=v1"]);
    assert!(oracle.is_empty(), "fixture must be Git-clean: {oracle}");
    read_only(&fixture, || {
        let mut repo = open(fixture.path());
        let items = safe_status(&mut repo, Arc::new(AtomicBool::new(false))).unwrap();
        assert!(items.is_empty(), "Git oracle={oracle:?}, gix={items:?}");
        assert_eq!(repo.config_snapshot().boolean("core.autocrlf"), Some(true));
    });
}

#[test]
fn missing_promisor_object_returns_error_without_lazy_fetch_or_helper() {
    let fixture = Fixture::new();
    let id = fixture.commit("offline object");
    fixture.git(&[
        "config",
        "remote.origin.url",
        "ext::sh -c 'touch helper-executed'",
    ]);
    fixture.git(&["config", "remote.origin.promisor", "true"]);
    fixture.git(&["config", "extensions.partialClone", "origin"]);
    // Remove only a disposable fixture object, never any user repository object.
    fs::remove_file(
        fixture
            .path()
            .join(".git/objects")
            .join(&id[..2])
            .join(&id[2..]),
    )
    .unwrap();
    read_only(&fixture, || {
        let repo = open(fixture.path());
        assert!(repo.head_commit().is_err());
        assert!(!fixture.path().join("helper-executed").exists());
    });
}

fn read_only(fixture: &Fixture, probe: impl FnOnce()) {
    let before = bytes_manifest(fixture.path());
    probe();
    assert_eq!(before, bytes_manifest(fixture.path()));
}

#[test]
fn baseline_reads_are_byte_preserving() {
    let fixture = Fixture::new();
    let expected = fixture.commit("native capability");
    let before = bytes_manifest(fixture.path());
    {
        let mut repo = gix::open(fixture.path()).expect("open exact fixture path");
        assert_eq!(repo.object_hash(), gix::hash::Kind::Sha1);
        assert_eq!(expected.len(), 40);
        repo.object_cache_size(1024 * 1024);
        let commit = repo.head_commit().expect("read HEAD commit");
        assert_eq!(commit.id.to_string(), expected);
        assert_eq!(
            commit.message_raw().unwrap(),
            b"native capability\n".as_bstr()
        );
    }
    assert_eq!(before, bytes_manifest(fixture.path()));
}

#[test]
fn objects_and_historical_gitmodules_use_the_requested_commit() {
    let fixture = Fixture::new();
    let historical = b"[submodule \"old\"]\n\tpath = old\n\turl = ../old\n";
    fixture.write(".gitmodules", historical);
    fixture.git(&["add", ".gitmodules"]);
    let id = fixture.commit("historical modules");
    fixture.write(".gitmodules", b"working copy differs\n");
    fixture.commit("new head");
    read_only(&fixture, || {
        let repo = open(fixture.path());
        let commit = repo
            .find_object(gix::ObjectId::from_hex(id.as_bytes()).unwrap())
            .unwrap()
            .try_into_commit()
            .unwrap();
        let tree = commit.tree().unwrap();
        let entry = tree.lookup_entry_by_path(".gitmodules").unwrap().unwrap();
        assert_eq!(
            entry.object().unwrap().try_into_blob().unwrap().data,
            historical
        );
        assert_eq!(tree.iter().count(), 1);
    });
}

#[test]
fn references_tags_and_upstream_are_readable_without_commit_assumptions() {
    let fixture = Fixture::new();
    fixture.write("file", b"blob\n");
    fixture.git(&["add", "file"]);
    let id = fixture.commit("references");
    fixture.git(&["branch", "local"]);
    fixture.git(&["update-ref", "refs/remotes/origin/develop", &id]);
    fixture.git(&["remote", "add", "origin", "https://invalid.invalid/offline"]);
    fixture.git(&["config", "branch.develop.remote", "origin"]);
    fixture.git(&["config", "branch.develop.merge", "refs/heads/develop"]);
    fixture.git(&["tag", "-a", "annotated", "-m", "tag", &id]);
    let blob = fixture.git(&["rev-parse", "HEAD:file"]);
    fixture.git(&["tag", "-a", "blob-tag", "-m", "blob tag", &blob]);
    read_only(&fixture, || {
        let repo = open(fixture.path());
        let names: Vec<_> = repo
            .references()
            .unwrap()
            .all()
            .unwrap()
            .map(|r| r.unwrap().name().as_bstr().to_string())
            .collect();
        for name in [
            "refs/heads/local",
            "refs/remotes/origin/develop",
            "refs/tags/annotated",
            "refs/tags/blob-tag",
        ] {
            assert!(names.contains(&name.to_owned()), "missing {name}");
        }
        assert_eq!(
            repo.find_reference("refs/tags/annotated")
                .unwrap()
                .peel_to_commit()
                .unwrap()
                .id
                .to_string(),
            id
        );
        let mut tag = repo.find_reference("refs/tags/blob-tag").unwrap();
        assert_eq!(tag.peel_to_id().unwrap().to_string(), blob);
        assert!(tag.peel_to_commit().is_err());
        let branch = repo.find_reference("refs/heads/develop").unwrap();
        assert_eq!(
            branch
                .remote_tracking_ref_name(gix::remote::Direction::Fetch)
                .unwrap()
                .unwrap()
                .as_bstr(),
            "refs/remotes/origin/develop".as_bytes().as_bstr()
        );
    });
}

#[test]
fn head_distinguishes_unborn_symbolic_and_detached() {
    let fixture = Fixture::new();
    read_only(&fixture, || {
        assert!(open(fixture.path()).head().unwrap().is_unborn())
    });
    let id = fixture.commit("head states");
    read_only(&fixture, || {
        let repo = open(fixture.path());
        let head = repo.head().unwrap();
        assert!(!head.is_unborn());
        assert!(!head.is_detached());
        assert_eq!(
            head.referent_name().unwrap().as_bstr(),
            "refs/heads/develop".as_bytes().as_bstr()
        );
    });
    fixture.git(&["checkout", "--quiet", "--detach", &id]);
    read_only(&fixture, || {
        assert!(open(fixture.path()).head().unwrap().is_detached())
    });
}

#[test]
fn sha256_repository_reads_a_64_digit_oid() {
    let fixture = Fixture::new();
    let path = fixture.path().join("sha256");
    fixture.git(&[
        "init",
        "--quiet",
        "--object-format=sha256",
        path.to_str().unwrap(),
    ]);
    fixture.git(&[
        "-C",
        path.to_str().unwrap(),
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "sha256",
    ]);
    let expected = fixture.git(&["-C", path.to_str().unwrap(), "rev-parse", "HEAD"]);
    read_only(&fixture, || {
        let repo = open(&path);
        assert_eq!(repo.object_hash(), gix::hash::Kind::Sha256);
        assert_eq!(repo.head_commit().unwrap().id.to_string(), expected);
        assert_eq!(expected.len(), 64);
    });
}

#[test]
fn reopen_observes_external_commit_refs_and_config() {
    let fixture = Fixture::new();
    let old = fixture.commit("old");
    let stale = open(fixture.path());
    let head_snapshot = stale.head().unwrap();
    let new = fixture.commit("new");
    fixture.git(&["branch", "external"]);
    fixture.git(&["config", "superwatch.generation", "2"]);
    read_only(&fixture, || {
        assert_eq!(head_snapshot.id().unwrap().to_string(), old);
        let fresh = open(fixture.path());
        assert_eq!(fresh.head_commit().unwrap().id.to_string(), new);
        assert!(fresh.find_reference("refs/heads/external").is_ok());
        assert_eq!(
            fresh
                .config_snapshot()
                .string("superwatch.generation")
                .unwrap(),
            "2"
        );
    });
}

#[test]
fn shallow_boundaries_and_history_cancellation_are_composable() {
    let fixture = Fixture::new();
    fixture.commit("one");
    let boundary = fixture.commit("two");
    let tip = fixture.commit("three");
    fixture.write(".git/shallow", format!("{boundary}\n").as_bytes());
    read_only(&fixture, || {
        let repo = open(fixture.path());
        assert!(repo.is_shallow().unwrap());
        let boundary_id = gix::ObjectId::from_hex(boundary.as_bytes()).unwrap();
        assert!(repo
            .shallow_commits()
            .unwrap()
            .unwrap()
            .contains(&boundary_id));
        let ids: Vec<_> = repo
            .head_id()
            .unwrap()
            .ancestors()
            .all()
            .unwrap()
            .map(|r| r.unwrap().id().to_string())
            .collect();
        assert_eq!(ids, vec![tip, boundary]);
        // History is pull-based; the worker checks its owned token before each next().
        let stop = Arc::new(AtomicBool::new(true));
        let mut walk = repo.head_id().unwrap().ancestors().all().unwrap();
        assert!(next_history(&mut walk, &stop).is_none());
        stop.store(false, Ordering::Release);
        assert!(next_history(&mut walk, &stop).is_some());
        stop.store(true, Ordering::Release);
        assert!(next_history(&mut walk, &stop).is_none());
    });
}

fn next_history(walk: &mut gix::revision::Walk<'_>, stop: &AtomicBool) -> Option<gix::ObjectId> {
    if stop.load(Ordering::Acquire) {
        return None;
    }
    walk.next().map(|item| item.unwrap().id().detach())
}

#[test]
fn worktree_proxies_cover_main_bare_missing_locked_and_inaccessible() {
    let fixture = Fixture::new();
    fixture.commit("worktrees");
    let linked = fixture.path().join("linked");
    fixture.git(&[
        "worktree",
        "add",
        "--quiet",
        "-b",
        "linked",
        linked.to_str().unwrap(),
    ]);
    let bare = fixture.path().join("bare.git");
    fixture.git(&[
        "clone",
        "--quiet",
        "--bare",
        fixture.path().to_str().unwrap(),
        bare.to_str().unwrap(),
    ]);
    read_only(&fixture, || {
        let repo = open(fixture.path());
        assert!(repo.worktree().unwrap().is_main());
        assert!(open(&bare).is_bare());
        assert!(open(&bare).worktree().is_none());
        assert_eq!(repo.worktrees_including_main().unwrap().count(), 2);
        let proxies = repo.worktrees().unwrap();
        assert_eq!(proxies.len(), 1);
        assert_eq!(
            proxies[0].base().unwrap().canonicalize().unwrap(),
            linked.canonicalize().unwrap()
        );
        assert!(!proxies[0].is_locked());
        assert!(!proxies[0].is_prunable());
        assert_eq!(
            open(&linked)
                .main_repo()
                .unwrap()
                .git_dir()
                .canonicalize()
                .unwrap(),
            repo.git_dir().canonicalize().unwrap()
        );
    });
    // Fixture-only mutation simulates an offline/missing checkout without pruning its registration.
    fs::rename(&linked, fixture.path().join("moved-linked")).unwrap();
    read_only(&fixture, || {
        let repo = open(fixture.path());
        let proxy = repo.worktrees().unwrap().pop().unwrap();
        assert!(proxy.is_prunable());
        assert!(proxy.into_repo().is_err());
        let proxy = repo.worktrees().unwrap().pop().unwrap();
        assert!(proxy
            .into_repo_with_possibly_inaccessible_worktree()
            .unwrap()
            .head_commit()
            .is_ok());
    });
    fixture.write(".git/worktrees/linked/locked", b"offline disk\n");
    read_only(&fixture, || {
        let repo = open(fixture.path());
        let proxy = repo.worktrees().unwrap().pop().unwrap();
        assert!(proxy.is_locked());
        assert!(!proxy.is_prunable());
        assert_eq!(proxy.lock_reason().unwrap(), "offline disk");
    });
    fixture.write(".git/worktrees/linked/gitdir", b"\0invalid\n");
    read_only(&fixture, || {
        let repo = open(fixture.path());
        let proxy = repo.worktrees().unwrap().pop().unwrap();
        assert!(proxy.into_repo().is_err());
        let proxy = repo.worktrees().unwrap().pop().unwrap();
        assert!(proxy
            .into_repo_with_possibly_inaccessible_worktree()
            .unwrap()
            .head_commit()
            .is_ok());
    });
}
