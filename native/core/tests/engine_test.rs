mod support;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};
use superwatch_core::{
    engine::{Engine, Metrics},
    error::{CoreError, CoreResult, ErrorKind},
    model::EngineOptions,
    read::{
        CheckoutRead, CommitData, Fingerprint, GixAdapter, HeadState, ReadAdapter, RepoHandle,
        RepoIdentity,
    },
    stop::Stop,
};

// ---- in-memory fake adapter --------------------------------------------------

struct FakeRepo {
    identity: RepoIdentity,
    head: String,
    version: u64,
    commits: HashMap<String, CommitData>,
}

type Hook = Box<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct World {
    repos: Mutex<HashMap<PathBuf, FakeRepo>>,
    opens: AtomicU64,
    drops: Arc<AtomicU64>,
    commit_reads: AtomicU64,
    on_commit_read: Mutex<Option<Hook>>,
}

impl World {
    fn add(&self, path: &str, common: &str, head: &str) {
        let identity = RepoIdentity {
            common_dir: PathBuf::from(common),
            git_dir: PathBuf::from(path).join(".git"),
            workdir: Some(PathBuf::from(path)),
        };
        let commits = HashMap::from([(head.to_owned(), commit(head))]);
        self.repos.lock().unwrap().insert(
            PathBuf::from(path),
            FakeRepo {
                identity,
                head: head.to_owned(),
                version: 0,
                commits,
            },
        );
    }

    fn move_head(&self, path: &str, head: &str) {
        let mut repos = self.repos.lock().unwrap();
        let repo = repos.get_mut(Path::new(path)).unwrap();
        repo.head = head.to_owned();
        repo.version += 1;
        repo.commits.insert(head.to_owned(), commit(head));
    }
}

fn commit(oid: &str) -> CommitData {
    CommitData {
        oid: oid.to_owned(),
        parents: vec![],
        time: 0,
        subject: format!("subject {oid}"),
        tree: "t".into(),
        author: String::new(),
        author_time: 0,
    }
}

struct FakeAdapter(Arc<World>);

struct FakeHandle {
    world: Arc<World>,
    path: PathBuf,
    identity: RepoIdentity,
    // Captured at open, like gix's config snapshot: only a reopen observes changes.
    head: String,
    opened: u64,
}

impl Drop for FakeHandle {
    fn drop(&mut self) {
        self.world.drops.fetch_add(1, Ordering::AcqRel);
    }
}

impl ReadAdapter for FakeAdapter {
    type Handle = FakeHandle;

    fn canonical(&self, path: &Path) -> CoreResult<PathBuf> {
        Ok(path.to_owned())
    }

    fn open_exact(&self, path: &Path, _: usize) -> CoreResult<FakeHandle> {
        let repos = self.0.repos.lock().unwrap();
        let repo = repos
            .get(path)
            .ok_or_else(|| CoreError::new(ErrorKind::InvalidRoot, "no fake repo"))?;
        self.0.opens.fetch_add(1, Ordering::AcqRel);
        Ok(FakeHandle {
            world: self.0.clone(),
            path: path.to_owned(),
            identity: repo.identity.clone(),
            head: repo.head.clone(),
            opened: repo.version,
        })
    }
}

impl RepoHandle for FakeHandle {
    fn identity(&self) -> &RepoIdentity {
        &self.identity
    }
    fn fingerprint(&self) -> Fingerprint {
        self.world.repos.lock().unwrap()[&self.path].version
    }
    fn opened_fingerprint(&self) -> Fingerprint {
        self.opened
    }
    fn checkout(&self) -> CoreResult<CheckoutRead> {
        Ok(CheckoutRead {
            head: HeadState::Branch {
                name: "refs/heads/develop".into(),
                oid: self.head.clone(),
            },
            upstream: None,
        })
    }
    fn commit(&self, oid: &str) -> CoreResult<CommitData> {
        self.world.commit_reads.fetch_add(1, Ordering::AcqRel);
        if let Some(hook) = self.world.on_commit_read.lock().unwrap().as_ref() {
            hook();
        }
        self.world.repos.lock().unwrap()[&self.path]
            .commits
            .get(oid)
            .cloned()
            .ok_or_else(|| CoreError::new(ErrorKind::MissingObject, format!("missing {oid}")))
    }
}

fn options(workers: u64, max_repositories: u64) -> EngineOptions {
    EngineOptions {
        workers,
        max_repositories,
        ..EngineOptions::default()
    }
}

fn token() -> Stop {
    Stop::new(Instant::now() + Duration::from_secs(30))
}

fn head_of(engine: &Engine<FakeAdapter>, path: &str) -> String {
    engine
        .submit(Path::new(path), token(), |ctx| {
            match ctx.handle().checkout()?.head {
                HeadState::Branch { oid, .. } => Ok(oid),
                other => panic!("unexpected {other:?}"),
            }
        })
        .unwrap()
        .wait()
        .unwrap()
}

fn engine(world: &Arc<World>, workers: u64, max: u64) -> Engine<FakeAdapter> {
    Engine::new(FakeAdapter(world.clone()), &options(workers, max)).unwrap()
}

// ---- tests -------------------------------------------------------------------

#[test]
fn two_queries_reuse_an_open_handle() {
    let world = Arc::new(World::default());
    world.add("/r/a", "/r/a/.git", "a1");
    let engine = engine(&world, 4, 32);
    assert_eq!(head_of(&engine, "/r/a"), "a1");
    assert_eq!(head_of(&engine, "/r/a"), "a1");
    assert_eq!(world.opens.load(Ordering::Acquire), 1);
    assert_eq!(Metrics::get(&engine.metrics().executed), 2);
}

#[test]
fn two_worktrees_keep_separate_head() {
    let world = Arc::new(World::default());
    world.add("/r/main", "/r/main/.git", "main-head");
    world.add("/r/linked", "/r/main/.git", "linked-head");
    let engine = engine(&world, 1, 32);
    assert_eq!(head_of(&engine, "/r/main"), "main-head");
    assert_eq!(head_of(&engine, "/r/linked"), "linked-head");
    assert_eq!(world.opens.load(Ordering::Acquire), 2);
}

#[test]
fn externally_changed_head_is_visible() {
    let world = Arc::new(World::default());
    world.add("/r/a", "/r/a/.git", "old");
    let engine = engine(&world, 1, 32);
    assert_eq!(head_of(&engine, "/r/a"), "old");
    world.move_head("/r/a", "new");
    assert_eq!(head_of(&engine, "/r/a"), "new");
    assert_eq!(Metrics::get(&engine.metrics().reopens), 1);
}

#[test]
fn opening_more_identities_than_the_limit_evicts_the_oldest_idle_handle() {
    let world = Arc::new(World::default());
    for name in ["a", "b", "c"] {
        world.add(&format!("/r/{name}"), &format!("/r/{name}/.git"), name);
    }
    let engine = engine(&world, 1, 2);
    head_of(&engine, "/r/a");
    head_of(&engine, "/r/b");
    head_of(&engine, "/r/c");
    assert_eq!(Metrics::get(&engine.metrics().evictions), 1);
    assert_eq!(world.drops.load(Ordering::Acquire), 1);
    // b and c are still open; a was the oldest and must be reopened.
    head_of(&engine, "/r/b");
    assert_eq!(world.opens.load(Ordering::Acquire), 3);
    head_of(&engine, "/r/a");
    assert_eq!(world.opens.load(Ordering::Acquire), 4);
}

#[test]
fn cancellation_removes_queued_work() {
    let world = Arc::new(World::default());
    world.add("/r/a", "/r/a/.git", "a1");
    let engine = engine(&world, 1, 32);
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let blocker = engine
        .submit(Path::new("/r/a"), token(), move |_| {
            started_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Ok(())
        })
        .unwrap();
    started_rx.recv().unwrap();
    let ran = Arc::new(AtomicBool::new(false));
    let ran_in_job = ran.clone();
    let queued_stop = token();
    let queued = engine
        .submit(Path::new("/r/a"), queued_stop.clone(), move |_| {
            ran_in_job.store(true, Ordering::Release);
            Ok(())
        })
        .unwrap();
    queued_stop.cancel();
    release_tx.send(()).unwrap();
    blocker.wait().unwrap();
    assert_eq!(queued.wait().unwrap_err().kind, ErrorKind::Cancelled);
    assert!(!ran.load(Ordering::Acquire));
    assert_eq!(Metrics::get(&engine.metrics().executed), 1);
    assert_eq!(Metrics::get(&engine.metrics().skipped), 1);
}

#[test]
fn interrupted_and_failed_reads_never_populate_the_commit_cache() {
    let world = Arc::new(World::default());
    world.add("/r/a", "/r/a/.git", "a1");
    let engine = engine(&world, 1, 32);
    let read = |stop: Stop, oid: &'static str| {
        engine
            .submit(Path::new("/r/a"), stop, move |ctx| {
                ctx.commit(oid).map(|c| c.subject.clone())
            })
            .unwrap()
            .wait()
    };

    // Cancelled while the adapter is reading.
    let stop = token();
    let in_hook = stop.clone();
    *world.on_commit_read.lock().unwrap() = Some(Box::new(move || in_hook.cancel()));
    assert_eq!(read(stop, "a1").unwrap_err().kind, ErrorKind::Cancelled);
    assert_eq!(engine.cached_commits(), 0);

    // Deadline passes while the adapter is reading.
    *world.on_commit_read.lock().unwrap() =
        Some(Box::new(|| std::thread::sleep(Duration::from_millis(60))));
    let short = Stop::new(Instant::now() + Duration::from_millis(30));
    assert_eq!(read(short, "a1").unwrap_err().kind, ErrorKind::Deadline);
    assert_eq!(engine.cached_commits(), 0);
    *world.on_commit_read.lock().unwrap() = None;

    // Invalid object: an error is never cached as a value.
    assert_eq!(
        read(token(), "missing").unwrap_err().kind,
        ErrorKind::MissingObject
    );
    assert_eq!(engine.cached_commits(), 0);

    // A completed read is cached and the next read is a hit.
    assert_eq!(read(token(), "a1").unwrap(), "subject a1");
    assert_eq!(engine.cached_commits(), 1);
    let reads = world.commit_reads.load(Ordering::Acquire);
    assert_eq!(read(token(), "a1").unwrap(), "subject a1");
    assert_eq!(world.commit_reads.load(Ordering::Acquire), reads);
    assert_eq!(Metrics::get(&engine.metrics().commit_hits), 1);
}

#[test]
fn no_more_than_four_repository_computations_run_at_once() {
    let world = Arc::new(World::default());
    for i in 0..16 {
        world.add(&format!("/r/{i}"), &format!("/r/{i}/.git"), "h");
    }
    // Ask for more workers than allowed; the engine caps at four.
    let engine = engine(&world, 9, 64);
    let observed = Arc::new(AtomicU64::new(0));
    let peak = Arc::new(AtomicU64::new(0));
    let pending: Vec<_> = (0..16)
        .map(|i| {
            let (observed, peak) = (observed.clone(), peak.clone());
            engine
                .submit(Path::new(&format!("/r/{i}")), token(), move |_| {
                    let now = observed.fetch_add(1, Ordering::AcqRel) + 1;
                    peak.fetch_max(now, Ordering::AcqRel);
                    std::thread::sleep(Duration::from_millis(20));
                    observed.fetch_sub(1, Ordering::AcqRel);
                    Ok(())
                })
                .unwrap()
        })
        .collect();
    for job in pending {
        job.wait().unwrap();
    }
    assert!(peak.load(Ordering::Acquire) <= 4);
    assert!(Metrics::get(&engine.metrics().max_active) <= 4);
    assert_eq!(Metrics::get(&engine.metrics().executed), 16);
}

#[test]
fn disposal_rejects_new_jobs_cancels_running_work_and_releases_handles() {
    let world = Arc::new(World::default());
    world.add("/r/a", "/r/a/.git", "a1");
    let engine = engine(&world, 1, 32);
    let (started_tx, started_rx) = mpsc::channel();
    let running = engine
        .submit(Path::new("/r/a"), token(), move |ctx| {
            started_tx.send(()).unwrap();
            while ctx.stop().check().is_ok() {
                std::thread::yield_now();
            }
            ctx.stop().check()
        })
        .unwrap();
    started_rx.recv().unwrap();
    engine.dispose();
    assert_eq!(running.wait().unwrap_err().kind, ErrorKind::Cancelled);
    assert_eq!(
        engine
            .submit(Path::new("/r/a"), token(), |_| Ok(()))
            .err()
            .unwrap()
            .kind,
        ErrorKind::Cancelled
    );
    engine.shutdown_blocking();
    assert_eq!(
        world.drops.load(Ordering::Acquire),
        world.opens.load(Ordering::Acquire)
    );
}

// ---- real gix adapter --------------------------------------------------------

fn gix_head(engine: &Engine<GixAdapter>, path: &Path) -> CheckoutRead {
    engine
        .submit(path, token(), |ctx| ctx.handle().checkout())
        .unwrap()
        .wait()
        .unwrap()
}

#[test]
fn gix_engine_sees_external_commits_and_config_and_writes_nothing() {
    let fixture = support::Fixture::new();
    let first = fixture.commit("first");
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let before = support::bytes_manifest(fixture.path());
    let read = gix_head(&engine, fixture.path());
    assert_eq!(
        read.head,
        HeadState::Branch {
            name: "refs/heads/develop".into(),
            oid: first
        }
    );
    assert_eq!(read.upstream, None);
    assert_eq!(before, support::bytes_manifest(fixture.path()));

    let second = fixture.commit("second");
    fixture.git(&["update-ref", "refs/remotes/origin/develop", &second]);
    fixture.git(&["remote", "add", "origin", "https://invalid.invalid/offline"]);
    fixture.git(&["config", "branch.develop.remote", "origin"]);
    fixture.git(&["config", "branch.develop.merge", "refs/heads/develop"]);
    let before = support::bytes_manifest(fixture.path());
    let read = gix_head(&engine, fixture.path());
    assert_eq!(
        read.head,
        HeadState::Branch {
            name: "refs/heads/develop".into(),
            oid: second.clone()
        }
    );
    assert_eq!(
        read.upstream.as_deref(),
        Some("refs/remotes/origin/develop")
    );
    // The config change was observed through the fingerprint-driven reopen.
    assert_eq!(Metrics::get(&engine.metrics().reopens), 1);
    let subject = engine
        .submit(fixture.path(), token(), move |ctx| {
            Ok(ctx.commit(&second)?.subject.clone())
        })
        .unwrap()
        .wait()
        .unwrap();
    assert_eq!(subject, "second");
    assert_eq!(before, support::bytes_manifest(fixture.path()));
}

#[test]
fn gix_open_is_exact_and_never_discovers_the_enclosing_repository() {
    let fixture = support::Fixture::new();
    fixture.commit("root");
    fixture.write("sub/dir/file", b"x\n");
    let engine = Engine::new(GixAdapter, &EngineOptions::default()).unwrap();
    let error = engine
        .submit(&fixture.path().join("sub/dir"), token(), |ctx| {
            ctx.handle().checkout()
        })
        .unwrap()
        .wait()
        .unwrap_err();
    assert!(
        matches!(
            error.kind,
            ErrorKind::Uninitialized | ErrorKind::InvalidRoot
        ),
        "{error}"
    );
}
