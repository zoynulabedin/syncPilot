import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { letGuardThrough } from "../../../app/services/product-actions.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake, VARIANT_MUTATIONS } from "./fake-variants";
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

const updates = () => fake.mutations("SyncPilotVariantsUpdate");

describe.skipIf(!process.env.TEST_DATABASE_URL)("variant fields", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    // Each read and write used its own store, and nothing was deleted.
    expect(fake.crossed()).toEqual([]);
    expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("a price changed on one side crosses, in one write, and nothing follows the echo", async () => {
    const f = await variantPair();
    const { a, b } = await twins(clock, f);
    fake.calls = [];
    await fake.editVariant(f.a, a.id, "M", { price: "12.50" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("12.50");
    expect(fake.variantOf(f.b, b.id, "L")!.price).toBe("10.00");
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatchObject({
      shop: f.b,
      variables: {
        productId: b.id,
        variants: [{ id: fake.variantOf(f.b, b.id, "M")!.id, price: "12.50" }],
      },
    });
    // The echo from B read B once and stopped: no write went back to A.
    expect(fake.calls.filter((c) => VARIANT_MUTATIONS.has(c.operation) && c.shop === f.a)).toEqual([]);
  });

  it("a price changed on both sides is decided by ProductVariant.updatedAt and logged APPROXIMATE", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f);
    // B's variant changes last; A's product changes last. The variant's own time decides.
    await fake.editVariant(f.b, b.id, "M", { price: "13.00", updatedAt: fake.time + 60_000 }, false);
    await fake.editVariant(f.a, a.id, "M", { price: "12.00" }, false);
    await fake.edit(f.a, a.id, { vendor: "Later in A" });
    await settle(clock, f);
    expect(fake.variantOf(f.a, a.id, "M")!.price).toBe("13.00");
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("13.00");
    expect(fake.get(f.b, b.id)!.vendor).toBe("Later in A");
    const logged = (await conflicts(saved.id, "AUTO_OVERWRITE")).filter(
      (row) => row.field === "price" && row.resolution === "AUTO_NEWEST",
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      sourceValue: "12.00",
      targetValue: "13.00",
      status: "RESOLVED",
      details: expect.objectContaining({
        clock: "APPROXIMATE",
        winner: "B",
        landed: true,
        variant: expect.any(String),
      }),
    });
  });

  it("a manual link's winning price crosses to the losing store, logged once as OWNER_LINK", async () => {
    const f = await variantPair();
    const a = fake.product(f.a, [{ size: "M", sku: "HAT-M", price: "15.00" }], {}, { location: f.location.A, available: 4 });
    const b = fake.product(f.b, [{ size: "M", sku: "HAT-M", price: "11.00" }], { handle: a.handle }, { location: f.location.B, available: 4 });
    const saved = await link(f, a, b, f.a);
    const logged = (await conflicts(saved.id, "AUTO_OVERWRITE")).filter((r) => r.field === "price");
    expect(logged).toMatchObject([
      { resolution: "OWNER_LINK", sourceValue: "15.00", targetValue: "11.00" },
    ]);
    const [row] = await variantRows(saved.id);
    expect(row.baseA).toMatchObject({ price: "11.00", sku: "HAT-M" });
    expect(row.baseB).toMatchObject({ price: "11.00", sku: "HAT-M" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("15.00");
    expect(fake.variantOf(f.a, a.id, "M")!.price).toBe("15.00");
    expect(fake.mutations().every((call) => call.shop === f.b)).toBe(true);
  });

  it("sku and barcodes cross through inventoryItem and barcodes, never the deprecated barcode", async () => {
    const f = await variantPair();
    const { a, b } = await twins(clock, f, ["M"]);
    await fake.editVariant(f.a, a.id, "M", {
      sku: "RENAMED-M",
      barcodes: [
        { value: "0123456789012", type: "EAN" },
        { value: "042100005264", type: null },
      ],
    });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")).toMatchObject({
      sku: "RENAMED-M",
      barcodes: [
        { value: "0123456789012", type: "EAN" },
        { value: "042100005264", type: null },
      ],
    });
    const sent = updates()[0].variables.variants as Record<string, unknown>[];
    expect(sent[0]).toMatchObject({
      inventoryItem: { sku: "RENAMED-M" },
      barcodes: [{ value: "0123456789012", type: "EAN" }, { value: "042100005264" }],
    });
    expect(sent[0]).not.toHaveProperty("barcode");
  });

  it("a suspicious price holds, while the rest of the variant still syncs, and Let these through releases it", async () => {
    const f = await variantPair();
    await limit(f, { SUSPICIOUS_PRICES: 0 });
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    await fake.editVariant(f.a, a.id, "M", { price: "0.00", sku: "ZERO-M" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")).toMatchObject({ price: "10.00", sku: "ZERO-M" });
    expect((await holdsOf(f))["SUSPICIOUS_PRICES:A"]).toMatchObject({
      held: true,
      links: [saved.id],
    });
    // A compare-at price set in the same edit is not suspicious; another link's cut crosses.
    const other = await twins(clock, f, ["S"]);
    await fake.editVariant(f.a, other.a.id, "S", { price: "4.00", compareAtPrice: "10.00" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, other.b.id, "S")!.price).toBe("4.00");
    const { links } = await letGuardThrough(owner(f), {
      kind: "SUSPICIOUS_PRICES",
      side: "A",
    });
    expect(links).toBe(1);
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("0.00");
  });

  it("prices changed over the limit hold that kind from that side; Let these through gives the held link its pass", async () => {
    const f = await variantPair();
    await limit(f, { PRICES: 2 });
    const { a, b } = await twins(clock, f, ["S", "M", "L"]);
    for (const size of ["S", "M", "L"])
      await fake.editVariant(f.a, a.id, size, { price: "11.00" }, size === "L");
    await settle(clock, f);
    expect(b.variants.map((v) => fake.variantOf(f.b, b.id, v.options[0].value)!.price)).toEqual([
      "10.00",
      "10.00",
      "10.00",
    ]);
    expect((await holdsOf(f))["PRICES:A"]).toMatchObject({ held: true, count: 3 });
    // A price from the other side is another direction, and still flows.
    await fake.editVariant(f.b, b.id, "S", { price: "9.00" });
    await settle(clock, f);
    expect(fake.variantOf(f.a, a.id, "S")!.price).toBe("9.00");
    await letGuardThrough(owner(f), { kind: "PRICES", side: "A" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("11.00");
    expect(fake.variantOf(f.b, b.id, "L")!.price).toBe("11.00");
  });

  it("with INVENTORY off, an edit that turns tracking on and changes the title: the title crosses and tracking waits", async () => {
    switches({ INVENTORY: false });
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"], {
      fields: { tracked: false },
    });
    await fake.editVariant(f.a, a.id, "M", { tracked: true }, false);
    await fake.edit(f.a, a.id, { title: "Tracked hat" });
    await settle(clock, f);
    expect(fake.get(f.b, b.id)!.title).toBe("Tracked hat");
    expect(fake.variantOf(f.b, b.id, "M")!.tracked).toBe(false);
    expect(
      fake.calls.some((call) => JSON.stringify(call.variables).includes('"tracked"')),
    ).toBe(false);
    expect(
      await prisma.auditEvent.count({
        where: { resourceId: saved.id, action: "WOULD_WRITE" },
      }),
    ).toBeGreaterThan(0);
    // The dirty row waits, as for a held kind.
    const dirty = await prisma.dirtyResource.findFirstOrThrow({
      where: { gid: a.id, shopDomain: f.a },
    });
    expect(dirty.processedVersion).toBeLessThan(dirty.version);
  });

  it("a write whose response is lost is resolved by the next pass from B's read, and not sent twice", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    fake.fault("SyncPilotVariantsUpdate", { kind: "lostResponse" });
    await fake.editVariant(f.a, a.id, "M", { price: "21.00" });
    await settle(clock, f);
    expect(fake.variantOf(f.b, b.id, "M")!.price).toBe("21.00");
    expect(updates()).toHaveLength(1);
    const intents = await prisma.writeIntent.findMany({
      where: { productMappingId: saved.id, kind: "VARIANTS" },
    });
    expect(intents.map((intent) => intent.status)).toEqual(["APPLIED"]);
    const [row] = await variantRows(saved.id);
    expect(row.baseA).toMatchObject({ price: "21.00" });
    expect(row.baseB).toMatchObject({ price: "21.00" });
  });
});
