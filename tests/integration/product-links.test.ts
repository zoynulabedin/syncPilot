import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../app/db.server";
import {
  deleteMapping,
  saveMapping,
} from "../../app/services/control-plane.server";
import {
  gid,
  mappedLocation,
  syncingPair,
  type Pair,
} from "./two-way-fixtures";

type Variant = {
  id: string;
  options: [string, string][];
  item: string;
  tracked: boolean;
};
/** Each store's products and stock as Shopify would answer them, by shop. */
const store = vi.hoisted(() => ({
  products: new Map<string, Map<string, Variant[]>>(),
  levels: new Map<string, Map<string, number | null>>(),
  calls: [] as {
    shop: string;
    operation: string;
    variables: Record<string, unknown>;
  }[],
}));
vi.mock("../../app/services/shopify-client.server", () => ({
  shopifyRequest: vi.fn(
    async (shop: string, doc: string, variables: Record<string, unknown>) => {
      const operation = /(?:query|mutation)\s+(\w+)/.exec(doc)?.[1] ?? "";
      store.calls.push({ shop, operation, variables });
      if (operation === "SyncPilotProductVariants") {
        const variants = store.products.get(shop)?.get(String(variables.id));
        if (!variants) return { product: null };
        return {
          product: {
            id: variables.id,
            variants: {
              nodes: variants.map((v) => ({
                id: v.id,
                selectedOptions: v.options.map(([name, value]) => ({
                  name,
                  value,
                })),
                inventoryItem: { id: v.item, tracked: v.tracked },
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      }
      // The product half of the link (package 3) reads each product's fields and media.
      if (operation === "SyncPilotProductCore") {
        const exists = store.products.get(shop)?.has(String(variables.id));
        return {
          shop: { myshopifyDomain: shop },
          product: exists
            ? {
                id: variables.id,
                title: "Hat",
                handle: "hat",
                status: "ACTIVE",
                descriptionHtml: "",
                vendor: "",
                productType: "",
                tags: [],
                updatedAt: "2026-11-01T00:00:00Z",
                seo: { title: null, description: null },
                category: null,
              }
            : null,
        };
      }
      if (operation === "SyncPilotProductMedia") {
        const exists = store.products.get(shop)?.has(String(variables.id));
        return {
          product: exists
            ? {
                id: variables.id,
                media: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              }
            : null,
        };
      }
      if (operation === "SyncPilotStockRead") {
        const levels = store.levels.get(`${shop}|${variables.locationId}`);
        return {
          nodes: (variables.itemIds as string[]).map((id) => {
            const available = levels?.get(id);
            return {
              id,
              tracked: true,
              inventoryLevel:
                available === undefined || available === null
                  ? null
                  : {
                      isActive: true,
                      location: { isActive: true },
                      quantities: [
                        { name: "available", quantity: available },
                        { name: "committed", quantity: 0 },
                      ],
                    },
            };
          }),
        };
      }
      throw new Error(`Unexpected synthetic operation ${operation}`);
    },
  ),
}));

const owner = (f: Pair) => ({
  shop: f.a,
  userId: "101",
  role: "OWNER" as const,
});
let n = 0;
/** A product in one store with variants for these option values. */
function product(shop: string, sizes: (string | [string, boolean])[]) {
  const id = gid("Product", `${++n}`);
  const variants = sizes.map((size, i) => {
    const [value, tracked] = Array.isArray(size) ? size : [size, true];
    return {
      id: gid("ProductVariant", `${n}${i}`),
      options: [["Size", value]] as [string, string][],
      item: gid("InventoryItem", `${n}${i}`),
      tracked,
    };
  });
  if (!store.products.has(shop)) store.products.set(shop, new Map());
  store.products.get(shop)!.set(id, variants);
  return { id, variants };
}
function stock(
  shop: string,
  location: string,
  item: string,
  available: number | null,
) {
  const key = `${shop}|${location}`;
  if (!store.levels.has(key)) store.levels.set(key, new Map());
  store.levels.get(key)!.set(item, available);
}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "linking products by hand",
  () => {
    beforeEach(() => {
      store.calls.length = 0;
    });
    afterAll(() => prisma.$disconnect());

    it("pairs variants by option values in pair orientation, and opens SEEDING keys with the winner and the other store's live number", async () => {
      const f = await syncingPair();
      const location = await mappedLocation(f);
      const a = product(f.a, ["S", "M", ["L", false], "XL"]);
      const b = product(f.b, ["M", "S", "L", "XXL"]);
      stock(f.b, location.targetLocationGid, b.variants[0].item, 7);
      stock(f.b, location.targetLocationGid, b.variants[1].item, null);
      // The form names store B first; the row still holds side A in its source columns.
      const link = await saveMapping(owner(f), {
        kind: "PRODUCT",
        sourceShop: f.b,
        targetShop: f.a,
        sourceGid: b.id,
        targetGid: a.id,
        winner: f.a,
      });
      expect(
        await prisma.productMapping.findUniqueOrThrow({
          where: { id: link.id },
        }),
      ).toMatchObject({
        sourceShopDomain: f.a,
        sourceProductGid: a.id,
        targetShopDomain: f.b,
        targetProductGid: b.id,
        state: "ACTIVE",
        createdBy: "MANUAL",
      });
      const variants = await prisma.variantMapping.findMany({
        where: { productMappingId: link.id },
      });
      expect(
        variants
          .map((row) => [row.sourceVariantGid, row.targetVariantGid])
          .sort(),
      ).toEqual(
        [
          [a.variants[0].id, b.variants[1].id],
          [a.variants[1].id, b.variants[0].id],
          [a.variants[2].id, b.variants[2].id],
        ].sort(),
      );
      const keys = await prisma.stockKey.findMany({
        where: { variantMappingId: { in: variants.map((row) => row.id) } },
        include: { sides: true },
      });
      // L is untracked in store A: no key for it.
      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(key).toMatchObject({
          state: "SEEDING",
          seedSide: "A",
          locationMappingId: location.id,
          storePairId: f.pair.id,
        });
        expect(key.wakeAt).not.toBeNull();
      }
      const known = (item: string) =>
        keys.find((key) => key.sides.some((side) => side.itemGid === item))!
          .seedKnownOther;
      expect(known(b.variants[0].item)).toBe(7);
      // A level that is not stocked is never a zero.
      expect(known(b.variants[1].item)).toBeNull();
      // Each product was read in its own store, and stock only in the losing store.
      for (const call of store.calls)
        if (
          [
            "SyncPilotProductVariants",
            "SyncPilotProductCore",
            "SyncPilotProductMedia",
          ].includes(call.operation)
        )
          expect(call.shop).toBe(call.variables.id === a.id ? f.a : f.b);
        else
          expect(call).toMatchObject({
            shop: f.b,
            variables: { locationId: location.targetLocationGid },
          });
      // The product half (package 3): one LinkSide per side.
      expect(
        await prisma.linkSide.count({ where: { productMappingId: link.id } }),
      ).toBe(2);
    });

    it("refuses a product already in a live link, and reuses a stopped row with new keys", async () => {
      const f = await syncingPair();
      const location = await mappedLocation(f);
      const a = product(f.a, ["M"]);
      const b = product(f.b, ["M"]);
      const input = {
        kind: "PRODUCT",
        sourceShop: f.a,
        targetShop: f.b,
        sourceGid: a.id,
        targetGid: b.id,
        winner: f.b,
      };
      const link = await saveMapping(owner(f), input);
      await expect(saveMapping(owner(f), input)).rejects.toMatchObject({
        code: "MAPPING_COLLISION",
        message: expect.stringContaining("active"),
      });
      const [firstKey] = await prisma.stockKey.findMany({
        where: { locationMappingId: location.id },
      });
      const queued = await prisma.syncJob.create({
        data: {
          workspaceId: f.workspaceId,
          policyId: "",
          sourceShop: f.a,
          targetShop: f.b,
          operation: "PRODUCT_PASS",
          linkId: link.id,
        },
      });
      // Stop syncing: the row stays, its variant rows and keys retire, its jobs end.
      await deleteMapping(owner(f), { kind: "PRODUCT", id: link.id });
      expect(
        await prisma.productMapping.findUniqueOrThrow({
          where: { id: link.id },
        }),
      ).toMatchObject({ state: "UNLINKED" });
      expect(
        await prisma.variantMapping.findMany({
          where: { productMappingId: link.id },
        }),
      ).toEqual([expect.objectContaining({ state: "REMOVED" })]);
      expect(
        await prisma.stockKey.findUniqueOrThrow({
          where: { id: firstKey.id },
          include: { sides: true },
        }),
      ).toMatchObject({
        state: "RETIRED",
        sides: [
          expect.objectContaining({ retiredAt: expect.any(Date) }),
          expect.objectContaining({ retiredAt: expect.any(Date) }),
        ],
      });
      expect(
        await prisma.syncJob.findUniqueOrThrow({ where: { id: queued.id } }),
      ).toMatchObject({ status: "CANCELLED" });
      // Linking again reuses the row and its variant row, with a fresh key.
      const again = await saveMapping(owner(f), input);
      expect(again.id).toBe(link.id);
      const keys = await prisma.stockKey.findMany({
        where: { locationMappingId: location.id },
        orderBy: { createdAt: "asc" },
      });
      expect(keys.map((key) => key.state)).toEqual(["RETIRED", "SEEDING"]);
      expect(keys[1]).toMatchObject({ seedSide: "B" });
      expect(
        await prisma.variantMapping.count({
          where: { productMappingId: link.id, state: "ACTIVE" },
        }),
      ).toBe(1);
    });

    it("writes nothing when a product is gone, the winner is missing, or a store is outside the pair", async () => {
      const f = await syncingPair();
      const other = await syncingPair();
      const a = product(f.a, ["M"]);
      const input = {
        kind: "PRODUCT",
        sourceShop: f.a,
        targetShop: f.b,
        sourceGid: a.id,
        targetGid: gid("Product", 999_999_999),
        winner: f.a,
      };
      await expect(saveMapping(owner(f), input)).rejects.toMatchObject({
        code: "PRODUCT_NOT_FOUND",
      });
      await expect(
        saveMapping(owner(f), { ...input, winner: undefined }),
      ).rejects.toMatchObject({ code: "WINNER_REQUIRED" });
      await expect(
        saveMapping(owner(f), { ...input, targetShop: other.b }),
      ).rejects.toMatchObject({ code: "STORE_NOT_AUTHORIZED" });
      expect(
        await prisma.productMapping.count({
          where: { workspaceId: f.workspaceId },
        }),
      ).toBe(0);
    });

    it("links a variant row by hand under its linked parent, with keys", async () => {
      const f = await syncingPair();
      const location = await mappedLocation(f);
      const a = product(f.a, ["M"]);
      const b = product(f.b, ["Medium"]);
      await saveMapping(owner(f), {
        kind: "PRODUCT",
        sourceShop: f.a,
        targetShop: f.b,
        sourceGid: a.id,
        targetGid: b.id,
        winner: f.a,
      });
      // Option values differ, so nothing paired by itself.
      expect(
        await prisma.variantMapping.count({
          where: { workspaceId: f.workspaceId },
        }),
      ).toBe(0);
      vi.mocked(
        (await import("../../app/services/shopify-client.server"))
          .shopifyRequest,
      )
        .mockImplementationOnce(async (shop: string) => ({
          nodes: [
            {
              id: shop === f.a ? a.variants[0].id : b.variants[0].id,
              product: { id: shop === f.a ? a.id : b.id },
              selectedOptions: [],
              inventoryItem: {
                id: shop === f.a ? a.variants[0].item : b.variants[0].item,
                tracked: true,
              },
            },
          ],
        }))
        .mockImplementationOnce(async (shop: string) => ({
          nodes: [
            {
              id: shop === f.a ? a.variants[0].id : b.variants[0].id,
              product: { id: shop === f.a ? a.id : b.id },
              selectedOptions: [],
              inventoryItem: {
                id: shop === f.a ? a.variants[0].item : b.variants[0].item,
                tracked: true,
              },
            },
          ],
        }));
      stock(f.b, location.targetLocationGid, b.variants[0].item, 3);
      const row = await saveMapping(owner(f), {
        kind: "VARIANT",
        sourceShop: f.a,
        targetShop: f.b,
        sourceGid: a.variants[0].id,
        targetGid: b.variants[0].id,
        winner: f.a,
      });
      expect(
        await prisma.stockKey.findFirstOrThrow({
          where: { variantMappingId: row.id },
        }),
      ).toMatchObject({ state: "SEEDING", seedSide: "A", seedKnownOther: 3 });
    });

    describe("locations", () => {
      it("are stored in pair orientation and refused when either is already mapped, in either orientation", async () => {
        const f = await syncingPair("PAUSED");
        for (const [shop, location] of [
          [f.a, "gid://shopify/Location/11"],
          [f.a, "gid://shopify/Location/12"],
          [f.b, "gid://shopify/Location/21"],
        ])
          await prisma.locationSnapshot.create({
            data: {
              shopDomain: shop,
              locationGid: location,
              name: "L",
              isActive: true,
            },
          });
        const reversed = {
          kind: "LOCATION",
          sourceShop: f.b,
          targetShop: f.a,
          sourceGid: "gid://shopify/Location/21",
          targetGid: "gid://shopify/Location/11",
        };
        const saved = await saveMapping(owner(f), reversed);
        expect(saved).toMatchObject({
          sourceShopDomain: f.a,
          sourceLocationGid: "gid://shopify/Location/11",
          targetShopDomain: f.b,
          targetLocationGid: "gid://shopify/Location/21",
        });
        // The same mapping again is only verified again.
        expect((await saveMapping(owner(f), reversed)).id).toBe(saved.id);
        await expect(
          saveMapping(owner(f), {
            kind: "LOCATION",
            sourceShop: f.a,
            targetShop: f.b,
            sourceGid: "gid://shopify/Location/12",
            targetGid: "gid://shopify/Location/21",
          }),
        ).rejects.toMatchObject({ code: "MAPPING_COLLISION" });
      });

      it("are removed only with the pair paused, after their keys retire", async () => {
        const f = await syncingPair("ON");
        const location = await mappedLocation(f);
        const a = product(f.a, ["M"]);
        const b = product(f.b, ["M"]);
        await saveMapping(owner(f), {
          kind: "PRODUCT",
          sourceShop: f.a,
          targetShop: f.b,
          sourceGid: a.id,
          targetGid: b.id,
          winner: f.a,
        });
        await expect(
          deleteMapping(owner(f), { kind: "LOCATION", id: location.id }),
        ).rejects.toMatchObject({ code: "PAUSE_REQUIRED" });
        await prisma.pairAutomation.update({
          where: { id: f.automation!.id },
          data: { status: "PAUSED" },
        });
        await deleteMapping(owner(f), { kind: "LOCATION", id: location.id });
        expect(
          await prisma.locationMapping.findUnique({
            where: { id: location.id },
          }),
        ).toBeNull();
        expect(
          await prisma.stockKey.findMany({
            where: { locationMappingId: location.id },
          }),
        ).toEqual([expect.objectContaining({ state: "RETIRED" })]);
      });
    });

    it("answers 404 for a mapping of another workspace, whatever its kind", async () => {
      const f = await syncingPair();
      const other = await syncingPair();
      const location = await mappedLocation(other);
      const link = await prisma.productMapping.create({
        data: {
          workspaceId: other.workspaceId,
          sourceShopDomain: other.a,
          sourceProductGid: gid("Product", "x1"),
          targetShopDomain: other.b,
          targetProductGid: gid("Product", "x2"),
          linkKey: `tenant-${other.key}`,
        },
      });
      const variant = await prisma.variantMapping.create({
        data: {
          workspaceId: other.workspaceId,
          sourceShopDomain: other.a,
          sourceVariantGid: gid("ProductVariant", "x1"),
          targetShopDomain: other.b,
          targetVariantGid: gid("ProductVariant", "x2"),
          productMappingId: link.id,
        },
      });
      for (const [kind, id] of [
        ["PRODUCT", link.id],
        ["VARIANT", variant.id],
        ["LOCATION", location.id],
      ])
        await expect(
          deleteMapping(owner(f), { kind, id }),
        ).rejects.toMatchObject({
          status: 404,
        });
      expect(
        await prisma.productMapping.findUniqueOrThrow({
          where: { id: link.id },
        }),
      ).toMatchObject({ state: "ACTIVE" });
    });
  },
);
