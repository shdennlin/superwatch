/** Branch colour groups, shared by host and browser. Integration branches are blue,
 * main branches purple, everything else (feature branches, detached HEAD) orange.
 * Names come from the user's `superwatch.integrationBranches` and
 * `superwatch.mainBranches` settings and are matched exactly. */
export type BranchGroups = { integration: string[]; main: string[] };
export type BranchKind = 'integration' | 'main' | 'other';

export const DEFAULT_BRANCH_GROUPS: BranchGroups = { integration: ['develop'], main: ['main'] };
export const MAX_GROUP_NAMES = 50;
const MAX_NAME = 255;

/** A user-supplied list, cleaned: strings only, trimmed, nonempty, bounded, unique. */
export function cleanNames(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const names = value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= MAX_NAME);
  return [...new Set(names)].slice(0, MAX_GROUP_NAMES);
}

/** Groups from raw settings values; an unset or invalid setting uses its default. */
export function branchGroups(integration: unknown, main: unknown): BranchGroups {
  return {
    integration: cleanNames(integration, DEFAULT_BRANCH_GROUPS.integration),
    main: cleanNames(main, DEFAULT_BRANCH_GROUPS.main),
  };
}

/** The colour group of a checkout branch; `null` (detached) is `other`. A name in both
 * lists counts as integration. */
export function branchKind(name: string | null, groups: BranchGroups): BranchKind {
  if (name === null) return 'other';
  if (groups.integration.includes(name)) return 'integration';
  if (groups.main.includes(name)) return 'main';
  return 'other';
}
