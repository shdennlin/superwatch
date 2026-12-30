/** Which rows of a child-before-parent history to show. Connector segments are not
 * rows, so they never count toward `count` or `radius`. */
export type WindowRequest =
  | { mode: 'recent'; count: number }
  | { mode: 'pointer'; pointer: string | null; radius: number };

export type GraphWindowResult = {
  start: number;
  end: number;
  pointerRow: number | null;
  pointerOutsideScan: boolean;
};

export function graphWindow(oids: readonly string[], request: WindowRequest): GraphWindowResult {
  if (request.mode === 'recent') {
    return { start: 0, end: Math.min(oids.length, Math.max(0, request.count)), pointerRow: null, pointerOutsideScan: false };
  }
  if (request.pointer === null) throw new Error('Pointer mode is invalid for the root: it has no recorded pointer');
  // Exact full-ID match only; short IDs are display text, never identity.
  const row = oids.indexOf(request.pointer);
  if (row < 0) return { start: 0, end: 0, pointerRow: null, pointerOutsideScan: true };
  const radius = Math.max(0, request.radius);
  return {
    start: Math.max(0, row - radius),
    end: Math.min(oids.length, row + radius + 1),
    pointerRow: row,
    pointerOutsideScan: false,
  };
}
