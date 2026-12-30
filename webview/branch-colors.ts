/** The branch colour groups currently in effect (from the host summary), so every
 * branch pill on the page uses the same groups. */
import { branchKind, DEFAULT_BRANCH_GROUPS, type BranchGroups } from '../src/branches';
import { text } from './dom';

let groups: BranchGroups = DEFAULT_BRANCH_GROUPS;

export const currentBranchGroups = (): BranchGroups => groups;

export function setBranchGroups(next: BranchGroups | undefined): void {
  groups = next ?? DEFAULT_BRANCH_GROUPS;
}

/** A branch name pill coloured by group; `null` is a detached HEAD. */
export function branchPill(name: string | null, className = 'pill'): HTMLElement {
  const kind = branchKind(name, groups);
  const node = text('span', name ?? 'detached HEAD', `${className} kind-${kind}`);
  node.dataset.kind = kind;
  node.title = kind === 'integration' ? `${name}: integration branch`
    : kind === 'main' ? `${name}: main branch`
      : name === null ? 'Detached HEAD: not on any branch' : `${name}: not a main or integration branch`;
  return node;
}
