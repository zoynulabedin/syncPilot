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
import { databaseNow } from "../../../app/services/database-clock.server";
import {
  approveDeleteDirection,
  deleteNow,
  deletedProductsPage,
  keepProduct,
  letDeletesThrough,
  restoreHeldDeletes,
  setDeleteGrace,
  takeStray,
  withdrawDeleteDirection,
} from "../../../app/services/delete-flow.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import {
  pausePair,
  resumePair,
} from "../../../app/services/pair-controls.server";
import { updateInstallationScopes } from "../../../app/services/installation.server";
import { randomUUID } from "node:crypto";
import { useSimulatedClock } from "../simulated-clock";
import {
  delivery,
  mappedLocation,
  stockKey,
  type Pair,
} from "../two-way-fixtures";
import { fake, type FakeProduct } from "../products/fake-products";
import {
  advance,
  owner,
  productPair,
  reload,
  settle,
  switches,
  twins,
} from "../products/harness";
import { deletes, deliverDelete, personDeletes } from "./fake-deletes";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { request } = await import("./fake-deletes");
  return {
    shopifyRequest: (...args: Parameters<typeof request>) => request(...args),
  };
});

const MINUTE = 60_000;
type Clock = ReturnType<typeof useSimulatedClock>;
const ON = { SYNC: true, AUTOMATIC: true, DELETE: true };
const ownerB = (f: Pair) => ({
  shop: f.b,
  userId: "202",
  role: "OWNER" as const,
});

/** Twins with one paired variant and a live stock key, as a linked product has. */
async function linkedTwins(f: Pair, fields: Partial<FakeProduct> = {}) {
  const t = await twins(f, fields);
  const variant = await prisma.variantMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceVariantGid: t.a.variants[0].id,
      sourceInventoryGid: t.a.variants[0].item,
      targetShopDomain: f.b,
      targetVariantGid: t.b.variants[0].id,
      targetInventoryGid: t.b.variants[0].item,
      productMappingId: t.link.id,
    },
  });
  const key = await stockKey(f, variant, await mappedLocation(f));
  return { ...t, variant, key };
}
/** Past the grace, then everything due runs. */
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

describe.skipIf(!process.env.TEST_DATABASE_URL)("deletes", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    deletes.reset();
    switches(ON);
    rearmNow();
  });
  afterEach(async () => {
    // Each read and write used its own store.
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  describe("named scenarios", () => {
    it("a delete in B waits out the grace, saves the last copy, then deletes A's twin with A's own token", async () => {
      const f = await productPair();
      const { a, b, link, variant, key } = await linkedTwins(f, {
        title: "Wool hat",
      });
      deletes.images.set(a.id, [
        { url: "https://cdn.shopify.com/x/hat.jpg", alt: "Front" },
      ]);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      const waiting = await reload(link.id);
      expect(waiting).toMatchObject({
        state: "DELETE_WAIT",
        deletedSide: "B",
        deleteGatesOpenAtSeen: true,
      });
      const seen = await databaseNow();
      expect(waiting.deleteDueAt!.getTime()).toBeGreaterThan(
        seen.getTime() + 9 * MINUTE,
      );
      expect(await archiveOf(link.id)).toMatchObject([
        { status: "WAITING", deletedFromShop: f.b, survivorShop: f.a },
      ]);
      // The guard counts it now.
      expect(
        await prisma.guardCounter.aggregate({
          where: {
            workspaceId: f.workspaceId,
            kind: "PRODUCT_DELETES",
            side: "B",
          },
          _sum: { count: true },
        }),
      ).toMatchObject({ _sum: { count: 1 } });
      // Nothing is deleted before the due time; the twin stays on sale.
      expect(deletes.sent()).toEqual([]);
      await pastGrace(clock);
      expect(deletes.sent()).toMatchObject([
        { shop: f.a, variables: { input: { id: a.id }, synchronous: true } },
      ]);
      expect(fake.get(f.a, a.id)).toBeUndefined();
      expect(await reload(link.id)).toMatchObject({
        state: "DELETED",
        sourceProductGid: a.id,
        targetProductGid: b.id,
      });
      const [archive] = await archiveOf(link.id);
      expect(archive).toMatchObject({ status: "APPLIED" });
      expect(archive.appliedAt).not.toBeNull();
      expect(archive.lastCopy).toMatchObject({
        source: "LIVE",
        shop: f.a,
        fields: { title: "Wool hat" },
        media: [
          {
            url: "https://cdn.shopify.com/x/hat.jpg",
            alt: "Front",
            position: 1,
          },
        ],
        levels: [{ item: a.variants[0].item, locations: [{ available: 10 }] }],
        publications: [{ title: "Online Store" }],
      });
      expect(
        await prisma.variantMapping.findUniqueOrThrow({
          where: { id: variant.id },
        }),
      ).toMatchObject({ state: "REMOVED" });
      expect(
        await prisma.stockKey.findUniqueOrThrow({ where: { id: key.id } }),
      ).toMatchObject({
        state: "RETIRED",
      });
      expect(
        await prisma.auditEvent.count({
          where: { resourceId: link.id, action: "PRODUCT_DELETED" },
        }),
      ).toBe(1);
      // The echo of the app's own delete is a tombstone delivery, nothing more.
      expect(
        await prisma.webhookEvent.findFirstOrThrow({
          where: {
            shopDomain: f.a,
            topic: "PRODUCTS_DELETE",
            resourceId: a.id,
          },
        }),
      ).toMatchObject({ status: "IGNORED", outcome: "TOMBSTONE" });
      // The page lists it.
      const page = await deletedProductsPage(owner(f));
      expect(page.deleted.map((row) => row.id)).toEqual([archive.id]);
      expect(page.deleted[0]).toMatchObject({
        title: "Wool hat",
        images: [{ url: "https://cdn.shopify.com/x/hat.jpg" }],
      });
    });

    it("a delete in A deletes B's twin, the other way, under its own approval", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await approveDeleteDirection(ownerB(f), { direction: "A_TO_B" });
      await personDeletes(f.a, a.id);
      await settle(clock);
      await pastGrace(clock);
      expect(deletes.sent()).toMatchObject([
        { shop: f.b, variables: { input: { id: b.id } } },
      ]);
      expect((await reload(link.id)).state).toBe("DELETED");
    });

    it("an edit to the twin during the wait is not synced, is kept in the last copy, and the delete wins", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f, { title: "Before" });
      await approveDeleteDirection(owner(f), { direction: "A_TO_B" });
      await personDeletes(f.a, a.id);
      await settle(clock);
      await fake.edit(f.b, b.id, { title: "Edited in B" });
      await settle(clock);
      expect(fake.mutations()).toEqual([]);
      const page = await deletedProductsPage(owner(f));
      expect(page.pending).toMatchObject([
        { linkId: link.id, state: "DELETE_WAIT", waitsForDeleteNow: false },
      ]);
      await pastGrace(clock);
      expect(fake.get(f.b, b.id)).toBeUndefined();
      const [archive] = await archiveOf(link.id);
      expect(archive.lastCopy).toMatchObject({
        fields: { title: "Edited in B" },
      });
      expect(archive.editedSinceBase).toMatchObject({
        title: { base: "Before", now: "Edited in B" },
      });
    });

    it("deliveries duplicated and up to 2 h late after the delete bring nothing back", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await deliverDelete(f.b, b.id);
      await settle(clock);
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETED");
      await advance(clock, 2 * 60 * MINUTE);
      await deliverDelete(f.b, b.id);
      await delivery(f.a, "PRODUCTS_UPDATE", { resourceId: a.id });
      await delivery(f.b, "PRODUCTS_UPDATE", { resourceId: b.id });
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETED");
      expect(deletes.sent()).toHaveLength(1);
      expect(fake.mutations()).toEqual([]);
      expect(
        await prisma.webhookEvent.count({
          where: { shopDomain: { in: [f.a, f.b] }, outcome: "TOMBSTONE" },
        }),
      ).toBeGreaterThanOrEqual(4);
    });

    it("deleted in both stores: no call, BOTH_GONE with the bases only", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f, { title: "Both" });
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      await personDeletes(f.a, a.id);
      await settle(clock);
      await pastGrace(clock);
      expect(deletes.sent()).toEqual([]);
      expect((await reload(link.id)).state).toBe("DELETED");
      const [archive] = await archiveOf(link.id);
      expect(archive).toMatchObject({ status: "BOTH_GONE" });
      expect(archive.lastCopy).toMatchObject({
        source: "BASES",
        fields: { title: "Both" },
      });
      expect((await deletedProductsPage(owner(f))).deleted).toHaveLength(1);
    });

    it("a product that exists after all goes back to ACTIVE, its archive CANCELLED, and keeps syncing", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      const kept = fake.get(f.b, b.id)!;
      await personDeletes(f.b, b.id);
      await settle(clock);
      fake.stores.get(f.b)!.set(b.id, kept);
      await pastGrace(clock);
      expect(deletes.sent()).toEqual([]);
      expect(await reload(link.id)).toMatchObject({
        state: "ACTIVE",
        deleteDueAt: null,
        deletedSide: null,
      });
      expect(await archiveOf(link.id)).toMatchObject([{ status: "CANCELLED" }]);
      await fake.edit(f.a, a.id, { title: "Still synced" });
      await settle(clock);
      expect(fake.get(f.b, b.id)!.title).toBe("Still synced");
    });

    it("the grace is the owner's, 5 minutes to 24 hours, never zero", async () => {
      const f = await productPair();
      await expect(setDeleteGrace(owner(f), { minutes: 0 })).rejects.toThrow();
      await expect(
        setDeleteGrace(owner(f), { minutes: 1441 }),
      ).rejects.toThrow();
      await setDeleteGrace(owner(f), { minutes: 5 });
      const { b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      const now = await databaseNow();
      const due =
        (await reload(link.id)).deleteDueAt!.getTime() - now.getTime();
      expect(due).toBeLessThanOrEqual(5 * MINUTE);
      expect(due).toBeGreaterThan(4 * MINUTE);
    });
  });

  describe("the delete gates", () => {
    it("a delete seen with the switch off holds at the due time, and turning it on and approving never releases it; Delete now does", async () => {
      switches({ SYNC: true, AUTOMATIC: true, DELETE: false });
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      expect(await reload(link.id)).toMatchObject({
        state: "DELETE_WAIT",
        deleteGatesOpenAtSeen: false,
      });
      expect((await deletedProductsPage(owner(f))).pending).toMatchObject([
        { waitsForDeleteNow: true },
      ]);
      switches(ON);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(await archiveOf(link.id)).toMatchObject([{ status: "HELD" }]);
      expect(deletes.sent()).toEqual([]);
      await advance(clock, 60 * MINUTE);
      rearmNow();
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      // Delete now runs once under a key of its own, and does not hold again.
      const started = await deleteNow(owner(f), { linkId: link.id });
      expect(started).toMatchObject({ queued: true });
      await settle(clock);
      expect(deletes.sent()).toMatchObject([
        { shop: f.a, variables: { input: { id: a.id } } },
      ]);
      expect((await reload(link.id)).state).toBe("DELETED");
      expect(
        (await deleteJobs(link.id)).map((job) => job.idempotencyKey),
      ).toEqual([
        expect.stringMatching(new RegExp(`^delete:${link.id}:\\d+$`)),
        expect.stringMatching(new RegExp(`^delete:${link.id}:now:`)),
      ]);
    });

    it("a delete seen with its direction unapproved holds even when the approval comes before the due time", async () => {
      const f = await productPair();
      const { b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(deletes.sent()).toEqual([]);
    });

    it("Delete now needs both gates open now, and is owner only", async () => {
      switches({ SYNC: true, AUTOMATIC: true, DELETE: false });
      const f = await productPair();
      const { b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      await expect(deleteNow(owner(f), { linkId: link.id })).rejects.toThrow(
        "deletes are off",
      );
      switches(ON);
      await expect(deleteNow(owner(f), { linkId: link.id })).rejects.toThrow(
        "are not approved",
      );
      await expect(
        deleteNow(
          { shop: f.a, userId: "999", role: "VIEWER" },
          { linkId: link.id },
        ),
      ).rejects.toThrow("owner");
    });

    it("a delete seen with both gates open, then SYNC off at the due time, waits and runs when SYNC returns, never held", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      switches({ SYNC: false, AUTOMATIC: true, DELETE: true });
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_WAIT");
      await advance(clock, 30 * MINUTE);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETE_WAIT");
      switches(ON);
      await settle(clock);
      expect(deletes.sent()).toMatchObject([
        { shop: f.a, variables: { input: { id: a.id } } },
      ]);
      expect((await reload(link.id)).state).toBe("DELETED");
    });

    it("a delete job cancelled by a scope change while deletes are off, then Resume, then deletes on: nothing is deleted until Delete now", async () => {
      switches({ SYNC: true, AUTOMATIC: true, DELETE: false });
      const f = await productPair();
      const { b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      await updateInstallationScopes(f.a, ["read_products", "write_products"]);
      expect((await deleteJobs(link.id))[0].status).toBe("CANCELLED");
      await resumePair(owner(f));
      switches(ON);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      rearmNow();
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(deletes.sent()).toEqual([]);
      await deleteNow(owner(f), { linkId: link.id });
      await settle(clock);
      expect(deletes.sent()).toHaveLength(1);
    });

    it("a scope pause during the grace, then Resume before the due time: the delete runs at the due time", async () => {
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      await updateInstallationScopes(f.b, ["read_products", "write_products"]);
      await advance(clock, 3 * MINUTE);
      await resumePair(owner(f));
      rearmNow();
      await settle(clock);
      expect(deletes.sent()).toEqual([]);
      expect((await deleteJobs(link.id)).at(-1)?.status).toBe("PENDING");
      await pastGrace(clock, 7);
      expect(deletes.sent()).toMatchObject([
        { shop: f.a, variables: { input: { id: a.id } } },
      ]);
    });

    it("Withdraw a delete direction: that direction's waiting deletes end DELETE_HELD", async () => {
      const f = await productPair();
      const { b, link } = await linkedTwins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      await withdrawDeleteDirection(owner(f), { direction: "B_TO_A" });
      expect(
        await prisma.auditEvent.count({
          where: {
            workspaceId: f.workspaceId,
            action: "DELETE_DIRECTION_WITHDRAWN",
          },
        }),
      ).toBe(1);
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(deletes.sent()).toEqual([]);
    });

    it("in OBSERVING a gone product logs WOULD_DELETE and changes no state, archive or guard unit", async () => {
      const f = await productPair({ status: "OBSERVING" });
      const { b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("ACTIVE");
      expect(await archiveOf(link.id)).toEqual([]);
      expect(
        await prisma.guardCounter.count({
          where: { workspaceId: f.workspaceId },
        }),
      ).toBe(0);
      expect(
        await prisma.syncAttempt.count({
          where: { job: { linkId: link.id }, errorCode: "WOULD_DELETE" },
        }),
      ).toBe(1);
    });
  });

  describe("Keep it", () => {
    it("restores into the store that deleted it: the link waits for a copy from the twin, and nothing is deleted at the due time", async () => {
      const f = await productPair();
      const { a, b, link, key } = await linkedTwins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      await advance(clock, 2 * MINUTE);
      await keepProduct(owner(f), { linkId: link.id });
      expect(await reload(link.id)).toMatchObject({
        state: "QUEUED",
        sourceProductGid: a.id,
        targetProductGid: null,
        copyRound: 1,
        deleteDueAt: null,
        deletedSide: null,
        deleteGatesOpenAtSeen: null,
        retiredGids: [b.id],
      });
      expect((await deleteJobs(link.id))[0].status).toBe("CANCELLED");
      expect(await archiveOf(link.id)).toMatchObject([{ status: "KEPT" }]);
      expect(
        await prisma.stockKey.findUniqueOrThrow({ where: { id: key.id } }),
      ).toMatchObject({
        state: "RETIRED",
      });
      const copy = await prisma.syncJob.findFirstOrThrow({
        where: { linkId: link.id, operation: "PRODUCT_COPY" },
      });
      expect(copy).toMatchObject({
        idempotencyKey: `copy:${link.id}:1`,
        payload: { trigger: "owner", fromSide: "A", reason: "KEEP_IT" },
      });
      // The copy is deferred here; the delete never runs at the due time. The copy itself
      // runs to the end in deletes/copies.test.ts.
      await prisma.syncJob.update({
        where: { id: copy.id },
        data: {
          status: "RETRY",
          availableAt: new Date("2999-01-01T00:00:00Z"),
        },
      });
      await pastGrace(clock);
      expect(deletes.sent()).toEqual([]);
      expect(fake.get(f.a, a.id)).toBeDefined();
      expect((await reload(link.id)).state).toBe("QUEUED");
    });

    it("from B into A, and on a held delete", async () => {
      switches({ SYNC: true, AUTOMATIC: true, DELETE: false });
      const f = await productPair();
      const { a, b, link } = await linkedTwins(f);
      await personDeletes(f.a, a.id);
      await settle(clock);
      await pastGrace(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      await keepProduct(ownerB(f), { linkId: link.id });
      expect(await reload(link.id)).toMatchObject({
        state: "QUEUED",
        sourceProductGid: null,
        targetProductGid: b.id,
        retiredGids: [a.id],
      });
      expect(
        await prisma.syncJob.findFirstOrThrow({
          where: { linkId: link.id, operation: "PRODUCT_COPY" },
        }),
      ).toMatchObject({ payload: { fromSide: "B" } });
    });

    it("an owner of another workspace gets 404 for the link, and the page shows none of it", async () => {
      const f = await productPair();
      const { b, link } = await linkedTwins(f);
      await personDeletes(f.b, b.id);
      await settle(clock);
      const other = await productPair();
      await expect(
        keepProduct(owner(other), { linkId: link.id }),
      ).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        deleteNow(owner(other), { linkId: link.id }),
      ).rejects.toMatchObject({
        status: 404,
      });
      expect((await deletedProductsPage(owner(other))).pending).toEqual([]);
      expect((await reload(link.id)).state).toBe("DELETE_WAIT");
    });
  });

  describe("the product-delete guard", () => {
    async function bulk(f: Pair, count: number, links = 20) {
      const rows = [];
      for (let n = 0; n < links; n++) rows.push(await twins(f));
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      for (const { b } of rows.slice(0, count)) await personDeletes(f.b, b.id);
      await settle(clock);
      return rows;
    }

    it("64 of 200 deleted in B within the hour: 0 deleted in A before a person, then Restore keeps them all", async () => {
      const f = await productPair();
      const rows = await bulk(f, 64, 200);
      const automation = await prisma.pairAutomation.findUniqueOrThrow({
        where: { id: f.automation!.id },
      });
      expect(
        (automation.holds as Record<string, { held: boolean }>)[
          "PRODUCT_DELETES:B"
        ],
      ).toMatchObject({
        held: true,
      });
      for (const { link } of rows.slice(0, 64))
        expect((await reload(link.id)).state).toBe("DELETE_WAIT");
      await pastGrace(clock);
      expect(deletes.sent()).toEqual([]);
      expect((await deletedProductsPage(owner(f))).guard).toMatchObject([
        { side: "B", shop: f.b },
      ]);
      const { restored } = await restoreHeldDeletes(owner(f), { side: "B" });
      expect(restored).toBe(64);
      for (const { link } of rows.slice(0, 64))
        expect((await reload(link.id)).state).toBe("QUEUED");
      expect(
        await prisma.syncJob.count({
          where: { workspaceId: f.workspaceId, operation: "PRODUCT_COPY" },
        }),
      ).toBe(64);
      const after = await prisma.pairAutomation.findUniqueOrThrow({
        where: { id: f.automation!.id },
      });
      expect(
        (after.holds as Record<string, unknown>)["PRODUCT_DELETES:B"],
      ).toBeUndefined();
      // The copies back are parked here; deletes/copies.test.ts runs a Restore to the end.
      await prisma.syncJob.updateMany({
        where: { workspaceId: f.workspaceId, operation: "PRODUCT_COPY" },
        data: {
          status: "RETRY",
          availableAt: new Date("2999-01-01T00:00:00Z"),
        },
      });
      await pastGrace(clock);
      expect(deletes.sent()).toEqual([]);
    }, 120_000);

    it("Let these through: the waiting deletes run, each once", async () => {
      const f = await productPair();
      const rows = await bulk(f, 7);
      await pastGrace(clock);
      expect(deletes.sent()).toEqual([]);
      await letDeletesThrough(owner(f), { side: "B" });
      await settle(clock);
      expect(deletes.sent()).toHaveLength(7);
      for (const { link } of rows.slice(0, 7))
        expect((await reload(link.id)).state).toBe("DELETED");
      for (const { link } of rows.slice(7))
        expect((await reload(link.id)).state).toBe("ACTIVE");
    });
  });

  describe("the stray rule (5.3 step 2)", () => {
    async function abandoned(f: Pair, origin: FakeProduct) {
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

    it("a stray whose origin still exists becomes the link's copy, linked again with fresh bases", async () => {
      const f = await productPair();
      const origin = fake.product(f.a, { title: "Origin" });
      const stray = fake.product(f.b, { title: "Origin" });
      const link = await abandoned(f, origin);
      expect(await take(f, link.id, stray.id)).toBe(true);
      expect(await reload(link.id)).toMatchObject({
        state: "DELETE_WAIT",
        deletedSide: "A",
        targetProductGid: stray.id,
      });
      await pastGrace(clock);
      const linked = await reload(link.id);
      expect(linked.state).toBe("ACTIVE");
      expect(linked.linkSides).toHaveLength(2);
      expect(deletes.sent()).toEqual([]);
      expect(await archiveOf(link.id)).toMatchObject([{ status: "CANCELLED" }]);
    });

    it("a stray whose origin is gone is deleted as a twin, under the approval of the direction whose store loses it", async () => {
      const f = await productPair();
      const origin = fake.product(f.a, { title: "Gone origin" });
      const stray = fake.product(f.b, { title: "Gone origin" });
      const link = await abandoned(f, origin);
      fake.stores.get(f.a)!.delete(origin.id);
      await approveDeleteDirection(owner(f), { direction: "A_TO_B" });
      await take(f, link.id, stray.id);
      await pastGrace(clock);
      expect(deletes.sent()).toMatchObject([
        { shop: f.b, variables: { input: { id: stray.id } } },
      ]);
      expect((await reload(link.id)).state).toBe("DELETED");
    });

    it("refuses a link holding no GID on the other side, so the caller holds ORPHAN_MARKER", async () => {
      const f = await productPair();
      const stray = fake.product(f.b);
      const link = await prisma.productMapping.create({
        data: {
          workspaceId: f.workspaceId,
          sourceShopDomain: f.a,
          sourceProductGid: null,
          targetShopDomain: f.b,
          targetProductGid: fake.product(f.b).id,
          linkKey: randomUUID(),
          state: "ABANDONED",
        },
      });
      expect(await take(f, link.id, stray.id)).toBe(false);
      expect((await reload(link.id)).state).toBe("ABANDONED");
    });
  });

  it("on a reversed manual link each GID is read in its own store, no delete flow starts on an edit, and a delete follows the store, not the column", async () => {
    const f = await productPair();
    const a = fake.product(f.a, { title: "Reversed" });
    const b = fake.product(f.b, { title: "Reversed", handle: a.handle });
    // The old saveMapping could store side B in the source columns.
    const link = await prisma.productMapping.create({
      data: {
        workspaceId: f.workspaceId,
        sourceShopDomain: f.b,
        sourceProductGid: b.id,
        targetShopDomain: f.a,
        targetProductGid: a.id,
        linkKey: randomUUID(),
        state: "ACTIVE",
        tagBase: [],
      },
    });
    const base = (p: FakeProduct) => ({
      title: p.title,
      handle: p.handle,
      status: p.status,
      descriptionHtml: p.descriptionHtml,
      vendor: p.vendor,
      productType: p.productType,
      seoTitle: p.seoTitle,
      seoDescription: p.seoDescription,
      categoryId: p.categoryId,
    });
    await prisma.linkSide.createMany({
      data: [
        {
          productMappingId: link.id,
          side: "A",
          shopDomain: f.a,
          base: base(a),
        },
        {
          productMappingId: link.id,
          side: "B",
          shopDomain: f.b,
          base: base(b),
        },
      ],
    });
    await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
    await fake.edit(f.a, a.id, { title: "Edited in A" });
    await settle(clock);
    expect(await reload(link.id)).toMatchObject({
      state: "ACTIVE",
      deletedSide: null,
    });
    expect(fake.get(f.b, b.id)!.title).toBe("Edited in A");
    await personDeletes(f.b, b.id);
    await settle(clock);
    expect(await reload(link.id)).toMatchObject({
      state: "DELETE_WAIT",
      deletedSide: "B",
    });
    await pastGrace(clock);
    expect(deletes.sent()).toMatchObject([
      { shop: f.a, variables: { input: { id: a.id } } },
    ]);
  });

  it("Delete now runs with AUTOMATIC off, as an owner action", async () => {
    switches({ SYNC: true, AUTOMATIC: true, DELETE: false });
    const f = await productPair();
    const { a, b, link } = await linkedTwins(f);
    await personDeletes(f.b, b.id);
    await settle(clock);
    await pastGrace(clock);
    expect((await reload(link.id)).state).toBe("DELETE_HELD");
    switches({ SYNC: true, AUTOMATIC: false, DELETE: true });
    await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
    await deleteNow(owner(f), { linkId: link.id });
    await settle(clock);
    expect(deletes.sent()).toMatchObject([
      {
        shop: f.a,
        variables: { input: { id: a.id } },
        options: { trigger: "owner" },
      },
    ]);
    expect((await reload(link.id)).state).toBe("DELETED");
  });

  it("the delete controls are owner only and audited, and a pause stops a waiting delete until Resume", async () => {
    const f = await productPair();
    const { b, link } = await linkedTwins(f);
    await expect(
      approveDeleteDirection(
        { shop: f.a, userId: "9", role: "VIEWER" },
        { direction: "B_TO_A" },
      ),
    ).rejects.toThrow("owner");
    const approved = await approveDeleteDirection(ownerB(f), {
      direction: "A_TO_B",
    });
    expect(approved).toMatchObject({ fromLosingStore: true });
    await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
    await personDeletes(f.b, b.id);
    await settle(clock);
    await pausePair(owner(f));
    await pastGrace(clock);
    expect(deletes.sent()).toEqual([]);
    expect((await reload(link.id)).state).toBe("DELETE_WAIT");
    await resumePair(owner(f));
    await settle(clock);
    expect(deletes.sent()).toHaveLength(1);
    expect(
      await prisma.auditEvent.count({
        where: {
          workspaceId: f.workspaceId,
          action: "DELETE_DIRECTION_APPROVED",
        },
      }),
    ).toBe(2);
  });
});
