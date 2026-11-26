import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { SyncError } from "../../../app/domain/sync";
import {
  useStoreStructure,
  variantHooks,
} from "../../../app/services/variant-pass.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-variants";
import {
  approve,
  conflicts,
  keysOf,
  level,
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

/**
 * A variant write whose outcome the pass never learned (5.4 Uncertain outcome): the
 * response lost, or the worker stopped between the effects of one mutation. The next
 * pass books what landed as step 3 would have, and never sends it twice. Then a read
 * that lags the app's own create: nothing is removed on its word alone.
 */
type Point = "mutation-returned" | "bases-committed";
type Kind = "update" | "create" | "delete" | "rewrite";
/** The worker stops once, at this point of this kind of mutation; the job runs again. */
function crashOnce(point: Point, kind: Kind) {
  let crashed = false;
  variantHooks.effect = (at, what) => {
    if (crashed || at !== point || what !== kind) return;
    crashed = true;
    throw new SyncError("UNKNOWN_OUTCOME", "The worker stopped here.", true);
  };
}
const pending = (linkId: string) =>
  prisma.writeIntent.count({ where: { productMappingId: linkId, status: "PENDING" } });

describe.skipIf(!process.env.TEST_DATABASE_URL)("uncertain variant writes", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    variantHooks.effect = undefined;
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  for (const how of ["its response lost", "the worker stopping after it returned"] as const)
    it(`a create, ${how}, is booked from what was sent: the origin's later edit crosses, nothing goes back, and its stock seeds from the origin`, async () => {
      const f = await variantPair();
      const { a, b, link: saved } = await twins(clock, f, ["M"]);
      const xl = await fake.addVariant(f.a, a.id, { size: "XL", sku: "HAT-XL", price: "14.00" });
      fake.stock.stock(f.a, xl.item, f.location.A, 7, { product: a.id });
      if (how === "its response lost")
        fake.fault("SyncPilotVariantsCreate", { kind: "lostResponse" });
      else crashOnce("mutation-returned", "create");
      // A person edits A's XL after the pass read it, while the create is on its way.
      fake.before = (call) => {
        if (call.operation !== "SyncPilotVariantsCreate") return;
        fake.before = undefined;
        const variant = fake.variantOf(f.a, a.id, "XL")!;
        variant.price = "15.00";
        variant.updatedAt = fake.tick();
      };
      await settle(clock, f);
      const copy = fake.variantOf(f.b, b.id, "XL")!;
      expect(fake.mutations("SyncPilotVariantsCreate")).toHaveLength(1);
      expect(copy.price).toBe("15.00");
      expect(fake.variantOf(f.a, a.id, "XL")!.price).toBe("15.00");
      expect(fake.mutations().filter((m) => m.shop === f.a)).toEqual([]);
      expect(
        (await conflicts(saved.id, "AUTO_OVERWRITE")).filter((c) => c.field === "price"),
      ).toEqual([]);
      const row = (await variantRows(saved.id)).find((r) => r.sourceVariantGid === xl.id)!;
      expect(row).toMatchObject({ state: "ACTIVE", targetVariantGid: copy.id });
      const keys = await keysOf(row.id);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({ seedSide: "A", seedKnownOther: 0, state: "ACTIVE", agreed: 7 });
      expect(level(f.b, copy.item, f.location.B)).toBe(7);
      expect(level(f.a, xl.item, f.location.A)).toBe(7);
      expect(await pending(saved.id)).toBe(0);
    });

  for (const how of [
    "its response lost",
    "the worker stopping after it returned",
    "the worker stopping after its bases",
  ] as const)
    it(`tracking turned on in A at 40, the app's write to B with ${how}: the key seeds from A, 40/40`, async () => {
      const f = await variantPair();
      const { a, b, link: saved } = await twins(clock, f, ["M"], {
        fields: { tracked: false },
      });
      const [row] = await variantRows(saved.id);
      const variant = fake.variantOf(f.a, a.id, "M")!;
      fake.stock.stock(f.a, variant.item, f.location.A, 40, { product: a.id });
      if (how === "its response lost")
        fake.fault("SyncPilotVariantsUpdate", { kind: "lostResponse" });
      else
        crashOnce(
          how === "the worker stopping after it returned" ? "mutation-returned" : "bases-committed",
          "update",
        );
      await fake.editVariant(f.a, a.id, "M", { tracked: true });
      await settle(clock, f);
      const copy = fake.variantOf(f.b, b.id, "M")!;
      expect(copy.tracked).toBe(true);
      expect(fake.mutations("SyncPilotVariantsUpdate")).toHaveLength(1);
      const keys = await keysOf(row.id);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({ seedSide: "A", state: "ACTIVE", agreed: 40 });
      expect(keys[0].sides.map((s) => s.status)).not.toContain("HELD_BASELINE");
      expect(level(f.a, variant.item, f.location.A)).toBe(40);
      expect(level(f.b, copy.item, f.location.B)).toBe(40);
      expect(await pending(saved.id)).toBe(0);
    });

  for (const how of ["its response lost", "the worker stopping after it returned"] as const)
    it(`"Use store A's", ${how}, is booked from what was sent and never sent twice: the new variant keeps its id and seeds from A, and the hold closes`, async () => {
      const f = await variantPair();
      await approve(f, "A");
      const { a, b, link: saved } = await twins(clock, f, ["M", "L"], { stock: 6 });
      await fake.renameValue(f.a, a.id, "L", "Large");
      await settle(clock, f);
      const xl = await fake.addVariant(f.a, a.id, { size: "XL", sku: "XL-1" });
      fake.stock.stock(f.a, xl.item, f.location.A, 4, { product: a.id });
      await settle(clock, f);
      switches({ DELETE: true });
      if (how === "its response lost")
        fake.fault("SyncPilotStructureRewrite", { kind: "lostResponse" });
      else crashOnce("mutation-returned", "rewrite");
      await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
      await settle(clock, f);
      expect(fake.mutations("SyncPilotStructureRewrite")).toHaveLength(1);
      const after = fake.get(f.b, b.id)!;
      expect(after.variants.map((v) => v.options[0].value).sort()).toEqual(["Large", "M", "XL"]);
      const copy = fake.variantOf(f.b, b.id, "XL")!;
      expect(
        (await conflicts(saved.id, "STRUCTURE_HOLD")).map((c) => [c.status, c.resolution]),
      ).toEqual([["RESOLVED", "USE_A"]]);
      const row = (await variantRows(saved.id)).find((r) => r.sourceVariantGid === xl.id)!;
      expect(row).toMatchObject({ state: "ACTIVE", targetVariantGid: copy.id });
      const [key] = await keysOf(row.id);
      expect(key).toMatchObject({ seedSide: "A", seedKnownOther: 0, agreed: 4 });
      expect(level(f.b, copy.item, f.location.B)).toBe(4);
      for (const variant of after.variants.filter((v) => v.id !== copy.id))
        expect(level(f.b, variant.item, f.location.B)).toBe(6);
      expect(await pending(saved.id)).toBe(0);
    });

  for (const how of ["its response lost", "the worker stopping after it returned"] as const)
    it(`a removal, ${how}, is found gone by the next read and never sent twice: the row is REMOVED, its keys retired, and its overwrite row landed`, async () => {
      switches({ DELETE: true });
      const f = await variantPair();
      await approve(f, "A");
      const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
      const rowL = (await variantRows(saved.id)).find(
        (r) => r.targetVariantGid === fake.variantOf(f.b, b.id, "L")!.id,
      )!;
      await fake.editVariant(f.b, b.id, "L", { price: "99.00" }, false);
      if (how === "its response lost")
        fake.fault("SyncPilotVariantsDelete", { kind: "lostResponse" });
      else crashOnce("mutation-returned", "delete");
      await fake.deleteVariant(f.a, a.id, "L");
      await settle(clock, f);
      expect(fake.mutations("SyncPilotVariantsDelete")).toHaveLength(1);
      expect(fake.variantOf(f.b, b.id, "L")).toBeUndefined();
      expect(
        (await prisma.variantMapping.findUniqueOrThrow({ where: { id: rowL.id } })).state,
      ).toBe("REMOVED");
      expect((await keysOf(rowL.id)).every((key) => key.state === "RETIRED")).toBe(true);
      const logged = (await conflicts(saved.id, "AUTO_OVERWRITE")).filter(
        (c) => c.resolution === "REMOVAL_WINS",
      );
      expect(logged).toHaveLength(1);
      expect(logged[0].details).toMatchObject({ landed: true });
      expect(await pending(saved.id)).toBe(0);
    });

  /** B's variant reads, and its `nodes` reads, miss the app's new copy this many times. */
  function lagReads(f: { b: string }, times: { variants: number; nodes: number }) {
    const original = fake.request.bind(fake);
    const seen = { created: undefined as string | undefined, variants: 0, nodes: 0 };
    (fake as unknown as { request: typeof fake.request }).request = async (
      shop,
      document,
      variables = {},
      options = {},
    ) => {
      const answer = (await original(shop, document, variables, options)) as {
        productVariantsBulkCreate?: { productVariants?: { id: string }[] };
        product?: { variants: { nodes: { id: string }[] } };
        nodes?: ({ id: string } | null)[];
      };
      if (document.includes("SyncPilotVariantsCreate"))
        seen.created ??= answer.productVariantsBulkCreate?.productVariants?.[0]?.id;
      if (!seen.created || shop !== f.b) return answer;
      if (seen.variants < times.variants && document.includes("query SyncPilotProductVariants")) {
        seen.variants++;
        const copy = JSON.parse(JSON.stringify(answer)) as typeof answer;
        copy.product!.variants.nodes = copy.product!.variants.nodes.filter(
          (node) => node.id !== seen.created,
        );
        return copy;
      }
      if (seen.nodes < times.nodes && document.includes("query SyncPilotProductExists")) {
        seen.nodes++;
        return {
          ...answer,
          nodes: answer.nodes!.map((node) => (node?.id === seen.created ? null : node)),
        };
      }
      return answer;
    };
    return {
      seen,
      restore: () => {
        (fake as unknown as { request: typeof fake.request }).request = original;
      },
    };
  }

  it("a variant missing from one read of B, right after the app created it there, is confirmed by nodes first: nothing is held, and its next edit crosses", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    const lag = lagReads(f, { variants: 1, nodes: 0 });
    try {
      await fake.addVariant(f.a, a.id, { size: "XL", sku: "HAT-XL" });
      await settle(clock, f);
      expect(lag.seen.variants).toBe(1);
      const rows = await variantRows(saved.id);
      expect(rows.map((r) => r.state)).toEqual(["ACTIVE", "ACTIVE"]);
      await fake.editVariant(f.a, a.id, "XL", { price: "33.00" });
      await settle(clock, f);
      expect(fake.variantOf(f.b, b.id, "XL")!.price).toBe("33.00");
      expect(fake.variantOf(f.b, b.id, "XL")!.id).toBe(lag.seen.created);
    } finally {
      lag.restore();
    }
  });

  it("a DELETE_HELD row whose two variants are both live again, after a read and a nodes read both lagged, returns to ACTIVE at B's next delivery", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"]);
    const lag = lagReads(f, { variants: 1, nodes: 1 });
    try {
      await fake.addVariant(f.a, a.id, { size: "XL", sku: "HAT-XL" });
      await settle(clock, f);
      expect(lag.seen).toMatchObject({ variants: 1, nodes: 1 });
      const held = (await variantRows(saved.id)).find(
        (r) => r.targetVariantGid === lag.seen.created,
      )!;
      expect(held.state).toBe("DELETE_HELD");
      // B's next delivery, with nothing changed in B, shows the variant still there.
      await fake.edit(f.b, b.id, {});
      await settle(clock, f);
      expect(
        (await prisma.variantMapping.findUniqueOrThrow({ where: { id: held.id } })).state,
      ).toBe("ACTIVE");
      expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
      await fake.editVariant(f.a, a.id, "XL", { price: "33.00" });
      await settle(clock, f);
      expect(fake.variantOf(f.b, b.id, "XL")!.price).toBe("33.00");
    } finally {
      lag.restore();
    }
  });

  it("a variant every read of B keeps missing, though nodes shows it, is never removed: three more reads, then the pass leaves it", async () => {
    const f = await variantPair();
    const { a, link: saved } = await twins(clock, f, ["M"]);
    const lag = lagReads(f, { variants: Infinity, nodes: 0 });
    try {
      await fake.addVariant(f.a, a.id, { size: "XL", sku: "HAT-XL" });
      await settle(clock, f);
      expect(lag.seen.variants).toBe(4);
      expect((await variantRows(saved.id)).map((r) => r.state)).toEqual(["ACTIVE", "ACTIVE"]);
      expect(
        await prisma.syncAttempt.count({
          where: { errorCode: "VARIANT_READ_LAG", job: { linkId: saved.id } },
        }),
      ).toBe(3);
      expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    } finally {
      lag.restore();
    }
  });

  it("tracking turned on in A, the tracking write's response lost and then a price write's too: the key still seeds from A, 40/40", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"], {
      fields: { tracked: false },
    });
    const [row] = await variantRows(saved.id);
    const variant = fake.variantOf(f.a, a.id, "M")!;
    fake.stock.stock(f.a, variant.item, f.location.A, 40, { product: a.id });
    fake.fault("SyncPilotVariantsUpdate", { kind: "lostResponse" });
    fake.fault("SyncPilotVariantsUpdate", { kind: "lostResponse" });
    // A person changes A's price while the tracking write is on its way.
    fake.before = (call) => {
      if (call.operation !== "SyncPilotVariantsUpdate") return;
      fake.before = undefined;
      variant.price = "12.00";
      variant.updatedAt = fake.tick();
    };
    await fake.editVariant(f.a, a.id, "M", { tracked: true });
    await settle(clock, f);
    const copy = fake.variantOf(f.b, b.id, "M")!;
    expect(copy).toMatchObject({ tracked: true, price: "12.00" });
    expect(fake.mutations("SyncPilotVariantsUpdate")).toHaveLength(2);
    const keys = await keysOf(row.id);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ seedSide: "A", state: "ACTIVE", agreed: 40 });
    expect(level(f.b, copy.item, f.location.B)).toBe(40);
  });

  it("tracking turned on in A at 40 while B holds an old 15: the key opened with the app's write takes B's number, and B is written to 40", async () => {
    const f = await variantPair();
    const { a, b, link: saved } = await twins(clock, f, ["M"], {
      fields: { tracked: false },
    });
    const [row] = await variantRows(saved.id);
    const variant = fake.variantOf(f.a, a.id, "M")!;
    const copy = fake.variantOf(f.b, b.id, "M")!;
    fake.stock.stock(f.a, variant.item, f.location.A, 40, { product: a.id });
    fake.stock.stock(f.b, copy.item, f.location.B, 15, { product: b.id });
    fake.stock.store(f.b).items.get(copy.item)!.tracked = false;
    await fake.editVariant(f.a, a.id, "M", { tracked: true });
    await settle(clock, f);
    const [key] = await keysOf(row.id);
    expect(key).toMatchObject({ seedSide: "A", seedKnownOther: 15, state: "ACTIVE", agreed: 40 });
    expect(level(f.b, copy.item, f.location.B)).toBe(40);
    expect(level(f.a, variant.item, f.location.A)).toBe(40);
  });

  it("a rewrite whose response was lost is booked even when a variant it matched is gone from store A by the next pass; A's removal then reaches B", async () => {
    const f = await variantPair();
    await approve(f, "A");
    const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
    await fake.renameValue(f.a, a.id, "L", "Large");
    await settle(clock, f);
    await fake.addVariant(f.a, a.id, { size: "XL" });
    await settle(clock, f);
    switches({ DELETE: true });
    fake.fault("SyncPilotStructureRewrite", { kind: "lostResponse" });
    fake.before = async (call) => {
      if (call.operation !== "SyncPilotStructureRewrite") return;
      fake.before = undefined;
      await fake.deleteVariant(f.a, a.id, "M", false);
    };
    await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    await settle(clock, f);
    expect(fake.mutations("SyncPilotStructureRewrite")).toHaveLength(1);
    expect(
      (await conflicts(saved.id, "STRUCTURE_HOLD")).map((c) => [c.status, c.resolution]),
    ).toEqual([["RESOLVED", "USE_A"]]);
    expect(fake.get(f.b, b.id)!.variants.map((v) => v.options[0].value).sort()).toEqual([
      "Large",
      "XL",
    ]);
    expect(await pending(saved.id)).toBe(0);
  });
});
