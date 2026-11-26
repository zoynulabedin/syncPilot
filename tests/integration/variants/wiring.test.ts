import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import {
  deleteVariantNow,
  keepVariant,
  withdrawDeleteDirection,
} from "../../../app/services/delete-flow.server";
import { skuGuard } from "../../../app/services/first-copy.server";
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
  owner,
  settle,
  switches,
  twins,
  variantPair,
  variantRows,
} from "./harness";

/**
 * Package 5 wired to packages 4 and 7 (WPAS-v2 5.1, 5.2 f, 5.4 Variants step 4, 5.5):
 * a variant create claims its SKUs as a copy does, a rewrite above 100 variants is
 * asynchronous and polled, and a DELETE_HELD variant row takes Delete now and Keep it
 * under both delete gates.
 */
vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-variants");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
    budgetBelowHalf: () => false,
  };
});

const row = (id: string) => prisma.variantMapping.findUniqueOrThrow({ where: { id } });
const liveKeys = async (rowId: string) =>
  (await keysOf(rowId)).filter((key) => key.state !== "RETIRED");

describe.skipIf(!process.env.TEST_DATABASE_URL)("variants wired to the copy and the deletes", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    variantHooks.effect = undefined;
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("a variant create claims its SKUs while it is in flight, as a copy does, so the SKU guard holds a product with that SKU; the claim goes with the create", async () => {
    const f = await variantPair();
    const { a, link: saved } = await twins(clock, f, ["M"]);
    let seen: { claims: { sku: string; originShop: string }[]; verdict: unknown } | null = null;
    variantHooks.effect = async (point, kind) => {
      if (point !== "intent-committed" || kind !== "create" || seen) return;
      const claims = await prisma.skuClaim.findMany({ where: { productMappingId: saved.id } });
      // A product in B with that SKU, classified while the create runs.
      const { verdict } = await skuGuard({
        workspaceId: f.workspaceId,
        pair: f.pair,
        side: "B",
        skus: ["HAT-XL"],
        own: { gids: [] },
      });
      seen = { claims, verdict };
    };
    await fake.addVariant(f.a, a.id, { size: "XL", sku: "HAT-XL" });
    await settle(clock, f);
    expect(seen).toMatchObject({
      claims: [{ sku: "HAT-XL", originShop: f.a }],
      verdict: { action: "HOLD", code: "SKU_AMBIGUOUS" },
    });
    expect(fake.mutations("SyncPilotVariantsCreate")).toHaveLength(1);
    expect(await prisma.skuClaim.count({ where: { productMappingId: saved.id } })).toBe(0);
  });

  it("\"Use store A's\" above 100 variants runs synchronous: false and polls SyncPilotProductOperation, once still running", async () => {
    const f = await variantPair();
    await approve(f, "A");
    const sizes = Array.from({ length: 101 }, (_, i) => `V${i + 1}`);
    const { a, b, link: saved } = await twins(clock, f, sizes, { fields: { tracked: false } });
    await fake.renameValue(f.a, a.id, "V1", "Big");
    await settle(clock, f);
    expect((await conflicts(saved.id, "STRUCTURE_HOLD"))[0]).toMatchObject({ status: "OPEN" });
    const ids = fake.get(f.b, b.id)!.variants.map((v) => v.id).sort();
    fake.operationPolls = 1;
    switches({ DELETE: true });
    await useStoreStructure(owner(f), { linkId: saved.id, use: "A" });
    await settle(clock, f);
    const rewrites = fake.mutations("SyncPilotStructureRewrite");
    expect(rewrites).toHaveLength(1);
    expect(rewrites[0].variables.synchronous).toBe(false);
    expect(
      fake.calls.filter((call) => call.operation === "SyncPilotProductOperation").length,
    ).toBeGreaterThanOrEqual(2);
    const after = fake.get(f.b, b.id)!;
    expect(after.options[0].values).toContain("Big");
    expect(after.variants.map((v) => v.id).sort()).toEqual(ids);
    expect((await conflicts(saved.id, "STRUCTURE_HOLD"))[0]).toMatchObject({
      status: "RESOLVED",
      resolution: "USE_A",
    });
    const intent = await prisma.writeIntent.findFirstOrThrow({
      where: { productMappingId: saved.id, kind: "STRUCTURE" },
    });
    expect(intent).toMatchObject({ status: "APPLIED", operationId: expect.any(String) });
  }, 120_000);

  describe("a DELETE_HELD variant row (5.4 Variants step 4)", () => {
    async function held() {
      const f = await variantPair();
      const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
      const l = fake.variantOf(f.b, b.id, "L")!;
      const rowL = (await variantRows(saved.id)).find((r) => r.targetVariantGid === l.id)!;
      await fake.deleteVariant(f.a, a.id, "L");
      await settle(clock, f);
      expect((await row(rowL.id)).state).toBe("DELETE_HELD");
      return { f, a, b, saved, l, rowL };
    }

    it("Delete now needs both gates open now; then it removes the variant that stayed, and the row is REMOVED with its keys retired", async () => {
      const { f, b, rowL, l } = await held();
      await expect(deleteVariantNow(owner(f), { rowId: rowL.id })).rejects.toMatchObject({
        code: "DELETES_CLOSED",
      });
      switches({ DELETE: true });
      await expect(deleteVariantNow(owner(f), { rowId: rowL.id })).rejects.toMatchObject({
        code: "DELETES_CLOSED",
      });
      await approve(f, "A");
      await deleteVariantNow(owner(f), { rowId: rowL.id });
      await settle(clock, f);
      expect(fake.mutations("SyncPilotVariantsDelete")).toMatchObject([
        { shop: f.b, variables: { variantsIds: [l.id] } },
      ]);
      expect(fake.variantOf(f.b, b.id, "L")).toBeUndefined();
      expect((await row(rowL.id)).state).toBe("REMOVED");
      expect(await liveKeys(rowL.id)).toEqual([]);
      expect(
        await prisma.auditEvent.count({
          where: { action: "VARIANT_DELETE_NOW", resourceId: rowL.id },
        }),
      ).toBe(1);
    });

    it("Keep it creates the variant again in the store that removed it, from the one that stayed, and the row returns to ACTIVE with keys seeding from it", async () => {
      const { f, a, rowL, l } = await held();
      switches({ AUTOMATIC: false });
      await keepVariant(owner(f), { rowId: rowL.id });
      await settle(clock, f);
      const [create] = fake.mutations("SyncPilotVariantsCreate");
      expect(create).toMatchObject({
        shop: f.a,
        variables: {
          productId: a.id,
          variants: [{ optionValues: [{ optionName: "Size", name: "L" }] }],
        },
      });
      const again = fake.variantOf(f.a, a.id, "L")!;
      expect(again).toMatchObject({ sku: l.sku });
      expect(await row(rowL.id)).toMatchObject({
        state: "ACTIVE",
        sourceVariantGid: again.id,
        targetVariantGid: l.id,
      });
      const keys = await liveKeys(rowL.id);
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({ seedSide: "B" });
      expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
    });

    it("a held row missing on both sides becomes REMOVED and retires its keys", async () => {
      const { f, b, rowL } = await held();
      expect(await liveKeys(rowL.id)).toHaveLength(1);
      await fake.deleteVariant(f.b, b.id, "L");
      await settle(clock, f);
      expect((await row(rowL.id)).state).toBe("REMOVED");
      expect(await liveKeys(rowL.id)).toEqual([]);
      expect(fake.mutations()).toEqual([]);
    });

    it("a variant removal obeys a withdrawn direction: it holds, and nothing is deleted", async () => {
      switches({ DELETE: true });
      const f = await variantPair();
      await approve(f, "A");
      const { a, b, link: saved } = await twins(clock, f, ["M", "L"]);
      await withdrawDeleteDirection(owner(f), { direction: "A_TO_B" });
      const l = fake.variantOf(f.b, b.id, "L")!;
      await fake.deleteVariant(f.a, a.id, "L");
      await settle(clock, f);
      expect(fake.mutations("SyncPilotVariantsDelete")).toEqual([]);
      expect(fake.variantOf(f.b, b.id, "L")).toBeDefined();
      const rowL = (await variantRows(saved.id)).find((r) => r.targetVariantGid === l.id)!;
      expect(rowL.state).toBe("DELETE_HELD");
    });

    it("an owner of another workspace gets 404 for the row, and a row that is not held is refused", async () => {
      const { f, rowL, saved } = await held();
      const other = await variantPair();
      await expect(keepVariant(owner(other), { rowId: rowL.id })).rejects.toMatchObject({
        status: 404,
      });
      await expect(deleteVariantNow(owner(other), { rowId: rowL.id })).rejects.toMatchObject({
        status: 404,
      });
      const active = (await variantRows(saved.id)).find((r) => r.state === "ACTIVE")!;
      await expect(keepVariant(owner(f), { rowId: active.id })).rejects.toMatchObject({
        code: "VARIANT_STATE",
      });
      await expect(
        keepVariant({ ...owner(f), role: "STAFF" as never }, { rowId: rowL.id }),
      ).rejects.toBeTruthy();
    });
  });
});
