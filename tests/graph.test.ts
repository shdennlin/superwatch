import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crop, layout, type GraphCommit, type GraphLayout } from '../src/graph/layout';
import { graphWindow } from '../src/graph/window';

/** Invariants every layout must satisfy, independent of exact coordinates. */
function checkInvariants(commits: readonly GraphCommit[], graph: GraphLayout): void {
  assert.equal(graph.nodes.length, commits.length);
  graph.nodes.forEach((node, row) => {
    assert.equal(node.row, row);
    assert.equal(node.oid, commits[row].oid);
    assert.ok(node.lane >= 0 && node.lane < graph.width, `lane within width at ${node.oid}`);
  });
  // Every distinct parent of every commit has exactly one edge.
  const expected = commits.flatMap((c) => [...new Set(c.parents)].map((p) => `${c.oid}>${p}`)).sort();
  assert.deepEqual(graph.edges.map((e) => `${e.child}>${e.parent}`).sort(), expected);
  const rows = new Map(graph.nodes.map((n) => [n.oid, n]));
  for (const edge of graph.edges) {
    const child = rows.get(edge.child)!;
    assert.equal(edge.fromRow, child.row);
    assert.equal(edge.fromLane, child.lane);
    const parent = rows.get(edge.parent);
    if (parent) {
      assert.equal(edge.boundary, false);
      assert.deepEqual([edge.toRow, edge.toLane], [parent.row, parent.lane]);
      assert.ok(edge.toRow > edge.fromRow, 'child above parent');
    } else {
      assert.equal(edge.boundary, true);
      assert.equal(edge.toRow, commits.length, 'unresolved parents end below the prefix');
    }
  }
  // Two commits never share a lane in the same row (trivially) and two simultaneously
  // live lines never share a lane: no two edges crossing a row boundary overlap.
  for (let boundary = 0; boundary < commits.length; boundary++) {
    const live = new Map<number, string>();
    for (const edge of graph.edges) {
      if (edge.fromRow <= boundary && edge.toRow > boundary) {
        // Below the child row, the line runs in the parent's lane.
        const lane = edge.toLane;
        const owner = live.get(lane);
        assert.ok(owner === undefined || owner === edge.parent,
          `lane ${lane} shared by ${owner} and ${edge.parent} below row ${boundary}`);
        live.set(lane, edge.parent);
      }
    }
  }
  assert.deepEqual(layout(commits), graph, 'deterministic');
}

const linear = [
  { oid: 'c', parents: ['b'] }, { oid: 'b', parents: ['a'] }, { oid: 'a', parents: [] },
];

test('merge keeps all parents and produces distinct simultaneous lanes', () => {
  const commits = [
    { oid: 'm', parents: ['a', 'b'] },
    { oid: 'a', parents: ['r'] },
    { oid: 'b', parents: ['r'] },
    { oid: 'r', parents: [] },
  ];
  const graph = layout(commits);
  assert.equal(graph.edges.filter((e) => e.child === 'm').length, 2);
  assert.notEqual(graph.nodes[1].lane, graph.nodes[2].lane);
  assert.deepEqual(layout(commits), graph);
  assert.equal(graph.edges.filter((e) => e.parent === 'r').length, 2);
  checkInvariants(commits, graph);
});

test('linear history stays in one lane', () => {
  const graph = layout(linear);
  assert.equal(graph.width, 1);
  assert.ok(graph.nodes.every((n) => n.lane === 0));
  checkInvariants(linear, graph);
});

test('octopus merges keep every parent in its own lane', () => {
  const commits = [
    { oid: 'o', parents: ['a', 'b', 'c'] },
    { oid: 'a', parents: ['r'] }, { oid: 'b', parents: ['r'] }, { oid: 'c', parents: ['r'] },
    { oid: 'r', parents: [] },
  ];
  const graph = layout(commits);
  assert.equal(new Set(graph.nodes.slice(1, 4).map((n) => n.lane)).size, 3);
  assert.equal(graph.width, 3);
  checkInvariants(commits, graph);
});

test('side branches, unrelated components and shared ancestors', () => {
  const cases: GraphCommit[][] = [
    // side branch merged back
    [{ oid: 'm', parents: ['x', 's'] }, { oid: 's', parents: ['b'] }, { oid: 'x', parents: ['b'] },
      { oid: 'b', parents: [] }],
    // two unrelated components interleaved
    [{ oid: 'a2', parents: ['a1'] }, { oid: 'z2', parents: ['z1'] }, { oid: 'a1', parents: [] },
      { oid: 'z1', parents: [] }],
    // two tips sharing an ancestor
    [{ oid: 't1', parents: ['base'] }, { oid: 't2', parents: ['base'] }, { oid: 'base', parents: [] }],
    // duplicate parent listed twice collapses to one edge
    [{ oid: 'd', parents: ['p', 'p'] }, { oid: 'p', parents: [] }],
  ];
  for (const commits of cases) checkInvariants(commits, layout(commits));
  const unrelated = layout(cases[1]);
  assert.notEqual(unrelated.nodes[0].lane, unrelated.nodes[1].lane);
});

test('empty and single-row graphs', () => {
  assert.deepEqual(layout([]), { nodes: [], edges: [], width: 1 });
  const single = layout([{ oid: 'only', parents: [] }]);
  assert.deepEqual(single.nodes, [{ oid: 'only', row: 0, lane: 0 }]);
});

test('duplicate IDs and parent-before-child order are rejected', () => {
  assert.throws(() => layout([{ oid: 'a', parents: [] }, { oid: 'a', parents: [] }]), /Duplicate/);
  assert.throws(() => layout([{ oid: 'p', parents: [] }, { oid: 'c', parents: ['p'] }]), /child-before-parent/);
});

test('missing parents become distinct boundary edges, never one synthetic commit', () => {
  const commits = [
    { oid: 'm', parents: ['gone1', 'gone2'] },
    { oid: 'x', parents: ['gone1'] },
  ];
  const graph = layout(commits);
  const boundaries = graph.edges.filter((e) => e.boundary);
  assert.equal(boundaries.length, 3);
  assert.deepEqual([...new Set(boundaries.map((e) => e.parent))].sort(), ['gone1', 'gone2']);
  // Distinct unresolved parents keep distinct lanes.
  const lanes = new Map(boundaries.map((e) => [e.parent, e.toLane]));
  assert.notEqual(lanes.get('gone1'), lanes.get('gone2'));
  checkInvariants(commits, graph);
});

test('cropping is a view over full-prefix geometry, keeping spanning edges', () => {
  // A long side branch: its edge from row 0 to row 9 spans the window [3, 6).
  const commits: GraphCommit[] = [{ oid: 'm', parents: ['l1', 'side'] }];
  for (let i = 1; i <= 8; i++) commits.push({ oid: `l${i}`, parents: [`l${i + 1}`] });
  commits.push({ oid: 'side', parents: ['l9'] }, { oid: 'l9', parents: [] });
  const full = layout(commits);
  const view = crop(full, 3, 6);
  assert.deepEqual(view.nodes.map((n) => n.oid), ['l3', 'l4', 'l5']);
  assert.ok(view.nodes.every((n) => full.nodes[n.row].lane === n.lane), 'lanes come from the full layout');
  assert.ok(view.edges.some((e) => e.child === 'm' && e.parent === 'side'), 'spanning edge kept');
  assert.ok(!view.edges.some((e) => e.child === 'l8'), 'edges entirely below are dropped');
  assert.equal(view.width, full.width);
  assert.deepEqual([view.start, view.end], [3, 6]);
  // Top and bottom crops.
  assert.deepEqual(crop(full, 0, 2).nodes.map((n) => n.oid), ['m', 'l1']);
  assert.deepEqual(crop(full, 9, 99).nodes.map((n) => n.oid), ['side', 'l9']);
});

test('pointer windows use the exact full ID and report a pointer outside the scan', () => {
  const ids = Array.from({ length: 30 }, (_, i) => `${i}`.padStart(40, '0'));
  assert.deepEqual(graphWindow(ids, { mode: 'pointer', pointer: ids[10], radius: 5 }),
    { start: 5, end: 16, pointerRow: 10, pointerOutsideScan: false });
  assert.deepEqual(graphWindow(ids, { mode: 'pointer', pointer: ids[0], radius: 5 }),
    { start: 0, end: 6, pointerRow: 0, pointerOutsideScan: false });
  assert.deepEqual(graphWindow(ids, { mode: 'pointer', pointer: ids[29], radius: 5 }),
    { start: 24, end: 30, pointerRow: 29, pointerOutsideScan: false });
  // A short prefix of the ID is not a match.
  assert.deepEqual(graphWindow(ids, { mode: 'pointer', pointer: ids[10].slice(0, 12), radius: 5 }),
    { start: 0, end: 0, pointerRow: null, pointerOutsideScan: true });
  assert.deepEqual(graphWindow(ids, { mode: 'pointer', pointer: ids[3], radius: 0 }),
    { start: 3, end: 4, pointerRow: 3, pointerOutsideScan: false });
});

test('recent windows take the first count rows and root pointer mode is invalid', () => {
  const ids = ['a', 'b', 'c'];
  assert.deepEqual(graphWindow(ids, { mode: 'recent', count: 2 }),
    { start: 0, end: 2, pointerRow: null, pointerOutsideScan: false });
  assert.deepEqual(graphWindow(ids, { mode: 'recent', count: 20 }),
    { start: 0, end: 3, pointerRow: null, pointerOutsideScan: false });
  assert.throws(() => graphWindow(ids, { mode: 'pointer', pointer: null, radius: 5 }), /root/);
});

test('wide graphs keep every lane (horizontal scrolling, not dropping)', () => {
  // Forty simultaneously live lines: an octopus with forty parents.
  const parents = Array.from({ length: 40 }, (_, i) => `p${i}`);
  const commits = [
    { oid: 'octopus', parents },
    ...parents.map((oid) => ({ oid, parents: ['base'] })),
    { oid: 'base', parents: [] },
  ];
  const graph = layout(commits);
  assert.equal(graph.width, 40);
  assert.equal(new Set(graph.nodes.slice(1, 41).map((n) => n.lane)).size, 40);
  checkInvariants(commits, graph);
  // Tips that merge into one shared base run side by side until it: each keeps its own lane.
  // (Reusing one lane for them drew all but one line over another.)
  const tips = Array.from({ length: 40 }, (_, i) => ({ oid: `t${i}`, parents: ['base'] }));
  const merged = layout([...tips, { oid: 'base', parents: [] }]);
  assert.equal(merged.width, 40);
  checkInvariants([...tips, { oid: 'base', parents: [] }], merged);
});
