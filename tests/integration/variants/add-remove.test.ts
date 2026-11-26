import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { letGuardThrough } from "../../../app/services/product-actions.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-variants";
import {
  approve,
  holdsOf,
  keysOf,
  level,
  limit,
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

describe.skipIf(!process.env.TEST_DATABASE_URL)("variants added and removed", () => {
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

  it("a variant added in A with a new value is created in B, with no quantities and tracking explicit, and its stock is seeded from A", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    const xl = await fake.addVariant(f.a, a.id, {
      size: "XL",
      sku: "HAT-XL",
      price: "14.00",
      barcodes: [
        { value: "B-2", type: null },
        { value: "A-1", type: "EAN" },
      ],
    });
    fake.stock.stock(f.a, xl.item, f.location.A, 7, { product: a.id });
    await settle(clock, f);
    const created = fake.variantOf(f.b, b.id, "XL")!;
    expect(created).toMatchObject({ sku: "HAT-XL", price: "14.00", tracked: true });
    expect(fake.get(f.b, b.id)!.options[0].values).toEqual(["M", "XL"]);
    const [call] = fake.mutations("SyncPilotVariantsCreate");
    expect(call.shop).toBe(f.b);
    expect(JSON.stringify(call.variables)).not.toContain("inventoryQuantities");
    expect(call.variables.variants).toMatchObject([
      {
        optionValues: [{ optionName: "Size", name: "XL" }],
        inventoryItem: { tracked: true, sku: "HAT-XL" },
      },
    ]);
    const rows = await variantRows(saved.id);
    const row = rows.find((r) => r.sourceVariantGid === xl.id)!;
    expect(row).toMatchObject({ state: "ACTIVE", targetVariantGid: created.id });
    const [key] = await keysOf(row.id);
    expect(key).toMatchObject({ seedSide: "A", seedKnownOther: 0 });
    expect(level(f.b, created.item, f.location.B)).toBe(7);
    expect(level(f.a, xl.item, f.location.A)).toBe(7);
    // A create's barcodes are not written back to the origin, whatever order B keeps.
    expect(fake.mutations().filter((m) => m.shop === f.a)).toEqual([]);
  });

  it("unlinked variants with the same option values in both stores pair, with no write, and keys open with no winner", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    await fake.addVariant(f.a, a.id, { size: "S", sku: "SAME" }, false);
    await fake.addVariant(f.b, b.id, { size: "S", sku: "SAME" });
    fake.stock.stock(f.a, fake.variantOf(f.a, a.id, "S")!.item, f.location.A, 3);
    fake.stock.stock(f.b, fake.variantOf(f.b, b.id, "S")!.item, f.location.B, 3);
    await settle(clock, f);
    expect(fake.mutations()).toEqual([]);
    const row = (await variantRows(saved.id)).find(
      (r) => r.sourceVariantGid === fake.variantOf(f.a, a.id, "S")!.id,
    )!;
    expect(row.state).toBe("ACTIVE");
    const [key] = await keysOf(row.id);
    expect(key).toMatchObject({ seedSide: null, seedKnownOther: null, state: "ACTIVE", agreed: 3 });
  });

  it("with deletes off, a variant removed in A becomes a DELETE_HELD row, keeps its keys, and nothing is deleted in B", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    const rowL = (await variantRows(saved.id)).find(
      (r) => r.targetVariantGid === fake.variantOf(f.b, b.id, "L")!.id,
    )!;
    await fake.deleteVariant(f.a, a.id, "L");
    await settle(clock, f);
    expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    expect(fake.variantOf(f.b, b.id, "L")).toBeDefined();
    const held = await prisma.variantMapping.findUniqueOrThrow({ where: { id: rowL.id } });
    expect(held).toMatchObject({
      state: "DELETE_HELD",
      lastCopy: expect.objectContaining({ removedSide: "A" }),
    });
    expect((await keysOf(rowL.id)).filter((k) => k.state !== "RETIRED")).toHaveLength(1);
    // A later pass skips the held row and holds no structure difference.
    await fake.edit(f.a, a.id, { title: "Still syncing" });
    await settle(clock, f);
    expect(fake.get(f.b, b.id)!.title).toBe("Still syncing");
    expect(
      await prisma.syncConflict.count({ where: { resourceId: saved.id, code: "STRUCTURE_HOLD" } }),
    ).toBe(0);
    // Approving afterwards releases nothing: only Delete now or Keep it do (package 7).
    switches({ DELETE: true });
    await approve(f, "A");
    await fake.edit(f.a, a.id, { title: "Approved later" });
    await settle(clock, f);
    expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    expect((await prisma.variantMapping.findUniqueOrThrow({ where: { id: rowL.id } })).state).toBe(
      "DELETE_HELD",
    );
  });

  it("a variant a person re-creates rebinds its DELETE_HELD row, which returns to ACTIVE", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    const sku = fake.variantOf(f.b, b.id, "L")!.sku;
    const rowL = (await variantRows(saved.id)).find(
      (r) => r.targetVariantGid === fake.variantOf(f.b, b.id, "L")!.id,
    )!;
    await fake.deleteVariant(f.a, a.id, "L");
    await settle(clock, f);
    const again = await fake.addVariant(f.a, a.id, { size: "L", sku });
    await settle(clock, f);
    expect(await prisma.variantMapping.findUniqueOrThrow({ where: { id: rowL.id } })).toMatchObject({
      state: "ACTIVE",
      sourceVariantGid: again.id,
      sourceInventoryGid: again.item,
    });
    expect(fake.mutations("SyncPilotVariantsCreate")).toEqual([]);
  });

  it("with deletes on and the direction approved, a variant removed in A is removed in B after adds; the row is REMOVED with its last copy, keys retired, and an edit in B is logged as overwritten", async () => {
    switches({ DELETE: true });
    const f = await variantPair();
    await approve(f, "A");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    const rowL = (await variantRows(saved.id)).find(
      (r) => r.targetVariantGid === fake.variantOf(f.b, b.id, "L")!.id,
    )!;
    await fake.editVariant(f.b, b.id, "L", { price: "99.00" }, false);
    await fake.addVariant(f.a, a.id, { size: "XL" }, false);
    await fake.deleteVariant(f.a, a.id, "L");
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "L")).toBeUndefined();
    expect(fake.variantOf(f.b, b.id, "XL")).toBeDefined();
    const order = fake.calls
      .filter((c) => c.shop === f.b && c.operation.startsWith("SyncPilotVariants"))
      .map((c) => c.operation);
    expect(order.indexOf("SyncPilotVariantsCreate")).toBeLessThan(
      order.indexOf("SyncPilotVariantsDelete"),
    );
    const removed = await prisma.variantMapping.findUniqueOrThrow({ where: { id: rowL.id } });
    expect(removed).toMatchObject({
      state: "REMOVED",
      lastCopy: expect.objectContaining({
        removedSide: "A",
        survivor: expect.objectContaining({ price: "99.00" }),
      }),
    });
    expect((await keysOf(rowL.id)).every((key) => key.state === "RETIRED")).toBe(true);
    const logged = await prisma.syncConflict.findMany({
      where: { resourceId: saved.id, code: "AUTO_OVERWRITE", resolution: "REMOVAL_WINS" },
    });
    expect(logged).toHaveLength(1);
    expect(logged[0].details).toMatchObject({ landed: true });
  });

  it("variant removals over the limit hold that kind: nothing is deleted until Let these through", async () => {
    switches({ DELETE: true });
    const f = await variantPair();
    await approve(f, "A");
    await limit(f, { VARIANT_REMOVALS: 1 });
    const { a, b } = await twins(clock, f, ["S", "M", "L"]);
    await fake.deleteVariant(f.a, a.id, "S", false);
    await fake.deleteVariant(f.a, a.id, "M");
    await settle(clock, f);
    expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    expect(fake.get(f.b, b.id)!.variants).toHaveLength(3);
    // Each pass that meets the hold counts the two it holds (the stock lane's GONE read
    // marks the product dirty once more).
    const hold = (await holdsOf(f))["VARIANT_REMOVALS:A"];
    expect(hold).toMatchObject({ held: true });
    expect(hold.count! % 2).toBe(0);
    expect(hold.count).toBeGreaterThanOrEqual(2);
    await letGuardThrough(owner(f), { kind: "VARIANT_REMOVALS", side: "A" });
    await settle(clock, f);
    expect(fake.get(f.b, b.id)!.variants.map((v) => v.options[0].value)).toEqual(["L"]);
  });

  it("a variant gone from both stores is REMOVED, with its keys retired", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    const rowL = (await variantRows(saved.id)).find(
      (r) => r.sourceVariantGid === fake.variantOf(f.a, a.id, "L")!.id,
    )!;
    await fake.deleteVariant(f.a, a.id, "L", false);
    await fake.deleteVariant(f.b, b.id, "L");
    await settle(clock, f);
    expect((await prisma.variantMapping.findUniqueOrThrow({ where: { id: rowL.id } })).state).toBe(
      "REMOVED",
    );
    expect((await keysOf(rowL.id)).every((key) => key.state === "RETIRED")).toBe(true);
    expect(fake.mutations()).toEqual([]);
  });
});
