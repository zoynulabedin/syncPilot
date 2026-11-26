import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { saveMapping } from "../../../app/services/control-plane.server";
import {
  letGuardThrough,
  undoGuardHold,
} from "../../../app/services/product-actions.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake, type FakeVariant } from "./fake-variants";
import {
  conflicts,
  holdsOf,
  limit,
  link,
  owner,
  settle,
  switches,
  twins,
  variantPair,
  variantRows,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-variants");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

/** Reads of B's product or variants: what the echo path saves when nothing differs. */
const readsOf = (shop: string) =>
  fake.calls.filter(
    (call) =>
      call.shop === shop &&
      (call.operation === "SyncPilotProductCore" ||
        call.operation === "SyncPilotProductVariants"),
  );
const rejected = async (linkId: string) =>
  (await conflicts(linkId, "FIELD_REJECTED")).map((c) => [c.field, c.status]);

/** Variant bases: rejected values, the manual variant link, Undo, and the echo path (5.1, 5.4, 11). */
describe.skipIf(!process.env.TEST_DATABASE_URL)("variant bases", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("a variant FIELD_REJECTED closes once either side's value moves on, and the new value crosses", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    const [row] = await variantRows(saved.id);
    fake.fault("SyncPilotVariantsUpdate", { kind: "refuse", code: "INVALID", message: "Bad price" });
    await fake.editVariant(f.a, a.id, "M", { price: "11.00" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("10.00");
    expect(await rejected(saved.id)).toEqual([[`variant:${row.id}:price`, "OPEN"]]);
    await fake.editVariant(f.a, a.id, "M", { price: "12.00" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("12.00");
    expect(await rejected(saved.id)).toEqual([[`variant:${row.id}:price`, "RESOLVED"]]);
    const side = await prisma.linkSide.findFirstOrThrow({
      where: { productMappingId: saved.id, side: "B" },
    });
    expect(Object.keys(side.rejected as object)).not.toContain(`variant:${row.id}:price`);
  });

  it("a variant linked by hand takes the owner's winner for barcodes, shipping and weight too, though the losing store's variant changed last", async () => {
    const f = await variantPair();
    const a = fake.product(
      f.a,
      [
        {
          size: "M",
          sku: "HAT-M",
          barcodes: [{ value: "A-1", type: null }],
          weight: { value: 100, unit: "GRAMS" },
          requiresShipping: true,
        },
      ],
      {},
      { location: f.location.A, available: 4 },
    );
    const b = fake.product(
      f.b,
      [
        {
          size: "Medium",
          sku: "HAT-M",
          barcodes: [{ value: "B-1", type: null }],
          weight: { value: 250, unit: "GRAMS" },
          requiresShipping: false,
        },
      ],
      { handle: a.handle },
      { location: f.location.B, available: 4 },
    );
    // The products are linked; their variants' values differ, so none pairs by itself.
    const saved = await link(f, a, b);
    await fake.editVariant(f.b, b.id, "Medium", { updatedAt: fake.time + 60_000 }, false);
    await saveMapping(owner(f), {
      kind: "VARIANT",
      sourceShop: f.a,
      targetShop: f.b,
      sourceGid: a.variants[0].id,
      targetGid: b.variants[0].id,
      winner: f.a,
    });
    const [row] = await variantRows(saved.id);
    const losing = {
      barcodes: [{ value: "B-1", type: null }],
      weight: { value: 250, unit: "GRAMS" },
      requiresShipping: false,
    };
    expect(row.baseA).toMatchObject(losing);
    expect(row.baseB).toMatchObject(losing);
    await settle(clock, f);
    const winning: Partial<FakeVariant> = {
      barcodes: [{ value: "A-1", type: null }],
      weight: { value: 100, unit: "GRAMS" },
      requiresShipping: true,
    };
    expect(fake.variantOf(f.b, b.id, "Medium")).toMatchObject(winning);
    expect(fake.variantOf(f.a, a.id, "M")).toMatchObject(winning);
    expect(fake.mutations().every((call) => call.shop === f.b)).toBe(true);
  });

  for (const kind of ["PRICES", "SUSPICIOUS_PRICES"] as const)
    it(`Undo for ${kind}: the held price is rebased and store B's price is written back to A`, async () => {
      const f = await variantPair();
      await limit(f, { [kind]: 0 });
      const { a, b, link: saved } = await twins(clock, f, ["M"]);
      const price = kind === "PRICES" ? "11.00" : "0.00";
      await fake.editVariant(f.a, a.id, "M", { price });
      await settle(clock, f);
      expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("10.00");
      expect((await holdsOf(f))[`${kind}:A`]).toMatchObject({ held: true, links: [saved.id] });
      await undoGuardHold(owner(f), { kind, side: "A" });
      await settle(clock, f);
      expect(fake.variantOf(f.a, a.id, "M")!.price).toBe("10.00");
      expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("10.00");
      expect((await holdsOf(f))[`${kind}:A`]).toBeUndefined();
      const [row] = await variantRows(saved.id);
      expect(row.baseA).toMatchObject({ price: "10.00" });
      expect(row.baseB).toMatchObject({ price: "10.00" });
      const sides = await prisma.linkSide.findMany({ where: { productMappingId: saved.id } });
      for (const side of sides)
        expect(Object.keys(side.rejected as object).filter((k) => k.startsWith("pin:"))).toEqual([]);
    });

  it("Undo's bases are saved with the pin: a write back that another hold then stops is not reversed when that hold is let through", async () => {
    const f = await variantPair();
    await limit(f, { PRICES: 0 });
    const { a, b } = await twins(clock, f, ["M"]);
    await fake.editVariant(f.a, a.id, "M", { price: "11.00" });
    await settle(clock, f);
    expect((await holdsOf(f))["PRICES:A"]).toMatchObject({ held: true });
    // The write back from B is a changed product from B, which this limit now holds.
    await limit(f, { PRICES: 0, CHANGED_FIELDS: 0 });
    await undoGuardHold(owner(f), { kind: "PRICES", side: "A" });
    await settle(clock, f);
    expect((await holdsOf(f))["CHANGED_FIELDS:B"]).toMatchObject({ held: true });
    expect(fake.variantOf(f.a, a.id, "M")!.price).toBe("11.00");
    await limit(f, {});
    await letGuardThrough(owner(f), { kind: "CHANGED_FIELDS", side: "B" });
    await settle(clock, f);
    expect(fake.variantOf(f.a, a.id, "M")!.price).toBe("10.00");
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("10.00");
  });

  it("Undo while the pair is OBSERVING moves no base and keeps the pin", async () => {
    const f = await variantPair();
    await limit(f, { PRICES: 0 });
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    const [row] = await variantRows(saved.id);
    await fake.editVariant(f.a, a.id, "M", { price: "11.00" });
    await settle(clock, f);
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { status: "OBSERVING" },
    });
    await undoGuardHold(owner(f), { kind: "PRICES", side: "A" });
    await settle(clock, f);
    expect(fake.mutations()).toEqual([]);
    const after = await prisma.variantMapping.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.baseA).toMatchObject({ price: "10.00" });
    expect(after.baseB).toMatchObject({ price: "10.00" });
    const sideB = await prisma.linkSide.findFirstOrThrow({
      where: { productMappingId: saved.id, side: "B" },
    });
    expect(Object.keys(sideB.rejected as object)).toContain(`pin:variant:${row.id}:price`);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("10.00");
  });

  it("option values renamed by hand in both stores join both bases, so the next delivery from A reads nothing of B", async () => {
    const f = await variantPair();
    const { a, b } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    await fake.renameValue(f.b, b.id, "L", "Large");
    await settle(clock, f);
    fake.calls = [];
    await fake.edit(f.a, a.id, {});
    await settle(clock, f);
    expect(readsOf(f.a).length).toBeGreaterThan(0);
    expect(readsOf(f.b)).toEqual([]);
    expect(fake.mutations()).toEqual([]);
  });

  it("a weight removed in A, which no input can send, is recorded as rejected: B keeps its weight, Needs a look shows it, and the next delivery from A reads nothing of B", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    const [row] = await variantRows(saved.id);
    await fake.editVariant(f.a, a.id, "M", { weight: null as unknown as FakeVariant["weight"] });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.weight).toEqual({ value: 100, unit: "GRAMS" });
    expect(await rejected(saved.id)).toEqual([[`variant:${row.id}:weight`, "OPEN"]]);
    fake.calls = [];
    await fake.edit(f.a, a.id, {});
    await settle(clock, f);
    expect(readsOf(f.b)).toEqual([]);
    // A weight set again in A crosses, and the rejection closes.
    await fake.editVariant(f.a, a.id, "M", { weight: { value: 300, unit: "GRAMS" } });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.weight).toEqual({ value: 300, unit: "GRAMS" });
    expect(await rejected(saved.id)).toEqual([[`variant:${row.id}:weight`, "RESOLVED"]]);
  });

  it("barcodes that B's overflow leaves unsynced join both bases, so A's next delivery reads nothing of B", async () => {
    const f = await variantPair();
    const { a, b } = await twins(clock, f, ["M"]);
    const many = Array.from({ length: 6 }, (_, i) => ({ value: `B-${i}`, type: null }));
    await fake.editVariant(f.b, b.id, "M", { barcodes: many });
    await settle(clock, f);
    await fake.editVariant(f.a, a.id, "M", { barcodes: [{ value: "A-1", type: null }] });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.barcodes).toEqual(many);
    fake.calls = [];
    await fake.edit(f.a, a.id, {});
    await settle(clock, f);
    expect(readsOf(f.b)).toEqual([]);
    expect(fake.mutations()).toEqual([]);
  });
});
