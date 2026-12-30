//! Deterministic child-before-parent ordering over an explicitly collected graph.
use crate::read::CommitData;
use std::collections::{BinaryHeap, HashMap};

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Ready {
    time: i64,
    oid: String,
}

/// Order `commits` so every commit precedes its parents *within the set*. Among
/// equally ready commits, newer commit time first, then the larger full ID. Parents
/// outside the set are ignored (the caller reports them as boundaries).
pub fn order(commits: &[&CommitData]) -> Vec<String> {
    let index: HashMap<&str, &CommitData> = commits.iter().map(|c| (c.oid.as_str(), *c)).collect();
    let mut children: HashMap<&str, usize> = HashMap::new();
    for commit in commits {
        for parent in &commit.parents {
            if index.contains_key(parent.as_str()) {
                *children.entry(parent.as_str()).or_default() += 1;
            }
        }
    }
    let mut ready: BinaryHeap<Ready> = commits
        .iter()
        .filter(|c| !children.contains_key(c.oid.as_str()))
        .map(|c| Ready {
            time: c.time,
            oid: c.oid.clone(),
        })
        .collect();
    let mut out = Vec::with_capacity(commits.len());
    while let Some(Ready { oid, .. }) = ready.pop() {
        let commit = index[oid.as_str()];
        for parent in &commit.parents {
            if let Some(count) = children.get_mut(parent.as_str()) {
                *count -= 1;
                if *count == 0 {
                    let p = index[parent.as_str()];
                    ready.push(Ready {
                        time: p.time,
                        oid: p.oid.clone(),
                    });
                }
            }
        }
        out.push(oid);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(oid: &str, time: i64, parents: &[&str]) -> CommitData {
        CommitData {
            oid: oid.into(),
            parents: parents.iter().map(|p| p.to_string()).collect(),
            time,
            subject: String::new(),
            tree: String::new(),
            author: String::new(),
            author_time: 0,
        }
    }

    #[test]
    fn children_precede_parents_even_with_skewed_clocks() {
        // b is a child of a but has an older timestamp.
        let a = c("a", 100, &[]);
        let b = c("b", 50, &["a"]);
        let x = c("x", 70, &[]);
        assert_eq!(order(&[&a, &b, &x]), ["x", "b", "a"]);
    }

    #[test]
    fn equal_times_break_ties_by_full_id() {
        let a = c("aa", 1, &[]);
        let b = c("bb", 1, &[]);
        assert_eq!(order(&[&a, &b]), ["bb", "aa"]);
    }
}
