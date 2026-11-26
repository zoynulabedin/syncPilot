import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { syncNow as pressSyncNow } from "../../../app/services/pair-controls.server";
import {
  productManualWork,
  resumeProduct,
  syncThisProduct,
} from "../../../app/services/product-actions.server";
import { closeManualWindows } from "../../../app/services/stock-lane.server";
import { useSimulatedClock } from "../simulated-clock";
import { mappedLocation, syncingPair, type Pair } from "../two-way-fixtures";
import { fake, type FakeProduct } from "./fake-products";
import {
  owner,
  passes,
  productPair,
  runJobs,
  settle,
  switches,
  twins,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

/** A variant row and a live stock key for a link at a mapped location. */
async function keyFor(
  f: Pair,
  linkId: string,
  a: FakeProduct,
  b: FakeProduct,
  location: Awaited<ReturnType<typeof mappedLocation>>,
) {
  const variant = await prisma.variantMapping.create({
    data: {
      workspaceId: f.workspaceId,
      sourceShopDomain: f.a,
      sourceVariantGid: a.variants[0].id,
      sourceInventoryGid: a.variants[0].item,
      targetShopDomain: f.b,
      targetVariantGid: b.variants[0].id,
      targetInventoryGid: b.variants[0].item,
      productMappingId: linkId,
    },
  });
  return prisma.stockKey.create({
    data: {
      workspaceId: f.workspaceId,
      storePairId: f.pair.id,
      variantMappingId: variant.id,
      locationMappingId: location.id,
      state: "ACTIVE",
      agreed: 10,
      sides: {
        create: [
          {
            side: "A",
            shopDomain: f.a,
            itemGid: a.variants[0].item,
            locationGid: location.sourceLocationGid,
            seen: 10,
          },
          {
            side: "B",
            shopDomain: f.b,
            itemGid: b.variants[0].item,
            locationGid: location.targetLocationGid,
            seen: 10,
          },
        ],
      },
    },
  });
}
const key = (id: string) =>
  prisma.stockKey.findUniqueOrThrow({ where: { id }, include: { sides: true } });

const automationOf = (f: Pair) =>
  prisma.pairAutomation.findUniqueOrThrow({ where: { id: f.automation!.id } });

/** Sync now as the owner presses it, through the pair's own control; returns its start. */
async function syncNow(f: Pair) {
  await pressSyncNow(owner(f));
  const manual = (await automationOf(f)).lastManual as { startedAt: string };
  return new Date(manual.startedAt);
}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "manual sync, product half",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      switches({ SYNC: true });
    });
    afterEach(async () => {
      expect(fake.crossed()).toEqual([]);
      fake.before = undefined;
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    it("Sync this product: one pass carrying trigger owner, and only its own keys get a window and a signal", async () => {
      const f = await productPair();
      const location = await mappedLocation(f);
      const one = await twins(f);
      const two = await twins(f);
      const mine = await keyFor(f, one.link.id, one.a, one.b, location);
      const other = await keyFor(f, two.link.id, two.a, two.b, location);
      // An edit no delivery announced; AUTOMATIC is off, so nothing else would find it.
      await fake.edit(f.a, one.a.id, { title: "Synced by hand" }, false);
      const now = await databaseNow();
      expect(
        await syncThisProduct(owner(f), { linkId: one.link.id }),
      ).toMatchObject({ keys: 1 });
      const touched = await key(mine.id);
      expect(touched.manualUntil!.getTime()).toBeGreaterThanOrEqual(
        now.getTime() + 9 * 60_000,
      );
      expect(
        touched.sides.map((side) => [side.signalSeq, side.lastSignal]),
      ).toEqual([
        [1n, "OWNER"],
        [1n, "OWNER"],
      ]);
      const untouched = await key(other.id);
      expect(untouched.manualUntil).toBeNull();
      expect(untouched.sides.map((side) => side.signalSeq)).toEqual([0n, 0n]);
      await runJobs();
      expect(fake.get(f.b, one.b.id)!.title).toBe("Synced by hand");
      // It never opens the pair's window.
      expect(
        (
          await prisma.pairAutomation.findUniqueOrThrow({
            where: { id: f.automation!.id },
          })
        ).manualUntil,
      ).toBeNull();
    });

    it("Sync this product runs on a product with no key, and while paused by the owner", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f);
      await prisma.pairAutomation.update({
        where: { id: f.automation!.id },
        data: {
          status: "PAUSED",
          pauseReason: "OWNER",
          pausedFrom: "ON",
          pausedAt: new Date((await databaseNow()).getTime() - 60_000),
        },
      });
      await fake.edit(f.a, a.id, { vendor: "While paused" }, false);
      expect(
        await syncThisProduct(owner(f), { linkId: link.id }),
      ).toMatchObject({ keys: 0 });
      await runJobs();
      expect(fake.get(f.b, b.id)!.vendor).toBe("While paused");
    });

    it("Sync this product is refused while off, watching or with writes off, and answers 404 across workspaces", async () => {
      const f = await productPair();
      const { link } = await twins(f);
      const stranger = await syncingPair("ON");
      for (const action of [syncThisProduct, resumeProduct])
        await expect(
          action(
            { shop: stranger.a, userId: "101", role: "OWNER" },
            { linkId: link.id },
          ),
        ).rejects.toMatchObject({ status: 404 });
      for (const [status, code] of [
        ["OBSERVING", "WATCHING_ONLY"],
        ["OFF", "AUTOMATION_OFF"],
      ]) {
        await prisma.pairAutomation.update({
          where: { id: f.automation!.id },
          data: { status },
        });
        await expect(
          syncThisProduct(owner(f), { linkId: link.id }),
        ).rejects.toMatchObject({ code });
      }
      await prisma.pairAutomation.update({
        where: { id: f.automation!.id },
        data: { status: "ON" },
      });
      vi.stubEnv("SYNC_WRITE_ENABLED", "false");
      await expect(
        syncThisProduct(owner(f), { linkId: link.id }),
      ).rejects.toMatchObject({ code: "WRITES_DISABLED" });
      expect(await passes(link.id)).toEqual([]);
    });

    it("Sync now's product half: a full sweep carrying trigger owner, then passes that write with AUTOMATIC off, and the result", async () => {
      const f = await productPair();
      const quiet = await twins(f);
      const { a, b, link } = await twins(f);
      await fake.edit(f.a, a.id, { title: "Found by the sweep" }, false);
      const started = await syncNow(f);
      await settle(clock);
      expect(fake.get(f.b, b.id)!.title).toBe("Found by the sweep");
      expect(fake.get(f.b, quiet.b.id)!.title).toBe("Hat");
      const sweeps = await prisma.syncJob.findMany({
        where: { workspaceId: f.workspaceId, operation: "CATALOG_SWEEP" },
      });
      expect(sweeps.map((job) => job.payload)).toEqual(expect.arrayContaining([
        expect.objectContaining({ trigger: "owner", mode: "full", side: "A" }),
        expect.objectContaining({ trigger: "owner", mode: "full", side: "B" }),
      ]));
      expect(sweeps.every((job) => job.status === "SUCCEEDED")).toBe(true);
      expect((await passes(link.id))[0].payload).toMatchObject({
        trigger: "owner",
      });
      expect(
        await productManualWork(prisma, {
          workspaceId: f.workspaceId,
          pair: f.pair,
          since: started,
        }),
      ).toEqual({ waiting: 0, changed: 1, failed: 0 });
      // The window closes once the product half is done, and says what it did.
      await closeManualWindows({ workspaceIds: [f.workspaceId] });
      const closed = await automationOf(f);
      expect(closed.lastManual).toMatchObject({
        changed: 1,
        failed: 0,
        waiting: 0,
      });
      expect(
        (closed.lastManual as { finishedAt: string | null }).finishedAt,
      ).not.toBeNull();
      expect(closed.manualUntil!.getTime()).toBeLessThanOrEqual(
        (await databaseNow()).getTime(),
      );
    });

    it("Sync now's window stays open while the product half still has work, then closes", async () => {
      const f = await productPair();
      const { a, b } = await twins(f);
      await fake.edit(f.a, a.id, { title: "Found by the sweep" }, false);
      await syncNow(f);
      // The sweeps are queued but have not run: the window waits for them.
      await closeManualWindows({ workspaceIds: [f.workspaceId] });
      expect((await automationOf(f)).lastManual).toMatchObject({
        finishedAt: null,
        waiting: null,
      });
      await settle(clock);
      await closeManualWindows({ workspaceIds: [f.workspaceId] });
      expect(fake.get(f.b, b.id)!.title).toBe("Found by the sweep");
      expect((await automationOf(f)).lastManual).toMatchObject({
        changed: 1,
        waiting: 0,
      });
    });

    for (const reason of ["OWNER", "SCOPE"])
      it(`a pause (${reason}) during a Sync now window, with a pass mid-run: no mutation is sent after it`, async () => {
        const f = await productPair();
        const { a, b } = await twins(f);
        await fake.edit(f.a, a.id, { title: "Never sent" }, false);
        await syncNow(f);
        fake.before = async (call) => {
          if (
            call.operation !== "SyncPilotProductCore" ||
            call.variables.id !== b.id
          )
            return;
          fake.before = undefined;
          await prisma.pairAutomation.update({
            where: { id: f.automation!.id },
            data: {
              status: "PAUSED",
              pauseReason: reason,
              pausedFrom: "ON",
              pausedAt: await databaseNow(),
              manualUntil: null,
            },
          });
        };
        await settle(clock);
        await clock.advance(10 * 60_000);
        await settle(clock);
        expect(fake.mutations()).toEqual([]);
        expect(fake.get(f.b, b.id)!.title).toBe("Hat");
      });

    it("a pass queued before a pause does not write while the pair is paused, even carrying trigger owner", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f);
      await fake.edit(f.a, a.id, { title: "Queued" }, false);
      await syncThisProduct(owner(f), { linkId: link.id });
      await clock.advance(1_000);
      await prisma.pairAutomation.update({
        where: { id: f.automation!.id },
        data: {
          status: "PAUSED",
          pauseReason: "OWNER",
          pausedFrom: "ON",
          pausedAt: await databaseNow(),
        },
      });
      expect(await runJobs()).toBe(0);
      expect(fake.get(f.b, b.id)!.title).toBe("Hat");
    });
  },
);
