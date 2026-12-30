/** Which document a diff side is: VS Code's Git extension's `git:` URI when it can serve
 * the side (so the editor gets the native Git toolbar, and extensions that track `git:`
 * documents work), otherwise Superwatch's own read-only document. Free of `vscode`
 * imports so the rule is unit-tested; `U` is the URI type. */
export type SideChoice<U> = {
  /** `git:` URI of a committed side, or `null` when the Git extension does not serve it;
   * `null` itself when there is no Git extension for this repository at all. */
  git: ((oid: string) => U | null) | null;
  /** The read-only document served from the engine's objects (`null` oid: an empty side). */
  fallback: (oid: string | null) => U;
};

/** What a changed path is in a commit, as the engine reports it. */
export type DiffEntry = 'file' | 'link' | 'submodule';

/** Whether the Git extension can name this entry as a `git:` document. A submodule is a
 * commit pointer with no blob, so VS Code cannot resolve its `git:` path ("Unable to resolve
 * nonexistent file"); its side is Superwatch's read-only document ("Subproject commit …"). */
export function gitServes(entry: DiffEntry): boolean {
  return entry !== 'submodule';
}

export function sideUriFor<U>(oid: string | null, choice: SideChoice<U>): U {
  // An absent side (the missing half of an added or deleted file) is always empty.
  if (oid === null || choice.git === null) return choice.fallback(oid);
  return choice.git(oid) ?? choice.fallback(oid);
}
