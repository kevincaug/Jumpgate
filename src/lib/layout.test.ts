import { describe, expect, it } from "vitest";
import { computeLayout, equalize, equalizeAll, moveDivider, neighbour, pane, paneIds, removePane, renamePane, splitPane, type Layout } from "./layout";

const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

describe("layout", () => {
  it("splits the target pane, nesting only when the direction changes", () => {
    let l: Layout = pane("a");
    l = splitPane(l, "a", "b", "row"); // a | b
    expect(l).toEqual({ type: "split", dir: "row", children: [pane("a"), pane("b")], sizes: [0.5, 0.5] });
    l = splitPane(l, "a", "c", "row"); // a c | b: c shares a's half
    expect(paneIds(l)).toEqual(["a", "c", "b"]);
    expect(l.type === "split" && l.sizes).toEqual([0.25, 0.25, 0.5]);
    l = splitPane(l, "b", "d", "column"); // b over d, inside the row
    expect(paneIds(l)).toEqual(["a", "c", "b", "d"]);
    const boxes = computeLayout(l).panes;
    const d = boxes.find((p) => p.id === "d")!;
    expect([d.x, d.y, d.w, d.h]).toEqual([0.5, 0.5, 0.5, 0.5]);
  });

  it("places panes and dividers", () => {
    const l = splitPane(splitPane(pane("a"), "a", "b", "row"), "b", "c", "column");
    const { panes, dividers } = computeLayout(l);
    expect(panes.map((p) => [p.id, p.x, p.y, p.w, p.h])).toEqual([
      ["a", 0, 0, 0.5, 1],
      ["b", 0.5, 0, 0.5, 0.5],
      ["c", 0.5, 0.5, 0.5, 0.5],
    ]);
    expect(dividers).toHaveLength(2);
    expect(dividers[0]).toMatchObject({ path: [], index: 0, dir: "row", at: 0.5, from: 0, length: 1 });
    expect(dividers[1]).toMatchObject({ path: [1], index: 0, dir: "column", at: 0.5, from: 0.5, length: 0.5 });
  });

  it("removes panes, giving their space to a neighbour and collapsing splits", () => {
    let l = splitPane(splitPane(pane("a"), "a", "b", "row"), "a", "c", "row"); // a c b = .25 .25 .5
    l = removePane(l, "c")!;
    expect(l.type === "split" && l.sizes).toEqual([0.5, 0.5]);
    l = removePane(l, "a")!;
    expect(l).toEqual(pane("b"));
    expect(removePane(l, "b")).toBeNull();

    // First child removed: the next one takes its space.
    const three: Layout = { type: "split", dir: "row", children: [pane("a"), pane("b"), pane("c")], sizes: [0.2, 0.3, 0.5] };
    const r = removePane(three, "a")!;
    expect(r.type === "split" && r.sizes.map((x) => Math.round(x * 10) / 10)).toEqual([0.5, 0.5]);

    // Removing b from a | (b over c) leaves a | c, not a nested split.
    const nested = splitPane(splitPane(pane("a"), "a", "b", "row"), "b", "c", "column");
    expect(removePane(nested, "b")).toEqual({ type: "split", dir: "row", children: [pane("a"), pane("c")], sizes: [0.5, 0.5] });
  });

  it("flattens a split left running the same way as its parent", () => {
    // a | (b over (c | d)); removing b leaves a | c | d
    let l = splitPane(pane("a"), "a", "b", "row");
    l = splitPane(l, "b", "c", "column");
    l = splitPane(l, "c", "d", "row");
    const r = removePane(l, "b")!;
    expect(r.type === "split" && r.dir).toBe("row");
    expect(r.type === "split" && r.children.every((c) => c.type === "pane")).toBe(true);
    expect(paneIds(r)).toEqual(["a", "c", "d"]);
    expect(r.type === "split" && r.sizes).toEqual([0.5, 0.25, 0.25]);
  });

  it("moves dividers within limits and equalizes", () => {
    const l: Layout = { type: "split", dir: "row", children: [pane("a"), pane("b"), pane("c")], sizes: [1 / 3, 1 / 3, 1 / 3] };
    const moved = moveDivider(l, [], 0, 0.5, 0.1);
    expect(moved.type === "split" && close(moved.sizes[0], 0.5) && close(moved.sizes[1], 1 / 6) && close(moved.sizes[2], 1 / 3)).toBe(
      true,
    );
    // Can't push past the neighbour's minimum: b keeps 0.1 of the 2/3 pair.
    const far = moveDivider(l, [], 0, 0.95, 0.1);
    expect(far.type === "split" && close(far.sizes[0], 2 / 3 - 0.1) && close(far.sizes[1], 0.1) && close(far.sizes[2], 1 / 3)).toBe(true);
    const back = equalize(far, []);
    expect(back.type === "split" && back.sizes.every((s) => close(s, 1 / 3))).toBe(true);
  });

  it("finds neighbours for keyboard navigation", () => {
    // a | (b over c)
    const l = splitPane(splitPane(pane("a"), "a", "b", "row"), "b", "c", "column");
    expect(neighbour(l, "a", "right")).toBe("b"); // both touch; b listed first with equal overlap
    expect(neighbour(l, "c", "left")).toBe("a");
    expect(neighbour(l, "b", "down")).toBe("c");
    expect(neighbour(l, "c", "up")).toBe("b");
    expect(neighbour(l, "a", "left")).toBeNull();
    expect(neighbour(l, "b", "up")).toBeNull();
  });

  it("evens out nested splits", () => {
    let l = splitPane(splitPane(pane("a"), "a", "b", "row"), "b", "c", "column");
    l = moveDivider(moveDivider(l, [], 0, 0.8, 0.1), [1], 0, 0.2, 0.1);
    const even = equalizeAll(l);
    expect(computeLayout(even).panes.map((p) => [p.w, p.h])).toEqual([
      [0.5, 1],
      [0.5, 0.5],
      [0.5, 0.5],
    ]);
  });

  it("renames a reconnected pane", () => {
    const l = splitPane(pane("a"), "a", "b", "column");
    expect(paneIds(renamePane(l, "b", "b2"))).toEqual(["a", "b2"]);
  });
});
