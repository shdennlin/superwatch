# Superwatch

[![Marketplace](https://vsmarketplacebadges.dev/version/shdennlin.superwatch.svg)](https://marketplace.visualstudio.com/items?itemName=shdennlin.superwatch)
[![Installs](https://vsmarketplacebadges.dev/installs/shdennlin.superwatch.svg)](https://marketplace.visualstudio.com/items?itemName=shdennlin.superwatch)
[![License](https://img.shields.io/github/license/shdennlin/superwatch)](LICENSE)
[![Release](https://img.shields.io/github/v/release/shdennlin/superwatch)](https://github.com/shdennlin/superwatch/releases)
[![Build and test](https://github.com/shdennlin/superwatch/actions/workflows/ci.yml/badge.svg)](https://github.com/shdennlin/superwatch/actions/workflows/ci.yml)

A VS Code dashboard for a superproject and its Git submodules. It shows, on one page, what every
repository and worktree is doing: what is in progress, what is not pushed, and what can be removed.

Written in **Rust**: [gix](https://github.com/GitoxideLabs/gitoxide) reads the repositories
in-process, loaded into VS Code as a Node-API addon, so no `git` process is started.

Inspired by [Git Graph](https://github.com/mhutchie/vscode-git-graph) and
[git-graph-rs](https://github.com/neophack/vscode-git-graph-rs); it contains no code from either.

![Superwatch: the overview grouped by feature, the wall, search, and a commit](docs/images/demo.gif)

*The demo and screenshots use made-up data.*

Released under the [MIT License](LICENSE). The licenses of the Rust crates in the native engine are
in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## What it reads and what it changes

Superwatch reads repositories locally with a bundled native engine. It never fetches or pushes,
so anything about a remote is as of your last fetch. The Overview says when that was once it
is a day old. It reads while its tab is on screen (every 10 s, or every 30 s when you are working
somewhere else) and not at all while the tab is hidden.

It changes a repository in one case only: **Delete Worktree** and **Delete Branch** in the
right-click menu, after you confirm, through VS Code's own Git extension.

## Overview

![Overview grouped by feature](docs/images/overview-feature.png)

One row per repository and worktree: branch, uncommitted changes, ahead/behind the upstream and
the integration base, the pointer the superproject records, and pull requests.

**Group by**

- **Tree**: repositories as the superproject nests them.
- **Groups**: your own sets of repositories (`superwatch.repoGroups`, or **Edit groups…**).
- **Feature**: checkouts that belong to one piece of work, joined by ticket number, branch name
  (`feat/x` and `fix/x` are one) or folder under `.worktrees/`. With GitHub turned on, merged and
  clean worktrees are collected under **Probably done**.

**Can it be removed?** Every worktree says `can remove`, or what is in the way: uncommitted or
unpushed work, commits not yet in the base, a stash, ignored files no build would recreate, a lock,
or a branch with no commit of its own yet. A squash merge cannot be told from unmerged work, so
with GitHub on it reads `PR merged, check`.

**Also listed**: submodule clones initialized inside a worktree, and local branches that no
worktree holds (unfinished ones can be opened; merged ones are counted).

## All Wall

A card per repository with its recent history. The search box matches names, branches, commit
subjects, authors and the start of a commit hash. Click a row to open that commit.

![All Wall](docs/images/all-wall.png)

## Repository page

The full commit graph, with filters by branch and author, find, commit details with changed files,
and uncommitted changes.

![A repository page with a commit open](docs/images/repository.png)

**Compare.** **Compare with origin/develop** shows what the branch changed since it left its base.
The **▾** beside it (or **Compare with Another Branch…**) picks a different branch. To compare two
commits, Cmd/Ctrl+click them.

## Performance

Reading a superproject with 14 repository positions, median of 15 runs:

| | Superwatch engine | `git` CLI |
|---|---:|---:|
| First load, small history | **16 ms** | 570 ms |
| First load, 20,000 commits | **84 ms** | 544 ms |
| Refresh, small history | **12 ms** | 570 ms |
| Refresh, 20,000 commits | **12 ms** | 545 ms |

Apple M4 Pro, macOS 27.2, Git 2.98. The CLI column asks for comparable facts with one `git` process
per command, one after another, so it shows the cost of that approach, not of Git itself.
Reproduce with `bun run build:native && node scripts/benchmark.mjs`, which also checks the
engine's answers against Git's.

## Architecture

![Webview, extension host and Rust engine, reading the superproject](docs/images/architecture.png)

The page only draws. The extension host holds the state and asks the engine, which runs on its
own threads, can be cancelled, and never writes.

## Keyboard

Press `?` (or the keyboard button at the top right) for the list. The ones used most:

| Keys | Action |
|---|---|
| `1`–`9`, `[` `]` | Go to a page |
| `j` `k`, `g` `G` | Move through commits |
| `f` | Find commits |
| `h` / `p` | Go to the checkout commit / the recorded pointer |
| `q` / `Q` | Close this repository tab / all of them (pinned tabs stay) |
| `r` | Refresh |

## GitHub (optional)

Turn on `superwatch.github.pullRequests` (off by default) to show open pull requests, their checks
and the newest Actions runs of each branch. Superwatch asks GitHub with your VS Code sign-in, in
read-only requests, at most once a minute.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `superwatch.integrationBranches` | `["develop"]` | Branches shown in blue |
| `superwatch.mainBranches` | `["main"]` | Branches shown in purple |
| `superwatch.ticketPattern` | `[a-z]+-\d+` | What counts as a ticket number |
| `superwatch.repoGroups` | `{}` | Named groups of repositories |
| `superwatch.github.pullRequests` | `false` | Pull requests and CI from GitHub |
| `superwatch.openLinksIn` | `browser` | `vscode` opens pull requests in the GitHub Pull Requests extension |
| `superwatch.fontSize` | `14` | Text size; `null` follows VS Code |
| `superwatch.trace` | `false` | Timing log in the **Superwatch Trace** output |

**Superwatch: Configure Repository Base** sets the base branch of a repository.
**Export Pages** / **Import Pages** move page definitions between machines as JSON.

## Install

Search for **superwatch** in the Extensions view, or get it from the
[Marketplace](https://marketplace.visualstudio.com/items?itemName=shdennlin.superwatch). The same VSIX is on the
[releases page](https://github.com/shdennlin/superwatch/releases); install it on the machine running
the workspace (for Remote SSH or containers, the remote host, not your own machine):

```sh
code --install-extension superwatch-<version>-darwin-arm64.vsix
```

Then click the Superwatch icon in the Activity Bar, or run **Superwatch: Open Dashboard**, in a
trusted workspace.

Published for Apple Silicon Macs only (`darwin-arm64`), tested on macOS 26.7 with VS Code 1.146.
VS Code ^1.90.0 is declared, but 1.90 itself is not verified. For Intel Macs, Windows or Linux there
is no package yet; you can try building one on that machine (see Develop), which is not tested.

## Develop

```sh
bun install
bun run build:native        # the Rust engine
bun run package:private     # artifacts/superwatch-<version>-<target>.vsix
bun run test:unit
bun run test:ui             # Playwright, in the installed Chrome
cargo test --manifest-path native/core/Cargo.toml
```

Regenerate the screenshots and the demo (the demo needs ffmpeg):

```sh
node scripts/build-webview.mjs --harness && node scripts/screenshots.mjs && node scripts/demo-gif.mjs
```

The architecture diagram is `docs/architecture.mmd`; after editing it, run
`node scripts/architecture.mjs`.

Releases go to the Marketplace from GitHub Actions: pushing a `v<version>` tag runs
`.github/workflows/release.yml`, which tests, packages and publishes with Trusted Publishing (no
stored token). The publisher needs a policy for this repository, `release.yml` and the
`marketplace` environment.

After changing Rust dependencies, regenerate the license notices (packaging checks them):

```sh
node scripts/third-party-notices.mjs
```
