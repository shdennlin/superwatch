//! Read-only evidence: complete byte manifests, mutable Git file metadata, and a
//! source audit proving production modules cannot spawn processes or open sockets.
mod support;

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};
use superwatch_core::{
    engine::Engine,
    history::{read_history, HistoryRequest, DEFAULT_SCAN_LIMIT},
    model::{EngineOptions, HistoryMode},
    read::GixAdapter,
    snapshot::{snapshot, SnapshotRequest},
    stop::Stop,
};

/// Size and mtime of every mutable Git file (index, HEAD, config, refs, logs) under
/// `root`. Content equality alone could miss a rewrite with identical bytes.
fn mutable_metadata(root: &Path) -> BTreeMap<PathBuf, (u64, SystemTime)> {
    fn visit(path: &Path, out: &mut BTreeMap<PathBuf, (u64, SystemTime)>) {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return;
        };
        if meta.is_dir() {
            for entry in fs::read_dir(path).unwrap() {
                visit(&entry.unwrap().path(), out);
            }
            return;
        }
        let text = path.to_string_lossy();
        let mutable = [
            "index",
            "HEAD",
            "config",
            "packed-refs",
            "shallow",
            "ORIG_HEAD",
        ]
        .iter()
        .any(|name| path.file_name().is_some_and(|f| f == *name))
            || text.contains("/refs/")
            || text.contains("/logs/");
        if mutable && text.contains(".git") {
            out.insert(path.to_owned(), (meta.len(), meta.modified().unwrap()));
        }
    }
    let mut out = BTreeMap::new();
    visit(root, &mut out);
    out
}

#[test]
fn snapshot_and_history_change_no_bytes_or_git_metadata_anywhere() {
    let sp = support::superproject();
    let roots = [sp.path().to_owned(), sp.outside.path().to_owned()];
    let bytes_before: Vec<_> = roots.iter().map(|r| support::bytes_manifest(r)).collect();
    let meta_before: Vec<_> = roots.iter().map(|r| mutable_metadata(r)).collect();
    assert!(meta_before[0].keys().any(|p| p.ends_with("index")));
    assert!(
        bytes_before[1].iter().any(|(p, _)| p.ends_with(".git")),
        "the outside worktree's .git file is covered by the byte manifest"
    );
    // Make stat data stale so a careless status would refresh and rewrite the index.
    std::thread::sleep(Duration::from_millis(1100));
    for (relative, _) in &sp.pointers {
        let probe = sp.module(relative).join(".gitmodules");
        if probe.exists() {
            let bytes = fs::read(&probe).unwrap();
            fs::write(&probe, bytes).unwrap();
        }
    }
    let bytes_before: Vec<_> = roots
        .iter()
        .zip(bytes_before)
        .map(|(r, _)| support::bytes_manifest(r))
        .collect();
    let meta_before: Vec<_> = roots
        .iter()
        .zip(meta_before)
        .map(|(r, _)| mutable_metadata(r))
        .collect();

    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let stop = Stop::new(Instant::now() + Duration::from_secs(60));
    let result = snapshot(
        &engine,
        sp.path(),
        &SnapshotRequest {
            generation: 1,
            root_id: "r".into(),
            revision: "HEAD".into(),
            policies: vec![],
        },
        &stop,
    )
    .unwrap();
    for target in result.targets.values() {
        let request = HistoryRequest {
            mode: if target.pointer.is_some() {
                HistoryMode::Pointer
            } else {
                HistoryMode::Recent
            },
            count: 20,
            radius: 5,
            scan_limit: DEFAULT_SCAN_LIMIT,
            pointer: target.pointer.clone(),
            base_ref: target.base_ref.clone(),
            captured_tips: None,
        };
        engine
            .submit(&target.path, stop.clone(), move |ctx| {
                read_history(ctx, &request)
            })
            .unwrap()
            .wait()
            .unwrap();
    }

    for (i, root) in roots.iter().enumerate() {
        assert_eq!(
            bytes_before[i],
            support::bytes_manifest(root),
            "bytes changed under {root:?}"
        );
        assert_eq!(
            meta_before[i],
            mutable_metadata(root),
            "Git metadata changed under {root:?}"
        );
    }
}

#[test]
fn production_core_has_no_process_or_network_calls() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let forbidden = [
        "std::process",
        "Command::new",
        "TcpStream",
        "UdpSocket",
        "TcpListener",
        "std::net",
        "reqwest",
        "ureq",
        "hyper",
    ];
    let mut checked = 0;
    for entry in fs::read_dir(&src).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "rs") {
            let text = fs::read_to_string(&path).unwrap();
            for needle in forbidden {
                assert!(
                    !text.contains(needle),
                    "{} contains {needle}",
                    path.display()
                );
            }
            checked += 1;
        }
    }
    assert!(checked >= 12, "audited {checked} production modules");
}

#[test]
fn gix_network_client_features_stay_disabled() {
    let manifest =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml")).unwrap();
    let gix = manifest
        .lines()
        .find(|line| line.trim_start().starts_with("gix ="))
        .expect("gix dependency");
    assert!(gix.contains("default-features = false"), "{gix}");
    for feature in [
        "blocking-network-client",
        "async-network-client",
        "credentials",
    ] {
        assert!(!gix.contains(feature), "{gix}");
    }
}
