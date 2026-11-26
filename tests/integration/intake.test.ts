import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import prisma from "../../app/db.server";
import { runIntakeOnce } from "../../app/services/intake.server";
import { databaseNow } from "../../app/services/database-clock.server";
import {
  heartbeatGapBefore,
  recoverAllPairs,
  runStockOnce,
} from "../../app/services/stock-lane.server";
import { useSimulatedClock } from "./simulated-clock";
import {
  delivery,
  drainIntake,
  gid,
  linkedProduct,
  mappedLocation,
  stockKey,
  syncingPair,
} from "./two-way-fixtures";

const SECOND = 1000;
const event = (id: string) =>
  prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
const side = (id: string) =>
  prisma.stockKeySide.findUniqueOrThrow({ where: { id } });
/** A key's side by its letter. */
const sideOf = (
  key: {
    sides: { id: string; side: string; itemGid: string; locationGid: string }[];
  },
  letter: "A" | "B",
) => key.sides.find((row) => row.side === letter)!;
const dirty = (shopDomain: string, productGid: string) =>
  prisma.dirtyResource.findUnique({
    where: {
      shopDomain_kind_gid: { shopDomain, kind: "PRODUCT", gid: productGid },
    },
  });

describe.skipIf(!process.env.TEST_DATABASE_URL)("intake", () => {
  const clock = useSimulatedClock();
  afterAll(() => prisma.$disconnect());

  describe("who it acts for", () => {
    it("ignores every delivery for a pair whose automation is OFF or absent, with no read and no job", async () => {
      for (const status of [null, "OFF"]) {
        const f = await syncingPair(status);
        const { variants, productA } = await linkedProduct(f);
        const location = await mappedLocation(f);
        const key = await stockKey(f, variants[0], location);
        const stock = await delivery(f.a, "INVENTORY_LEVELS_UPDATE", {
          resourceId: variants[0].sourceInventoryGid!,
          locationGid: location.sourceLocationGid,
        });
        const product = await delivery(f.a, "PRODUCTS_UPDATE", {
          resourceId: productA,
        });
        await drainIntake();
        for (const id of [stock.id, product.id])
          expect(await event(id)).toMatchObject({
            status: "IGNORED",
            outcome: "NOT_SYNCING",
          });
        expect(await side(sideOf(key, "A").id)).toMatchObject({
          signalSeq: 0n,
        });
        expect(await dirty(f.a, productA)).toBeNull();
        expect(
          await prisma.syncJob.count({ where: { workspaceId: f.workspaceId } }),
        ).toBe(0);
      }
    });

    it("acts while watching, on and paused, so signals wait for the pair", async () => {
      for (const status of ["OBSERVING", "ON", "PAUSED"]) {
        const f = await syncingPair(status);
        const { variants } = await linkedProduct(f);
        const location = await mappedLocation(f);
        const key = await stockKey(f, variants[0], location);
        const stock = await delivery(f.b, "INVENTORY_LEVELS_UPDATE", {
          resourceId: variants[0].targetInventoryGid!,
          locationGid: location.targetLocationGid,
        });
        await drainIntake();
        expect(await event(stock.id)).toMatchObject({
          status: "PROCESSED",
          outcome: "STOCK_SIGNAL",
        });
        expect((await side(sideOf(key, "B").id)).signalSeq).toBe(1n);
      }
    });

    it("ignores an uninstalled store's delivery", async () => {
      const f = await syncingPair();
      await prisma.shopConnection.update({
        where: { shopDomain: f.a },
        data: { status: "UNINSTALLED", uninstalledAt: new Date() },
      });
      const stored = await delivery(f.a, "PRODUCTS_UPDATE", {
        resourceId: gid("Product", 1),
      });
      await drainIntake();
      expect(await event(stored.id)).toMatchObject({
        status: "IGNORED",
        outcome: "UNINSTALLED",
      });
    });
  });

  describe("stock deliveries", () => {
    it("raise the signal on the live side of the level, with the newest signed time, and wake its key in 250 ms", async () => {
      const f = await syncingPair();
      const { variants } = await linkedProduct(f);
      const location = await mappedLocation(f);
      const key = await stockKey(f, variants[0], location);
      const [a, b] = [sideOf(key, "A"), sideOf(key, "B")];
      const later = new Date("2026-11-20T10:00:05.000Z"),
        earlier = new Date("2026-11-20T10:00:01.000Z");
      await prisma.stockKey.update({
        where: { id: key.id },
        data: { wakeAt: new Date("2099-01-01") },
      });
      const before = await databaseNow();
      const first = await delivery(f.a, "INVENTORY_LEVELS_UPDATE", {
        resourceId: a.itemGid,
        locationGid: a.locationGid,
        signedUpdatedAt: later,
      });
      await drainIntake();
      const after = await databaseNow();
      expect(await event(first.id)).toMatchObject({
        status: "PROCESSED",
        outcome: "STOCK_SIGNAL",
        attempts: 1,
      });
      expect(await side(a.id)).toMatchObject({
        signalSeq: 1n,
        lastSignal: "WEBHOOK",
        signalUpdatedAt: later,
      });
      // The other side and the stock numbers are untouched: a delivery is only a signal.
      expect(await side(b.id)).toMatchObject({ signalSeq: 0n, seen: 10 });
      const woken = (
        await prisma.stockKey.findUniqueOrThrow({ where: { id: key.id } })
      ).wakeAt!.getTime();
      expect(woken).toBeGreaterThanOrEqual(before.getTime() + 250);
      expect(woken).toBeLessThanOrEqual(after.getTime() + 250);
      // An older delivery still signals, and keeps the newer time.
      await delivery(f.a, "INVENTORY_LEVELS_UPDATE", {
        resourceId: a.itemGid,
        locationGid: a.locationGid,
        signedUpdatedAt: earlier,
      });
      await drainIntake();
      expect(await side(a.id)).toMatchObject({
        signalSeq: 2n,
        signalUpdatedAt: later,
      });
      // A wake already due stays due.
      expect(
        (
          await prisma.stockKey.findUniqueOrThrow({ where: { id: key.id } })
        ).wakeAt!.getTime(),
      ).toBeLessThanOrEqual(woken);
    });

    it("with no key, mark a linked variant's product dirty only at a mapped location, and lose nothing", async () => {
      const f = await syncingPair();
      const { variants, productB, link } = await linkedProduct(f);
      const location = await mappedLocation(f);
      const mapped = await delivery(f.b, "INVENTORY_LEVELS_UPDATE", {
        resourceId: variants[0].targetInventoryGid!,
        locationGid: location.targetLocationGid,
      });
      const unmappedLocation = await delivery(f.b, "INVENTORY_LEVELS_UPDATE", {
        resourceId: variants[0].targetInventoryGid!,
        locationGid: gid("Location", 999_999_999),
      });
      const unknownItem = await delivery(f.b, "INVENTORY_LEVELS_UPDATE", {
        resourceId: gid("InventoryItem", 999_999_999),
        locationGid: location.targetLocationGid,
      });
      await drainIntake();
      expect(await event(mapped.id)).toMatchObject({
        status: "PROCESSED",
        outcome: "DIRTY",
      });
      expect(await dirty(f.b, productB)).toMatchObject({
        productMappingId: link.id,
        version: 1n,
        workspaceId: f.workspaceId,
      });
      for (const id of [unmappedLocation.id, unknownItem.id])
        expect(await event(id)).toMatchObject({
          status: "IGNORED",
          outcome: "UNMAPPED",
        });
    });

    it("never signal a retired side, or a key of another pair", async () => {
      const f = await syncingPair();
      const { variants } = await linkedProduct(f);
      const location = await mappedLocation(f);
      const key = await stockKey(f, variants[0], location, "RETIRED");
      await prisma.stockKeySide.updateMany({
        where: { stockKeyId: key.id },
        data: { retiredAt: new Date() },
      });
      await prisma.variantMapping.update({
        where: { id: variants[0].id },
        data: { state: "REMOVED" },
      });
      const other = await syncingPair();
      const stale = await prisma.stockKey.create({
        data: {
          workspaceId: other.workspaceId,
          storePairId: other.pair.id,
          variantMappingId: "elsewhere",
          locationMappingId: "elsewhere",
          state: "ACTIVE",
          sides: {
            create: {
              side: "A",
              shopDomain: f.a,
              itemGid: gid("InventoryItem", "stale-1"),
              locationGid: location.sourceLocationGid,
            },
          },
        },
        include: { sides: true },
      });
      const retired = await delivery(f.a, "INVENTORY_LEVELS_UPDATE", {
        resourceId: sideOf(key, "A").itemGid,
        locationGid: sideOf(key, "A").locationGid,
      });
      const elsewhere = await delivery(f.a, "INVENTORY_LEVELS_UPDATE", {
        resourceId: stale.sides[0].itemGid,
        locationGid: stale.sides[0].locationGid,
      });
      await drainIntake();
      for (const id of [retired.id, elsewhere.id])
        expect(await event(id)).toMatchObject({ outcome: "UNMAPPED" });
      expect((await side(sideOf(key, "A").id)).signalSeq).toBe(0n);
      expect((await side(stale.sides[0].id)).signalSeq).toBe(0n);
    });

    it("inventory_items/update signals the item at every location and marks its product dirty", async () => {
      const f = await syncingPair();
      const { variants, productA } = await linkedProduct(f);
      const [one, two] = [await mappedLocation(f), await mappedLocation(f)];
      const keys = [
        await stockKey(f, variants[0], one),
        await stockKey(f, variants[0], two),
      ];
      const item = await delivery(f.a, "INVENTORY_ITEMS_UPDATE", {
        resourceId: variants[0].sourceInventoryGid!,
        signedUpdatedAt: new Date("2026-11-20T10:00:00Z"),
      });
      await drainIntake();
      expect(await event(item.id)).toMatchObject({ outcome: "STOCK_SIGNAL" });
      for (const key of keys)
        expect(await side(sideOf(key, "A").id)).toMatchObject({
          signalSeq: 1n,
          // No time value: the item's updated_at says nothing of a level.
          signalUpdatedAt: null,
        });
      expect(await dirty(f.a, productA)).toMatchObject({ version: 1n });
    });
  });

  describe("product deliveries", () => {
    it("leave a link made before the upgrade, with no LinkSide, alone until it is linked", async () => {
      const f = await syncingPair();
      const { productA, variants } = await linkedProduct(f, {
        linkSides: false,
      });
      const stored = await delivery(f.a, "PRODUCTS_UPDATE", {
        resourceId: productA,
        catalogHash: "c1",
        stockHash: "s1",
      });
      await drainIntake();
      expect(await event(stored.id)).toMatchObject({
        status: "IGNORED",
        outcome: "NOT_LINKED",
      });
      expect(await dirty(f.a, productA)).toBeNull();
      expect(
        await prisma.stockKey.count({
          where: { variantMappingId: variants[0].id },
        }),
      ).toBe(0);
    });

    it("tell a sale from an edit by the hashes, store the newest delivery's, and compare an older one without storing it", async () => {
      const f = await syncingPair();
      const { productB, link, variants } = await linkedProduct(f);
      const location = await mappedLocation(f);
      const key = await stockKey(f, variants[0], location);
      const t = (s: number) => new Date(Date.UTC(2026, 10, 20, 10, 0, s));
      const send = (catalogHash: string, stockHash: string, at: Date) =>
        delivery(f.b, "PRODUCTS_UPDATE", {
          resourceId: productB,
          catalogHash,
          stockHash,
          signedUpdatedAt: at,
        });
      const linkSide = () =>
        prisma.linkSide.findUniqueOrThrow({
          where: {
            productMappingId_side: { productMappingId: link.id, side: "B" },
          },
        });
      // No stored hash yet: dirty, and the hashes are kept.
      const first = await send("c1", "s1", t(1));
      await drainIntake();
      expect(await event(first.id)).toMatchObject({ outcome: "DIRTY" });
      expect(await linkSide()).toMatchObject({
        lastCatalogHash: "c1",
        lastStockHash: "s1",
        lastDeliveryUpdatedAt: t(1),
      });
      expect((await dirty(f.b, productB))!.version).toBe(1n);
      const signals = (await side(sideOf(key, "B").id)).signalSeq;
      // A sale: catalog equal, stock moved. No product work, one stock signal.
      const sale = await send("c1", "s2", t(2));
      await drainIntake();
      expect(await event(sale.id)).toMatchObject({
        status: "PROCESSED",
        outcome: "NO_CATALOG_CHANGE",
      });
      expect((await dirty(f.b, productB))!.version).toBe(1n);
      expect((await side(sideOf(key, "B").id)).signalSeq).toBe(signals + 1n);
      expect((await side(sideOf(key, "A").id)).signalSeq).toBe(0n);
      // An edit with the stock unchanged: dirty, no stock read.
      const edit = await send("c2", "s2", t(3));
      await drainIntake();
      expect(await event(edit.id)).toMatchObject({ outcome: "DIRTY" });
      expect((await dirty(f.b, productB))!.version).toBe(2n);
      expect((await side(sideOf(key, "B").id)).signalSeq).toBe(signals + 1n);
      // An older delivery is compared with the stored hashes and stores nothing.
      const late = await send("c1", "s1", t(0));
      await drainIntake();
      expect(await event(late.id)).toMatchObject({ outcome: "DIRTY" });
      expect(await linkSide()).toMatchObject({
        lastCatalogHash: "c2",
        lastStockHash: "s2",
        lastDeliveryUpdatedAt: t(3),
      });
      // A body that gave no hashes costs a pass and a read.
      const unreadable = await delivery(f.b, "PRODUCTS_UPDATE", {
        resourceId: productB,
        signedUpdatedAt: t(4),
      });
      await drainIntake();
      expect(await event(unreadable.id)).toMatchObject({ outcome: "DIRTY" });
      expect((await side(sideOf(key, "B").id)).signalSeq).toBeGreaterThan(
        signals + 1n,
      );
    });

    it("answer each link state as section 6 says", async () => {
      const f = await syncingPair();
      const cases = [
        ["UNLINKED", "IGNORED", "UNLINKED"],
        ["ABANDONED", "IGNORED", "ABANDONED"],
        ["EXCLUDED", "IGNORED", "EXCLUDED"],
        ["DELETED", "IGNORED", "TOMBSTONE"],
        ["QUEUED", "PROCESSED", "DIRTY"],
        ["COPYING", "PROCESSED", "DIRTY"],
      ] as const;
      for (const [state, status, outcome] of cases) {
        const oneGid =
          state === "QUEUED" ||
          state === "COPYING" ||
          state === "ABANDONED" ||
          state === "EXCLUDED";
        const { productA } = await linkedProduct(f, {
          state,
          oneGid,
          linkSides: false,
        });
        const stored = await delivery(f.a, "PRODUCTS_UPDATE", {
          resourceId: productA,
        });
        await drainIntake();
        expect(await event(stored.id), state).toMatchObject({
          status,
          outcome,
        });
      }
      // A GID the link has retired, and a product no link holds.
      const { link } = await linkedProduct(f);
      const retired = gid("Product", "retired-1");
      await prisma.productMapping.update({
        where: { id: link.id },
        data: { retiredGids: [retired] },
      });
      const old = await delivery(f.a, "PRODUCTS_UPDATE", {
        resourceId: retired,
      });
      const unknown = gid("Product", "unknown-1");
      const fresh = await delivery(f.a, "PRODUCTS_CREATE", {
        resourceId: unknown,
      });
      const gone = await delivery(f.a, "PRODUCTS_DELETE", {
        resourceId: gid("Product", "unknown-2"),
      });
      await drainIntake();
      expect(await event(old.id)).toMatchObject({
        status: "IGNORED",
        outcome: "RETIRED_GID",
      });
      expect(await event(fresh.id)).toMatchObject({ outcome: "DIRTY" });
      // A new product waits, unscheduled, until package 4's NEW_PRODUCT.
      expect(await dirty(f.a, unknown)).toMatchObject({
        productMappingId: null,
      });
      expect(
        await prisma.syncJob.count({ where: { workspaceId: f.workspaceId } }),
      ).toBe(0);
      // Kept for COPY_MAYBE_DELETED, with no dirty row.
      expect(await event(gone.id)).toMatchObject({
        status: "PROCESSED",
        outcome: "UNKNOWN_PRODUCT",
      });
      expect(await dirty(f.a, gid("Product", "unknown-2"))).toBeNull();
    });

    it("debounce a product's dirty row: 5 s after the latest delivery, never past 60 s after the first, a delete at once", async () => {
      const f = await syncingPair();
      const { productA } = await linkedProduct(f);
      const send = () =>
        delivery(f.a, "PRODUCTS_UPDATE", { resourceId: productA });
      await send();
      await drainIntake();
      const first = (await dirty(f.a, productA))!;
      expect(first.nextRunAt.getTime() - first.firstSeenAt.getTime()).toBe(
        5 * SECOND,
      );
      for (let i = 0; i < 20; i++) {
        await clock.advance(4 * SECOND);
        await send();
        await drainIntake();
      }
      const capped = (await dirty(f.a, productA))!;
      expect(capped.version).toBe(21n);
      expect(capped.firstSeenAt).toEqual(first.firstSeenAt);
      expect(capped.nextRunAt.getTime() - first.firstSeenAt.getTime()).toBe(
        60 * SECOND,
      );
      // Processed, a new delivery starts a new window.
      await prisma.dirtyResource.update({
        where: { id: capped.id },
        data: {
          processedVersion: capped.version,
          queuedVersion: capped.version,
        },
      });
      await clock.advance(2 * SECOND);
      await send();
      await drainIntake();
      const next = (await dirty(f.a, productA))!;
      expect(next.firstSeenAt.getTime()).toBeGreaterThan(
        first.firstSeenAt.getTime(),
      );
      expect(next.nextRunAt.getTime() - next.firstSeenAt.getTime()).toBe(
        5 * SECOND,
      );
      await delivery(f.a, "PRODUCTS_DELETE", { resourceId: productA });
      await drainIntake();
      const deleted = (await dirty(f.a, productA))!;
      expect(deleted.nextRunAt.getTime()).toBe(deleted.lastSeenAt.getTime());
      // A row already due stays due.
      await send();
      await drainIntake();
      expect((await dirty(f.a, productA))!.nextRunAt).toEqual(
        deleted.nextRunAt,
      );
      await clock.reset();
    });
  });

  describe("failures and load", () => {
    it("retries a failed batch one event at a time, and gives up on the poisoned one after five tries", async () => {
      const f = await syncingPair();
      const { productA } = await linkedProduct(f);
      const poison = randomUUID();
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION intake_poison() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."deliveryId" = '${poison}' AND NEW.status IN ('PROCESSED', 'IGNORED') THEN
            RAISE EXCEPTION 'poisoned delivery';
          END IF;
          RETURN NEW;
        END $$`);
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER intake_poison BEFORE UPDATE ON "WebhookEvent" FOR EACH ROW EXECUTE FUNCTION intake_poison()`,
      );
      try {
        const bad = await prisma.webhookEvent.create({
          data: {
            shopDomain: f.a,
            deliveryId: poison,
            topic: "PRODUCTS_UPDATE",
            resourceId: productA,
          },
        });
        const good = await delivery(f.a, "PRODUCTS_UPDATE", {
          resourceId: productA,
        });
        await runIntakeOnce();
        expect(await event(good.id)).toMatchObject({ status: "PROCESSED" });
        expect(await event(bad.id)).toMatchObject({
          status: "RECEIVED",
          attempts: 1,
          lastError: expect.stringContaining("INTAKE_FAILED"),
        });
        for (let i = 0; i < 4; i++) await runIntakeOnce();
        expect(await event(bad.id)).toMatchObject({
          status: "FAILED",
          outcome: "INTAKE_FAILED",
          attempts: 5,
        });
        // Its work was rolled back each time: only the good delivery counted.
        expect((await dirty(f.a, productA))!.version).toBe(1n);
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS intake_poison ON "WebhookEvent"`,
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS intake_poison()`,
        );
      }
    });

    it("uses no attempt while the database fails an event for a passing reason, and lets the error pause the loop", async () => {
      const f = await syncingPair();
      const { productA } = await linkedProduct(f);
      await drainIntake();
      const blip = randomUUID();
      const raise = (code: string) =>
        prisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION intake_blip() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW."deliveryId" = '${blip}' AND NEW.status IN ('PROCESSED', 'IGNORED') THEN
              RAISE EXCEPTION 'database blip' USING ERRCODE = '${code}';
            END IF;
            RETURN NEW;
          END $$`);
      await raise("40001");
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER intake_blip BEFORE UPDATE ON "WebhookEvent" FOR EACH ROW EXECUTE FUNCTION intake_blip()`,
      );
      try {
        const stored = await prisma.webhookEvent.create({
          data: {
            shopDomain: f.a,
            deliveryId: blip,
            topic: "PRODUCTS_UPDATE",
            resourceId: productA,
          },
        });
        // Serialization failure, deadlock, lock not available and statement timeout,
        // each more often than the attempt limit: in the batch, then alone.
        for (const code of ["40001", "40P01", "55P03", "57014"]) {
          await raise(code);
          for (let i = 0; i < 6; i++)
            await expect(runIntakeOnce(), code).rejects.toThrow();
        }
        await expect(runStockOnce(`blip-${randomUUID()}`)).rejects.toThrow();
        expect(await event(stored.id)).toMatchObject({
          status: "RECEIVED",
          attempts: 0,
          lastError: null,
        });
        // Once the database is well, the event goes through as if nothing happened.
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS intake_blip ON "WebhookEvent"`,
        );
        await drainIntake();
        expect(await event(stored.id)).toMatchObject({
          status: "PROCESSED",
          outcome: "DIRTY",
          attempts: 1,
        });
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS intake_blip ON "WebhookEvent"`,
        );
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS intake_blip()`);
      }
    });

    it("turns a storm of 5,000 deliveries for 500 products into one dirty row each, with no job and no import", async () => {
      const f = await syncingPair();
      const links = [];
      for (let i = 0; i < 500; i++) links.push(await linkedProduct(f));
      const at = await databaseNow();
      for (let round = 0; round < 10; round++)
        await prisma.webhookEvent.createMany({
          data: links.map(({ productB }, i) => ({
            shopDomain: f.b,
            deliveryId: randomUUID(),
            topic: "PRODUCTS_UPDATE",
            resourceId: productB,
            catalogHash: `catalog-${round}-${i}`,
            stockHash: "stock",
            signedUpdatedAt: new Date(at.getTime() + round * SECOND),
            receivedAt: new Date(at.getTime() - 60 * SECOND + round),
          })),
        });
      const before = await prisma.syncJob.count();
      await drainIntake();
      expect(
        await prisma.webhookEvent.count({
          where: { shopDomain: f.b, status: "PROCESSED", outcome: "DIRTY" },
        }),
      ).toBe(5000);
      const rows = await prisma.dirtyResource.findMany({
        where: { shopDomain: f.b },
      });
      expect(rows).toHaveLength(500);
      expect(new Set(rows.map((row) => row.version))).toEqual(new Set([10n]));
      expect(await prisma.syncJob.count()).toBe(before);
      expect(
        await prisma.catalogSnapshot.count({ where: { shopDomain: f.b } }),
      ).toBe(0);
    }, 600_000);
  });

  describe("recovery and the stock loop", () => {
    it("signals every live side of each pair that is not OFF after a heartbeat gap over five minutes", async () => {
      const on = await syncingPair("ON");
      const off = await syncingPair("OFF");
      const keys = [];
      for (const f of [on, off]) {
        const { variants } = await linkedProduct(f);
        keys.push(await stockKey(f, variants[0], await mappedLocation(f)));
      }
      const retired = await stockKey(
        on,
        (await linkedProduct(on)).variants[0],
        await mappedLocation(on),
        "RETIRED",
      );
      await prisma.workerHeartbeat.deleteMany({});
      const worker = `recovery-${randomUUID()}`;
      expect(await heartbeatGapBefore(worker)).toBe(true);
      await prisma.workerHeartbeat.create({
        data: { id: "earlier", status: "RUNNING" },
      });
      expect(await heartbeatGapBefore(worker)).toBe(false);
      await clock.advance(5 * 60 * SECOND + SECOND);
      expect(await heartbeatGapBefore(worker)).toBe(true);
      const now = await databaseNow();
      await recoverAllPairs();
      for (const s of keys[0].sides)
        expect(await side(s.id)).toMatchObject({
          signalSeq: 1n,
          lastSignal: "RECOVERY",
        });
      for (const s of [...keys[1].sides, ...retired.sides])
        expect((await side(s.id)).signalSeq).toBe(0n);
      const automation = await prisma.pairAutomation.findUniqueOrThrow({
        where: { id: on.automation!.id },
      });
      expect(
        automation.recoveryUntil!.getTime() - now.getTime(),
      ).toBeGreaterThanOrEqual(10 * 60 * SECOND - SECOND);
      expect(
        (
          await prisma.stockKey.findUniqueOrThrow({ where: { id: keys[0].id } })
        ).wakeAt!.getTime(),
      ).toBeLessThanOrEqual(now.getTime() + SECOND);
      await clock.reset();
    });

    it("beats and takes one intake batch per step, sleeping only when intake has nothing waiting", async () => {
      const worker = `stock-loop-${randomUUID()}`;
      await drainIntake();
      const f = await syncingPair();
      const quiet = await runStockOnce(worker);
      expect(quiet).toMatchObject({ sleepMs: 1000 });
      expect(
        await prisma.workerHeartbeat.findUnique({ where: { id: worker } }),
      ).toMatchObject({
        status: "RUNNING",
      });
      await prisma.webhookEvent.createMany({
        data: Array.from({ length: 30 }, () => ({
          shopDomain: f.a,
          deliveryId: randomUUID(),
          topic: "PRODUCTS_UPDATE",
          resourceId: gid("Product", "storm"),
        })),
      });
      expect(await runStockOnce(worker)).toMatchObject({
        sleepMs: 0,
        intake: { processed: 25, more: true },
      });
      expect(await runStockOnce(worker)).toMatchObject({
        sleepMs: 1000,
        intake: { processed: 5 },
      });
    });
  });
});
