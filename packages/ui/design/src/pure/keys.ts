// What a key does in the composite widgets (WAI-ARIA Authoring Practices 1.2):
// tabs and toolbars (one row of items), trees, and graphs (items placed in a
// plane). Pure: the widgets in `components/` ask these and move the focus.

export type Orientation = 'horizontal' | 'vertical';

/**
 * The index a key moves to in a row (or column) of `count` items, wrapping at
 * the ends as the tabs and toolbar patterns do; `undefined` when the key is
 * not one of the widget's.
 */
export function rovingIndex(count: number, current: number, key: string, orientation: Orientation): number | undefined {
  if (count === 0) return undefined;
  const next = orientation === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
  const previous = orientation === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
  if (key === next) return (current + 1) % count;
  if (key === previous) return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return undefined;
}

// --- trees -------------------------------------------------------------------------------------------------

/** One visible row of a tree, in the order shown. */
export interface TreeRow {
  readonly id: string;
  readonly label: string;
  /** The row's parent, or undefined at the top level. */
  readonly parent: string | undefined;
  readonly expandable: boolean;
  readonly expanded: boolean;
}

export type TreeAction =
  | { readonly kind: 'Focus'; readonly id: string }
  | { readonly kind: 'Expand'; readonly id: string }
  | { readonly kind: 'Collapse'; readonly id: string }
  | { readonly kind: 'Activate'; readonly id: string }
  | { readonly kind: 'None' };

const NOTHING: TreeAction = { kind: 'None' };

function focus(row: TreeRow | undefined): TreeAction {
  return row === undefined ? NOTHING : { kind: 'Focus', id: row.id };
}

/**
 * The tree view pattern's keys: Up and Down move through the visible rows;
 * Right opens a closed row or moves into an open one; Left closes an open row
 * or moves to its parent; Home and End go to the first and last rows; Enter
 * and Space activate; a printable character moves to the next row whose label
 * starts with it.
 */
export function treeKey(rows: readonly TreeRow[], current: string, key: string): TreeAction {
  const index = rows.findIndex((row) => row.id === current);
  const row = rows[index];
  if (row === undefined) return focus(rows[0]);
  switch (key) {
    case 'ArrowDown':
      return focus(rows[index + 1]);
    case 'ArrowUp':
      return focus(rows[index - 1]);
    case 'Home':
      return focus(rows[0]);
    case 'End':
      return focus(rows.at(-1));
    case 'ArrowRight': {
      if (!row.expandable) return NOTHING;
      if (!row.expanded) return { kind: 'Expand', id: row.id };
      const child = rows[index + 1];
      return child !== undefined && child.parent === row.id ? focus(child) : NOTHING;
    }
    case 'ArrowLeft': {
      if (row.expandable && row.expanded) return { kind: 'Collapse', id: row.id };
      return row.parent === undefined ? NOTHING : focus(rows.find((candidate) => candidate.id === row.parent));
    }
    case 'Enter':
    case ' ':
      return { kind: 'Activate', id: row.id };
  }
  if ([...key].length === 1 && key.trim() !== '') {
    const wanted = key.toLowerCase();
    const after = [...rows.slice(index + 1), ...rows.slice(0, index)];
    return focus(after.find((candidate) => candidate.label.toLowerCase().startsWith(wanted)));
  }
  return NOTHING;
}

// --- graphs ------------------------------------------------------------------------------------------------

/** An item of a graph, by the centre of its box. */
export interface Placed {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

/**
 * The item an arrow key moves to: the nearest in that direction, where a step
 * across the direction counts twice a step along it, so that Down goes to the
 * row below before it goes sideways. Home and End go to the first and last
 * items in reading order (top to bottom, then left to right).
 */
export function spatialKey(items: readonly Placed[], current: string, key: string): string | undefined {
  const here = items.find((item) => item.id === current);
  const reading = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  if (key === 'Home') return reading[0]?.id;
  if (key === 'End') return reading.at(-1)?.id;
  if (here === undefined) return reading[0]?.id;
  const along = (item: Placed): number | undefined => {
    const dx = item.x - here.x;
    const dy = item.y - here.y;
    switch (key) {
      case 'ArrowRight':
        return dx > 0 ? dx + 2 * Math.abs(dy) : undefined;
      case 'ArrowLeft':
        return dx < 0 ? -dx + 2 * Math.abs(dy) : undefined;
      case 'ArrowDown':
        return dy > 0 ? dy + 2 * Math.abs(dx) : undefined;
      case 'ArrowUp':
        return dy < 0 ? -dy + 2 * Math.abs(dx) : undefined;
      default:
        return undefined;
    }
  };
  let best: { readonly id: string; readonly cost: number } | undefined;
  for (const item of items) {
    if (item.id === current) continue;
    const cost = along(item);
    if (cost !== undefined && (best === undefined || cost < best.cost)) best = { id: item.id, cost };
  }
  return best?.id;
}
