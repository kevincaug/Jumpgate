// Split-pane layouts: a tree of splits whose leaves are panes (by session
// id), like iTerm2 or VS Code. Splitting a pane divides it in two; dragging
// a divider changes the sizes of the two panes (or groups) on either side.

export type Direction = "row" | "column";

export type Layout =
  | { type: "pane"; id: string }
  /** `sizes` are fractions of the split, one per child, adding up to 1. */
  | { type: "split"; dir: Direction; children: Layout[]; sizes: number[] };

/** A rectangle in fractions (0–1) of the whole tab. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PaneBox extends Rect {
  id: string;
}

/** The boundary between children `index` and `index + 1` of the split at `path`. */
export interface Divider {
  path: number[];
  index: number;
  dir: Direction;
  /** Where the line is: for "row" splits a vertical line at x, else a horizontal one at y. */
  at: number;
  /** The line's extent along the other axis. */
  from: number;
  length: number;
  /** The whole split's rectangle, to turn pointer positions into sizes. */
  split: Rect;
}

export type Side = "left" | "right" | "up" | "down";

export const pane = (id: string): Layout => ({ type: "pane", id });

export function paneIds(l: Layout): string[] {
  return l.type === "pane" ? [l.id] : l.children.flatMap(paneIds);
}

function normalize(sizes: number[]): number[] {
  const total = sizes.reduce((a, b) => a + b, 0);
  return total > 0 ? sizes.map((s) => s / total) : sizes.map(() => 1 / sizes.length);
}

/** Splits pane `target` in `dir`, putting `id` after it (right or below). */
export function splitPane(l: Layout, target: string, id: string, dir: Direction): Layout {
  if (l.type === "pane") {
    return l.id === target ? { type: "split", dir, children: [l, pane(id)], sizes: [0.5, 0.5] } : l;
  }
  const i = l.children.findIndex((c) => c.type === "pane" && c.id === target);
  if (i >= 0 && l.dir === dir) {
    // Same direction as this split: a new sibling sharing the target's space.
    const half = l.sizes[i] / 2;
    return {
      ...l,
      children: [...l.children.slice(0, i + 1), pane(id), ...l.children.slice(i + 1)],
      sizes: [...l.sizes.slice(0, i), half, half, ...l.sizes.slice(i + 1)],
    };
  }
  return { ...l, children: l.children.map((c) => splitPane(c, target, id, dir)) };
}

/** Removes pane `id`; its space goes to its neighbour. `null` when it was the only pane. */
export function removePane(l: Layout, id: string): Layout | null {
  if (l.type === "pane") return l.id === id ? null : l;
  const kept: { node: Layout; size: number }[] = [];
  // Space of removed children before the first kept one goes to that one;
  // otherwise to the kept child before them.
  let carry = 0;
  l.children.forEach((c, i) => {
    const next = removePane(c, id);
    if (next) {
      kept.push({ node: next, size: l.sizes[i] + carry });
      carry = 0;
    } else if (kept.length > 0) {
      kept[kept.length - 1].size += l.sizes[i];
    } else {
      carry += l.sizes[i];
    }
  });
  if (kept.length === 0) return null;
  if (kept.length === 1) return kept[0].node;
  // Flatten a child split that now runs the same way as this one.
  const children: Layout[] = [];
  const sizes: number[] = [];
  for (const { node, size } of kept) {
    if (node.type === "split" && node.dir === l.dir) {
      const inner = normalize(node.sizes);
      node.children.forEach((cc, j) => {
        children.push(cc);
        sizes.push(size * inner[j]);
      });
    } else {
      children.push(node);
      sizes.push(size);
    }
  }
  return { ...l, children, sizes: normalize(sizes) };
}

/** Renames a pane (a reconnected pane gets a new session id). */
export function renamePane(l: Layout, from: string, to: string): Layout {
  if (l.type === "pane") return l.id === from ? pane(to) : l;
  return { ...l, children: l.children.map((c) => renamePane(c, from, to)) };
}

/** Where every pane and divider goes, in fractions of the tab. */
export function computeLayout(l: Layout): { panes: PaneBox[]; dividers: Divider[] } {
  const panes: PaneBox[] = [];
  const dividers: Divider[] = [];
  const walk = (node: Layout, r: Rect, path: number[]) => {
    if (node.type === "pane") {
      panes.push({ id: node.id, ...r });
      return;
    }
    const sizes = normalize(node.sizes);
    let offset = 0;
    node.children.forEach((child, i) => {
      const s = sizes[i];
      const childRect =
        node.dir === "row" ? { x: r.x + offset * r.w, y: r.y, w: s * r.w, h: r.h } : { x: r.x, y: r.y + offset * r.h, w: r.w, h: s * r.h };
      walk(child, childRect, [...path, i]);
      offset += s;
      if (i < node.children.length - 1) {
        dividers.push(
          node.dir === "row"
            ? { path, index: i, dir: node.dir, at: r.x + offset * r.w, from: r.y, length: r.h, split: r }
            : { path, index: i, dir: node.dir, at: r.y + offset * r.h, from: r.x, length: r.w, split: r },
        );
      }
    });
  };
  walk(l, { x: 0, y: 0, w: 1, h: 1 }, []);
  return { panes, dividers };
}

function updateAt(l: Layout, path: number[], fn: (split: Extract<Layout, { type: "split" }>) => Layout): Layout {
  if (l.type !== "split") return l;
  if (path.length === 0) return fn(l);
  const [head, ...rest] = path;
  return { ...l, children: l.children.map((c, i) => (i === head ? updateAt(c, rest, fn) : c)) };
}

/**
 * Moves divider `index` of the split at `path` to `position` (a fraction of
 * that split, 0–1), keeping both neighbours at least `min` (also a fraction).
 */
export function moveDivider(l: Layout, path: number[], index: number, position: number, min: number): Layout {
  return updateAt(l, path, (split) => {
    const sizes = normalize(split.sizes);
    const before = sizes.slice(0, index).reduce((a, b) => a + b, 0);
    const pair = sizes[index] + sizes[index + 1];
    const lo = Math.min(min, pair / 2);
    const first = Math.min(pair - lo, Math.max(lo, position - before));
    const next = [...sizes];
    next[index] = first;
    next[index + 1] = pair - first;
    return { ...split, sizes: next };
  });
}

/** Gives every child of the split at `path` the same size. */
export function equalize(l: Layout, path: number[]): Layout {
  return updateAt(l, path, (split) => ({ ...split, sizes: split.children.map(() => 1 / split.children.length) }));
}

/** Evens out every split in the layout. */
export function equalizeAll(l: Layout): Layout {
  if (l.type === "pane") return l;
  return { ...l, children: l.children.map(equalizeAll), sizes: l.children.map(() => 1 / l.children.length) };
}

/** The pane next to `id` on `side`, if any: the one sharing the longest edge. */
export function neighbour(l: Layout, id: string, side: Side): string | null {
  const { panes } = computeLayout(l);
  const me = panes.find((p) => p.id === id);
  if (!me) return null;
  const eps = 1e-6;
  let best: { id: string; overlap: number } | null = null;
  for (const p of panes) {
    if (p.id === id) continue;
    const touches =
      side === "left"
        ? Math.abs(p.x + p.w - me.x) < eps
        : side === "right"
          ? Math.abs(me.x + me.w - p.x) < eps
          : side === "up"
            ? Math.abs(p.y + p.h - me.y) < eps
            : Math.abs(me.y + me.h - p.y) < eps;
    if (!touches) continue;
    const horizontal = side === "left" || side === "right";
    const overlap = horizontal
      ? Math.min(me.y + me.h, p.y + p.h) - Math.max(me.y, p.y)
      : Math.min(me.x + me.w, p.x + p.w) - Math.max(me.x, p.x);
    if (overlap > eps && (!best || overlap > best.overlap)) best = { id: p.id, overlap };
  }
  return best?.id ?? null;
}
