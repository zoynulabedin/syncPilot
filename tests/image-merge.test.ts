import { describe, expect, it } from "vitest";
import {
  decide,
  decideOrder,
  linkAltBases,
  linkOrderBases,
  pairByStamp,
  reorderMoves,
  sameAlt,
  stampOf,
  type MediaNode,
} from "../app/domain/image-merge";

const node = (
  id: string,
  stamp: [number, number, number] | null,
  fields: Partial<MediaNode> = {},
): MediaNode => ({
  id,
  alt: null,
  mediaContentType: "IMAGE",
  status: stamp ? "READY" : "PROCESSING",
  image: stamp ? { url: `https://cdn/${id}.jpg`, width: stamp[0], height: stamp[1] } : null,
  originalSource: { fileSize: stamp?.[2] ?? null },
  ...fields,
});
const times = { A: "2026-11-26T10:00:00Z", B: "2026-11-26T10:00:05Z" };

/** Applies moves the way productReorderMedia does: one after another, zero-based. */
function apply(list: string[], moves: { id: string; newPosition: string }[]) {
  const out = [...list];
  for (const move of moves) {
    out.splice(out.indexOf(move.id), 1);
    out.splice(Number(move.newPosition), 0, move.id);
  }
  return out;
}

describe("image merge (WPAS-v2 5.4 Images)", () => {
  it("reads a stamp only at READY, and never from a video", () => {
    expect(stampOf(node("a", [10, 20, 30]))).toEqual({ width: 10, height: 20, fileSize: 30 });
    expect(stampOf(node("a", null))).toBeNull();
    expect(stampOf(node("v", [10, 20, 30], { mediaContentType: "VIDEO" }))).toBeNull();
  });

  it("pairs images by stamp; a repeated stamp pairs min(n, m) in position order, the surplus left new", () => {
    const a = [node("a1", [1, 1, 1]), node("a2", [2, 2, 2]), node("a3", [3, 3, 3]), node("a4", [3, 3, 3])];
    const b = [node("b3", [3, 3, 3]), node("b1", [1, 1, 1]), node("b9", [9, 9, 9]), node("b2", null)];
    const pairs = pairByStamp(a, b).map((pair) => [pair.A.id, pair.B.id]);
    expect(pairs).toEqual([["a1", "b1"], ["a3", "b3"]]);
    const twice = [node("x1", [5, 5, 5]), node("y", [6, 6, 6]), node("x2", [5, 5, 5])];
    const again = [node("z2", [5, 5, 5]), node("z1", [5, 5, 5]), node("z3", [5, 5, 5])];
    expect(pairByStamp(twice, again).map((pair) => [pair.A.id, pair.B.id])).toEqual([
      ["x1", "z2"],
      ["x2", "z1"],
    ]);
  });

  it("decides like a field: one side changed wins, both changed goes to the newest and logs", () => {
    const same = (x: string | null, y: string | null) => sameAlt(x, y);
    expect(
      decide({ base: { A: "x", B: "x" }, live: { A: "y", B: "x" }, same, updatedAt: times, originSide: "A" }),
    ).toEqual({ kind: "write", from: "A", to: "B", value: "y" });
    expect(
      decide({ base: { A: "x", B: "x" }, live: { A: "y", B: "y" }, same, updatedAt: times, originSide: "A" }).kind,
    ).toBe("same-edit");
    const both = decide({ base: { A: "x", B: "x" }, live: { A: "y", B: "z" }, same, updatedAt: times, originSide: "A" });
    expect(both).toMatchObject({ kind: "write", from: "B", to: "A", value: "z", overwrite: { winner: "B", rule: "NEWEST" } });
    // No base counts as changed; null and empty alt are equal.
    expect(
      decide({ base: { A: undefined, B: undefined }, live: { A: "", B: null }, same, updatedAt: times, originSide: "A" }).kind,
    ).toBe("same-edit");
  });

  it("image order: one side's change crosses, both changed goes to the origin, new images are never a reorder", () => {
    const base = { A: ["r1", "r2", "r3"], B: ["r1", "r2", "r3"] };
    expect(
      decideOrder({ live: { A: ["r3", "r1", "r2"], B: ["r1", "r2", "r3"] }, base, originSide: "A", updatedAt: times }),
    ).toEqual({ kind: "write", from: "A", to: "B", value: ["r3", "r1", "r2"] });
    expect(
      decideOrder({ live: { A: ["r2", "r1", "r3"], B: ["r1", "r3", "r2"] }, base, originSide: "A", updatedAt: times }),
    ).toMatchObject({ kind: "write", from: "A", value: ["r2", "r1", "r3"], overwrite: { winner: "A", rule: "ORIGIN" } });
    // A new image (r4) on A only, placed first: nothing to reorder.
    expect(
      decideOrder({ live: { A: ["r4", "r1", "r2", "r3"], B: ["r1", "r2", "r3"] }, base, originSide: "A", updatedAt: times }).kind,
    ).toBe("none");
  });

  it("reorder moves are zero-based, sequential, and only for items that move; others keep their slots", () => {
    const current = ["b1", "v", "b2", "b3"];
    const { target, moves } = reorderMoves(current, ["b3", "b1", "b2"]);
    expect(target).toEqual(["b3", "v", "b1", "b2"]);
    expect(apply(current, moves)).toEqual(target);
    expect(moves[0]).toEqual({ id: "b3", newPosition: "0" });
    expect(reorderMoves(current, ["b1", "b2", "b3"]).moves).toEqual([]);
  });

  it("the manual link's bases make the winner's alt and order cross", () => {
    const pair = { A: node("a", [1, 1, 1], { alt: "A alt" }), B: node("b", [1, 1, 1], { alt: "B alt" }) };
    expect(linkAltBases(pair, "A")).toEqual({ base: { A: "B alt", B: "B alt" }, differs: true });
    expect(linkAltBases({ A: pair.A, B: { ...pair.B, alt: "A alt" } }, "A").differs).toBe(false);
    const order = linkOrderBases(
      { A: ["a1", "a2", "a3"], B: ["b3", "b1", "b2"] },
      [{ A: "a1", B: "b1" }, { A: "a2", B: "b2" }, { A: "a3", B: "b3" }],
      "A",
    );
    // The winner's base is the loser's order in the winner's GIDs: the winner reads as changed.
    expect(order).toEqual({ base: { A: ["a3", "a1", "a2"], B: ["b3", "b1", "b2"] }, differs: true });
  });
});
