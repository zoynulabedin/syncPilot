import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import prisma from "../../app/db.server";
import { logger } from "../../app/services/logger.server";
import {
  ERASURE_COVERAGE,
  processPrivacyRequest,
  receivePrivacyRequest,
} from "../../app/services/privacy.server";
import { revokeInstallation } from "../../app/services/installation.server";
import {
  cleanHistory,
  cleanWorkspaceHistory,
} from "../../app/services/retention.server";
import { purgeSyncRows } from "../../app/services/sync-purge.server";
import { databaseNow } from "../../app/services/database-clock.server";
import { useSimulatedClock } from "./simulated-clock";
import {
  gid,
  linkedProduct,
  mappedLocation,
  stockKey,
  syncingPair,
  type Pair,
} from "./two-way-fixtures";

const DAY = 86_400_000;

/** One row in every table the two-way sync adds, for this pair. */
async function everyTable(f: Pair) {
  const { link, variants } = await linkedProduct(f);
  const key = await stockKey(f, variants[0], await mappedLocation(f));
  const now = await databaseNow();
  await prisma.stockOp.create({
    data: {
      id: randomUUID(),
      workspaceId: f.workspaceId,
      stockKeyId: key.id,
      side: "B",
      shopDomain: f.b,
      fromQty: 1,
      toQty: 2,
      delta: 1,
      requestJson: "{}",
      status: "SENT",
      firstSentAt: now,
    },
  });
  await prisma.stockEvent.create({
    data: { workspaceId: f.workspaceId, stockKeyId: key.id, kind: "SEED" },
  });
  await prisma.mediaLink.create({
    data: { productMappingId: link.id, gidA: "m1" },
  });
  await prisma.writeIntent.create({
    data: {
      productMappingId: link.id,
      side: "B",
      shopDomain: f.b,
      kind: "FIELDS",
      sent: {},
    },
  });
  await prisma.dirtyResource.create({
    data: {
      workspaceId: f.workspaceId,
      shopDomain: f.a,
      gid: gid("Product", `dirty-${f.key}`),
      firstSeenAt: now,
      lastSeenAt: now,
      nextRunAt: now,
    },
  });
  await prisma.skuClaim.create({
    data: {
      workspaceId: f.workspaceId,
      sku: "SKU",
      productMappingId: link.id,
      originShop: f.a,
    },
  });
  await prisma.guardCounter.create({
    data: {
      workspaceId: f.workspaceId,
      kind: "PRICE",
      side: "A",
      bucketStart: now,
    },
  });
  await prisma.firstCopyRun.create({
    data: {
      workspaceId: f.workspaceId,
      originShop: f.a,
      targetShop: f.b,
      startedBy: "x",
    },
  });
  await prisma.shopStockHealth.create({ data: { shopDomain: f.a } });
  return { key };
}
const NEW_TABLES = [
  "pairAutomation",
  "stockKey",
  "stockKeySide",
  "stockOp",
  "stockEvent",
  "shopStockHealth",
  "linkSide",
  "mediaLink",
  "writeIntent",
  "dirtyResource",
  "skuClaim",
  "guardCounter",
  "firstCopyRun",
] as const;

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "the two-way sync's tables in privacy and retention",
  () => {
    const clock = useSimulatedClock();
    afterAll(() => prisma.$disconnect());

    it("lists every Prisma model under one way erasure empties it", () => {
      const listed = [
        ...ERASURE_COVERAGE.byWorkspace,
        ...ERASURE_COVERAGE.byShop,
        ...Object.keys(ERASURE_COVERAGE.byCascade),
        ...ERASURE_COVERAGE.kept,
      ];
      expect(new Set(listed).size).toBe(listed.length);
      expect(listed.sort()).toEqual(
        Prisma.dmmf.datamodel.models.map((model) => model.name).sort(),
      );
    });

    it("erases every new table for an uninstalled store, by workspace, by shop and by cascade, with 100,000 stock events", async () => {
      const f = await syncingPair();
      const other = await syncingPair();
      const { key } = await everyTable(f);
      await everyTable(other);
      for (let at = 0; at < 100_000; at += 10_000)
        await prisma.stockEvent.createMany({
          data: Array.from({ length: 10_000 }, () => ({
            workspaceId: f.workspaceId,
            stockKeyId: key.id,
            kind: "OBSERVED_ORDER",
            delta: -1,
          })),
        });
      await revokeInstallation(f.a);
      const request = await receivePrivacyRequest(
        f.a,
        "SHOP_REDACT",
        randomUUID(),
      );
      await prisma.shopConnection.update({
        where: { shopDomain: f.a },
        data: { uninstalledAt: new Date(Date.now() - 49 * 3_600_000) },
      });
      expect(await processPrivacyRequest(request.id)).toBe(true);
      const counts = async (workspaceId: string, shop: string) => ({
        pairAutomation: await prisma.pairAutomation.count({
          where: { workspaceId },
        }),
        stockKey: await prisma.stockKey.count({ where: { workspaceId } }),
        stockKeySide: await prisma.stockKeySide.count({
          where: { stockKey: { workspaceId } },
        }),
        stockOp: await prisma.stockOp.count({ where: { workspaceId } }),
        stockEvent: await prisma.stockEvent.count({ where: { workspaceId } }),
        shopStockHealth: await prisma.shopStockHealth.count({
          where: { shopDomain: shop },
        }),
        linkSide: await prisma.linkSide.count({
          where: { productMapping: { workspaceId } },
        }),
        mediaLink: await prisma.mediaLink.count({
          where: { productMapping: { workspaceId } },
        }),
        writeIntent: await prisma.writeIntent.count({
          where: { productMapping: { workspaceId } },
        }),
        dirtyResource: await prisma.dirtyResource.count({
          where: { workspaceId },
        }),
        skuClaim: await prisma.skuClaim.count({ where: { workspaceId } }),
        guardCounter: await prisma.guardCounter.count({
          where: { workspaceId },
        }),
        firstCopyRun: await prisma.firstCopyRun.count({
          where: { workspaceId },
        }),
      });
      expect(Object.keys(await counts(f.workspaceId, f.a)).sort()).toEqual(
        [...NEW_TABLES].sort(),
      );
      expect(Object.values(await counts(f.workspaceId, f.a))).toEqual(
        NEW_TABLES.map(() => 0),
      );
      // The other pair keeps everything.
      expect(
        Object.values(await counts(other.workspaceId, other.a)).every(
          (n) => n > 0,
        ),
      ).toBe(true);
    }, 300_000);

    it("purges mechanical rows whatever the retention opt-in, and keeps the last completed import", async () => {
      const f = await syncingPair();
      const { link } = await linkedProduct(f);
      const now = await databaseNow();
      const old = (days: number) => new Date(now.getTime() - days * DAY);
      const intents = await Promise.all(
        [
          { status: "APPLIED", resolvedAt: old(8) },
          { status: "APPLIED", resolvedAt: old(6) },
          { status: "PENDING", resolvedAt: null },
        ].map((data) =>
          prisma.writeIntent.create({
            data: {
              productMappingId: link.id,
              side: "A",
              shopDomain: f.a,
              kind: "FIELDS",
              sent: {},
              ...data,
            },
          }),
        ),
      );
      const dirty = (
        gidValue: string,
        version: number,
        processed: number,
        lastSeenAt: Date,
      ) =>
        prisma.dirtyResource.create({
          data: {
            workspaceId: f.workspaceId,
            shopDomain: f.a,
            gid: gidValue,
            version,
            processedVersion: processed,
            firstSeenAt: lastSeenAt,
            lastSeenAt,
            nextRunAt: lastSeenAt,
          },
        });
      const settled = await dirty(gid("Product", `s-${f.key}`), 3, 3, old(8));
      const waiting = await dirty(gid("Product", `w-${f.key}`), 4, 3, old(8));
      const fresh = await dirty(gid("Product", `f-${f.key}`), 3, 3, old(1));
      await prisma.guardCounter.createMany({
        data: [
          {
            workspaceId: f.workspaceId,
            kind: "PRICE",
            side: "A",
            bucketStart: old(3),
          },
          {
            workspaceId: f.workspaceId,
            kind: "PRICE",
            side: "A",
            bucketStart: old(1),
          },
        ],
      });
      const snapshots = [];
      for (const [status, days] of [
        ["COMPLETED", 10],
        ["FAILED", 9],
        ["FAILED", 8],
        ["FAILED", 7],
        ["FAILED", 6],
      ] as const)
        snapshots.push(
          await prisma.catalogSnapshot.create({
            data: { shopDomain: f.a, status, startedAt: old(days) },
          }),
        );
      const event = (status: string, days: number) =>
        prisma.webhookEvent.create({
          data: {
            shopDomain: f.a,
            deliveryId: randomUUID(),
            topic: "PRODUCTS_UPDATE",
            status,
            processedAt: old(days),
          },
        });
      const [oldEvent, newEvent, failedEvent] = [
        await event("IGNORED", 31),
        await event("PROCESSED", 29),
        await event("FAILED", 31),
      ];
      const job = (operation: string, days: number) =>
        prisma.syncJob.create({
          data: {
            workspaceId: f.workspaceId,
            policyId: "",
            sourceShop: f.a,
            targetShop: f.b,
            operation,
            status: "SUCCEEDED",
            completedAt: old(days),
          },
        });
      const [oldPass, newPass, oldImport] = [
        await job("PRODUCT_PASS", 31),
        await job("PRODUCT_PASS", 29),
        await job("CATALOG_IMPORT", 31),
      ];
      await purgeSyncRows();
      const ids = <T extends { id: string }>(rows: T[]) =>
        rows.map((row) => row.id).sort();
      expect(
        ids(
          await prisma.writeIntent.findMany({
            where: { productMappingId: link.id },
          }),
        ),
      ).toEqual(ids(intents.slice(1)));
      expect(
        ids(
          await prisma.dirtyResource.findMany({
            where: { workspaceId: f.workspaceId },
          }),
        ),
      ).toEqual(ids([waiting, fresh]));
      expect(settled).toBeDefined();
      expect(
        await prisma.guardCounter.count({
          where: { workspaceId: f.workspaceId },
        }),
      ).toBe(1);
      // The last three runs stay, and the last completed one, older or not.
      expect(
        ids(
          await prisma.catalogSnapshot.findMany({ where: { shopDomain: f.a } }),
        ),
      ).toEqual(ids([snapshots[0], ...snapshots.slice(2)]));
      expect(
        ids(await prisma.webhookEvent.findMany({ where: { shopDomain: f.a } })),
      ).toEqual(ids([newEvent, failedEvent]));
      expect(oldEvent).toBeDefined();
      expect(
        ids(
          await prisma.syncJob.findMany({
            where: { workspaceId: f.workspaceId },
          }),
        ),
      ).toEqual(ids([newPass, oldImport]));
      expect(oldPass).toBeDefined();
    });

    it("under retention, checkpoints a key before removing its old stock events, and removes closed ops and old retired keys only", async () => {
      const f = await syncingPair();
      await prisma.workspace.update({
        where: { id: f.workspaceId },
        data: { retentionEnabled: true, retentionDays: 30 },
      });
      const { variants } = await linkedProduct(f);
      const location = await mappedLocation(f);
      const key = await stockKey(f, variants[0], location);
      await prisma.stockKey.update({
        where: { id: key.id },
        data: { agreed: 42 },
      });
      await prisma.stockEvent.create({
        data: {
          workspaceId: f.workspaceId,
          stockKeyId: key.id,
          kind: "OBSERVED_ORDER",
          delta: -1,
        },
      });
      const op = (status: string) =>
        prisma.stockOp.create({
          data: {
            id: randomUUID(),
            workspaceId: f.workspaceId,
            stockKeyId: key.id,
            side: status === "SENT" ? "A" : "B",
            shopDomain: f.b,
            fromQty: 1,
            toQty: 2,
            delta: 1,
            requestJson: "{}",
            status,
            firstSentAt: new Date(),
            resolvedAt: status === "SENT" ? null : new Date(),
          },
        });
      const [applied, open] = [await op("APPLIED"), await op("SENT")];
      const retired = await stockKey(
        f,
        (await linkedProduct(f)).variants[0],
        location,
        "RETIRED",
      );
      await prisma.stockKeySide.updateMany({
        where: { stockKeyId: retired.id },
        data: { retiredAt: await databaseNow() },
      });
      // 91 days on, on the database's clock.
      await clock.advance(91 * DAY);
      try {
        await cleanWorkspaceHistory(f.workspaceId);
        const events = await prisma.stockEvent.findMany({
          where: { stockKeyId: key.id },
        });
        expect(events).toEqual([
          expect.objectContaining({
            kind: "CHECKPOINT",
            agreedAfter: 42,
            source: "RETENTION",
          }),
        ]);
        expect(
          await prisma.stockOp.findUnique({ where: { id: applied.id } }),
        ).toBeNull();
        expect(
          await prisma.stockOp.findUnique({ where: { id: open.id } }),
        ).not.toBeNull();
        expect(
          await prisma.stockKey.findUnique({ where: { id: retired.id } }),
        ).toBeNull();
        expect(
          await prisma.stockKey.findUnique({ where: { id: key.id } }),
        ).not.toBeNull();
      } finally {
        await clock.reset();
      }
    });

    it("lets a stock update during retention finish first, keeps the rest of the run, and checkpoints what that update committed", async () => {
      const f = await syncingPair();
      await prisma.workspace.update({
        where: { id: f.workspaceId },
        data: { retentionEnabled: true, retentionDays: 30 },
      });
      const { variants } = await linkedProduct(f);
      const key = await stockKey(f, variants[0], await mappedLocation(f));
      await prisma.stockKey.update({
        where: { id: key.id },
        data: { agreed: 42 },
      });
      await prisma.stockEvent.create({
        data: {
          workspaceId: f.workspaceId,
          stockKeyId: key.id,
          kind: "OBSERVED_ORDER",
          delta: -1,
        },
      });
      const job = await prisma.syncJob.create({
        data: {
          workspaceId: f.workspaceId,
          policyId: "",
          sourceShop: f.a,
          targetShop: f.b,
          operation: "RECONCILE",
          status: "SUCCEEDED",
        },
      });
      await clock.advance(91 * DAY);
      try {
        // A stock update holds the key, as the stock lane does, until retention waits on it.
        let locked!: () => void;
        const holding = new Promise<void>((resolve) => (locked = resolve));
        const update = prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM "StockKey" WHERE id = ${key.id} FOR UPDATE`;
            await tx.stockKey.update({
              where: { id: key.id },
              data: { agreed: 41 },
            });
            locked();
            await waitForKeyLock();
          },
          { timeout: 20_000 },
        );
        await holding;
        const [retention, updated] = await Promise.allSettled([
          cleanWorkspaceHistory(f.workspaceId),
          update,
        ]);
        expect(updated.status).toBe("fulfilled");
        expect(retention).toMatchObject({
          status: "fulfilled",
          value: { jobs: 1, stockEvents: 1 },
        });
        expect(
          await prisma.syncJob.findUnique({ where: { id: job.id } }),
        ).toBeNull();
        expect(
          await prisma.stockEvent.findMany({ where: { stockKeyId: key.id } }),
        ).toEqual([
          expect.objectContaining({
            kind: "CHECKPOINT",
            agreedAfter: 41,
            source: "RETENTION",
          }),
        ]);
      } finally {
        await clock.reset();
      }
    });

    it("runs every due workspace's retention when one fails, logs that one, and leaves it due", async () => {
      const [bad, good] = [await syncingPair(), await syncingPair()];
      const now = await databaseNow();
      // Only these two are due, the failing one first.
      await prisma.workspace.updateMany({
        where: { id: { notIn: [bad.workspaceId, good.workspaceId] } },
        data: { lastRetentionAt: now },
      });
      for (const [f, lastRetentionAt] of [
        [bad, null],
        [good, new Date(now.getTime() - 2 * DAY)],
      ] as const)
        await prisma.workspace.update({
          where: { id: f.workspaceId },
          data: { retentionEnabled: true, retentionDays: 7, lastRetentionAt },
        });
      const closedJob = (f: Pair) =>
        prisma.syncJob.create({
          data: {
            workspaceId: f.workspaceId,
            policyId: "",
            sourceShop: f.a,
            targetShop: f.b,
            operation: "RECONCILE",
            status: "SUCCEEDED",
            updatedAt: new Date(now.getTime() - 8 * DAY),
          },
        });
      const [badJob, goodJob] = [await closedJob(bad), await closedJob(good)];
      // The failing workspace's run fails at its last step and rolls back whole.
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION retention_fails() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW."workspaceId" = '${bad.workspaceId}' AND NEW.action = 'RETENTION_COMPLETED' THEN
            RAISE EXCEPTION 'retention fails';
          END IF;
          RETURN NEW;
        END $$`);
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER retention_fails BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION retention_fails()`,
      );
      const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
      try {
        await expect(cleanHistory()).resolves.toBe(2);
        expect(
          await prisma.syncJob.findUnique({ where: { id: goodJob.id } }),
        ).toBeNull();
        expect(
          await prisma.syncJob.findUnique({ where: { id: badJob.id } }),
        ).not.toBeNull();
        expect(
          (
            await prisma.workspace.findUniqueOrThrow({
              where: { id: bad.workspaceId },
            })
          ).lastRetentionAt,
        ).toBeNull();
        expect(logged).toHaveBeenCalledWith(
          expect.objectContaining({
            workspaceId: bad.workspaceId,
            code: "RETENTION_FAILED",
          }),
          expect.any(String),
        );
      } finally {
        logged.mockRestore();
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS retention_fails ON "AuditEvent"`,
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS retention_fails()`,
        );
      }
    });
  },
);

/** Until another session waits for a lock on a StockKey row it selects FOR UPDATE. */
async function waitForKeyLock() {
  for (let poll = 0; poll < 200; poll++) {
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND wait_event_type = 'Lock' AND query LIKE '%FROM "StockKey"%FOR UPDATE%'`;
    if (row?.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Retention never waited for the key");
}
