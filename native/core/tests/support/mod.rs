// Shared by several test binaries; each uses a different subset.
#![allow(dead_code)]

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

/// A disposable temporary directory (tests) or an explicitly supplied directory
/// (the `make_fixture` example). Only the temporary form is ever deleted.
pub enum Dir {
    Temp(tempfile::TempDir),
    Given(PathBuf),
}

impl Dir {
    pub fn temp(prefix: &str) -> Self {
        Dir::Temp(
            tempfile::Builder::new()
                .prefix(prefix)
                .tempdir()
                .expect("create temporary directory"),
        )
    }

    pub fn path(&self) -> &Path {
        match self {
            Dir::Temp(dir) => dir.path(),
            Dir::Given(path) => path,
        }
    }
}

pub struct Fixture {
    root: Dir,
}

impl Fixture {
    pub fn new() -> Self {
        Self::in_dir(Dir::temp("superwatch 測試 "))
    }

    /// Initialise the fixture repository in `root` (which must already exist).
    pub fn in_dir(root: Dir) -> Self {
        let fixture = Self { root };
        fixture.git(&["init", "--quiet", "--initial-branch=develop"]);
        fixture
    }

    pub fn path(&self) -> &Path {
        self.root.path()
    }

    pub fn git_command(&self, args: &[&str]) -> Command {
        let mut command = Command::new("git");
        command.current_dir(self.path());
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
            command.env_remove(key);
        }
        command
            .env("GIT_CONFIG_COUNT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                self.path().join("absent-global-config"),
            )
            .env("GIT_TERMINAL_PROMPT", "0")
            .args([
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
                // No detached auto maintenance or gc: it would create and delete
                // `objects/maintenance.lock` after the command returned, racing the
                // read-only byte manifests under load.
                "-c",
                "maintenance.auto=false",
                "-c",
                "gc.auto=0",
            ])
            .args(args);
        command
    }

    pub fn git(&self, args: &[&str]) -> String {
        let output = self
            .git_command(args)
            .output()
            .expect("execute fixture Git");
        assert!(
            output.status.success(),
            "fixture git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .expect("fixture Git output is UTF-8")
            .trim_end_matches(['\r', '\n'])
            .to_owned()
    }

    pub fn commit(&self, subject: &str) -> String {
        self.git(&["commit", "--quiet", "--allow-empty", "-m", subject]);
        self.git(&["rev-parse", "HEAD"])
    }

    pub fn write(&self, relative_path: &str, bytes: &[u8]) {
        let path = self.path().join(relative_path);
        fs::create_dir_all(path.parent().expect("fixture file has parent"))
            .expect("create fixture file parents");
        fs::write(path, bytes).expect("write fixture file");
    }
}

/// Snapshot bytes without running Git (even `git status` may refresh the index).
/// Symlink targets are recorded as native encoded bytes; links are never traversed.
pub fn bytes_manifest(root: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    fn visit(root: &Path, path: &Path, entries: &mut Vec<(PathBuf, Vec<u8>)>) {
        let metadata = fs::symlink_metadata(path).expect("inspect manifest path");
        if metadata.file_type().is_symlink() {
            let target = fs::read_link(path).expect("read manifest symlink");
            entries.push((
                path.strip_prefix(root).unwrap().to_owned(),
                target.as_os_str().as_encoded_bytes().to_vec(),
            ));
        } else if metadata.is_dir() {
            for entry in fs::read_dir(path).expect("read manifest directory") {
                visit(root, &entry.expect("read manifest entry").path(), entries);
            }
        } else if metadata.is_file() {
            entries.push((
                path.strip_prefix(root).unwrap().to_owned(),
                fs::read(path).expect("read manifest file"),
            ));
        }
    }

    let mut entries = Vec::new();
    visit(root, root, &mut entries);
    entries.sort_by(|left, right| left.0.cmp(&right.0));
    entries
}

/// Nested-repository builders. Every command still goes through `git_command`'s
/// isolated environment; only the working directory changes.
impl Fixture {
    pub fn git_at(&self, dir: &Path, args: &[&str]) -> String {
        let output = self
            .git_command(args)
            .current_dir(dir)
            .output()
            .expect("execute fixture Git");
        assert!(
            output.status.success(),
            "fixture git {args:?} in {} failed: {}",
            dir.display(),
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .expect("fixture Git output is UTF-8")
            .trim_end_matches(['\r', '\n'])
            .to_owned()
    }

    /// Initialise an independent repository at `relative` inside the fixture.
    pub fn init_at(&self, relative: &str) -> PathBuf {
        let dir = self.path().join(relative);
        fs::create_dir_all(&dir).expect("create nested repository directory");
        self.git_at(&dir, &["init", "--quiet", "--initial-branch=develop"]);
        dir
    }

    pub fn commit_at(&self, dir: &Path, subject: &str) -> String {
        self.git_at(dir, &["commit", "--quiet", "--allow-empty", "-m", subject]);
        self.git_at(dir, &["rev-parse", "HEAD"])
    }

    /// Append `count` empty-tree commits to `develop` in `dir` with `git fast-import`.
    pub fn fast_import_history(&self, dir: &Path, count: usize) {
        use std::io::Write;
        let mut stream = String::new();
        for i in 1..=count {
            let message = format!("history {i}\n");
            stream.push_str(&format!(
                "commit refs/heads/develop\nmark :{i}\ncommitter Fixture <f@example.invalid> {} +0000\ndata {}\n{message}",
                1_000_000 + i,
                message.len()
            ));
            if i > 1 {
                stream.push_str(&format!("from :{}\n", i - 1));
            }
            stream.push('\n');
        }
        let mut child = self
            .git_command(&["fast-import", "--quiet"])
            .current_dir(dir)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("spawn fast-import");
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stream.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success(), "fast-import failed");
        self.git_at(dir, &["reset", "--quiet", "--hard", "develop"]);
    }

    /// Stage a mode-160000 gitlink without touching the nested checkout.
    pub fn record_gitlink(&self, dir: &Path, oid: &str, path: &str) {
        self.git_at(
            dir,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{oid},{path}"),
            ],
        );
    }
}

/// Synthetic 12-module superproject, reusable by snapshot and performance tests.
/// - `services/m01..m06`, `tools/m07..m12`, all on `develop` with `origin/develop`;
/// - `services/m03` records a nested module at `script/tools`;
/// - `services/m02` has a linked worktree outside the superproject;
/// - `services/m04` is checked out on `feature`, diverged from its `origin/develop`;
/// - `tools/m12` is recorded but has no checkout (unavailable occurrence).
pub struct Superproject {
    pub f: Fixture,
    pub outside: Dir,
    pub worktree: PathBuf,
    pub pointers: Vec<(String, String)>,
}

impl Superproject {
    pub fn path(&self) -> &Path {
        self.f.path()
    }

    pub fn module(&self, relative: &str) -> PathBuf {
        self.f.path().join(relative)
    }
}

pub fn superproject() -> Superproject {
    superproject_in(Fixture::new(), Dir::temp("superwatch outside "), 0)
}

/// Build the twelve-module superproject in `f`, with linked worktrees in `outside`.
/// `large_history` > 0 gives `tools/m08` that many extra commits before its pointer.
pub fn superproject_in(f: Fixture, outside: Dir, large_history: usize) -> Superproject {
    let seed = f.commit("seed");
    let worktree = outside.path().join("m02 worktree");
    let mut gitmodules = String::new();
    let mut pointers = Vec::new();
    for i in 1..=12 {
        let name = format!("m{i:02}");
        let rel = if i <= 6 {
            format!("services/{name}")
        } else {
            format!("tools/{name}")
        };
        gitmodules.push_str(&format!(
            "[submodule \"{name}\"]\n\tpath = {rel}\n\turl = ../{name}\n"
        ));
        if i == 12 {
            f.record_gitlink(f.path(), &seed, &rel);
            pointers.push((rel, seed.clone()));
            continue;
        }
        let dir = f.init_at(&rel);
        if i == 8 && large_history > 0 {
            f.fast_import_history(&dir, large_history);
        }
        if i == 3 {
            let nested = f.init_at(&format!("{rel}/script/tools"));
            let nested_commit = f.commit_at(&nested, "nested tools");
            f.write(
                &format!("{rel}/.gitmodules"),
                b"[submodule \"tools\"]\n\tpath = script/tools\n\turl = ../tools\n",
            );
            f.git_at(&dir, &["add", ".gitmodules"]);
            f.record_gitlink(&dir, &nested_commit, "script/tools");
        }
        let pointer = f.commit_at(&dir, &format!("{name} recorded"));
        f.git_at(
            &dir,
            &["update-ref", "refs/remotes/origin/develop", &pointer],
        );
        match i {
            2 => {
                f.git_at(
                    &dir,
                    &[
                        "worktree",
                        "add",
                        "--quiet",
                        "-b",
                        "wt",
                        worktree.to_str().unwrap(),
                    ],
                );
            }
            4 => {
                f.git_at(&dir, &["checkout", "--quiet", "-b", "feature"]);
                f.commit_at(&dir, "feature 1");
                f.commit_at(&dir, "feature 2");
                let tree = f.git_at(&dir, &["rev-parse", &format!("{pointer}^{{tree}}")]);
                let moved = f.git_at(
                    &dir,
                    &["commit-tree", &tree, "-p", &pointer, "-m", "develop moved"],
                );
                f.git_at(&dir, &["update-ref", "refs/remotes/origin/develop", &moved]);
            }
            _ => {}
        }
        f.record_gitlink(f.path(), &pointer, &rel);
        pointers.push((rel, pointer));
    }
    f.write(".gitmodules", gitmodules.as_bytes());
    f.git(&["add", ".gitmodules"]);
    let root = f.commit("record twelve modules");
    f.git(&["update-ref", "refs/remotes/origin/develop", &root]);
    Superproject {
        f,
        outside,
        worktree,
        pointers,
    }
}
