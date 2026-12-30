/** Deleting a linked worktree (and optionally its branch) from the Overview's menu. The
 * decision is pure and `vscode`-free so it can be tested: refusals, and the warnings the
 * confirmation dialog shows before anything is removed. */
import type { BranchKind } from './branches';

export type DeleteInput = {
  /** A linked worktree or the repository's main checkout (never deleted here). */
  kind: 'main' | 'worktree' | 'clone';
  locked: boolean;
  /** Uncommitted files at click time (staged, modified, untracked, conflicted). */
  dirty: number;
  /** The worktree's branch; `null` when detached. */
  branch: string | null;
  branchKind: BranchKind;
  /** Commits on the branch that the base does not have; `null` when not known. */
  unmerged: number | null;
  /** Delete the branch as well as the worktree. */
  alsoBranch: boolean;
};

export type DeletePlan =
  | { ok: false; reason: string }
  | { ok: true; warnings: string[]; force: boolean; forceBranch: boolean };

export function planWorktreeDelete(input: DeleteInput): DeletePlan {
  if (input.kind === 'clone') {
    return { ok: false, reason: 'This is an independent clone inside a worktree, not a linked worktree: it may hold commits that exist nowhere else, so it is not deleted here.' };
  }
  if (input.kind !== 'worktree') {
    return { ok: false, reason: 'Only a linked worktree can be deleted here; the main checkout stays.' };
  }
  if (input.locked) {
    return { ok: false, reason: 'This worktree is locked. Unlock it first (git worktree unlock), then delete it.' };
  }
  if (input.alsoBranch) {
    if (input.branch === null) return { ok: false, reason: 'This worktree has a detached HEAD, so there is no branch to delete.' };
    if (input.branchKind !== 'other') {
      return { ok: false, reason: `Branch ${input.branch} is an integration or main branch and is never deleted here.` };
    }
  }
  const warnings: string[] = [];
  if (input.dirty > 0) {
    warnings.push(`${input.dirty} uncommitted ${input.dirty === 1 ? 'change' : 'changes'} in this worktree will be lost.`);
  }
  if (input.alsoBranch && input.branch !== null) {
    if (input.unmerged === null) {
      warnings.push(`Superwatch could not check whether ${input.branch} is merged into the base.`);
    } else if (input.unmerged > 0) {
      warnings.push(`Branch ${input.branch} is not merged into the base: ${input.unmerged} ${input.unmerged === 1 ? 'commit' : 'commits'} `
        + 'exist only on this branch.');
    }
  }
  const forceBranch = input.alsoBranch && input.unmerged !== 0;
  return { ok: true, warnings, force: input.dirty > 0, forceBranch };
}

/** The local branches among a commit's refs (`refs/heads/…`), without remote names. */
export function localBranchNames(refs: readonly string[]): string[] {
  return [...new Set(refs.filter((ref) => ref.startsWith('refs/heads/')).map((ref) => ref.slice('refs/heads/'.length)))];
}

export type BranchDeleteInput = {
  name: string;
  kind: BranchKind;
  /** Labels of the checkouts that have this branch checked out. */
  checkedOutIn: string[];
  /** Whether the tip is merged into a main or integration branch; `null` when unknown. */
  merged: boolean | null;
};

export function planBranchDelete(input: BranchDeleteInput): DeletePlan {
  if (input.kind !== 'other') {
    return { ok: false, reason: `Branch ${input.name} is an integration or main branch and is never deleted here.` };
  }
  if (input.checkedOutIn.length) {
    return { ok: false, reason: `Branch ${input.name} is checked out in ${input.checkedOutIn.join(', ')}. Delete or switch that checkout first.` };
  }
  const warnings: string[] = [];
  if (input.merged === false) {
    warnings.push(`Branch ${input.name} is not merged into a main or integration branch: its commits exist only on this branch.`);
  } else if (input.merged === null) {
    warnings.push(`Superwatch could not check whether ${input.name} is merged into a main or integration branch.`);
  }
  return { ok: true, warnings, force: input.merged !== true, forceBranch: input.merged !== true };
}
