import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import prisma from "../../../app/db.server";
import {
  cancelJob,
  retryJob,
} from "../../../app/services/control-plane.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import {
  approveDeleteDirection,
  deleteHooks,
  deleteNow,
  deletedProductsPage,
  keepProduct,
  rearmDeletes,
  restoreHeldDeletes,
  takeStray,
} from "../../../app/services/delete-flow.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import { runWorkerOnce } from "../../../app/services/sync-engine.server";
import { useSimulatedClock } from "../simulated-clock";
import type { Pair } from "../two-way-fixtures";
import { fake, type FakeProduct } from "../products/fake-products";
import {
  advance,
  owner,
  productPair,
  reload,
  settle,
  settledLink,
  switches,
  twins,
} from "../products/harness";
import { deletes, personDeletes } from "./fake-deletes";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { request } = await import("./fake-deletes");
  return {
    shopifyRequest: (...args: Parameters<typeof request>) => request(...args),
  };
});

/**
 * The package 7 review's findings, each as the scenario that showed it: strays, Cancel
 * and Retry before the grace ends, Restore's reach and size, a twin with many variants,
 * re-arm, the warning during the countdown, the full last copy, a late landing and a
 * DELETING link whose job is gone.
 */
const MINUTE = 60_000;
type Clock = ReturnType<typeof useSimulatedClock>;
const ON = { SYNC: true, AUTOMATIC: true, DELETE: true };

async function pastGrace(clock: Clock, minutes = 10) {
  await advance(clock, minutes * MINUTE + 1000);
  await settle(clock);
}
const archiveOf = (linkId: string) =>
  prisma.productArchive.findMany({
    where: { productMappingId: linkId },
    orderBy: { seenAt: "asc" },
  });
const deleteJobs = (linkId: string) =>
  prisma.syncJob.findMany({
    where: { linkId, operation: "PRODUCT_DELETE" },
    orderBy: { createdAt: "asc" },
  });
const deleteUnits = async (f: Pair) =>
  (
    await prisma.guardCounter.aggregate({
      where: { workspaceId: f.workspaceId, kind: "PRODUCT_DELETES" },
      _sum: { count: true },
    })
  )._sum.count ?? 0;
const hold = (f: Pair, side: "A" | "B", count = 1) =>
  prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: { holds: { [`PRODUCT_DELETES:${side}`]: { held: true, count } } },
  });

/** A link whose copy was abandoned: it holds only the origin's GID, in store A. */
function abandoned(f: Pair, origin: FakeProduct) {
  return prisma.productMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceProductGid: origin.id,
      targetShopDomain: f.b,
      targetProductGid: null,
      linkKey: randomUUID(),
      state: "ABANDONED",
      originSide: "A",
    },
  });
}
/** NEW_PRODUCT's call: store B's product carries the abandoned link's marker. */
const take = (f: Pair, linkId: string, gid: string) =>
  prisma.$transaction(async (tx) =>
    takeStray(
      tx,
      {
        automationId: f.automation!.id,
        pair: f.pair,
        link: { id: linkId } as never,
        side: "B",
        gid,
        trigger: { trigger: "automatic" },
      },
      await databaseNow(tx),
    ),
  );

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "deletes: the package 7 review",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      deletes.reset();
      switches(ON);
      rearmNow();
    });
    afterEach(async () => {
      expect(fake.crossed()).toEqual([]);
      fake.before = undefined;
      deleteHooks.effect = undefined;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    describe("strays", () => {
      it("Keep it refuses a stray whose origin still exists; the page shows SyncPilot's own leftover copy, it reserves no delete unit, and it becomes the copy at the due time", async () => {
        const f = await productPair();
        const origin = fake.product(f.a, { title: "Origin" });
        const stray = fake.product(f.b, { title: "Origin" });
        const link = await abandoned(f, origin);
        expect(await take(f, link.id, stray.id)).toBe(true);
        const page = await deletedProductsPage(owner(f));
        expect(page.pending).toMatchObject([
          {
            linkId: link.id,
            stray: true,
            deletedFromShop: null,
            note: "SyncPilot's own leftover copy; it settles at the due time.",
          },
        ]);
        await expect(
          keepProduct(owner(f), { linkId: link.id }),
        ).rejects.toMatchObject({ code: "STRAY", status: 409 });
        expect(await deleteUnits(f)).toBe(0);
        await pastGrace(clock);
        expect(await reload(link.id)).toMatchObject({
          state: "ACTIVE",
          sourceProductGid: origin.id,
          targetProductGid: stray.id,
        });
        expect(fake.get(f.a, origin.id)).toBeDefined();
        expect(deletes.sent()).toEqual([]);
        expect(
          await prisma.syncJob.count({
            where: { linkId: link.id, operation: "PRODUCT_COPY" },
          }),
        ).toBe(0);
      });

      it("Restore leaves a waiting stray alone", async () => {
        const f = await productPair();
        const origin = fake.product(f.a, { title: "Origin" });
        const stray = fake.product(f.b, { title: "Origin" });
        const link = await abandoned(f, origin);
        await take(f, link.id, stray.id);
        // Deletes from A are stopped by the guard, for other products.
        await hold(f, "A");
        const { restored } = await restoreHeldDeletes(owner(f), {
          side: "A",
        });
        expect(restored).toBe(0);
        expect(await reload(link.id)).toMatchObject({
          state: "DELETE_WAIT",
          sourceProductGid: origin.id,
          targetProductGid: stray.id,
        });
        expect(
          await prisma.syncJob.count({
            where: { linkId: link.id, operation: "PRODUCT_COPY" },
          }),
        ).toBe(0);
      });

      it("a stray whose origin is gone reserves its delete unit before the write, not when it is taken", async () => {
        const f = await productPair();
        const origin = fake.product(f.a, { title: "Gone origin" });
        const stray = fake.product(f.b, { title: "Gone origin" });
        const link = await abandoned(f, origin);
        fake.stores.get(f.a)!.delete(origin.id);
        await approveDeleteDirection(owner(f), { direction: "A_TO_B" });
        await take(f, link.id, stray.id);
        expect(await deleteUnits(f)).toBe(0);
        await pastGrace(clock);
        expect(deletes.sent()).toMatchObject([
          { shop: f.b, variables: { input: { id: stray.id } } },
        ]);
        expect((await reload(link.id)).state).toBe("DELETED");
        expect(await deleteUnits(f)).toBe(1);
      });

      it("a stray deleted itself before the due time, its origin still there: the link goes back to ABANDONED, the stray's GID retired", async () => {
        const f = await productPair();
        const origin = fake.product(f.a, { title: "Origin" });
        const stray = fake.product(f.b, { title: "Origin" });
        const link = await abandoned(f, origin);
        await take(f, link.id, stray.id);
        fake.stores.get(f.b)!.delete(stray.id);
        await pastGrace(clock);
        const after = await reload(link.id);
        expect(after).toMatchObject({
          state: "ABANDONED",
          sourceProductGid: origin.id,
          targetProductGid: null,
          deleteDueAt: null,
          deletedSide: null,
        });
        expect(after.retiredGids).toEqual([stray.id]);
        expect(await archiveOf(link.id)).toMatchObject([
          { status: "CANCELLED" },
        ]);
        expect((await deleteJobs(link.id)).map((job) => job.status)).toEqual([
          "SUCCEEDED",
        ]);
        await advance(clock, 30 * MINUTE);
        rearmNow();
        await settle(clock);
        expect((await reload(link.id)).state).toBe("ABANDONED");
        expect(await deleteJobs(link.id)).toHaveLength(1);
        expect(deletes.sent()).toEqual([]);
        expect(fake.get(f.a, origin.id)).toBeDefined();
      });
    });

    it("Cancel then Retry on the Activity page waits for the due time", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      const dueAt = (await reload(link.id)).deleteDueAt!;
      const [job] = await deleteJobs(link.id);
      await cancelJob(owner(f), job.id);
      await retryJob(owner(f), job.id);
      await settle(clock);
      expect(deletes.sent()).toEqual([]);
      expect((await reload(link.id)).state).toBe("DELETE_WAIT");
      const waiting = await prisma.syncJob.findUniqueOrThrow({
        where: { id: job.id },
      });
      expect(waiting.status).toBe("PENDING");
      expect(waiting.availableAt.getTime()).toBeGreaterThanOrEqual(
        dueAt.getTime(),
      );
      await pastGrace(clock);
      expect(deletes.sent()).toMatchObject([
        { shop: f.a, variables: { input: { id: a.id } } },
      ]);
      expect((await reload(link.id)).state).toBe("DELETED");
    });

    describe("Restore", () => {
      it("restores the deletes the guard holds, never an older delete the gates hold", async () => {
        const f = await productPair();
        const old = await twins(f, { title: "Deleted on purpose" });
        await personDeletes(f.b, old.b.id);
        await settle(clock);
        await pastGrace(clock);
        expect((await reload(old.link.id)).state).toBe("DELETE_HELD");
        await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
        const fresh = await twins(f);
        await personDeletes(f.b, fresh.b.id);
        await settle(clock);
        expect((await reload(fresh.link.id)).state).toBe("DELETE_WAIT");
        // A burst from B trips the guard.
        await hold(f, "B");
        const { restored } = await restoreHeldDeletes(owner(f), {
          side: "B",
        });
        expect(restored).toBe(1);
        expect((await reload(old.link.id)).state).toBe("DELETE_HELD");
        expect((await reload(fresh.link.id)).state).toBe("QUEUED");
        expect(
          await prisma.syncJob.count({
            where: { linkId: old.link.id, operation: "PRODUCT_COPY" },
          }),
        ).toBe(0);
      });

      it("a large bulk delete is restored in transactions of 100 links, and the hold ends with the last", async () => {
        const f = await productPair();
        const ids: string[] = [];
        for (let n = 0; n < 250; n++) ids.push((await twins(f)).link.id);
        await prisma.productMapping.updateMany({
          where: { id: { in: ids } },
          data: {
            state: "DELETE_WAIT",
            deletedSide: "B",
            deleteDueAt: new Date(Date.now() + 3_600_000),
            deleteGatesOpenAtSeen: true,
          },
        });
        await hold(f, "B", 250);
        const transactions = vi.spyOn(prisma, "$transaction");
        const { restored } = await restoreHeldDeletes(owner(f), {
          side: "B",
        });
        const batches = transactions.mock.calls.length;
        transactions.mockRestore();
        expect(restored).toBe(250);
        expect(batches).toBe(3);
        expect(
          await prisma.productMapping.count({
            where: { id: { in: ids }, state: "QUEUED" },
          }),
        ).toBe(250);
        const automation = await prisma.pairAutomation.findUniqueOrThrow({
          where: { id: f.automation!.id },
        });
        expect(
          (automation.holds as Record<string, unknown>)["PRODUCT_DELETES:B"],
        ).toBeUndefined();
        expect(
          await prisma.auditEvent.count({
            where: { workspaceId: f.workspaceId, action: "GUARD_RESTORE" },
          }),
        ).toBe(1);
      }, 120_000);
    });

    it("a twin whose level reads outlast the 120 s lease is still deleted (1 s per read, 150 variants)", async () => {
      const f = await productPair();
      const many = (tag: string) =>
        Array.from({ length: 150 }, (_, i) => ({
          id: `gid://shopify/ProductVariant/${tag}${i}`,
          size: `S${i}`,
          item: `gid://shopify/InventoryItem/${tag}${i}`,
        }));
      const a = fake.product(f.a, { title: "Big", variants: many("9100") });
      const b = fake.product(f.b, {
        title: "Big",
        handle: a.handle,
        variants: many("9200"),
      });
      const link = await settledLink(f, a, b);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETE_WAIT");
      fake.before = async (call) => {
        if (call.operation === "SyncPilotItemLevels") await clock.advance(1000);
      };
      await pastGrace(clock);
      fake.before = undefined;
      expect(deletes.sent()).toMatchObject([
        {
          shop: f.a,
          variables: { input: { id: a.id }, synchronous: false },
        },
      ]);
      // The asynchronous delete finishes.
      fake.stores.get(f.a)!.delete(a.id);
      deletes.running.delete(a.id);
      await advance(clock, MINUTE);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETED");
      expect(deletes.sent()).toHaveLength(1);
    }, 120_000);

    it("re-arm finds a pair's waiting link behind 500 waiting links of a pair that is not VERIFIED", async () => {
      const f = await productPair();
      const { link } = await twins(f);
      const due = await databaseNow();
      await prisma.productMapping.update({
        where: { id: link.id },
        data: {
          state: "DELETE_WAIT",
          deletedSide: "B",
          deleteDueAt: due,
          deleteGatesOpenAtSeen: false,
        },
      });
      const revoked = await prisma.workspace.create({
        data: { name: "revoked pair" },
      });
      try {
        await prisma.productMapping.createMany({
          data: Array.from({ length: 500 }, (_, i) => ({
            id: `0000-${String(i).padStart(4, "0")}`,
            workspaceId: revoked.id,
            sourceShopDomain: "gone-a.myshopify.com",
            sourceProductGid: `gid://shopify/Product/9${i}`,
            targetShopDomain: "gone-b.myshopify.com",
            targetProductGid: `gid://shopify/Product/8${i}`,
            linkKey: randomUUID(),
            state: "DELETE_WAIT",
            deletedSide: "A",
            deleteDueAt: due,
          })),
        });
        await rearmDeletes(await databaseNow());
        expect(await deleteJobs(link.id)).toHaveLength(1);
        expect(
          await prisma.syncJob.count({
            where: { workspaceId: revoked.id, operation: "PRODUCT_DELETE" },
          }),
        ).toBe(0);
      } finally {
        await prisma.productMapping.deleteMany({
          where: { workspaceId: revoked.id },
        });
        await prisma.workspace.delete({ where: { id: revoked.id } });
      }
    });

    it("an edit to the twin during the countdown shows on the page at once, with its time", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f, { title: "Before" });
      await approveDeleteDirection(owner(f), { direction: "A_TO_B" });
      await personDeletes(f.a, a.id);
      await settle(clock);
      expect((await deletedProductsPage(owner(f))).pending).toMatchObject([
        { linkId: link.id, state: "DELETE_WAIT", editedAt: null },
      ]);
      const seen = (await archiveOf(link.id))[0].seenAt;
      await advance(clock, MINUTE);
      await fake.edit(f.b, b.id, { title: "Edited in B" });
      await settle(clock);
      const [row] = (await deletedProductsPage(owner(f))).pending;
      expect(row).toMatchObject({
        linkId: link.id,
        state: "DELETE_WAIT",
        deletedFromShop: f.a,
        survivorShop: f.b,
      });
      expect(row.editedAt).toBeInstanceOf(Date);
      expect(row.editedAt!.getTime()).toBeGreaterThan(seen.getTime());
      // Still not synced, and the delete still wins.
      expect(fake.mutations()).toEqual([]);
      await pastGrace(clock);
      expect(fake.get(f.b, b.id)).toBeUndefined();
    });

    it("the last copy keeps every variant field it read", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f, { title: "Linen shirt" });
      const [variant] = a.variants;
      deletes.variants.set(a.id, [
        {
          id: variant.id,
          title: "S",
          sku: "LIN-S",
          barcodes: { nodes: [], pageInfo: { hasNextPage: false } },
          price: "39.00",
          compareAtPrice: null,
          taxable: false,
          inventoryPolicy: "CONTINUE",
          position: 1,
          updatedAt: new Date(fake.time).toISOString(),
          requiresComponents: false,
          selectedOptions: [
            { name: "Size", value: variant.size, optionValue: { id: null } },
          ],
          media: { nodes: [] },
          inventoryItem: {
            id: variant.item,
            tracked: true,
            requiresShipping: false,
            updatedAt: new Date(fake.time).toISOString(),
            unitCost: { amount: "4.50" },
            countryCodeOfOrigin: "PT",
            harmonizedSystemCode: "620520",
            measurement: { weight: { value: 0.2, unit: "KILOGRAMS" } },
          },
        },
      ]);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETED");
      const [archive] = await archiveOf(link.id);
      expect(archive.lastCopy).toMatchObject({
        variants: [
          {
            id: variant.id,
            sku: "LIN-S",
            price: "39.00",
            taxable: false,
            inventoryPolicy: "CONTINUE",
            position: 1,
            inventoryItem: variant.item,
            tracked: true,
            item: {
              requiresShipping: false,
              unitCost: { amount: "4.50" },
              countryCodeOfOrigin: "PT",
              harmonizedSystemCode: "620520",
              measurement: { weight: { value: 0.2, unit: "KILOGRAMS" } },
            },
          },
        ],
      });
    });

    it("the app's own delete that lands after a lost answer is APPLIED with its live copy, not BOTH_GONE", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f, { title: "Late" });
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      deletes.faults.push("lostRequest");
      await pastGrace(clock);
      // No answer, and nodes still lists A's twin: back to stage 3.
      expect((await reload(link.id)).state).toBe("DELETE_WAIT");
      expect(deletes.sent()).toHaveLength(1);
      // Then the delete lands.
      fake.stores.get(f.a)!.delete(a.id);
      await advance(clock, 2 * MINUTE);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETED");
      expect(deletes.sent()).toHaveLength(1);
      expect(await archiveOf(link.id)).toMatchObject([
        {
          status: "APPLIED",
          lastCopy: { source: "LIVE", shop: f.a, fields: { title: "Late" } },
        },
      ]);
      expect(
        await prisma.writeIntent.findMany({
          where: { productMappingId: link.id, kind: "DELETE" },
        }),
      ).toMatchObject([{ status: "APPLIED" }]);
      expect(
        await prisma.auditEvent.findFirstOrThrow({
          where: { resourceId: link.id, action: "PRODUCT_DELETED" },
        }),
      ).toMatchObject({ details: { side: "A", gid: a.id } });
    });

    it("a DELETING link whose Delete now job is gone is re-armed as the owner's, so it settles with AUTOMATIC off", async () => {
      switches({ SYNC: true, AUTOMATIC: true, DELETE: false });
      const f = await productPair();
      const { a, b, link } = await twins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      switches({ SYNC: true, AUTOMATIC: false, DELETE: true });
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      // The worker dies once the intent is committed, and the job is then cancelled.
      deleteHooks.effect = (at) => {
        if (at === "intent-committed") throw new Error("worker died");
      };
      const started = await deleteNow(owner(f), { linkId: link.id });
      expect(started).toMatchObject({ queued: true });
      await runWorkerOnce("products-worker");
      deleteHooks.effect = undefined;
      expect((await reload(link.id)).state).toBe("DELETING");
      await prisma.syncJob.update({
        where: { id: started.jobId! },
        data: { status: "CANCELLED", leaseOwner: null, leaseUntil: null },
      });
      rearmNow();
      await settle(clock);
      await advance(clock, 2 * MINUTE);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETED");
      expect(deletes.sent()).toMatchObject([
        {
          shop: f.a,
          variables: { input: { id: a.id } },
          options: { trigger: "owner" },
        },
      ]);
    });
  },
);
