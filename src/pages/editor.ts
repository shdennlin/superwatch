/** New Page / Edit Page flow with native inputs behind a small UI port. Sources are
 * picked by registered checkout ID while editing and saved as portable selectors. */
import type { Snapshot } from '../backend/contracts';
import { NAME_MAX, RADIUS_LIMITS, RECENT_LIMITS, WALL_RECENT, selectorFor, type SavedPage, type Sections } from './model';
import { groupOf, resolveGroup, tokenFor, validGroupName, type RepoGroup } from './groups';
import { linkedName, selectorName } from './groups';

export type SourceItem = { id: string; label: string; description: string; picked: boolean };

export interface EditorUI {
  inputName(initial: string, validate: (value: string) => string | undefined): Promise<string | undefined>;
  pickLayout(initial: SavedPage['layout']): Promise<SavedPage['layout'] | undefined>;
  /** Returns the chosen item IDs; `many` allows several. */
  pickSources(items: SourceItem[], many: boolean): Promise<string[] | undefined>;
  pickSections(initial: Sections): Promise<Sections | undefined>;
  error(message: string): void;
}

export function validateName(value: string): string | undefined {
  const name = value.trim();
  if (!name) return 'Enter a page name';
  if ([...name].length > NAME_MAX) return `Use at most ${NAME_MAX} characters`;
  return undefined;
}

function groupItems(snapshot: Snapshot, groups: readonly RepoGroup[], picked: (name: string) => boolean, except?: string): SourceItem[] {
  return groups.filter((g) => g.name !== except).map((g) => {
    const count = resolveGroup(snapshot, groups, g.name).members.length;
    return { id: `@${g.name}`, label: `@${g.name}`,
      description: `group · ${count} checkout${count === 1 ? '' : 's'}${g.source === 'settings' ? ' · from settings' : ''}`, picked: picked(g.name) };
  });
}

/** Every registered checkout (main checkouts and worktrees) of readable occurrences;
 * with `groups`, the groups first (a wall page may show a whole group). */
export function sourceItems(snapshot: Snapshot, existing: SavedPage | undefined, groups: readonly RepoGroup[] = []): SourceItem[] {
  const chosen = new Set((existing?.sources ?? []).map((s) => `${s.repo}\u0000${s.worktree ?? ''}`));
  const chosenGroups = new Set((existing?.sources ?? []).map(groupOf).filter((g): g is string => g !== null));
  return [...groupItems(snapshot, groups, (name) => chosenGroups.has(name)), ...checkoutItems(snapshot, chosen)];
}

/** Members for the group editor: other groups, every checkout, and any saved token that
 * matches nothing now (kept, so editing does not silently drop it). A checkout is
 * picked when the group names it directly, by path or by a basename. */
export function memberItems(snapshot: Snapshot, groups: readonly RepoGroup[], editing: RepoGroup | undefined): SourceItem[] {
  const tokens = editing?.members ?? [];
  const direct = new Map<string, string>(); // checkout ID -> the token naming it
  for (const token of tokens) {
    if (token.startsWith('@')) continue;
    const found = resolveGroup(snapshot, [{ name: 'one', members: [token], source: 'workspace' }], 'one').members[0];
    if (found) direct.set(found.checkout.id, token);
  }
  const items = [
    ...groupItems(snapshot, groups, (name) => tokens.includes(`@${name}`), editing?.name),
    ...checkoutItems(snapshot, new Set(), (id) => direct.has(id)),
  ];
  const named = new Set(direct.values());
  for (const token of tokens) {
    if (token.startsWith('@') || named.has(token)) continue;
    items.push({ id: `token:${token}`, label: token, description: 'not in the current snapshot', picked: true });
  }
  return items;
}

/** The tokens to save for the chosen member item IDs. */
export function membersFor(snapshot: Snapshot, ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (id.startsWith('@')) out.push(id);
    else if (id.startsWith('token:')) out.push(id.slice('token:'.length));
    else {
      for (const repo of snapshot.repositories) {
        const checkout = repo.checkouts.find((c) => c.id === id);
        if (checkout) out.push(tokenFor(repo, checkout));
      }
    }
  }
  return [...new Set(out)];
}

/** A new or renamed group name: valid and not taken by another workspace group. */
export function validateGroupName(value: string, groups: readonly RepoGroup[], current?: string): string | undefined {
  const name = value.trim();
  if (!validGroupName(name)) return 'Use letters, digits, ".", "_" or "-" (up to 64), starting with a letter or digit';
  if (name !== current && groups.some((g) => g.name === name && g.source === 'workspace')) return `A group named ${name} already exists`;
  return undefined;
}

function checkoutItems(snapshot: Snapshot, chosen: ReadonlySet<string>, picked?: (id: string) => boolean): SourceItem[] {
  return snapshot.repositories.flatMap((repo) => repo.checkouts.map((checkout) => {
    const worktree = selectorName(checkout);
    return {
      id: checkout.id,
      label: repo.relativePath === '.' ? 'Root (.)' : repo.relativePath,
      description: linkedName(checkout) || 'main checkout',
      picked: picked ? picked(checkout.id) : chosen.has(`${repo.relativePath}\u0000${worktree ?? ''}`),
    };
  }));
}

export async function pageFlow(ui: EditorUI, snapshot: Snapshot, existing?: SavedPage, groups: readonly RepoGroup[] = []):
  Promise<Omit<SavedPage, 'id'> | undefined> {
  const name = await ui.inputName(existing?.name ?? '', validateName);
  if (name === undefined || validateName(name)) return undefined;
  const layout = await ui.pickLayout(existing?.layout ?? 'wall');
  if (!layout) return undefined;
  // A repository page shows one checkout, so only walls offer groups.
  const picked = await ui.pickSources(sourceItems(snapshot, existing, layout === 'wall' ? groups : []), layout === 'wall');
  if (!picked) return undefined;
  if (picked.length === 0 || (layout === 'repository' && picked.length !== 1)) {
    ui.error(layout === 'wall' ? 'Choose at least one repository or worktree for a wall page.'
      : 'A repository page shows exactly one repository or worktree.');
    return undefined;
  }
  const sources = picked.map((id) => (id.startsWith('@') ? { repo: id, worktree: null } : selectorFor(snapshot, id)));
  if (sources.some((s) => s === null)) {
    ui.error('A chosen source is no longer in the current snapshot.');
    return undefined;
  }
  const sections = await ui.pickSections(existing?.sections ?? { status: true, graph: true, pointer: true });
  if (!sections) return undefined;
  return {
    name: name.trim(), layout, sources: sources as NonNullable<(typeof sources)[number]>[], sections,
    mode: existing?.mode ?? 'recent',
    recentCount: existing?.recentCount ?? (layout === 'wall' ? WALL_RECENT : RECENT_LIMITS.initial),
    pointerRadius: existing?.pointerRadius ?? RADIUS_LIMITS.initial,
    pinned: existing?.pinned ?? false,
  };
}
