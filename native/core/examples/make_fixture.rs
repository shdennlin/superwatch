//! Build the synthetic twelve-module superproject into an explicitly supplied, empty
//! directory (development/benchmark use only; not part of the production library).
//!
//! Usage: cargo run --example make_fixture -- <empty-dir> [--large-history N]
//!
//! Produces `<dir>/superproject` (root + 12 modules + 1 nested occurrence = 14 All Wall
//! cards, a diverged feature checkout, a missing module checkout) and `<dir>/outside`
//! (a linked worktree outside the superproject). It refuses a non-empty directory and
//! never removes or resets anything.
#[path = "../tests/support/mod.rs"]
mod support;

use std::{fs, path::PathBuf, process::ExitCode};
use support::{superproject_in, Dir, Fixture};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(target) = args.first().map(PathBuf::from) else {
        eprintln!("usage: make_fixture <empty-dir> [--large-history N]");
        return ExitCode::from(2);
    };
    let large = match args.iter().position(|a| a == "--large-history") {
        Some(i) => match args.get(i + 1).and_then(|n| n.parse::<usize>().ok()) {
            Some(n) => n,
            None => {
                eprintln!("make_fixture: --large-history needs a number");
                return ExitCode::from(2);
            }
        },
        None => 0,
    };
    let Ok(target) = fs::canonicalize(&target) else {
        eprintln!(
            "make_fixture: {} must be an existing directory",
            target.display()
        );
        return ExitCode::from(2);
    };
    match fs::read_dir(&target).map(|mut entries| entries.next().is_none()) {
        Ok(true) => {}
        Ok(false) => {
            eprintln!(
                "make_fixture: refusing non-empty directory {}",
                target.display()
            );
            return ExitCode::from(1);
        }
        Err(e) => {
            eprintln!("make_fixture: {}: {e}", target.display());
            return ExitCode::from(2);
        }
    }
    let root = target.join("superproject");
    let outside = target.join("outside");
    fs::create_dir(&root).expect("create superproject directory");
    fs::create_dir(&outside).expect("create outside directory");
    let sp = superproject_in(
        Fixture::in_dir(Dir::Given(root.clone())),
        Dir::Given(outside),
        large,
    );
    println!("{}", sp.path().display());
    ExitCode::SUCCESS
}
