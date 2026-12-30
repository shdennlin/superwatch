/** The branches offered as the base of "compare this branch with": the integration branches
 * first, in the user's order (they are the usual base, even when no checkout shows them), then
 * the other branch names the snapshot shows, sorted. The branch being compared is never offered.
 * Free of `vscode` imports so the order is unit-tested. */
export function baseChoices(known: readonly string[], integration: readonly string[], current: string): string[] {
  const first = [...new Set(integration)].filter((name) => name.length > 0 && name !== current);
  const rest = [...new Set(known)]
    .filter((name) => name.length > 0 && name !== current && !first.includes(name))
    .sort((a, b) => a.localeCompare(b));
  return [...first, ...rest];
}

/** The checkout that has `branch` checked out: the main checkout first, then a linked one. `null` when
 * no checkout of the repository has it (a branch that is not checked out is not in the snapshot). */
export function checkoutOfBranch(
  checkouts: readonly { id: string; kind: string; branch: { state: string; value?: string } }[],
  branch: string,
): string | null {
  const holds = (c: { branch: { state: string; value?: string } }) => c.branch.state === 'exact' && c.branch.value === branch;
  const main = checkouts.find((c) => c.kind === 'main' && holds(c));
  // A clone's branches are its own: the same name there is another branch.
  const any = main ?? checkouts.find((c) => c.kind !== 'clone' && holds(c));
  return any ? any.id : null;
}
