import { describe, expect, it } from "vitest";
import {
  decideField,
  linkBases,
  loopSuspected,
  mergeTags,
  newest,
  productFieldsOf,
  productUpdateInput,
  sameIgnoringWhitespace,
  sameValue,
  type ProductFields,
} from "../app/domain/product-merge";
import * as operations from "../app/domain/product-operations";
import { graphqlOperations, requiredGates } from "../app/domain/write-gates";

const T1 = "2026-11-20T10:00:00Z",
  T2 = "2026-11-20T10:00:05Z";
const decide = (
  base: [string | null, string | null],
  live: [string | null, string | null],
  times: [string | null, string | null] = [T1, T2],
  originSide: "A" | "B" = "A",
) =>
  decideField({
    field: "title",
    base: { A: base[0], B: base[1] },
    live: { A: live[0], B: live[1] },
    updatedAt: { A: times[0], B: times[1] },
    originSide,
  });

describe("decideField", () => {
  it("does nothing when neither side differs from its own base, even if the two forms differ", () => {
    expect(decide(["Hat", "hat"], ["Hat", "hat"])).toEqual({ kind: "none" });
  });
  it("writes the side that changed to the other", () => {
    expect(decide(["Hat", "Hat"], ["Cap", "Hat"])).toEqual({
      kind: "write",
      from: "A",
      to: "B",
      value: "Cap",
    });
    expect(decide(["Hat", "Hat"], ["Hat", "Beanie"])).toMatchObject({
      from: "B",
      to: "A",
      value: "Beanie",
    });
  });
  it("moves the bases without a write when both made the same edit", () => {
    expect(decide(["Hat", "Hat"], ["Cap", "Cap"])).toEqual({
      kind: "same-edit",
    });
  });
  it("lets the newest updatedAt win when both changed, logged as approximate", () => {
    expect(decide(["Hat", "Hat"], ["Cap", "Beanie"])).toEqual({
      kind: "write",
      from: "B",
      to: "A",
      value: "Beanie",
      overwrite: {
        winner: "B",
        tie: false,
        clock: "APPROXIMATE",
        times: { A: T1, B: T2 },
      },
    });
  });
  it("gives equal times to the origin side and says tie", () => {
    expect(decide(["Hat", "Hat"], ["Cap", "Beanie"], [T1, T1], "B")).toMatchObject(
      { from: "B", overwrite: { winner: "B", tie: true } },
    );
    expect(newest({ A: null, B: T2 }, "A")).toEqual({ side: "A", tie: true });
  });
  it("keeps a winner pinned when an earlier write was held, whatever the times say now", () => {
    // B's updatedAt moved past A's only because the app wrote B's other fields.
    expect(
      decideField({
        field: "title",
        base: { A: "Hat", B: "Hat" },
        live: { A: "Newer in A", B: "Older in B" },
        updatedAt: { A: T1, B: T2 },
        originSide: "B",
        pinned: "A",
      }),
    ).toEqual({
      kind: "write",
      from: "A",
      to: "B",
      value: "Newer in A",
      overwrite: {
        winner: "A",
        tie: false,
        clock: "APPROXIMATE",
        times: { A: T1, B: T2 },
        pinned: true,
      },
    });
    // A pin decides only between two changes: one side's change is written as ever.
    expect(
      decideField({
        field: "title",
        base: { A: "Hat", B: "Hat" },
        live: { A: "Hat", B: "Beanie" },
        updatedAt: { A: T1, B: T2 },
        originSide: "A",
        pinned: "A",
      }),
    ).toEqual({ kind: "write", from: "B", to: "A", value: "Beanie" });
  });
  it("sends both SEO sub-fields, the untouched one with the target's own value", () => {
    const current = { seoTitle: "Own title", seoDescription: null };
    expect(
      productUpdateInput("gid://shopify/Product/1", { seoDescription: "New" }, current),
    ).toEqual({
      id: "gid://shopify/Product/1",
      seo: { title: "Own title", description: "New" },
    });
    expect(
      productUpdateInput(
        "gid://shopify/Product/1",
        { title: "T", handle: "h", categoryId: "c", seoTitle: null },
        current,
      ),
    ).toEqual({
      id: "gid://shopify/Product/1",
      title: "T",
      handle: "h",
      redirectNewHandle: true,
      category: "c",
      seo: { title: "", description: "" },
    });
    expect(
      productUpdateInput("gid://shopify/Product/1", { vendor: "V" }, current),
    ).toEqual({ id: "gid://shopify/Product/1", vendor: "V" });
  });
  it("treats an empty SEO value as null, and nothing else", () => {
    expect(sameValue("seoTitle", "", null)).toBe(true);
    expect(sameValue("title", "", null)).toBe(false);
    expect(sameIgnoringWhitespace(" <p>x</p>\n", "<p>x</p>")).toBe(true);
  });
});

describe("mergeTags", () => {
  it("merges the shared base with what either side added or removed", () => {
    expect(
      mergeTags(["a", "b"], { A: ["a", "b", "new"], B: ["b"] }),
    ).toEqual({
      merged: ["b", "new"],
      add: { A: [], B: ["new"] },
      remove: { A: ["a"], B: [] },
      agreed: [],
    });
  });
  it("moves the base with no write for a tag both sides changed the same way", () => {
    expect(mergeTags(["a"], { A: ["x"], B: ["x"] })).toEqual({
      merged: ["x"],
      add: { A: [], B: [] },
      remove: { A: [], B: [] },
      agreed: [
        { tag: "a", present: false },
        { tag: "x", present: true },
      ],
    });
  });
});

describe("linkBases", () => {
  const fields = (title: string, vendor = "Acme"): ProductFields =>
    productFieldsOf({ id: "x", title, vendor, seo: null, category: null });
  it("takes equal values as both bases and gives the winner the loser's value where they differ", () => {
    const result = linkBases(
      { A: fields("Winner"), B: fields("Loser") },
      { A: ["w"], B: ["l"] },
      "A",
    );
    expect(result.base.A).toMatchObject({ title: "Loser", vendor: "Acme" });
    expect(result.base.B).toMatchObject({ title: "Loser", vendor: "Acme" });
    expect(result.tagBase).toEqual(["l"]);
    expect(result.overwrites).toEqual([
      { field: "title", A: "Winner", B: "Loser" },
      { field: "tags", A: ["w"], B: ["l"] },
    ]);
    // So the next decision writes the winner's value to the loser only.
    expect(
      decideField({
        field: "title",
        base: { A: result.base.A.title, B: result.base.B.title },
        live: { A: "Winner", B: "Loser" },
        updatedAt: { A: T1, B: T2 },
        originSide: "B",
      }),
    ).toMatchObject({ kind: "write", from: "A", to: "B", value: "Winner" });
    expect(
      mergeTags(result.tagBase, { A: ["w"], B: ["l"] }),
    ).toMatchObject({ merged: ["w"], add: { B: ["w"] }, remove: { B: ["l"] } });
  });
});

describe("loopSuspected", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 10, 20, 10, 0, n));
  it("trips on a field flipping back to a value already sent three times, never on new values", () => {
    const sent = (values: string[]) =>
      values.map((value, i) => ({
        round: `r${i}`,
        at: at(i),
        field: "title",
        value,
      }));
    expect(loopSuspected(sent(["X", "Y", "X", "Y"]))).toBe(false);
    expect(loopSuspected(sent(["X", "Y", "X", "Y", "X"]))).toBe(true);
    expect(loopSuspected(sent(["a", "b", "c", "d", "e", "f", "g"]))).toBe(false);
  });
  it("trips over 30 write rounds", () => {
    const rounds = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        round: `r${i}`,
        at: at(i),
        field: "",
        value: `r${i}`,
      }));
    expect(loopSuspected(rounds(30))).toBe(false);
    expect(loopSuspected(rounds(31))).toBe(true);
  });
});

describe("product pass operations", () => {
  it("are one named operation each, and every mutation has its write gates", () => {
    const documents = Object.values(operations as Record<string, unknown>).filter(
      (value): value is string => typeof value === "string",
    );
    // Package 3's eight, package 7's SyncPilotItemLevels and SyncPilotProductDelete,
    // package 5's four variant operations and package 6's eight image documents.
    expect(documents).toHaveLength(22);
    for (const document of documents) {
      const parsed = graphqlOperations(document);
      expect(parsed).toHaveLength(1);
      if (parsed[0].type === "mutation")
        expect(requiredGates(document)).toMatchObject({
          write: true,
          gates: expect.arrayContaining(["SYNC", "AUTOMATIC"]),
        });
      else expect(requiredGates(document)).toEqual({ write: false, gates: [] });
    }
  });
});
