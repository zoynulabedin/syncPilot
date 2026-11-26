import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { VARIANT_FIELD_NAMES } from "../../../app/domain/variant-merge";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-catalog";
import {
  Driver,
  MINUTE,
  copyOf,
  freshPair,
  linkOf,
  switchOn,
  switches,
  untilCopied,
} from "./harness";

/**
 * Package 5 wired to package 4 (WPAS-v2 5.2 g, 5.4 Variants): a copy's variant rows take
 * their bases in package 5's form, so the first pass after a copy decides nothing again
 * and writes nothing, a create's barcodes are never written back to the origin, and a
 * copied product's variants then sync like any other: an add, a field and a removal.
 */
vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-catalog");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

const WRITES = new Set([
  "SyncPilotVariantsUpdate",
  "SyncPilotVariantsCreate",
  "SyncPilotVariantsDelete",
  "SyncPilotStructureRewrite",
  "SyncPilotProductFields",
  "SyncPilotTagsAdd",
  "SyncPilotTagsRemove",
]);
/** Writes since `from` (an index into the fake's calls), to one shop or both. */
let from = 0;
const writes = (shop?: string) =>
  fake.catalogCalls
    .slice(from)
    .filter((call) => WRITES.has(call.operation) && (!shop || call.shop === shop));
/** The copy is on sale: PRODUCT_PUBLISH has lifted its draft (5.2 h); later writes count. */
async function published(d: Driver, shop: string, id: string) {
  await d.run(10 * MINUTE, () => fake.get(shop, id)?.status === "ACTIVE");
  expect(fake.get(shop, id)!.status).toBe("ACTIVE");
  from = fake.catalogCalls.length;
}
const passes = (linkId: string) =>
  prisma.syncJob.count({
    where: { linkId, operation: "PRODUCT_PASS", status: "SUCCEEDED" },
  });

describe.skipIf(!process.env.TEST_DATABASE_URL)("variants of copied products", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    from = 0;
    fake.reset();
    switches({ SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: true });
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("the first pass after a copy writes nothing, and the create's barcodes are not written back to the origin", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, {
      variants: [
        {
          barcodes: [
            { value: "B-2" },
            { value: "0012345678905", type: "UPC" },
          ],
          compareAtPrice: "12.00",
        },
        { barcodes: [{ value: "C-3" }], taxable: false, inventoryPolicy: "CONTINUE" },
      ],
    });
    await switchOn(d);
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    const copy = (await copyOf(f, hat.id))!;
    await published(d, f.b, copy.id);
    expect(copy.variants.map((v) => v.barcodes)).toEqual(hat.variants.map((v) => v.barcodes));
    // Each row's bases are package 5's VariantBase, every field and the option values.
    const rows = await prisma.variantMapping.findMany({ where: { productMappingId: link.id } });
    expect(rows).toHaveLength(2);
    for (const row of rows)
      for (const base of [row.baseA, row.baseB] as Record<string, unknown>[]) {
        for (const field of VARIANT_FIELD_NAMES) expect(base).toHaveProperty(field);
        expect(base.options).toEqual([{ name: "Size", value: expect.any(String) }]);
      }
    const before = fake.catalogCalls.length;
    // The echoes of the copy, and a delivery for the origin: a pass on each side.
    await fake.deliverProduct(f.b, copy);
    await fake.deliverProduct(f.a, hat);
    await d.run(5 * MINUTE);
    expect(await passes(link.id)).toBeGreaterThan(0);
    expect(fake.catalogCalls.length).toBeGreaterThan(before);
    expect(writes()).toEqual([]);
    expect(
      await prisma.syncJob.count({
        where: { workspaceId: f.workspaceId, status: { in: ["DEAD_LETTER", "HELD"] } },
      }),
    ).toBe(0);
  });

  it("a variant added, a price changed and a variant removed on a copied product each cross once", async () => {
    const f = await freshPair();
    const d = new Driver(f, clock);
    const hat = fake.product(f.a, { variants: [{}, {}] });
    await switchOn(d, { approveDeletes: true });
    await untilCopied(d);
    const link = await linkOf(f, hat.id);
    const copy = (await copyOf(f, hat.id))!;
    await published(d, f.b, copy.id);
    // A variant added in the origin is created in the copy, once.
    const xl = fake.addVariant(f.a, hat.id, { size: "XL", sku: "HAT-XL", price: "14.00" });
    await fake.deliverProduct(f.a, fake.get(f.a, hat.id)!);
    await d.run(5 * MINUTE, () => writes(f.b).length > 0);
    await d.run(MINUTE);
    expect(writes()).toMatchObject([{ operation: "SyncPilotVariantsCreate", shop: f.b }]);
    const created = fake.get(f.b, copy.id)!.variants.find((v) => v.options[0][1] === "XL")!;
    expect(created).toMatchObject({ sku: "HAT-XL", price: "14.00", tracked: true });
    const row = await prisma.variantMapping.findFirstOrThrow({
      where: { productMappingId: link.id, sourceVariantGid: xl.id },
    });
    expect(row).toMatchObject({ state: "ACTIVE", targetVariantGid: created.id });
    expect(await prisma.skuClaim.count({ where: { productMappingId: link.id } })).toBe(0);
    // A price changed in the copy crosses to the origin.
    const m = fake.get(f.b, copy.id)!.variants.find((v) => v.options[0][1] === "M")!;
    fake.editVariant(f.b, copy.id, m.id, { price: "11.50" });
    await fake.deliverProduct(f.b, fake.get(f.b, copy.id)!);
    await d.run(5 * MINUTE, () => writes(f.a).length > 0);
    await d.run(MINUTE);
    expect(writes(f.a)).toMatchObject([
      { operation: "SyncPilotVariantsUpdate", variables: { variants: [{ price: "11.50" }] } },
    ]);
    expect(fake.get(f.a, hat.id)!.variants.find((v) => v.options[0][1] === "M")!.price).toBe(
      "11.50",
    );
    // A variant removed in the origin is removed in the copy: deletes on, the direction
    // approved at Start.
    const s = fake.get(f.a, hat.id)!.variants.find((v) => v.options[0][1] === "S")!;
    const sRow = await prisma.variantMapping.findFirstOrThrow({
      where: { productMappingId: link.id, sourceVariantGid: s.id },
    });
    fake.removeVariant(f.a, hat.id, s.id);
    await fake.deliverProduct(f.a, fake.get(f.a, hat.id)!);
    await d.run(5 * MINUTE, () => writes().some((w) => w.operation === "SyncPilotVariantsDelete"));
    await d.run(MINUTE);
    expect(writes().filter((w) => w.operation === "SyncPilotVariantsDelete")).toMatchObject([
      { shop: f.b, variables: { variantsIds: [sRow.targetVariantGid] } },
    ]);
    expect((await prisma.variantMapping.findUniqueOrThrow({ where: { id: sRow.id } })).state).toBe(
      "REMOVED",
    );
    expect(fake.get(f.b, copy.id)!.variants.map((v) => v.options[0][1]).sort()).toEqual(["M", "XL"]);
    expect(writes()).toHaveLength(3);
  });
});
