import { expect, test } from 'bun:test';
import { isColumnOrder, moveColumn, pairOpenPr, stepColumn } from '../src/pages/columns';

const ORDER = ['branch', 'status', 'upstream', 'base', 'pointer', 'openPr', 'pr', 'updated'];

test('a column moves to just before or just after its target', () => {
  expect(moveColumn(ORDER, 'updated', 'branch', false))
    .toEqual(['updated', 'branch', 'status', 'upstream', 'base', 'pointer', 'openPr', 'pr']);
  expect(moveColumn(ORDER, 'branch', 'updated', true))
    .toEqual(['status', 'upstream', 'base', 'pointer', 'openPr', 'pr', 'updated', 'branch']);
  expect(moveColumn(ORDER, 'base', 'status', false))
    .toEqual(['branch', 'base', 'status', 'upstream', 'pointer', 'openPr', 'pr', 'updated']);
  // Dropping a column onto itself, or naming an unknown column, changes nothing.
  expect(moveColumn(ORDER, 'base', 'base', true)).toEqual(ORDER);
  expect(moveColumn(ORDER, 'nope', 'base', true)).toEqual(ORDER);
});

test('a keyboard step swaps with the nearest visible neighbour and stops at the ends', () => {
  const all = new Set(ORDER);
  expect(stepColumn(ORDER, 'status', -1, all).slice(0, 2)).toEqual(['status', 'branch']);
  expect(stepColumn(ORDER, 'status', 1, all).slice(0, 3)).toEqual(['branch', 'upstream', 'status']);
  expect(stepColumn(ORDER, 'branch', -1, all)).toEqual(ORDER);
  expect(stepColumn(ORDER, 'updated', 1, all)).toEqual(ORDER);
  // Hidden columns are skipped: with `upstream` hidden, status steps past it.
  const hiddenUpstream = new Set(ORDER.filter((c) => c !== 'upstream'));
  expect(stepColumn(ORDER, 'status', 1, hiddenUpstream).slice(0, 4)).toEqual(['branch', 'upstream', 'base', 'status']);
  expect(stepColumn(ORDER, 'base', -1, hiddenUpstream).slice(0, 3)).toEqual(['branch', 'base', 'status']);
});

test('a stored order lists every Overview column exactly once', () => {
  expect(isColumnOrder(ORDER, ORDER)).toBe(true);
  expect(isColumnOrder([...ORDER].reverse(), ORDER)).toBe(true);
  expect(isColumnOrder(ORDER.slice(1), ORDER)).toBe(false);
  expect(isColumnOrder([...ORDER.slice(0, 7), 'branch'], ORDER)).toBe(false);
  expect(isColumnOrder([...ORDER.slice(0, 7), 'repository'], ORDER)).toBe(false);
  expect(isColumnOrder('branch', ORDER)).toBe(false);
});

test('Open PR stays right before Last PR whatever moves', () => {
  const all = new Set(ORDER);
  // Moving Last PR takes Open PR with it.
  expect(moveColumn(ORDER, 'pr', 'branch', false))
    .toEqual(['openPr', 'pr', 'branch', 'status', 'upstream', 'base', 'pointer', 'updated']);
  // Dragging Open PR alone changes nothing: it lands back before Last PR.
  expect(moveColumn(ORDER, 'openPr', 'base', false)).toEqual(ORDER);
  // Stepping either one moves the pair past its neighbour.
  expect(stepColumn(ORDER, 'pr', -1, all)).toEqual(['branch', 'status', 'upstream', 'base', 'openPr', 'pr', 'pointer', 'updated']);
  expect(stepColumn(ORDER, 'openPr', -1, all)).toEqual(stepColumn(ORDER, 'pr', -1, all));
  // A column stepping right skips over the pair's Open PR and swaps with Last PR's unit.
  expect(stepColumn(ORDER, 'pointer', 1, all)).toEqual(['branch', 'status', 'upstream', 'base', 'openPr', 'pr', 'pointer', 'updated']);
  // Any order built from a paired one stays paired, and an unpaired input is paired on the way out.
  expect(pairOpenPr(['pr', 'branch', 'status', 'upstream', 'base', 'pointer', 'openPr', 'updated']))
    .toEqual(['openPr', 'pr', 'branch', 'status', 'upstream', 'base', 'pointer', 'updated']);
});
