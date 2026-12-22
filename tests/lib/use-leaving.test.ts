import { describe, expect, it } from "vitest";
import { nextGhosts, withGhosts, type Ghost } from "@/lib/use-leaving";

const id = (s: string) => s;
const moved = (...ids: string[]) => (x: string) => ids.includes(x);
const shown = (items: string[], ghosts: Ghost<string>[]) => withGhosts(items, ghosts, id).map((r) => (r.leaving ? `(${r.id})` : r.id));

describe("rows that fold away", () => {
  it("keeps a finished row in its place while it folds", () => {
    const g = nextGhosts({ items: ["a", "b", "c"], ghosts: [] }, ["a", "c"], id, moved("b"));
    expect(shown(["a", "c"], g)).toEqual(["a", "(b)", "c"]);
  });
  it("keeps the first row, and neighbours that leave together, in order", () => {
    const g = nextGhosts({ items: ["a", "b", "c"], ghosts: [] }, ["c"], id, moved("a", "b"));
    expect(shown(["c"], g)).toEqual(["(a)", "(b)", "c"]);
  });
  it("lets rows nobody here touched just go", () => {
    expect(nextGhosts({ items: ["a", "b", "c"], ghosts: [] }, ["a", "c"], id, moved())).toEqual([]);
  });
  it("carries a folding row through the next change, and drops it when it comes back (Undo)", () => {
    const first = nextGhosts({ items: ["a", "b", "c"], ghosts: [] }, ["a", "c"], id, moved("b"));
    const second = nextGhosts({ items: ["a", "c"], ghosts: first }, ["a"], id, moved("c"));
    expect(shown(["a"], second)).toEqual(["a", "(b)", "(c)"]);
    expect(nextGhosts({ items: ["a", "c"], ghosts: first }, ["a", "b", "c"], id, moved("b"))).toEqual([]);
  });
  it("folds nothing when the list is swapped for another one", () => {
    expect(nextGhosts({ items: ["a", "b"], ghosts: [] }, ["x", "y"], id, moved("b"))).toEqual([]);
    expect(nextGhosts({ items: ["a", "b"], ghosts: [] }, [], id, moved("b"))).toEqual([]);
  });
  it("folds the last rows of a queue that empties", () => {
    const g = nextGhosts({ items: ["a"], ghosts: [] }, [], id, moved("a"));
    expect(shown([], g)).toEqual(["(a)"]);
  });
});
