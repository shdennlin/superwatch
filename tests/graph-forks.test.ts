import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layout, type GraphCommit, type GraphLayout } from '../src/graph/layout';

/** The lane an edge runs down, as the view draws it (see edgePath): a first parent runs in
 * its child's lane until it bends at the parent; any other parent bends out of the child's
 * lane one row down and runs in its own lane. Two edges of different commits may not run
 * down the same lane through the same rows: they would draw over each other, and read as one
 * line. Sharing an endpoint is fine. */
function occupancy(commits: readonly GraphCommit[], graph: GraphLayout) {
  return graph.edges.map((edge) => {
    const first = commits.find((c) => c.oid === edge.child)!.parents[0] === edge.parent;
    return first
      ? { edge, lane: edge.fromLane, from: edge.fromRow, to: edge.toRow }
      : { edge, lane: edge.runLane, from: edge.fromRow + 1, to: edge.toRow };
  });
}

function sharedLanes(commits: readonly GraphCommit[], graph: GraphLayout): string[] {
  const problems: string[] = [];
  const lines = occupancy(commits, graph);
  for (let i = 0; i < lines.length; i += 1) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const a = lines[i];
      const b = lines[j];
      if (a.edge.child === b.edge.child || a.lane !== b.lane) continue;
      if (Math.max(a.from, b.from) < Math.min(a.to, b.to)) {
        problems.push(`${a.edge.child}->${a.edge.parent} and ${b.edge.child}->${b.edge.parent} share lane ${a.lane}`);
      }
    }
  }
  return problems;
}

/** billing's picture: develop's tip merges the base and a fix; two branches fork from the
 * base, one of them long (its commits sit between the fork and the tip). */
function fork(longBranch: number): GraphCommit[] {
  const chain = (prefix: string, length: number, base: string): GraphCommit[] =>
    Array.from({ length }, (_, i) => ({ oid: `${prefix}${i}`, parents: [i === length - 1 ? base : `${prefix}${i + 1}`] }));
  return [
    { oid: 'E', parents: ['B', 'F1'] },
    ...chain('L', 2, 'B'),
    ...chain('A', longBranch, 'B'),
    { oid: 'F1', parents: ['B'] },
    { oid: 'B', parents: [] },
  ];
}

test('two branches forking from one base never draw their edges over each other', () => {
  assert.deepEqual(sharedLanes(fork(3), layout(fork(3))), []);
});

test('a long branch between the fork and the tip does not take the lane a fork still runs down', () => {
  assert.deepEqual(sharedLanes(fork(20), layout(fork(20))), []);
});

test('a fix that forks from the base while another branch is still running gets its own lane', () => {
  const graph = layout(fork(3));
  const fix = graph.nodes.find((n) => n.oid === 'F1')!;
  for (const other of graph.nodes.filter((n) => n.oid.startsWith('A') || n.oid.startsWith('L'))) {
    assert.notEqual(other.lane, fix.lane, `${other.oid} takes the fix's lane`);
  }
});

test('a linear history and a plain merge keep their lanes exactly as before', () => {
  const linear: GraphCommit[] = [{ oid: 'c', parents: ['b'] }, { oid: 'b', parents: ['a'] }, { oid: 'a', parents: [] }];
  assert.deepEqual(layout(linear).nodes.map((n) => n.lane), [0, 0, 0]);
  assert.deepEqual(sharedLanes(linear, layout(linear)), []);
});

test('random topologies with merges and shared parents never share a lane', () => {
  // A fixed seed, so a failure is reproducible: commits in child-before-parent order, one or
  // two parents each, all of them further down.
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let graph = 0; graph < 500; graph += 1) {
    const length = 3 + Math.floor(random() * 30);
    const oids = Array.from({ length }, (_, i) => `c${i}`);
    const commits: GraphCommit[] = oids.map((oid, i) => {
      const parents = new Set<string>();
      for (let k = random() < 0.3 ? 2 : 1; k > 0 && i + 1 < length; k -= 1) {
        parents.add(oids[i + 1 + Math.floor(random() * (length - i - 1))]);
      }
      return { oid, parents: [...parents] };
    });
    assert.deepEqual(sharedLanes(commits, layout(commits)), [], `graph ${graph}`);
  }
});
