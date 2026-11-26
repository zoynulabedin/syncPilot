import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-variants";
import {
  keysOf,
  level,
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

/** The named stock scenarios marked package 5 (WPAS-v2 section 13). */
describe.skipIf(!process.env.TEST_DATABASE_URL)("stock scenarios, package 5", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("untracked when linked, tracking turned on in A at 40: 40/40", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"], {
      fields: { tracked: false },
    });
    const [row] = await variantRows(saved.id);
    expect(await keysOf(row.id)).toEqual([]);
    const variant = fake.variantOf(f.a, a.id, "M")!;
    fake.stock.stock(f.a, variant.item, f.location.A, 40, { product: a.id });
    await fake.editVariant(f.a, a.id, "M", { tracked: true });
    await settle(clock, f);
    const copy = fake.variantOf(f.b, b.id, "M")!;
    expect(copy.tracked).toBe(true);
    // The app's own write tracked B, so A, tracked first, is X.
    const [key] = await keysOf(row.id);
    expect(key).toMatchObject({ seedSide: "A", state: "ACTIVE", agreed: 40 });
    expect(level(f.a, variant.item, f.location.A)).toBe(40);
    expect(level(f.b, copy.item, f.location.B)).toBe(40);
  });

  it("A has 25; a person re-creates the variant in B and types 25: 25/25, with no stock write", async () => {
    const f = await variantPair();
    const { b, link: saved } = await twins(clock, f, ["M"], { stock: 25 });
    const [row] = await variantRows(saved.id);
    const [old] = await keysOf(row.id);
    expect(old).toMatchObject({ state: "ACTIVE", agreed: 25 });
    const writes = fake.stock.applies().length;
    const gone = await fake.deleteVariant(f.b, b.id, "M", false);
    const again = await fake.addVariant(f.b, b.id, { size: "M", sku: gone.sku }, false);
    fake.stock.stock(f.b, again.item, f.location.B, 25, { product: b.id });
    await fake.edit(f.b, b.id, {});
    await settle(clock, f);
    expect(await prisma.variantMapping.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      state: "ACTIVE",
      targetVariantGid: again.id,
      targetInventoryGid: again.item,
    });
    const keys = await keysOf(row.id);
    expect(keys.find((k) => k.id === old.id)!.state).toBe("RETIRED");
    const fresh = keys.find((k) => k.id !== old.id)!;
    expect(fresh).toMatchObject({ state: "ACTIVE", seedSide: "A", seedKnownOther: null, agreed: 25 });
    expect(fresh.sides.find((s) => s.side === "B")!.itemGid).toBe(again.item);
    expect(level(f.b, again.item, f.location.B)).toBe(25);
    expect(fake.stock.applies().length).toBe(writes);
    expect(fake.mutations()).toEqual([]);
  });

  it("re-created at 0 takes the stayed side's number, and at another number holds both for a person", async () => {
    const f = await variantPair();
    const first = await twins(clock, f, ["M"], { stock: 25 });
    const second = await twins(clock, f, ["M"], { stock: 25 });
    for (const [pair, typed] of [
      [first, 0],
      [second, 12],
    ] as const) {
      const gone = await fake.deleteVariant(f.b, pair.b.id, "M", false);
      const again = await fake.addVariant(f.b, pair.b.id, { size: "M", sku: gone.sku }, false);
      fake.stock.stock(f.b, again.item, f.location.B, typed, { product: pair.b.id });
      await fake.edit(f.b, pair.b.id, {});
    }
    await settle(clock, f);
    const live = async (linkId: string) => {
      const [row] = await variantRows(linkId);
      return (await keysOf(row.id)).find((k) => k.state !== "RETIRED")!;
    };
    expect(await live(first.link.id)).toMatchObject({ agreed: 25 });
    expect(level(f.b, fake.variantOf(f.b, first.b.id, "M")!.item, f.location.B)).toBe(25);
    const held = await live(second.link.id);
    expect(held.agreed).toBeNull();
    expect(held.sides.map((s) => s.status)).toEqual(["HELD_BASELINE", "HELD_BASELINE"]);
  });
});
