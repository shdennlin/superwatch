/** Original full-parent lane geometry (pure; shared by host and browser).
 *
 * Input is child-before-parent ordered. Each commit takes the lane reserved for it by its
 * first child (or the lowest free lane). Its first parent inherits that lane when no other
 * line holds it; other parents get the lowest free lane. A parent that another child already
 * reserved gets a second line from this commit, which keeps its lane down to that parent's
 * row, so no other commit can take the lane while the line runs. Every distinct parent
 * produces exactly one edge; a parent outside the prefix produces a boundary edge in its own
 * reserved lane, so different unresolved parents are never merged. */
export type GraphCommit = { oid: string; parents: string[] };
export type GraphNode = { oid: string; row: number; lane: number };
export type GraphEdge = {
  child: string; parent: string; fromRow: number; fromLane: number;
  toRow: number; toLane: number; boundary: boolean;
  /** The lane the edge runs down between its rows: the child's lane for a first parent, the
   * lane reserved for it otherwise. The parent's own lane is `toLane`. */
  runLane: number;
};
export type GraphLayout = { nodes: GraphNode[]; edges: GraphEdge[]; width: number };
/** A row interval of a full layout; geometry is never recomputed for the slice. */
export type GraphView = GraphLayout & { start: number; end: number };

export function layout(commits: readonly GraphCommit[]): GraphLayout {
  // The first line into each parent: parent -> the lane it is reserved in.
  const pending = new Map<string, number>();
  // Further lines into parents another child already reserved, down to their rows.
  const carried: { parent: string; lane: number }[] = [];
  // The lane each edge runs in, by child and parent (its lane below the child's row).
  const edgeLane = new Map<string, number>();
  const nodes: GraphNode[] = [];
  const known = new Map<string, GraphNode>();
  let width = 1;
  const reserved = () => new Set([...pending.values(), ...carried.map((line) => line.lane)]);
  const free = () => {
    const occupied = reserved();
    let lane = 0;
    while (occupied.has(lane)) lane += 1;
    return lane;
  };
  for (const [row, commit] of commits.entries()) {
    if (known.has(commit.oid)) throw new Error(`Duplicate graph commit: ${commit.oid}`);
    const lane = pending.get(commit.oid) ?? free();
    pending.delete(commit.oid);
    // The lines into this commit end here.
    for (let i = carried.length - 1; i >= 0; i -= 1) if (carried[i].parent === commit.oid) carried.splice(i, 1);
    const node = { oid: commit.oid, row, lane };
    nodes.push(node);
    known.set(commit.oid, node);
    for (const [index, parent] of [...new Set(commit.parents)].entries()) {
      if (known.has(parent)) throw new Error('Graph is not child-before-parent ordered');
      // Keep this commit's own lane for its first parent when nothing else holds it.
      const kept = index === 0 && !reserved().has(lane) ? lane : free();
      if (pending.has(parent)) carried.push({ parent, lane: kept });
      else pending.set(parent, kept);
      edgeLane.set(`${commit.oid}\u0000${parent}`, kept);
    }
    width = Math.max(width, lane + 1);
    for (const value of reserved()) width = Math.max(width, value + 1);
  }
  const edges: GraphEdge[] = [];
  for (const [row, commit] of commits.entries()) {
    const from = nodes[row];
    for (const parent of [...new Set(commit.parents)]) {
      const to = known.get(parent);
      const runLane = edgeLane.get(`${commit.oid}\u0000${parent}`) ?? from.lane;
      edges.push({ child: commit.oid, parent, fromRow: row, fromLane: from.lane,
        toRow: to?.row ?? commits.length, toLane: to?.lane ?? runLane, boundary: !to, runLane });
    }
  }
  return { nodes, edges, width };
}

/** Rows `[start, end)` of `graph`, keeping every edge that touches or spans them
 * (including edges whose both endpoints are outside). Lanes and width come from the
 * full prefix, so cropping never reshapes the graph. */
export function crop(graph: GraphLayout, start: number, end: number): GraphView {
  const from = Math.max(0, start);
  const to = Math.min(graph.nodes.length, Math.max(from, end));
  return {
    nodes: graph.nodes.slice(from, to),
    edges: graph.edges.filter((e) => e.fromRow < to && e.toRow >= from),
    width: graph.width,
    start: from,
    end: to,
  };
}
