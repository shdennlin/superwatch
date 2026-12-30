import { expect, test } from 'bun:test';
import { SHORTCUT_HELP, navigationKey, shortcutFor, type KeyLike } from '../webview/shortcuts';

const key = (k: string, mods: Partial<Omit<KeyLike, 'key'>> = {}): KeyLike =>
  ({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

test('the page keys map to their shortcuts', () => {
  const expected: [string, string][] = [
    ['?', 'help'], ['h', 'checkout'], ['p', 'pointer'], ['r', 'refresh'], ['b', 'branches'],
    ['f', 'find'], ['/', 'find'], ['t', 'newPage'], ['[', 'previousPage'], [']', 'nextPage'],
    ['q', 'closeTab'], ['Q', 'closeAllTabs'],
    ['o', 'sourceControl'], ['w', 'workingChanges'], ['e', 'editGroups'],
    ['j', 'rowNext'], ['k', 'rowPrev'], ['g', 'rowFirst'], ['G', 'rowLast'],
    ['y', 'copyHash'], ['Y', 'copySubject'], ['s', 'selectForCompare'], ['c', 'compareWithSelected'],
    ['d', 'diffWithWorkingTree'], ['x', 'pin'],
    ['1', 'page:1'], ['5', 'page:5'], ['9', 'page:9'],
  ];
  for (const [k, name] of expected) expect(shortcutFor(key(k))).toBe(name);
});

test('shift is part of the key itself: Shift+p is P, which is not a shortcut', () => {
  expect(shortcutFor(key('P', { shiftKey: true }))).toBeNull();
  expect(shortcutFor(key('G', { shiftKey: true }))).toBe('rowLast');
  expect(shortcutFor(key('!', { shiftKey: true }))).toBeNull();
});

test('other keys are not shortcuts', () => {
  expect(shortcutFor(key('z'))).toBeNull();
  expect(shortcutFor(key('Enter'))).toBeNull();
  expect(shortcutFor(key('0'))).toBeNull();
});

test('any Ctrl, Cmd or Alt combination is left to the browser and VS Code', () => {
  expect(shortcutFor(key('p', { ctrlKey: true }))).toBeNull();
  expect(shortcutFor(key('r', { metaKey: true }))).toBeNull();
  expect(shortcutFor(key('h', { altKey: true }))).toBeNull();
  expect(shortcutFor(key('1', { metaKey: true }))).toBeNull();
});

test('Ctrl+N and Ctrl+P read as ArrowDown and ArrowUp; plain n and p do not', () => {
  expect(navigationKey(key('n', { ctrlKey: true }))).toBe('ArrowDown');
  expect(navigationKey(key('p', { ctrlKey: true }))).toBe('ArrowUp');
  expect(navigationKey(key('n'))).toBe('n');
  expect(navigationKey(key('p'))).toBe('p');
  expect(navigationKey(key('n', { ctrlKey: true, metaKey: true }))).toBe('n');
  expect(navigationKey(key('ArrowDown'))).toBe('ArrowDown');
});

test('the help overlay lists every key and its action', () => {
  expect(SHORTCUT_HELP.length).toBeGreaterThan(10);
  for (const [keys, action] of SHORTCUT_HELP) {
    expect(keys.length).toBeGreaterThan(0);
    expect(action.length).toBeGreaterThan(0);
  }
});
