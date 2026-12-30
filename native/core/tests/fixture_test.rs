mod support;

use std::{ffi::OsStr, path::Path};
use support::{bytes_manifest, Fixture};

#[test]
fn fixture_creates_repeatable_clean_two_commit_history() {
    let fixture = Fixture::new();
    let root = fixture.commit("root");
    let second = fixture.commit("second");
    assert_ne!(root, second);
    assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), "2");
    assert_eq!(fixture.git(&["status", "--porcelain=v1"]), "");
    assert_eq!(fixture.git(&["branch", "--show-current"]), "develop");
}

#[test]
fn fixture_round_trips_a_root_with_spaces_and_unicode() {
    let fixture = Fixture::new();
    assert!(fixture
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("superwatch 測試 "));
    fixture.commit("Unicode root");
    let git_dir = fixture.git(&["rev-parse", "--absolute-git-dir"]);
    assert_eq!(
        Path::new(&git_dir).canonicalize().unwrap(),
        fixture.path().join(".git").canonicalize().unwrap()
    );
}

#[test]
fn manifest_is_sorted_and_detects_modified_and_new_files_including_git() {
    let fixture = Fixture::new();
    fixture.write("z/nested.txt", b"before");
    fixture.write("a.txt", b"first");
    let before = bytes_manifest(fixture.path());
    assert_eq!(before, bytes_manifest(fixture.path()));
    assert!(before.windows(2).all(|pair| pair[0].0 < pair[1].0));
    assert!(before
        .iter()
        .any(|(path, _)| path == Path::new(".git/config")));
    fixture.write("z/nested.txt", b"after");
    let modified = bytes_manifest(fixture.path());
    assert_ne!(before, modified);
    assert!(modified.contains(&("z/nested.txt".into(), b"after".to_vec())));
    fixture.write("new.txt", b"new");
    let added = bytes_manifest(fixture.path());
    assert_eq!(added.len(), modified.len() + 1);
    assert!(added.contains(&("new.txt".into(), b"new".to_vec())));
}

#[test]
fn git_command_explicitly_isolates_inherited_git_environment() {
    let fixture = Fixture::new();
    let command = fixture.git_command(&["rev-parse", "HEAD"]);
    let environment: std::collections::BTreeMap<_, _> = command.get_envs().collect();
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_TEMPLATE_DIR",
    ] {
        assert_eq!(environment.get(OsStr::new(key)), Some(&None), "{key}");
    }
    for (key, value) in [
        ("GIT_CONFIG_COUNT", "0"),
        ("GIT_CONFIG_NOSYSTEM", "1"),
        ("GIT_TERMINAL_PROMPT", "0"),
    ] {
        assert_eq!(
            environment.get(OsStr::new(key)),
            Some(&Some(OsStr::new(value))),
            "{key}"
        );
    }
    let absent_global = fixture.path().join("absent-global-config");
    assert_eq!(
        environment.get(OsStr::new("GIT_CONFIG_GLOBAL")),
        Some(&Some(absent_global.as_os_str()))
    );
    assert!(!absent_global.exists());
    assert_eq!(command.get_current_dir(), Some(fixture.path()));
    let args: Vec<_> = command.get_args().collect();
    let expected = [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        "-c",
        "core.hooksPath=disabled-hooks",
        "-c",
        "init.templateDir=",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        "rev-parse",
        "HEAD",
    ];
    assert_eq!(args, expected.iter().map(OsStr::new).collect::<Vec<_>>());
}

#[cfg(unix)]
#[test]
fn manifest_records_symlink_targets_without_following_them() {
    use std::os::unix::{ffi::OsStrExt, fs::symlink};
    let fixture = Fixture::new();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret"), b"outside").unwrap();
    symlink(outside.path(), fixture.path().join("linked-directory")).unwrap();
    symlink("missing", fixture.path().join("dangling")).unwrap();
    let manifest = bytes_manifest(fixture.path());
    assert!(manifest.contains(&(
        "linked-directory".into(),
        outside.path().as_os_str().as_bytes().to_vec()
    )));
    assert!(manifest.contains(&("dangling".into(), b"missing".to_vec())));
    assert!(!manifest
        .iter()
        .any(|(path, _)| path == Path::new("linked-directory/secret")));
}

#[test]
fn fixture_ignores_hostile_inherited_git_environment_in_subprocess() {
    const CHILD_MARKER: &str = "SUPERWATCH_FIXTURE_ENV_CHILD";
    const TEST_NAME: &str = "fixture_ignores_hostile_inherited_git_environment_in_subprocess";
    if std::env::var_os(CHILD_MARKER).is_some() {
        let fixture = Fixture::new();
        assert!(
            !fixture.path().join(".git/ambient-template-marker").exists(),
            "fixture inherited ambient Git template files"
        );
        fixture.commit("child root");
        assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), "1");
        let git_dir = fixture.git(&["rev-parse", "--absolute-git-dir"]);
        assert_eq!(
            Path::new(&git_dir).canonicalize().unwrap(),
            fixture.path().join(".git").canonicalize().unwrap()
        );
        return;
    }

    let sentinel = Fixture::new();
    sentinel.commit("sentinel root");
    let before = bytes_manifest(sentinel.path());
    let sentinel_git = sentinel.path().join(".git");
    let ambient_template = tempfile::tempdir().unwrap();
    std::fs::write(
        ambient_template.path().join("ambient-template-marker"),
        b"ambient template must not reach fixture",
    )
    .unwrap();
    let template_before = bytes_manifest(ambient_template.path());
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", TEST_NAME, "--nocapture"])
        .current_dir(sentinel.path())
        .env(CHILD_MARKER, "1")
        .env("GIT_DIR", &sentinel_git)
        .env("GIT_WORK_TREE", sentinel.path())
        .env("GIT_INDEX_FILE", sentinel_git.join("index"))
        .env("GIT_COMMON_DIR", &sentinel_git)
        .env("GIT_OBJECT_DIRECTORY", sentinel_git.join("objects"))
        .env(
            "GIT_ALTERNATE_OBJECT_DIRECTORIES",
            sentinel_git.join("objects"),
        )
        .env("GIT_CONFIG", sentinel_git.join("config"))
        .env("GIT_CONFIG_PARAMETERS", "'core.bare=true'")
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "core.bare")
        .env("GIT_CONFIG_VALUE_0", "true")
        .env("GIT_TEMPLATE_DIR", ambient_template.path())
        .output()
        .unwrap();
    let after = bytes_manifest(sentinel.path());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "child failed:\n{stdout}\n{stderr}");
    assert!(stdout.contains("running 1 test"), "{stdout}");
    assert!(stdout.contains("1 passed; 0 failed"), "{stdout}");
    assert_eq!(before, after, "child changed sentinel repository bytes");
    assert_eq!(
        template_before,
        bytes_manifest(ambient_template.path()),
        "child changed ambient template bytes"
    );
}

#[cfg(unix)]
#[test]
fn manifest_preserves_non_unicode_paths_and_link_targets() {
    use std::{
        ffi::OsString,
        os::unix::{
            ffi::{OsStrExt, OsStringExt},
            fs::symlink,
        },
    };
    let fixture = Fixture::new();
    let name = OsString::from_vec(vec![b'f', 0xff]);
    match std::fs::write(fixture.path().join(&name), b"bytes") {
        // Some macOS filesystems reject non-UTF-8 names before they can be read.
        Err(error) if cfg!(target_os = "macos") && error.raw_os_error() == Some(92) => {
            eprintln!("non-UTF-8 filename case unsupported by this filesystem (EILSEQ)");
            return;
        }
        result => result.unwrap(),
    }
    symlink(&name, fixture.path().join("link")).unwrap();
    let manifest = bytes_manifest(fixture.path());
    assert!(manifest.contains(&(name.clone().into(), b"bytes".to_vec())));
    assert!(manifest.contains(&("link".into(), name.as_bytes().to_vec())));
}

/// Commits and merges must not leave a detached `git maintenance run --auto` behind:
/// its `objects/maintenance.lock` appears and vanishes while a test takes the
/// read-only byte manifest, which then fails intermittently under load.
#[test]
fn fixture_git_never_starts_background_maintenance() {
    let fixture = Fixture::new();
    assert_eq!(
        fixture.git(&["config", "--get", "maintenance.auto"]),
        "false"
    );
    assert_eq!(fixture.git(&["config", "--get", "gc.auto"]), "0");
}
