//! Merged pull requests and hosted-repository names, from local data only.
//!
//! A merged pull request is recognised by its first-parent commit subject on the base:
//! GitHub's merge commit (`Merge pull request #82 from owner/branch`) or a squash merge
//! (`Title (#82)`). The hosted repository comes from a remote URL; only the host and
//! the two path segments are kept, never credentials, ports or query strings.
use crate::engine::Ctx;
use crate::error::CoreResult;
use crate::model::{Field, PullRequestMerge, PullRequests, WebRemote};
use crate::read::{ReadAdapter, RepoHandle};

/// First-parent commits examined per checkout.
pub const SCAN_LIMIT: u64 = 1_000;
/// Merged pull requests kept per checkout.
pub const RECENT: usize = 5;
const MAX_DIGITS: usize = 15;

fn number(digits: &str) -> Option<u64> {
    if digits.is_empty() || digits.len() > MAX_DIGITS || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    digits.parse().ok().filter(|&n| n > 0)
}

/// The pull request number a merge or squash subject names, if any.
pub fn pull_request_number(subject: &str) -> Option<u64> {
    if let Some(rest) = subject.strip_prefix("Merge pull request #") {
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        let after = &rest[digits.len()..];
        return if after.is_empty() || after.starts_with(' ') {
            number(&digits)
        } else {
            None
        };
    }
    let body = subject.trim_end().strip_suffix(')')?;
    let open = body.rfind("(#")?;
    if open == 0 || !body[..open].ends_with(' ') {
        return None;
    }
    number(&body[open + 2..])
}

/// The newest merged pull requests on the first-parent line from `tip`. A shallow
/// boundary ends the walk; an unreadable commit ends it too, and is reported only
/// when nothing was found before it.
pub fn scan<A: ReadAdapter>(ctx: &Ctx<'_, A>, tip: &str) -> CoreResult<Field<PullRequests>> {
    let shallow = ctx.handle().shallow_boundary()?;
    let mut recent = Vec::new();
    let mut scanned = 0;
    let mut next = Some(tip.to_owned());
    while let Some(oid) = next {
        if recent.len() >= RECENT || scanned >= SCAN_LIMIT {
            break;
        }
        ctx.stop().check()?;
        let commit = match ctx.commit(&oid) {
            Ok(commit) => commit,
            Err(error) if error.kind.is_interruption() => return Err(error),
            Err(error) if recent.is_empty() => {
                return Ok(Field::Incomplete {
                    reason: error.kind.issue_code(),
                    message: format!("cannot read merged pull requests: {}", error.message),
                })
            }
            Err(_) => break,
        };
        scanned += 1;
        if let Some(number) = pull_request_number(&commit.subject) {
            recent.push(PullRequestMerge {
                number,
                subject: commit.subject.clone(),
                oid: commit.oid.clone(),
                time: commit.time,
            });
        }
        next = if shallow.contains(&oid) {
            None
        } else {
            commit.parents.first().cloned()
        };
    }
    Ok(Field::Exact {
        value: PullRequests { recent, scanned },
    })
}

/// A plain host name (`host`) or path segment, as allowed on the wire.
pub fn web_part(value: &str, host: bool) -> bool {
    let max = if host { 253 } else { 100 };
    !value.is_empty()
        && value.len() <= max
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || (!host && b == b'_'))
}

/// `host/owner/name` from an https, ssh, git or scp-like remote URL; `None` for local
/// paths, other shapes or anything unusual.
pub fn web_remote(url: &str) -> Option<WebRemote> {
    let url = url.trim();
    let (authority, path) = if let Some((scheme, rest)) = url.split_once("://") {
        if !matches!(scheme, "https" | "http" | "ssh" | "git") {
            return None;
        }
        rest.split_once('/')?
    } else {
        // scp-like: [user@]host:owner/name
        let (authority, path) = url.split_once(':')?;
        if authority.contains('/') || path.starts_with('/') {
            return None;
        }
        (authority, path)
    };
    let host = authority.rsplit('@').next()?;
    let host = host.split(':').next()?.to_ascii_lowercase();
    let path = path.split(['?', '#']).next()?.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let mut parts = path.split('/');
    let (owner, name) = (parts.next()?, parts.next()?);
    if parts.next().is_some()
        || !web_part(&host, true)
        || !web_part(owner, false)
        || !web_part(name, false)
    {
        return None;
    }
    Some(WebRemote {
        host,
        owner: owner.to_owned(),
        name: name.to_owned(),
    })
}

/// The hosted repository for a checkout: the remote of its base ref
/// (`refs/remotes/<remote>/…`), else `origin`.
pub fn web_for<H: RepoHandle>(handle: &H, base_ref: &str) -> CoreResult<Option<WebRemote>> {
    let remote = base_ref
        .strip_prefix("refs/remotes/")
        .and_then(|rest| rest.split('/').next())
        .filter(|name| !name.is_empty())
        .unwrap_or("origin");
    Ok(handle.remote_url(remote)?.as_deref().and_then(web_remote))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_and_squash_subjects_name_their_pull_request() {
        assert_eq!(
            pull_request_number("Merge pull request #82 from Example/chore/x"),
            Some(82)
        );
        assert_eq!(pull_request_number("Merge pull request #7"), Some(7));
        assert_eq!(
            pull_request_number("feat(easm): crawl budget (#123)"),
            Some(123)
        );
        assert_eq!(pull_request_number("feat: x (#9)  "), Some(9));
        for subject in [
            "Merge pull request #82x from a/b",
            "Merge branch 'develop'",
            "fix(#12)",
            "(#12)",
            "chore: bump (#)",
            "chore: bump (#0)",
            "chore: bump (#1234567890123456)",
            "refs (#12) in the middle",
            "Merge pull request #",
        ] {
            assert_eq!(pull_request_number(subject), None, "{subject}");
        }
    }

    #[test]
    fn remote_urls_keep_only_host_owner_and_name() {
        let web = |url: &str| web_remote(url).map(|w| format!("{}/{}/{}", w.host, w.owner, w.name));
        assert_eq!(
            web("git@github.com:Example/billing.git").as_deref(),
            Some("github.com/Example/billing")
        );
        assert_eq!(
            web("https://github.com/Example/billing").as_deref(),
            Some("github.com/Example/billing")
        );
        assert_eq!(
            web("https://user:t0ken@GitHub.com:443/o/n.git/").as_deref(),
            Some("github.com/o/n")
        );
        assert_eq!(
            web("ssh://git@ghe.example.com:2222/team/repo.git").as_deref(),
            Some("ghe.example.com/team/repo")
        );
        for url in [
            "/srv/git/repo.git",
            "file:///srv/git/repo.git",
            "../sibling",
            "https://gitlab.com/group/sub/repo.git",
            "https://github.com/owner",
            "https://github.com/o/<b>",
            "https://github.com/o/..",
            "C:\\repos\\x",
        ] {
            assert_eq!(web(url), None, "{url}");
        }
    }
}
