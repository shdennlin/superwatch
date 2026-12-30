//! Per-checkout summary: branch, pointer mismatch and unpushed warning.
//!
//! The unpushed warning needs all three proofs: the checkout differs from the recorded
//! pointer, no locally known remote-tracking ref contains HEAD, and HEAD is ahead of
//! the base. A known-false input settles the warning as false; otherwise any missing
//! proof makes the warning unknown rather than false.
use crate::engine::Ctx;
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{
    Commit, Counts, Field, IssueCode, PointerCounts, PullRequests, Unpushed, WebRemote,
};
use crate::pulls;
use crate::reachability::{compare_checkout, contains, COMPARISON_LIMIT};
use crate::read::{HeadState, ReadAdapter, RepoHandle};
use crate::topology;

pub const PREVIEW: usize = 5;

pub fn unpushed_warning(checkout_differs: bool, remote_contains_head: bool, ahead: u64) -> bool {
    checkout_differs && !remote_contains_head && ahead > 0
}

/// Per-occurrence inputs. `pointer` is `None` only for the root.
#[derive(Debug, Clone, Copy)]
pub struct SummaryPolicy<'a> {
    pub pointer: Option<&'a str>,
    pub base_ref: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutSummary {
    pub branch: Field<String>,
    pub head: Field<String>,
    pub head_time: Field<i64>,
    pub upstream: Field<Counts>,
    pub base: Field<Counts>,
    pub mismatch: Field<bool>,
    pub unpushed: Field<Unpushed>,
    pub ancestor: Option<Field<bool>>,
    pub pull_requests: Field<PullRequests>,
    pub web: Option<WebRemote>,
    pub pointer_counts: Field<PointerCounts>,
}

fn short_branch(name: &str) -> &str {
    name.strip_prefix("refs/heads/").unwrap_or(name)
}

fn unavailable<T>(reason: IssueCode, message: impl Into<String>) -> Field<T> {
    Field::Unavailable {
        reason,
        message: message.into(),
    }
}

/// Same state (incomplete/unavailable) and reason as `from`, for a dependent field.
fn propagate<T, U>(from: &Field<U>) -> Field<T> {
    match from {
        Field::Incomplete { reason, message } => Field::Incomplete {
            reason: *reason,
            message: message.clone(),
        },
        Field::Unavailable { reason, message } => Field::Unavailable {
            reason: *reason,
            message: message.clone(),
        },
        Field::Exact { .. } => unreachable!("propagate is only used for non-exact fields"),
    }
}

pub fn summarize<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    policy: SummaryPolicy<'_>,
) -> CoreResult<CheckoutSummary> {
    let handle = ctx.handle();
    let checkout = handle.checkout()?;
    let comparisons = compare_checkout(ctx, &checkout, policy.base_ref, policy.pointer)?;

    let (branch, head) = match &checkout.head {
        HeadState::Branch { name, oid } => (
            Field::Exact {
                value: short_branch(name).to_owned(),
            },
            Field::Exact { value: oid.clone() },
        ),
        HeadState::Detached { oid } => (
            unavailable(IssueCode::Detached, "HEAD is detached"),
            Field::Exact { value: oid.clone() },
        ),
        HeadState::Unborn { branch } => (
            Field::Exact {
                value: short_branch(branch).to_owned(),
            },
            unavailable(IssueCode::Unborn, "HEAD is unborn"),
        ),
    };

    // A commit that cannot be read leaves only this field unavailable; an interruption stops.
    let head_time = match head.exact() {
        None => propagate(&head),
        Some(oid) => match handle.commit(oid) {
            Ok(commit) => Field::Exact { value: commit.time },
            Err(error) if error.kind.is_interruption() => return Err(error),
            Err(error) => {
                let issue = error.to_issue();
                Field::Unavailable {
                    reason: issue.code,
                    message: issue.message,
                }
            }
        },
    };

    let mismatch = match (policy.pointer, head.exact()) {
        (None, _) => unavailable(
            IssueCode::Unsupported,
            "not applicable: the root has no recorded pointer",
        ),
        (Some(_), None) => propagate(&head),
        (Some(pointer), Some(head)) => Field::Exact {
            value: head != pointer,
        },
    };

    let unpushed = match policy.pointer {
        None => unavailable(
            IssueCode::Unsupported,
            "not applicable: the root has no recorded pointer",
        ),
        Some(_) => unpushed_field(ctx, &comparisons, &mismatch, head.exact())?,
    };

    // Merged pull requests on the base's first-parent line; the base decides.
    let pull_requests = match comparisons.base.exact() {
        Some(base) => pulls::scan(ctx, &base.oid)?,
        None => propagate(&comparisons.base),
    };
    // The base's full ref names its remote (`refs/remotes/<remote>/…`).
    let base_ref = comparisons
        .base
        .exact()
        .map_or(policy.base_ref, |b| b.r#ref.as_str());
    let web = pulls::web_for(handle, base_ref)?;

    let pointer_counts = comparisons.pointer_counts.clone().unwrap_or_else(|| {
        unavailable(
            IssueCode::Unsupported,
            "not applicable: the root has no recorded pointer",
        )
    });

    Ok(CheckoutSummary {
        pointer_counts,
        branch,
        head,
        head_time,
        upstream: comparisons.upstream,
        base: comparisons.base,
        mismatch,
        unpushed,
        ancestor: comparisons.ancestor,
        pull_requests,
        web,
    })
}

/// Whether `tip`'s history holds `commit`; an unreadable history answers no.
pub(crate) fn contains_commit<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    tip: &str,
    commit: &str,
) -> CoreResult<bool> {
    let found = contains(
        &[tip.to_owned()],
        commit,
        COMPARISON_LIMIT,
        |oid| Ok(ctx.commit(oid)?.parents.clone()),
        || ctx.stop().check(),
        || CoreError::new(ErrorKind::DepthLimit, "containment exceeded the limit"),
        |e: &CoreError| e.kind.is_interruption(),
    );
    match found {
        Err(error) if error.kind.is_interruption() => Err(error),
        other => Ok(other.unwrap_or(false)),
    }
}

/// Whether any locally known remote-tracking ref contains `head`. `Err` carries why
/// the answer is unknown; interruptions are returned as the outer error.
pub(crate) fn remote_contains<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    head: &str,
) -> CoreResult<Result<bool, CoreError>> {
    let handle = ctx.handle();
    let tips: Vec<String> = handle
        .references()?
        .into_iter()
        .filter(|r| r.name.starts_with("refs/remotes/"))
        .filter_map(|r| r.target.ok())
        .collect();
    if tips.is_empty() {
        return Ok(Ok(false));
    }
    let shallow = handle.shallow_boundary()?;
    let result = contains(
        &tips,
        head,
        COMPARISON_LIMIT,
        |oid| {
            if shallow.contains(oid) {
                return Err(CoreError::new(
                    ErrorKind::Shallow,
                    format!("history is shallow at {oid}"),
                ));
            }
            Ok(ctx.commit(oid)?.parents.clone())
        },
        || ctx.stop().check(),
        || {
            CoreError::new(
                ErrorKind::DepthLimit,
                format!("containment exceeded {COMPARISON_LIMIT} commits"),
            )
        },
        |e: &CoreError| e.kind.is_interruption(),
    );
    match result {
        Err(error) if error.kind.is_interruption() => Err(error),
        other => Ok(other),
    }
}

fn unpushed_field<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    comparisons: &crate::reachability::Comparisons,
    mismatch: &Field<bool>,
    head: Option<&String>,
) -> CoreResult<Field<Unpushed>> {
    let Some(base) = comparisons.base.exact() else {
        return Ok(propagate(&comparisons.base));
    };
    let ahead = base.ahead;
    let differs = mismatch.exact().copied();
    // A known-false input settles the warning without the containment query.
    let warning = if differs == Some(false) || ahead == 0 {
        Ok(false)
    } else {
        match (differs, head) {
            (Some(true), Some(head)) => match remote_contains(ctx, head)? {
                Ok(contained) => Ok(unpushed_warning(true, contained, ahead)),
                Err(error) => Err(Field::Incomplete {
                    reason: error.kind.issue_code(),
                    message: format!(
                        "cannot tell whether a remote contains HEAD: {}",
                        error.message
                    ),
                }),
            },
            _ => Err(propagate(mismatch)),
        }
    };
    let warning = match warning {
        Ok(warning) => warning,
        Err(field) => return Ok(field),
    };
    let recent = if warning {
        let ids = comparisons
            .ahead_of_base
            .as_ref()
            .expect("ahead_of_base accompanies exact base counts");
        let commits = ids
            .iter()
            .map(|oid| ctx.commit(oid))
            .collect::<CoreResult<Vec<_>>>()?;
        let refs: Vec<_> = commits.iter().map(|c| c.as_ref()).collect();
        topology::order(&refs)
            .into_iter()
            .take(PREVIEW)
            .map(|oid| {
                let c = commits.iter().find(|c| c.oid == oid).unwrap();
                Commit {
                    oid: c.oid.clone(),
                    parents: c.parents.clone(),
                    time: c.time,
                    subject: c.subject.clone(),
                    refs: Vec::new(),
                    author: c.author.clone(),
                    author_time: c.author_time,
                }
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(Field::Exact {
        value: Unpushed {
            warning,
            count: ahead,
            more: if warning {
                ahead.saturating_sub(PREVIEW as u64)
            } else {
                0
            },
            recent,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pushed_feature_branch_is_ahead_of_develop_without_an_unpushed_warning() {
        assert!(!unpushed_warning(true, true, 5));
        assert!(unpushed_warning(true, false, 5));
        assert!(!unpushed_warning(false, false, 5));
        assert!(!unpushed_warning(true, false, 0));
    }
}
