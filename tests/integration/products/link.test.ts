import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { deleteMapping } from "../../../app/services/control-plane.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-products";
import {
  link,
  owner,
  productPair,
  reload,
  settle,
  switches,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "the manual link transaction, product half",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      switches();
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    it("takes equal values as both bases, logs each differing field once, and the winner's values cross at the next pass", async () => {
      const f = await productPair();
      const a = fake.product(f.a, { title: "Winter hat", tags: ["wool", "a"] });
      const b = fake.product(f.b, {
        title: "Old hat",
        handle: a.handle,
        tags: ["wool", "b"],
      });
      const saved = await link(f, a, b, f.a);
      const row = await reload(saved.id);
      const side = (s: string) => row.linkSides.find((x) => x.side === s)!;
      // Equal values: both bases. The title differs: B keeps its own, A takes B's.
      expect(side("A").base).toMatchObject({
        title: "Old hat",
        vendor: "Acme",
        handle: a.handle,
      });
      expect(side("B").base).toMatchObject({ title: "Old hat", vendor: "Acme" });
      expect(row.tagBase).toEqual(["b", "wool"]);
      const logged = await prisma.syncConflict.findMany({
        where: { resourceId: saved.id, code: "AUTO_OVERWRITE" },
      });
      expect(
        logged.map((x) => [x.field, x.resolution, x.status]).sort(),
      ).toEqual([
        ["tags", "OWNER_LINK", "RESOLVED"],
        ["title", "OWNER_LINK", "RESOLVED"],
      ]);
      expect(logged.find((x) => x.field === "title")).toMatchObject({
        sourceValue: "Winter hat",
        targetValue: "Old hat",
      });
      await settle(clock);
      expect(fake.get(f.b, b.id)).toMatchObject({ title: "Winter hat" });
      expect([...fake.get(f.b, b.id)!.tags].sort()).toEqual(["a", "wool"]);
      // The winner's store is never written.
      expect(fake.mutations().every((call) => call.shop === f.b)).toBe(true);
      expect(fake.crossed()).toEqual([]);
    });

    it("on a reversed manual link, reads each GID with its own store and the winner follows the store, with no delete flow", async () => {
      const f = await productPair();
      const a = fake.product(f.a, { vendor: "Acme" });
      const b = fake.product(f.b, { vendor: "Beta", handle: a.handle });
      // The form names store B first, and store B wins.
      const { saveMapping } = await import(
        "../../../app/services/control-plane.server"
      );
      const saved = await saveMapping(owner(f), {
        kind: "PRODUCT",
        sourceShop: f.b,
        targetShop: f.a,
        sourceGid: b.id,
        targetGid: a.id,
        winner: f.b,
      });
      await settle(clock);
      expect(fake.get(f.a, a.id)!.vendor).toBe("Beta");
      expect(fake.get(f.b, b.id)!.vendor).toBe("Beta");
      expect(fake.crossed()).toEqual([]);
      expect(await reload(saved.id)).toMatchObject({
        state: "ACTIVE",
        deletedSide: null,
      });
    });

    it("after Stop syncing an edit crosses no more, and linking again reuses the row", async () => {
      const f = await productPair();
      const a = fake.product(f.a);
      const b = fake.product(f.b, { handle: a.handle });
      const saved = await link(f, a, b);
      await settle(clock);
      await deleteMapping(owner(f), { kind: "PRODUCT", id: saved.id });
      await fake.edit(f.a, a.id, { title: "Changed after stop" });
      await settle(clock);
      expect(fake.get(f.b, b.id)!.title).toBe("Hat");
      const again = await link(f, a, b);
      expect(again.id).toBe(saved.id);
      await settle(clock);
      expect(fake.get(f.b, b.id)!.title).toBe("Changed after stop");
    });

    it("keeps a REMOVED variant row of another link, with its last copy, instead of deleting it", async () => {
      const f = await productPair();
      const a = fake.product(f.a);
      const b = fake.product(f.b, { handle: a.handle });
      const old = await prisma.productMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceProductGid: "gid://shopify/Product/1",
          targetShopDomain: f.b,
          targetProductGid: null,
          linkKey: randomUUID(),
          state: "ABANDONED",
        },
      });
      // Stored in the old reversed orientation, so it blocks no unique index.
      const history = await prisma.variantMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.b,
          sourceVariantGid: b.variants[0].id,
          targetShopDomain: f.a,
          targetVariantGid: a.variants[0].id,
          productMappingId: old.id,
          state: "REMOVED",
          lastCopy: { sku: "OLD-1", price: "9.00" },
        },
      });
      const saved = await link(f, a, b);
      expect(
        await prisma.variantMapping.findUniqueOrThrow({
          where: { id: history.id },
        }),
      ).toMatchObject({
        state: "REMOVED",
        productMappingId: old.id,
        lastCopy: { sku: "OLD-1", price: "9.00" },
      });
      expect(
        await prisma.variantMapping.count({
          where: { productMappingId: saved.id, state: "ACTIVE" },
        }),
      ).toBe(1);
    });

    it("clears the copy and delete fields of a row it reuses", async () => {
      const f = await productPair();
      const a = fake.product(f.a);
      const b = fake.product(f.b, { handle: a.handle });
      const stale = new Date("2026-01-01T00:00:00Z");
      const row = await prisma.productMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceProductGid: a.id,
          targetShopDomain: f.b,
          targetProductGid: b.id,
          linkKey: randomUUID(),
          state: "UNLINKED",
          holdReason: "TURNED_OFF",
          copyStartedAt: stale,
          copySentAt: stale,
          deleteDueAt: stale,
          deletedSide: "B",
          deleteGatesOpenAtSeen: true,
          retiredGids: [a.id, "gid://shopify/Product/999002"],
          lastError: "OLD",
          firstCopyRunId: "run-old",
        },
      });
      const saved = await link(f, a, b);
      expect(saved.id).toBe(row.id);
      expect(await reload(row.id)).toMatchObject({
        state: "ACTIVE",
        holdReason: null,
        copyStartedAt: null,
        copySentAt: null,
        deleteDueAt: null,
        deletedSide: null,
        deleteGatesOpenAtSeen: null,
        // The product linked now leaves the list; another dead product stays retired.
        retiredGids: ["gid://shopify/Product/999002"],
        lastError: null,
        firstCopyRunId: null,
      });
    });
  },
);
