import { expect, test } from 'bun:test';
import { linkedWorktreeByBranch, linkedWorktrees, worktreeBadge, worktreeBadgesByBranch } from '../webview/worktrees';

type Field = { state: 'exact'; value: string } | { state: 'unavailable'; reason: 'detached'; message: string };
type Entry = { label: string; kind: 'main' | 'worktree'; branch: Field; path: string | null };

const exact = (value: string): Field => ({ state: 'exact', value });
const detached: Field = { state: 'unavailable', reason: 'detached', message: 'HEAD is detached' };

const main: Entry = { label: 'main', kind: 'main', branch: exact('develop'), path: '/work/repo' };
const agent: Entry = { label: 'agent-1', kind: 'worktree', branch: exact('feat/x'), path: '/work/agent-1' };
const idle: Entry = { label: 'agent-2', kind: 'worktree', branch: detached, path: '/work/agent-2' };

test('a branch checked out in a linked worktree maps to that worktree only', () => {
  const map = linkedWorktreeByBranch([main, agent, idle]);
  expect([...map.keys()]).toEqual(['feat/x']);
  expect(map.get('feat/x')).toBe(agent);
});

test('the main checkout and detached linked worktrees carry no branch badge', () => {
  expect(linkedWorktreeByBranch([main, idle]).size).toBe(0);
});

test('the badge carries the full name, the branch and the path; names are never cut', () => {
  expect(worktreeBadge(agent)).toEqual({ name: 'agent-1', branch: 'feat/x', path: '/work/agent-1' });
  // Worktree names share the repository's prefix, so a cut name tells nothing.
  expect(worktreeBadge({ ...agent, label: 'billing-l2-cached-list-query' }).name).toBe('billing-l2-cached-list-query');
});

test('the badge map is keyed by branch', () => {
  expect([...worktreeBadgesByBranch([main, agent, idle])]).toEqual([
    ['feat/x', { name: 'agent-1', branch: 'feat/x', path: '/work/agent-1' }],
  ]);
});

test('a worktree without a readable path keeps a null path', () => {
  expect(worktreeBadge({ ...agent, path: null }).path).toBeNull();
});

test('the wall summary lists every linked worktree, detached ones included, never the main checkout', () => {
  expect(linkedWorktrees([main, agent, idle]).map((w) => [w.name, w.branch])).toEqual([
    ['agent-1', 'feat/x'],
    ['agent-2', null],
  ]);
  expect(linkedWorktrees([main])).toEqual([]);
});
