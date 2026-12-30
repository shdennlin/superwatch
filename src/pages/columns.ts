/** The Overview's column order, as pure list operations (no DOM, no VS Code), so the drag
 * and keyboard moves are unit-tested. Every list here holds column names, each once. */

/** Open PR always sits right before Last PR, wherever Last PR is: it reads with it, and
 * shows and hides with GitHub. Every order this module returns is paired. */
export function pairOpenPr(order: readonly string[]): string[] {
  const rest = order.filter((c) => c !== 'openPr');
  const at = rest.indexOf('pr');
  if (at === -1 || !order.includes('openPr')) return [...order];
  return [...rest.slice(0, at), 'openPr', ...rest.slice(at)];
}

/** `order` with `column` moved to just before `target`, or just after it when `after`. */
export function moveColumn(order: readonly string[], column: string, target: string, after: boolean): string[] {
  if (column === target || !order.includes(column) || !order.includes(target)) return pairOpenPr(order);
  const rest = order.filter((c) => c !== column);
  const at = rest.indexOf(target) + (after ? 1 : 0);
  return pairOpenPr([...rest.slice(0, at), column, ...rest.slice(at)]);
}

/** `order` with `column` moved one step left (`delta` -1) or right (+1), past hidden
 * columns: it swaps with the nearest visible neighbour in that direction, if there is one.
 * Open PR moves with Last PR, so stepping either one moves the pair. */
export function stepColumn(order: readonly string[], column: string, delta: -1 | 1, visible: ReadonlySet<string>): string[] {
  const unit = column === 'openPr' ? 'pr' : column;
  let j = order.indexOf(unit);
  if (j === -1) return pairOpenPr(order);
  j += delta;
  // The neighbour is a whole unit: an Open PR is never a neighbour on its own (its Last PR is).
  while (j >= 0 && j < order.length && (!visible.has(order[j]) || order[j] === 'openPr')) j += delta;
  if (j < 0 || j >= order.length) return pairOpenPr(order);
  return moveColumn(order, unit, order[j], delta > 0);
}

/** True when `value` lists every one of `columns` exactly once (nothing else). */
export function isColumnOrder(value: unknown, columns: readonly string[]): value is string[] {
  return Array.isArray(value) && value.length === columns.length
    && new Set(value).size === value.length && columns.every((c) => value.includes(c));
}
