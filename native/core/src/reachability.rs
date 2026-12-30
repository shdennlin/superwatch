//! All-parent reachability and exact comparison fields.
use crate::engine::Ctx;
use crate::error::{CoreError, CoreResult, ErrorKind};
use crate::model::{Counts, Field, IssueCode, PointerCounts};
use crate::read::{CheckoutRead, HeadState, ReadAdapter, RepoHandle};
use std::collections::HashSet;

/// Commits visited per exact comparison; separate from the graph scan budget.
pub const COMPARISON_LIMIT: usize = 100_000;

/// Every commit reachable from `tips` through all parents. Errors (including the
/// limit) abort: a partial set is never returned as if it were complete.
pub fn reachable<E>(
    tips: &[String],
    limit: usize,
    mut parents: impl FnMut(&str) -> Result<Vec<String>, E>,
    mut check: impl FnMut() -> Result<(), E>,
    limit_error: impl Fn() -> E,
) -> Result<HashSet<String>, E> {
    let mut seen = HashSet::new();
    let mut pending = tips.to_vec();
    while let Some(oid) = pending.pop() {
        check()?;
        if seen.contains(&oid) {
            continue;
        }
        if seen.len() == limit {
            return Err(limit_error());
        }
        pending.extend(parents(&oid)?);
        seen.insert(oid);
    }
    Ok(seen)
}

/// Whether `target` is reachable from `tips`. Finding it proves `true` even if other
/// branches were incomplete; `false` requires a complete search, otherwise the first
/// error is returned.
pub fn contains<E>(
    tips: &[String],
    target: &str,
    limit: usize,
    mut parents: impl FnMut(&str) -> Result<Vec<String>, E>,
    mut check: impl FnMut() -> Result<(), E>,
    limit_error: impl Fn() -> E,
    is_interruption: impl Fn(&E) -> bool,
) -> Result<bool, E> {
    let mut seen = HashSet::new();
    let mut pending = tips.to_vec();
    let mut first_error = None;
    while let Some(oid) = pending.pop() {
        check()?;
        if oid == target {
            return Ok(true);
        }
        if !seen.insert(oid.clone()) {
            continue;
        }
        if seen.len() > limit {
            return Err(first_error.unwrap_or_else(&limit_error));
        }
        match parents(&oid) {
            Ok(next) => pending.extend(next),
            Err(error) if is_interruption(&error) => return Err(error),
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(false), Err)
}

/// (only in `head`, only in `base`) = (ahead, behind).
pub fn compare_sets(head: &HashSet<String>, base: &HashSet<String>) -> (usize, usize) {
    (head.difference(base).count(), base.difference(head).count())
}

/// Exact comparison results for one checkout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Comparisons {
    pub upstream: Field<Counts>,
    pub base: Field<Counts>,
    /// Pointer-in-base ancestry; `None` when there is no recorded pointer (root).
    pub ancestor: Option<Field<bool>>,
    /// `base..HEAD` commit IDs from the same captured sets as `base`; present only
    /// when the base counts are exact.
    pub ahead_of_base: Option<Vec<String>>,
    /// HEAD against the recorded pointer; `None` when there is no pointer (root).
    pub pointer_counts: Option<Field<PointerCounts>>,
}

fn unavailable<T>(reason: IssueCode, message: impl Into<String>) -> Field<T> {
    Field::Unavailable {
        reason,
        message: message.into(),
    }
}

fn incomplete<T>(error: &CoreError) -> Field<T> {
    Field::Incomplete {
        reason: error.kind.issue_code(),
        message: error.message.clone(),
    }
}

fn limit_error() -> CoreError {
    CoreError::new(
        ErrorKind::DepthLimit,
        format!("comparison exceeded {COMPARISON_LIMIT} commits"),
    )
}

/// Interruptions abort the whole job; every other walk failure becomes a field.
fn walk_field<T>(result: CoreResult<T>) -> CoreResult<Result<T, CoreError>> {
    match result {
        Err(error) if error.kind.is_interruption() => Err(error),
        other => Ok(other),
    }
}

/// Compare the checkout against its configured upstream and the integration base, and
/// test whether the recorded pointer is in the base's ancestry.
pub fn compare_checkout<A: ReadAdapter>(
    ctx: &Ctx<'_, A>,
    checkout: &CheckoutRead,
    base_ref: &str,
    pointer: Option<&str>,
) -> CoreResult<Comparisons> {
    let handle = ctx.handle();
    let shallow = handle.shallow_boundary()?;
    let parents = |oid: &str| -> CoreResult<Vec<String>> {
        if shallow.contains(oid) {
            return Err(CoreError::new(
                ErrorKind::Shallow,
                format!("history is shallow at {oid}"),
            ));
        }
        Ok(ctx.commit(oid)?.parents.clone())
    };
    let check = || ctx.stop().check();
    let walk = |tip: &str| {
        reachable(
            &[tip.to_owned()],
            COMPARISON_LIMIT,
            parents,
            check,
            limit_error,
        )
    };

    // Integration base, resolved independently of the checkout's tracking setup.
    let base = match handle.resolve_ref(base_ref) {
        Ok(found) => Ok(found),
        Err(error) if error.kind.is_interruption() => return Err(error),
        Err(error) => Err(error),
    };

    let head = match &checkout.head {
        HeadState::Branch { oid, .. } | HeadState::Detached { oid } => Some(oid.clone()),
        HeadState::Unborn { .. } => None,
    };
    let head_set = match &head {
        Some(oid) => Some(walk_field(walk(oid))?),
        None => None,
    };
    let base_set = match &base {
        Ok((_, oid)) => Some(walk_field(walk(oid))?),
        Err(_) => None,
    };

    let counts = |name: &str,
                  oid: &str,
                  other: &Result<std::collections::HashSet<String>, CoreError>| {
        match (head_set.as_ref().unwrap(), other) {
            (Ok(head), Ok(other)) => {
                let (ahead, behind) = compare_sets(head, other);
                Field::Exact {
                    value: Counts {
                        r#ref: name.to_owned(),
                        oid: oid.to_owned(),
                        ahead: ahead as u64,
                        behind: behind as u64,
                    },
                }
            }
            (Err(error), _) | (_, Err(error)) => incomplete(error),
        }
    };

    let base_field = match (&head, &base, &base_set) {
        (None, _, _) => unavailable(IssueCode::Unborn, "HEAD is unborn"),
        (_, Err(error), _) => unavailable(error.kind.issue_code(), error.message.clone()),
        (Some(_), Ok((name, oid)), Some(set)) => counts(name, oid, set),
        (Some(_), Ok(_), None) => unreachable!("base set exists whenever base resolves"),
    };

    let upstream_field = match (&checkout.head, &checkout.upstream) {
        (HeadState::Unborn { .. }, _) => unavailable(IssueCode::Unborn, "HEAD is unborn"),
        (HeadState::Detached { .. }, _) => {
            unavailable(IssueCode::Detached, "detached HEAD has no upstream")
        }
        (HeadState::Branch { .. }, None) => {
            unavailable(IssueCode::MissingRef, "no upstream configured")
        }
        (HeadState::Branch { .. }, Some(upstream)) => match handle.resolve_ref(upstream) {
            Err(error) if error.kind.is_interruption() => return Err(error),
            Err(error) => unavailable(error.kind.issue_code(), error.message),
            Ok((name, oid)) => {
                let set = walk_field(walk(&oid))?;
                counts(&name, &oid, &set)
            }
        },
    };

    let ancestor = match pointer {
        None => None,
        Some(pointer) => Some(match (&base, &base_set) {
            (Err(error), _) => unavailable(error.kind.issue_code(), error.message.clone()),
            (Ok(_), _) if walk_field(ctx.commit(pointer).map(|_| ()))?.is_err() => unavailable(
                IssueCode::MissingObject,
                format!("pointer {pointer} is not in the local clone"),
            ),
            (Ok(_), Some(Ok(set))) => Field::Exact {
                value: set.contains(pointer),
            },
            (Ok((_, base_oid)), _) => {
                // The full base set was incomplete; finding the pointer still proves true.
                match walk_field(contains(
                    std::slice::from_ref(base_oid),
                    pointer,
                    COMPARISON_LIMIT,
                    parents,
                    check,
                    limit_error,
                    |e: &CoreError| e.kind.is_interruption(),
                ))? {
                    Ok(found) => Field::Exact { value: found },
                    Err(error) => incomplete(&error),
                }
            }
        }),
    };

    // HEAD against the pointer: a second walk only when they differ.
    let pointer_counts = match (pointer, &head, &head_set) {
        (None, _, _) => None,
        (Some(_), None, _) => Some(unavailable(IssueCode::Unborn, "HEAD is unborn")),
        (Some(pointer), Some(head), _) if pointer == head => Some(Field::Exact {
            value: PointerCounts {
                ahead: 0,
                behind: 0,
            },
        }),
        (Some(pointer), Some(_), Some(head_set)) => {
            Some(if walk_field(ctx.commit(pointer).map(|_| ()))?.is_err() {
                unavailable(
                    IssueCode::MissingObject,
                    format!("pointer {pointer} is not in the local clone"),
                )
            } else {
                let recorded = walk_field(walk(pointer))?;
                match (head_set, &recorded) {
                    (Ok(head), Ok(recorded)) => {
                        let (ahead, behind) = compare_sets(head, recorded);
                        Field::Exact {
                            value: PointerCounts {
                                ahead: ahead as u64,
                                behind: behind as u64,
                            },
                        }
                    }
                    (Err(error), _) | (_, Err(error)) => incomplete(error),
                }
            })
        }
        (Some(_), Some(_), None) => unreachable!("a head set exists whenever HEAD is born"),
    };

    let ahead_of_base = match (&head_set, &base_set, &base_field) {
        (Some(Ok(head)), Some(Ok(base)), Field::Exact { .. }) => {
            let mut ids: Vec<String> = head.difference(base).cloned().collect();
            ids.sort();
            Some(ids)
        }
        _ => None,
    };

    Ok(Comparisons {
        upstream: upstream_field,
        base: base_field,
        ancestor,
        ahead_of_base,
        pointer_counts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn side_branch_is_not_lost_by_comparing_first_parents_only() {
        let graph = HashMap::from([
            ("a", vec![]),
            ("b", vec!["a"]),
            ("x", vec!["a"]),
            ("m", vec!["b", "x"]),
        ]);
        let walk = |tip: &str| {
            reachable(
                &[tip.to_owned()],
                20,
                |oid| Ok::<_, &'static str>(graph[oid].iter().map(|s| s.to_string()).collect()),
                || Ok(()),
                || "limited",
            )
            .unwrap()
        };
        assert_eq!(compare_sets(&walk("m"), &walk("b")), (2, 0));
    }

    fn graph_contains(
        graph: &HashMap<&str, Result<Vec<&str>, &'static str>>,
        tip: &str,
        target: &str,
    ) -> Result<bool, &'static str> {
        contains(
            &[tip.to_owned()],
            target,
            20,
            |oid| {
                graph[oid]
                    .clone()
                    .map(|p| p.iter().map(|s| s.to_string()).collect())
            },
            || Ok(()),
            || "limited",
            |e| *e == "cancelled",
        )
    }

    #[test]
    fn finding_the_target_proves_true_even_when_another_branch_is_incomplete() {
        // m merges a broken branch (x has a missing parent) and a complete one to p.
        let graph = HashMap::from([
            ("m", Ok(vec!["x", "b"])),
            ("x", Err("missing")),
            ("b", Ok(vec!["p"])),
            ("p", Ok(vec![])),
        ]);
        assert_eq!(graph_contains(&graph, "m", "p"), Ok(true));
        // Not found and incomplete: unknown, not false.
        assert_eq!(graph_contains(&graph, "m", "zz"), Err("missing"));
    }

    #[test]
    fn false_requires_a_complete_search() {
        let graph = HashMap::from([("b", Ok(vec!["a"])), ("a", Ok(vec![]))]);
        assert_eq!(graph_contains(&graph, "b", "zz"), Ok(false));
    }
}
