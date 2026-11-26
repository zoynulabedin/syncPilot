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
  approvePreview,
  confirmPairing,
  deleteMapping,
  disconnectStore,
  saveMapping,
} from "../../../app/services/control-plane.server";
import {
  endFormerOwnerAuthority,
  revokeInstallation,
  updateInstallationScopes,
} from "../../../app/services/installation.server";
import {
  pausePair,
  resumePair,
  syncNow,
  turnOffPair,
} from "../../../app/services/pair-controls.server";
import {
  acceptStock,
  answerStockWrite,
  checkStockNow,
  leaveBothInvalid,
  rebaselineStockKey,
  rejectStock,
  retryStock,
  setBothStock,
  switchPairToClamp,
} from "../../../app/services/stock-actions.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { runWorkerOnce } from "../../../app/services/sync-engine.server";
import {
  checkIntegrity,
  stockTestHooks,
} from "../../../app/services/stock-lane.server";
import { cleanStockHistory } from "../../../app/services/sync-purge.server";
import { useSimulatedClock } from "../simulated-clock";
import { gid, linkedProduct } from "../two-way-fixtures";
import { fake } from "./fake-shopify";
import {
  HOUR,
  MINUTE,
  SECOND,
  allOn,
  ownerB,
  ownerOf,
  switches,
  world,
  type World,
  retireWorlds,
} from "./harness";

vi.mock(
  "../../../app/services/shopify-client.server",
  async () => (await import("./fake-shopify")).shopifyClientMock,
);

const automationOf = (w: World) =>
  prisma.pairAutomation.findUniqueOrThrow({
    where: { id: w.f.automation!.id },
  });

/**
 * Pause, Resume, Sync now and Turn off; the pauses uninstall, disconnect, a scope
 * change and a lost owner impose; pairing again; the person actions, their tenant
 * scope and windows; Watch only; and the claim, gate and batching rules (section 13).
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "pair controls and person actions",
  () => {
    vi.setConfig({ testTimeout: 300_000 });
    const clock = useSimulatedClock();
    let restore: () => void;
    beforeEach(() => {
      fake.reset();
      restore = allOn();
    });
    afterEach(() => {
      stockTestHooks.crash = null;
      restore();
    });
    afterAll(async () => {
      await retireWorlds();
      await prisma.$disconnect();
    });

    describe("Pause, Resume, Sync now, Turn off", () => {
      it("Pause stops writes before the next mutation; Resume returns, recovers, and writes under the owner who resumed", async () => {
        const w = await world(clock);
        await w.addKey(100);
        expect(await pausePair(ownerOf(w))).toMatchObject({
          status: "PAUSED",
          pausedFrom: "ON",
        });
        w.sell("A", 10);
        await w.run(2 * MINUTE);
        expect(w.writes()).toBe(0);
        await expect(pausePair(ownerOf(w))).rejects.toThrow("watching or on");
        await resumePair(ownerB(w));
        expect(await automationOf(w)).toMatchObject({
          status: "ON",
          turnedOnBy: `${w.f.b}:202`,
        });
        expect((await automationOf(w)).recoveryUntil).not.toBeNull();
        await w.run(2 * MINUTE);
        expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
      });

      it("Sync now moves stock with AUTOMATIC off, and its window closes with the result", async () => {
        const w = await world(clock);
        await w.addKey(100);
        const off = switches({ AUTOMATIC: false });
        w.sell("A", 10);
        await w.run(MINUTE);
        expect(w.writes()).toBe(0);
        // The products themselves are in sync: each side's last read saw them as they are.
        const links = await prisma.productMapping.findMany({
          where: { workspaceId: w.f.workspaceId },
          include: { linkSides: true },
        });
        for (const link of links)
          for (const side of link.linkSides) {
            const product = fake
              .store(side.shopDomain)
              .products.get(
                (side.side === "A"
                  ? link.sourceProductGid
                  : link.targetProductGid)!,
              );
            if (product)
              await prisma.linkSide.update({
                where: { id: side.id },
                data: { lastReadUpdatedAt: product.updatedAt },
              });
          }
        await syncNow(ownerOf(w));
        // The product half: a full sweep of each store, which the window waits for.
        expect(
          await prisma.syncJob.count({
            where: { workspaceId: w.f.workspaceId, operation: "CATALOG_SWEEP" },
          }),
        ).toBe(2);
        for (let i = 0; i < 20; i++)
          if (!(await runWorkerOnce("pair-controls-jobs")).processed) break;
        await w.run(MINUTE);
        expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
        const automation = await automationOf(w);
        expect(automation.lastManual).toMatchObject({
          changed: 1,
          failed: 0,
          waiting: 0,
        });
        expect(
          (automation.lastManual as { finishedAt: string | null }).finishedAt,
        ).not.toBeNull();
        expect((await w.ops())[0].origin).toBe("OWNER");
        off();
      });

      it("the stock sweeps keep the product sweeps' state", async () => {
        const w = await world(clock);
        await w.addKey(100);
        const products = {
          A: { changedQueuedAt: "2999-01-01T00:00:00.000Z" },
          B: { fullQueuedAt: "2999-01-01T00:00:00.000Z" },
        };
        await prisma.pairAutomation.update({
          where: { id: w.f.automation!.id },
          data: {
            sweepState: {
              ...((await automationOf(w)).sweepState as object),
              products,
            },
          },
        });
        await w.run(2 * MINUTE);
        const state = (await automationOf(w)).sweepState as Record<
          string,
          unknown
        >;
        // The stock lane swept and saved its own keys, and left the products' alone.
        expect(state.rolling).toMatchObject({
          A: expect.any(String),
          B: expect.any(String),
        });
        expect(state.products).toEqual(products);
      });

      it("Sync now while paused by the owner moves stock and leaves automatic paused; refused when paused from watching", async () => {
        const w = await world(clock);
        await w.addKey(100);
        await pausePair(ownerOf(w));
        w.sell("A", 10);
        await syncNow(ownerOf(w));
        await w.run(MINUTE);
        expect([w.available("A"), w.available("B")]).toEqual([90, 90]);
        expect((await automationOf(w)).status).toBe("PAUSED");

        const watching = await world(clock, { status: "OBSERVING" });
        await pausePair(ownerOf(watching));
        await expect(syncNow(ownerOf(watching))).rejects.toThrow("Sync now");
      });

      it("under a stock stop Sync now moves no stock, also while paused by the owner with a key window", async () => {
        const w = await world(clock);
        await w.addKey(100);
        await prisma.pairAutomation.update({
          where: { id: w.f.automation!.id },
          data: { stockStop: "MANY_SMALL_EDITS", stockStopSide: "A" },
        });
        w.sell("A", 10);
        await syncNow(ownerOf(w));
        await w.run(MINUTE);
        expect(w.writes()).toBe(0);
        await pausePair(ownerOf(w));
        await checkStockNow(ownerOf(w), { keyId: w.keys[0].id });
        await w.run(MINUTE);
        expect(w.writes()).toBe(0);
      });

      it("an owner action with AUTOMATIC off moves its own key only", async () => {
        const w = await world(clock);
        await w.addKey(100);
        await w.addKey(100);
        const off = switches({ AUTOMATIC: false });
        w.sell("A", 10, 0);
        w.sell("A", 10, 1);
        await w.run(MINUTE);
        await checkStockNow(ownerOf(w), { keyId: w.keys[0].id });
        await w.run(MINUTE);
        expect(w.available("B", 0)).toBe(90);
        expect(w.available("B", 1)).toBe(100);
        off();
      });

      it("Turn off is refused while a write is unsettled, then retires every key and stops every write", async () => {
        const w = await world(clock);
        const key = await w.addKey(100);
        fake.applyFaults = [{ shop: w.f.b, fault: "LOSE_RESPONSE" }];
        stockTestHooks.crash = (point) => {
          if (point === "write:after-send") fake.store(w.f.b).down = true;
        };
        w.sell("A", 10);
        await w.run(3 * SECOND, { idleStepMs: SECOND });
        stockTestHooks.crash = null;
        await pausePair(ownerOf(w));
        await expect(turnOffPair(ownerOf(w))).rejects.toThrow(
          "1 stock writes are not settled",
        );
        fake.store(w.f.b).down = false;
        await resumePair(ownerOf(w));
        await w.run(MINUTE);
        await pausePair(ownerOf(w));
        const result = await turnOffPair(ownerOf(w));
        expect(result).toMatchObject({ keys: 1, links: 1 });
        expect(await automationOf(w)).toMatchObject({
          status: "OFF",
          turnedOnBy: null,
          needsRebaseline: false,
        });
        expect(
          await prisma.productMapping.findUniqueOrThrow({
            where: { id: key.linkId },
          }),
        ).toMatchObject({
          state: "UNLINKED",
          holdReason: "TURNED_OFF",
        });
        expect((await w.key()).state).toBe("RETIRED");
        const writes = w.writes();
        w.sell("A", 5);
        await w.run(MINUTE);
        expect(w.writes()).toBe(writes);
      });
    });

    describe("pauses the system imposes (4.7)", () => {
      it("a scope change pauses an ON pair, keeps pausedFrom on a paused one, leaves OFF alone, and nothing writes", async () => {
        const on = await world(clock);
        await on.addKey(100);
        await updateInstallationScopes(on.f.a, ["read_products"]);
        expect(await automationOf(on)).toMatchObject({
          status: "PAUSED",
          pausedFrom: "ON",
          pauseReason: "SCOPE",
        });
        on.sell("A", 10);
        await on.run(MINUTE);
        expect(on.writes()).toBe(0);

        const watching = await world(clock, { status: "OBSERVING" });
        await pausePair(ownerOf(watching));
        await updateInstallationScopes(watching.f.a, ["read_products"]);
        expect(await automationOf(watching)).toMatchObject({
          pausedFrom: "OBSERVING",
          pauseReason: "SCOPE",
        });

        const off = await world(clock, { status: "OFF" });
        await updateInstallationScopes(off.f.a, ["read_products"]);
        expect((await automationOf(off)).status).toBe("OFF");
      });

      it("the owner who turned it on losing the role pauses the pair, and nothing further is written", async () => {
        const w = await world(clock);
        await w.addKey(100);
        await endFormerOwnerAuthority(w.f.a, "101");
        expect(await automationOf(w)).toMatchObject({
          status: "PAUSED",
          pauseReason: "OWNER_ENDED",
        });
        w.sell("A", 10);
        await w.run(MINUTE);
        expect(w.writes()).toBe(0);
      });

      it("a disconnect pauses the pair and keeps its rows", async () => {
        const w = await world(clock);
        await w.addKey(100);
        await disconnectStore(ownerOf(w), w.f.b);
        expect(await automationOf(w)).toMatchObject({
          status: "PAUSED",
          pauseReason: "UNINSTALL",
        });
        expect((await w.key()).state).toBe("ACTIVE");
      });

      it("pairing again after B was uninstalled 6 hours: same rows, Count changes in both stores gives 85/85", async () => {
        const w = await world(clock);
        const key = await w.addKey(100);
        await revokeInstallation(w.f.b);
        expect((await automationOf(w)).status).toBe("PAUSED");
        w.sell("A", 10);
        fake.sell(w.f.b, key.item.B, w.location.B, 5, { lose: true });
        w.truth[0] -= 5;
        await clock.advance(6 * HOUR);
        // B is installed again, then the two owners pair the stores from B.
        await prisma.shopConnection.update({
          where: { shopDomain: w.f.b },
          data: { status: "CONNECTED", uninstalledAt: null },
        });
        await prisma.workspaceMember.updateMany({
          where: { workspaceId: w.f.workspaceId },
          data: { status: "REVOKED" },
        });
        const now = await databaseNow();
        const request = await prisma.storePairingRequest.create({
          data: {
            initiatingShop: w.f.b,
            destinationShop: w.f.a,
            state: "ACCEPTED",
            expiresAt: new Date(now.getTime() + HOUR),
            initiatingActor: "202",
            destinationActor: "101",
            destinationApprovedAt: now,
            organizationConfirmed: true,
          },
        });
        const { workspace } = await confirmPairing(ownerB(w), {
          requestId: request.id,
        });
        const pair = await prisma.storePair.findFirstOrThrow({
          where: { workspaceId: workspace.id },
        });
        expect([pair.sourceShop, pair.targetShop]).toEqual([w.f.a, w.f.b]);
        const automation = await prisma.pairAutomation.findUniqueOrThrow({
          where: { storePairId: pair.id },
        });
        expect(automation).toMatchObject({
          workspaceId: workspace.id,
          needsRebaseline: true,
          turnedOnBy: null,
        });
        expect(
          await prisma.productMapping.findUniqueOrThrow({
            where: { id: key.linkId },
          }),
        ).toMatchObject({ workspaceId: workspace.id });
        const moved = await prisma.stockKey.findUniqueOrThrow({
          where: { id: key.id },
        });
        expect(moved).toMatchObject({
          workspaceId: workspace.id,
          storePairId: pair.id,
          state: "ACTIVE",
        });
        w.f = { ...w.f, workspaceId: workspace.id, pair, automation };
        await resumePair(ownerB(w));
        await w.run(3 * MINUTE);
        expect([w.available("A"), w.available("B")]).toEqual([85, 85]);
        expect((await w.ops()).at(-1)?.origin).toBe("AUTOMATIC");
        expect((await automationOf(w)).turnedOnBy).toBe(`${w.f.b}:202`);
      });

      it("pairing a store with a third store retires the old pair's keys and turns its links off", async () => {
        const w = await world(clock);
        const key = await w.addKey(100);
        await revokeInstallation(w.f.b);
        const third = `twoway-c-${randomUUID().slice(0, 8)}.myshopify.com`;
        await prisma.shopConnection.create({
          data: { shopDomain: third, currency: "USD" },
        });
        await prisma.shopConnection.update({
          where: { shopDomain: w.f.a },
          data: { workspaceId: null },
        });
        const now = await databaseNow();
        const request = await prisma.storePairingRequest.create({
          data: {
            initiatingShop: w.f.a,
            destinationShop: third,
            state: "ACCEPTED",
            expiresAt: new Date(now.getTime() + HOUR),
            initiatingActor: "101",
            destinationActor: "303",
            destinationApprovedAt: now,
            organizationConfirmed: true,
          },
        });
        await confirmPairing(ownerOf(w), { requestId: request.id });
        expect((await w.key()).state).toBe("RETIRED");
        expect(
          await prisma.productMapping.findUniqueOrThrow({
            where: { id: key.linkId },
          }),
        ).toMatchObject({
          state: "UNLINKED",
          holdReason: "TURNED_OFF",
        });
        expect((await automationOf(w)).status).toBe("OFF");
      });
    });

    describe("person actions", () => {
      it("are owner only, audited, and an owner of another workspace gets 404 for a key, an op and a conflict", async () => {
        const w = await world(clock);
        await w.addKey(100);
        const other = await world(clock);
        await other.addKey(100);
        const op = await prisma.stockOp.create({
          data: {
            id: randomUUID(),
            workspaceId: w.f.workspaceId,
            stockKeyId: w.keys[0].id,
            side: "B",
            shopDomain: w.f.b,
            fromQty: 1,
            toQty: -1,
            delta: -2,
            requestJson: "{}",
            status: "FAILED",
            firstSentAt: new Date(),
          },
        });
        const conflict = await prisma.syncConflict.create({
          data: {
            workspaceId: w.f.workspaceId,
            code: "STOCK_BOTH_INVALID",
            resourceId: w.keys[0].id,
            details: {},
          },
        });
        const stranger = ownerOf(other);
        const keyId = w.keys[0].id;
        for (const action of [
          () => acceptStock(stranger, { keyId, side: "A" }),
          () => rejectStock(stranger, { keyId, side: "A" }),
          () => setBothStock(stranger, { keyId, quantity: 1 }),
          () => answerStockWrite(stranger, { keyId, side: "B", landed: true }),
          () => rebaselineStockKey(stranger, { keyId, winner: "A" }),
          () => retryStock(stranger, { keyId }),
          () => checkStockNow(stranger, { keyId }),
          () => switchPairToClamp(stranger, { opId: op.id }),
          () => leaveBothInvalid(stranger, { conflictId: conflict.id }),
        ])
          await expect(action()).rejects.toMatchObject({ status: 404 });
        const viewer = { ...ownerOf(w), role: "VIEWER" as const };
        await expect(checkStockNow(viewer, { keyId })).rejects.toMatchObject({
          status: 403,
        });
        await checkStockNow(ownerOf(w), { keyId });
        expect(
          await prisma.auditEvent.count({
            where: { workspaceId: w.f.workspaceId, action: "STOCK_CHECK_NOW" },
          }),
        ).toBe(1);
      });

      it("Switch this pair to CLAMP on a refused write below zero; Leave it resolves STOCK_BOTH_INVALID and moves no number", async () => {
        const w = await world(clock);
        await w.addKey(100);
        const op = await prisma.stockOp.create({
          data: {
            id: randomUUID(),
            workspaceId: w.f.workspaceId,
            stockKeyId: w.keys[0].id,
            side: "B",
            shopDomain: w.f.b,
            fromQty: 1,
            toQty: -1,
            delta: -2,
            requestJson: "{}",
            status: "FAILED",
            firstSentAt: new Date(),
          },
        });
        await switchPairToClamp(ownerOf(w), { opId: op.id });
        expect((await automationOf(w)).targetMode).toBe("CLAMP");
        expect((await w.sideRow("A")).lastSignal).toBe("OWNER");
        const row = await prisma.syncConflict.create({
          data: {
            workspaceId: w.f.workspaceId,
            code: "STOCK_BOTH_INVALID",
            resourceId: w.keys[0].id,
            details: {},
          },
        });
        await leaveBothInvalid(ownerOf(w), { conflictId: row.id });
        expect(
          (
            await prisma.syncConflict.findUniqueOrThrow({
              where: { id: row.id },
            })
          ).status,
        ).toBe("RESOLVED");
        expect((await w.key()).agreed).toBe(100);
      });

      it("a new location opens keys; a store with no level there seeds from the other; Retry on SEED_BLOCKED seeds once stocked", async () => {
        const w = await world(clock);
        const key = await w.addKey(30);
        await pausePair(ownerOf(w));
        const n = 7_000_000 + Math.floor(Math.random() * 1_000_000);
        const location = { A: gid("Location", n), B: gid("Location", n + 1) };
        await prisma.locationSnapshot.createMany({
          data: [
            { shopDomain: w.f.a, locationGid: location.A, name: "A2" },
            { shopDomain: w.f.b, locationGid: location.B, name: "B2" },
          ],
        });
        await w.sync();
        fake.stock(w.f.a, key.item.A, location.A, 12);
        fake.store(w.f.b).locations.set(location.B, { active: true });
        // A second product stocked in neither store there: both levels are activated.
        const blocked = await linkedProduct(w.f);
        fake.stock(
          w.f.a,
          blocked.variants[0].sourceInventoryGid!,
          location.A,
          4,
        );
        fake.stock(
          w.f.b,
          blocked.variants[0].targetInventoryGid!,
          location.B,
          0,
          { active: false },
        );
        fake
          .store(w.f.a)
          .levels.delete(
            `${blocked.variants[0].sourceInventoryGid}|${location.A}`,
          );
        const mapping = await saveMapping(ownerOf(w), {
          kind: "LOCATION",
          sourceShop: w.f.a,
          sourceGid: location.A,
          targetShop: w.f.b,
          targetGid: location.B,
        });
        const keys = await prisma.stockKey.findMany({
          where: { locationMappingId: mapping.id },
        });
        expect(keys).toHaveLength(2);
        const first = keys.find((k) => k.variantMappingId === key.variantId)!;
        expect(first).toMatchObject({
          state: "SEEDING",
          seedSide: "A",
          seedKnownOther: null,
        });
        await resumePair(ownerOf(w));
        await w.run(2 * MINUTE);
        expect(fake.level(w.f.b, key.item.B, location.B)?.available).toBe(12);
        const other = await prisma.stockKey.findUniqueOrThrow({
          where: { id: keys.find((k) => k !== first)!.id },
        });
        expect(other.state).toBe("ACTIVE");
        expect(
          fake.calls.filter((c) => c.operation === "SyncPilotStockActivate")
            .length,
        ).toBeGreaterThan(0);
        await deleteMapping(ownerOf(w), {
          kind: "LOCATION",
          id: mapping.id,
        }).catch((error) => {
          expect(String(error)).toContain("Pause");
        });
      });

      it("Retry on a SEED_BLOCKED key after the item is stocked: the key seeds", async () => {
        const w = await world(clock);
        const key = await w.addKey(10);
        await prisma.stockKey.update({
          where: { id: key.id },
          data: {
            state: "SEEDING",
            seedSide: "A",
            seedKnownOther: 0,
            wakeAt: new Date(fake.now()),
          },
        });
        fake.store(w.f.a).levels.delete(`${key.item.A}|${w.location.A}`);
        // The copy store's item was created with no quantities.
        fake.type(w.f.b, key.item.B, w.location.B, 0, { lose: true });
        await w.run(MINUTE);
        expect((await w.key()).state).toBe("SEED_BLOCKED");
        fake.stock(w.f.a, key.item.A, w.location.A, 7);
        await retryStock(ownerOf(w), { keyId: key.id });
        await w.run(MINUTE);
        expect((await w.key()).state).toBe("ACTIVE");
        expect([w.available("A"), w.available("B")]).toEqual([7, 7]);
      });

      it("Use A's on a HELD_BASELINE key from a seed with no winner", async () => {
        const w = await world(clock);
        const key = await w.addKey({ A: 9, B: 4 });
        await prisma.stockKey.update({
          where: { id: key.id },
          data: {
            state: "SEEDING",
            seedSide: null,
            seedKnownOther: null,
            agreed: null,
            wakeAt: new Date(fake.now()),
          },
        });
        await w.run(MINUTE);
        expect((await w.key()).sides.map((s) => s.status)).toEqual([
          "HELD_BASELINE",
          "HELD_BASELINE",
        ]);
        expect(w.writes()).toBe(0);
        await rebaselineStockKey(ownerOf(w), { keyId: key.id, winner: "A" });
        await w.run(MINUTE);
        expect([w.available("A"), w.available("B")]).toEqual([9, 9]);
        expect(await w.events("REBASELINE")).toHaveLength(1);
      });
    });

    describe("Watch only (OBSERVING)", () => {
      it("logs one WOULD_WRITE for a stock change and sends nothing; a hold is logged as would hold; a seed never activates", async () => {
        const w = await world(clock, { status: "OBSERVING" });
        await w.addKey(100);
        w.sell("A", 10);
        await w.run(5 * MINUTE);
        expect(w.writes()).toBe(0);
        expect(await w.events("WOULD_WRITE")).toHaveLength(1);
        expect((await w.key()).agreed).toBe(90);
        w.type("A", 10);
        w.type("B", 40);
        await w.run(3 * MINUTE);
        const held = await w.events("HELD");
        expect(held.some((e) => e.note?.includes("would hold"))).toBe(true);
        expect((await w.key()).sides.every((s) => s.status === "OK")).toBe(
          true,
        );
        const seeding = await w.addKey(5);
        await prisma.stockKey.update({
          where: { id: seeding.id },
          data: {
            state: "SEEDING",
            seedSide: "A",
            seedKnownOther: 0,
            wakeAt: new Date(fake.now()),
          },
        });
        fake.store(w.f.b).levels.delete(`${seeding.item.B}|${w.location.B}`);
        await w.run(MINUTE);
        expect(
          fake.calls.some((c) => c.operation === "SyncPilotStockActivate"),
        ).toBe(false);
      });
    });

    describe("integrity, claims, gates and batching", () => {
      it("a pair paused overnight with sales in both stores raises no LEDGER_INCONSISTENT, and a key after Set both adds up, also after a CHECKPOINT", async () => {
        const w = await world(clock);
        await w.addKey(100);
        w.sell("A", 2);
        await w.run(MINUTE);
        await pausePair(ownerOf(w));
        w.sell("A", 3);
        w.sell("B", 4);
        await w.run(MINUTE);
        await clock.advance(12 * HOUR);
        expect(await checkIntegrity(w.f.pair.id)).toEqual([]);
        await setBothStock(ownerOf(w), { keyId: w.keys[0].id, quantity: 70 });
        await resumePair(ownerOf(w));
        await w.run(2 * MINUTE);
        expect(await checkIntegrity(w.f.pair.id)).toEqual([]);
        // The stock log ages past its 90 days; the purge restates agreed in a CHECKPOINT.
        await clock.advance(100 * 24 * HOUR);
        const later = await databaseNow();
        await cleanStockHistory(w.f.workspaceId, 0, later, 1000);
        expect(await w.events("CHECKPOINT")).toHaveLength(1);
        expect(await w.events("OBSERVED_ORDER")).toHaveLength(0);
        expect(await checkIntegrity(w.f.pair.id)).toEqual([]);
        // A key whose record does not add up is held for a person.
        await prisma.stockKey.update({
          where: { id: w.keys[0].id },
          data: { agreed: 71 },
        });
        expect(await checkIntegrity(w.f.pair.id)).toEqual([
          { keyId: w.keys[0].id, reason: "SUM" },
        ]);
        expect((await w.sideRow("A")).status).toBe("LEDGER_INCONSISTENT");
      });

      it("one open write per side: the partial unique index refuses a second", async () => {
        const w = await world(clock);
        await w.addKey(100);
        const op = (id: string) => ({
          id,
          workspaceId: w.f.workspaceId,
          stockKeyId: w.keys[0].id,
          side: "B",
          shopDomain: w.f.b,
          fromQty: 1,
          toQty: 2,
          delta: 1,
          requestJson: "{}",
          status: "SENT",
          firstSentAt: new Date(),
        });
        await prisma.stockOp.create({ data: op(randomUUID()) });
        await expect(
          prisma.stockOp.create({ data: op(randomUUID()) }),
        ).rejects.toMatchObject({ code: "P2002" });
      });

      it("a long import holding the job lane does not delay a sale's write", async () => {
        const w = await world(clock);
        await w.addKey(100);
        await prisma.syncJob.create({
          data: {
            workspaceId: w.f.workspaceId,
            policyId: "",
            sourceShop: w.f.a,
            targetShop: w.f.a,
            operation: "CATALOG_IMPORT",
            status: "RUNNING",
            leaseOwner: "importer",
            leaseUntil: new Date(Date.now() + HOUR),
          },
        });
        w.sell("A", 1);
        await w.run(10 * SECOND, { idleStepMs: SECOND });
        expect(w.available("B")).toBe(99);
      });

      it("a switch that flips mid-settle leaves the op open with the same key, and it sends when the switch reopens", async () => {
        const w = await world(clock);
        await w.addKey(100);
        let flipped = false;
        stockTestHooks.crash = (point) => {
          if (point === "write:before-send" && !flipped) {
            flipped = true;
            process.env.INVENTORY_WRITE_ENABLED = "false";
          }
        };
        w.sell("A", 10);
        await w.run(30 * SECOND, { idleStepMs: 5 * SECOND });
        stockTestHooks.crash = null;
        const [op] = await w.ops();
        expect(op.status).toBe("SENT");
        expect(w.available("B")).toBe(100);
        process.env.INVENTORY_WRITE_ENABLED = "true";
        await w.run(MINUTE);
        expect((await w.ops()).map((o) => o.status)).toEqual(["APPLIED"]);
        expect(w.available("B")).toBe(90);
        const sends = fake.calls.filter(
          (c) => c.operation === "SyncPilotStockApply",
        );
        expect(new Set(sends.map((c) => c.variables.idempotencyKey))).toEqual(
          new Set([op.id]),
        );
      });

      it("an op past 23 hours with the switches off is resolved by a read", async () => {
        const w = await world(clock);
        await w.addKey(100);
        fake.applyFaults = [{ shop: w.f.b, fault: "LOSE_RESPONSE" }];
        stockTestHooks.crash = (point) => {
          if (point === "write:after-send") fake.store(w.f.b).down = true;
        };
        w.sell("A", 10);
        await w.run(5 * SECOND, { idleStepMs: SECOND });
        stockTestHooks.crash = null;
        const off = switches({ SYNC: false, INVENTORY: false });
        await clock.advance(24 * HOUR);
        fake.store(w.f.b).down = false;
        await w.run(10 * MINUTE, { idleStepMs: 2 * MINUTE });
        expect((await w.ops())[0].status).toBe("ASSUMED_APPLIED");
        expect((await w.sideRow("B")).seen).toBe(90);
        off();
      });

      it("reads for 25 keys at one location make one call per store, each with its own store; a failed read changes nothing", async () => {
        const w = await world(clock);
        for (let i = 0; i < 25; i++) await w.addKey(10);
        for (let i = 0; i < 25; i++) w.sell("A", 1, i, { lose: true });
        for (let i = 0; i < 25; i++) w.sell("B", 1, i, { lose: true });
        await prisma.stockKeySide.updateMany({
          where: { stockKey: { storePairId: w.f.pair.id } },
          data: { signalSeq: { increment: 1 }, lastSignal: "SWEEP" },
        });
        await prisma.stockKey.updateMany({
          where: { storePairId: w.f.pair.id },
          data: { wakeAt: new Date(fake.now()) },
        });
        // Store B's read fails: nothing about B changes, A still counts. No sweep is due.
        await prisma.pairAutomation.update({
          where: { id: w.f.automation!.id },
          data: {
            sweepState: {
              rolling: {
                A: new Date(fake.now()).toISOString(),
                B: new Date(fake.now()).toISOString(),
              },
              changed: {
                A: new Date(fake.now()).toISOString(),
                B: new Date(fake.now()).toISOString(),
              },
              nightly: new Date(fake.now() + 365 * 24 * HOUR).toISOString(),
            },
          },
        });
        fake.store(w.f.b).down = true;
        const before = await prisma.stockKeySide.findMany({
          where: { side: "B", stockKey: { storePairId: w.f.pair.id } },
        });
        await w.step();
        const reads = fake.calls.filter(
          (c) => c.operation === "SyncPilotStockRead",
        );
        expect(reads.filter((c) => c.shop === w.f.a)).toHaveLength(1);
        expect(
          (reads.find((c) => c.shop === w.f.a)!.variables.itemIds as string[])
            .length,
        ).toBe(25);
        const after = await prisma.stockKeySide.findMany({
          where: { side: "B", stockKey: { storePairId: w.f.pair.id } },
        });
        expect(after.map((s) => [s.seen, s.readSeq])).toEqual(
          before.map((s) => [s.seen, s.readSeq]),
        );
        fake.store(w.f.b).down = false;
        await w.run(5 * MINUTE);
        for (let i = 0; i < 25; i++)
          expect([w.available("A", i), w.available("B", i)]).toEqual([8, 8]);
        for (const call of fake.calls)
          if (call.operation === "SyncPilotStockRead")
            for (const item of call.variables.itemIds as string[])
              expect(
                w.keys.some(
                  (k) => k.item[call.shop === w.f.a ? "A" : "B"] === item,
                ),
              ).toBe(true);
      });

      it("Stop syncing this product on a link with keys: a sale in A then writes nothing to B", async () => {
        const w = await world(clock);
        const key = await w.addKey(100);
        await deleteMapping(ownerOf(w), { kind: "PRODUCT", id: key.linkId });
        w.sell("A", 10);
        await w.run(MINUTE);
        expect(w.writes()).toBe(0);
        expect((await w.key()).state).toBe("RETIRED");
      });

      it("a product job touching a store in the stock lane's backoff waits unclaimed, spending no attempt", async () => {
        const w = await world(clock);
        const key = await w.addKey(100);
        await prisma.syncJob.updateMany({
          where: { status: { in: ["PENDING", "RETRY", "RUNNING"] } },
          data: { status: "CANCELLED" },
        });
        const job = await prisma.syncJob.create({
          data: {
            workspaceId: w.f.workspaceId,
            policyId: "",
            sourceShop: w.f.a,
            targetShop: w.f.b,
            operation: "PRODUCT_PASS",
            linkId: key.linkId,
            lane: 0,
            idempotencyKey: `pass:${key.linkId}:backoff`,
          },
        });
        await prisma.shopStockHealth.upsert({
          where: { shopDomain: w.f.b },
          create: {
            shopDomain: w.f.b,
            state: "BACKOFF",
            failures: 3,
            nextTryAt: new Date(fake.now() + HOUR),
          },
          update: {
            state: "BACKOFF",
            failures: 3,
            nextTryAt: new Date(fake.now() + HOUR),
          },
        });
        await runWorkerOnce("backoff-jobs");
        expect(
          (await prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } }))
            .attempts,
        ).toBe(0);
        await prisma.shopStockHealth.update({
          where: { shopDomain: w.f.b },
          data: { nextTryAt: null, state: "OK" },
        });
        await runWorkerOnce("backoff-jobs");
        expect(
          (await prisma.syncJob.findUniqueOrThrow({ where: { id: job.id } }))
            .attempts,
        ).toBe(1);
      });

      it("the old plan path refuses a pair whose automation is on", async () => {
        const w = await world(clock);
        await expect(
          approvePreview(ownerOf(w), "any-preview"),
        ).rejects.toMatchObject({ code: "AUTOMATION_ON" });
      });
    });

    describe("above PostgreSQL's bind limit", () => {
      it("recovery signals and Turn off retires more than 32,767 sides", async () => {
        const w = await world(clock);
        const { variants } = await linkedProduct(w.f, { variants: 1 });
        const count = 16_500;
        const ids = Array.from({ length: count }, () => randomUUID());
        await prisma.stockKey.createMany({
          data: ids.map((id, n) => ({
            id,
            workspaceId: w.f.workspaceId,
            storePairId: w.f.pair.id,
            variantMappingId: `${variants[0].id}-${n}`,
            locationMappingId: w.locationId,
            state: "ACTIVE",
            agreed: 1,
          })),
        });
        await prisma.stockKeySide.createMany({
          data: ids.flatMap((id, n) =>
            (["A", "B"] as const).map((side) => ({
              stockKeyId: id,
              side,
              shopDomain: side === "A" ? w.f.a : w.f.b,
              itemGid: gid("InventoryItem", `big-${side}-${n}-${w.f.key}`),
              locationGid: w.location[side],
              seen: 1,
            })),
          ),
        });
        const { recoverPair } =
          await import("../../../app/services/stock-lane.server");
        const signalled = await recoverPair(w.f.automation!);
        expect(signalled).toBe(count * 2);
        expect(
          await prisma.stockKeySide.count({
            where: {
              stockKey: { storePairId: w.f.pair.id },
              lastSignal: "RECOVERY",
            },
          }),
        ).toBe(count * 2);
        await pausePair(ownerOf(w));
        await expect(turnOffPair(ownerOf(w))).resolves.toMatchObject({
          keys: count,
        });
        expect(
          await prisma.stockKeySide.count({
            where: { stockKey: { storePairId: w.f.pair.id }, retiredAt: null },
          }),
        ).toBe(0);
        const { retireKeys } =
          await import("../../../app/services/stock-lane.server");
        const more = Array.from({ length: 17_000 }, () => randomUUID());
        await prisma.$transaction((tx) => retireKeys(tx, more, new Date()), {
          timeout: 60_000,
        });
      });
    });
  },
);
