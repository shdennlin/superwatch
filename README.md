# Superwatch

[![License](https://img.shields.io/github/license/shdennlin/superwatch)](LICENSE)
[![Release](https://img.shields.io/github/v/release/shdennlin/superwatch)](https://github.com/shdennlin/superwatch/releases)
[![Build and test](https://github.com/shdennlin/superwatch/actions/workflows/ci.yml/badge.svg)](https://github.com/shdennlin/superwatch/actions/workflows/ci.yml)

A VS Code dashboard for a superproject and its Git submodules. It shows, on one page, what every
repository and worktree is doing: what is in progress, what is not pushed, and what can be removed.

![Superwatch: the overview grouped by feature, the wall, search, and a commit](docs/images/demo.gif)

*The demo and screenshots use made-up data.*

Released under the [MIT License](LICENSE). The licenses of the Rust crates in the native engine are
in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## What it reads and what it changes

Superwatch reads repositories locally with a bundled native engine. It never fetches or pushes,
so anything about a remote is as of your last fetch.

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

Install the VSIX that matches the machine running the workspace (for Remote SSH or containers,
the remote host, not your own machine):

```sh
code --install-extension superwatch-<version>-<target>.vsix
```

Then run **Superwatch: Open Dashboard** in a trusted workspace.

Targets: `darwin-arm64`, `darwin-x64`, `win32-x64`, `linux-x64` (glibc). Tested so far:
`darwin-arm64` on macOS 26.7 with VS Code 1.146. VS Code ^1.90.0 is declared, but 1.90 itself,
the other targets and a minimum glibc version are not verified.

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

Releases go to the Marketplace from GitHub Actions: pushing a `v<version>` tag runs
`.github/workflows/release.yml`, which tests, packages and publishes with Trusted Publishing (no
stored token). The publisher needs a policy for this repository, `release.yml` and the
`marketplace` environment.

After changing Rust dependencies, regenerate the license notices (packaging checks them):

```sh
node scripts/third-party-notices.mjs
```
