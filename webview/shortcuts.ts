// Keyboard shortcuts for the dashboard, as pure functions so the mapping is unit-tested.
// The page decides what each name does (main.ts); a key only does anything when the focus
// is not in a text field, and never with Ctrl, Cmd or Alt (the browser and VS Code keep those).
// Shift is not checked: the key itself already says it (`G`, `Y`, `?`), so `P` is not `p`.

/** The minimal keyboard event these functions read (a DOM KeyboardEvent satisfies it). */
export type KeyLike = { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean };

export type ShortcutName =
  | 'help' | 'checkout' | 'pointer' | 'refresh' | 'branches' | 'find' | 'newPage'
  | 'previousPage' | 'nextPage' | 'sourceControl' | 'workingChanges' | 'editGroups'
  | 'rowNext' | 'rowPrev' | 'rowFirst' | 'rowLast'
  | 'copyHash' | 'copySubject' | 'selectForCompare' | 'compareWithSelected' | 'diffWithWorkingTree' | 'pin'
  | 'closeTab' | 'closeAllTabs'
  | `page:${number}`;

/** The shortcut for each key. Keys are `KeyboardEvent.key` values, so `G` is Shift+g. */
const KEYS = new Map<string, ShortcutName>([
  ['?', 'help'],
  ['h', 'checkout'], ['p', 'pointer'], ['r', 'refresh'], ['b', 'branches'],
  ['f', 'find'], ['/', 'find'],
  ['t', 'newPage'], ['[', 'previousPage'], [']', 'nextPage'],
  ['o', 'sourceControl'], ['w', 'workingChanges'], ['e', 'editGroups'],
  ['j', 'rowNext'], ['k', 'rowPrev'], ['g', 'rowFirst'], ['G', 'rowLast'],
  ['y', 'copyHash'], ['Y', 'copySubject'], ['s', 'selectForCompare'], ['c', 'compareWithSelected'],
  ['d', 'diffWithWorkingTree'], ['x', 'pin'],
  ['q', 'closeTab'], ['Q', 'closeAllTabs'],
]);
for (let n = 1; n <= 9; n += 1) KEYS.set(String(n), `page:${n}`);

/** The shortcut a key press asks for, or `null`. */
export function shortcutFor(event: KeyLike): ShortcutName | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  return KEYS.get(event.key) ?? null;
}

/** Ctrl+N and Ctrl+P read as ArrowDown and ArrowUp; every other key is unchanged. */
export function navigationKey(event: KeyLike): string {
  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    if (event.key === 'n') return 'ArrowDown';
    if (event.key === 'p') return 'ArrowUp';
  }
  return event.key;
}

/** The help overlay's lines: the keys, then what they do. Keep in step with KEYS above. */
/** The icon the same action has on screen, where it has one. */
export type ShortcutIcon = 'refresh' | 'checkout' | 'pointer' | 'find' | 'branch' | 'changes' | 'pin' | 'compare' | 'new' | 'close';

export const SHORTCUT_GROUPS: readonly { title: string; rows: readonly (readonly [keys: string, action: string, icon?: ShortcutIcon])[] }[] = [
  { title: 'Anywhere', rows: [
    ['?', 'Show or hide this list'],
    ['Esc', 'Close the help, a picker, or the find box'],
    ['r', 'Refresh now', 'refresh'],
    ['o', 'Open Source Control', 'branch'],
    ['w', 'Open all uncommitted changes', 'changes'],
    ['e', 'Edit repository groups (Overview)'],
  ] },
  { title: 'Pages', rows: [
    ['1 – 9', 'Go to that page tab'],
    ['[  ]', 'Previous / next page'],
    ['t', 'New page', 'new'],
    ['q', 'Close the current repository tab (Overview, All Wall and custom pages stay)', 'close'],
    ['Q', 'Close all repository tabs', 'close'],
    ['← →', 'Previous / next card (All Wall)'],
  ] },
  { title: 'Repository page', rows: [
    ['j  k', 'Next / previous commit; Ctrl+N / Ctrl+P too'],
    ['g  G', 'First / last commit'],
    ['h', 'Scroll to the checkout commit', 'checkout'],
    ['p', 'Scroll to the recorded pointer', 'pointer'],
    ['f  /', 'Find commits', 'find'],
    ['b', 'Branches picker: Ctrl+N / Ctrl+P move, Enter picks', 'branch'],
  ] },
  { title: 'Selected commit', rows: [
    ['y  Y', 'Copy its hash / subject'],
    ['s  c  d', 'Select for compare / compare with selected / diff with working tree', 'compare'],
    ['x', 'Pin or unpin it', 'pin'],
  ] },
];

export const SHORTCUT_HELP: readonly (readonly [keys: string, action: string])[] = SHORTCUT_GROUPS.flatMap((group) => group.rows.map(([keys, action]) => [keys, action] as const));
