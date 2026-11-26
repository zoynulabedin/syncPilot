import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { NEW_OPERATIONS } from "../domain/job-operations";
import { databaseNow } from "./database-clock.server";

const BATCH = 1000;
/** A run deletes at most this many batches per kind, so one stage cannot hold the worker. */
const MAX_BATCHES = 10;
const DAY = 86_400_000;
const before = (now: Date, days: number) =>
  new Date(now.getTime() - days * DAY);

/** Deletes in batches of 1,000 until a batch comes back short. */
async function inBatches(
  select: () => Promise<{ id: string }[]>,
  remove: (ids: string[]) => Promise<number>,
) {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await select();
    if (rows.length) total += await remove(rows.map((row) => row.id));
    if (rows.length < BATCH) break;
  }
  return total;
}

/**
 * SYNC_PURGE (WPAS-v2 section 7): rows that are mechanical, not history, go whatever
 * the retention opt-in says: resolved write intents and settled dirty rows after 7 days,
 * guard buckets after 2, catalog runs beyond the last 3 per shop (the last completed
 * one is always kept, because comparisons read it), processed and ignored webhook
 * receipts after 30 days, and finished jobs of the new operations after 30 days.
 */
export async function purgeSyncRows(at?: Date) {
  const now = at ?? (await databaseNow());
  const counts: Record<string, number> = {};
  counts.writeIntents = await inBatches(
    () =>
      prisma.writeIntent.findMany({
        where: {
          status: { not: "PENDING" },
          resolvedAt: { lt: before(now, 7) },
        },
        select: { id: true },
        take: BATCH,
      }),
    async (ids) =>
      (
        await prisma.writeIntent.deleteMany({
          where: { id: { in: ids }, status: { not: "PENDING" } },
        })
      ).count,
  );
  counts.dirtyRows = await inBatches(
    () => prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "DirtyResource"
      WHERE "version" <= "processedVersion" AND "lastSeenAt" < ${before(now, 7)}
      LIMIT ${BATCH}`,
    (ids) => prisma.$executeRaw`
      DELETE FROM "DirtyResource" WHERE id IN (${Prisma.join(ids)})
        AND "version" <= "processedVersion"`,
  );
  counts.guardCounters = (
    await prisma.guardCounter.deleteMany({
      where: { bucketStart: { lt: before(now, 2) } },
    })
  ).count;
  counts.catalogSnapshots = await inBatches(
    () => prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM (
        SELECT s.id, s.status,
          row_number() OVER (PARTITION BY s."shopDomain" ORDER BY s."startedAt" DESC, s.id DESC) AS "recent",
          row_number() OVER (PARTITION BY s."shopDomain", (s.status = 'COMPLETED')
            ORDER BY s."startedAt" DESC, s.id DESC) AS "completedRank"
        FROM "CatalogSnapshot" s
      ) ranked
      WHERE "recent" > 3 AND status NOT IN ('QUEUED','RUNNING')
        AND NOT (status = 'COMPLETED' AND "completedRank" = 1)
      LIMIT ${BATCH}`,
    async (ids) =>
      (await prisma.catalogSnapshot.deleteMany({ where: { id: { in: ids } } }))
        .count,
  );
  counts.webhooks = await inBatches(
    () => prisma.$queryRaw<{ id: string }[]>`
      SELECT e.id FROM "WebhookEvent" e
      WHERE e.status IN ('PROCESSED','IGNORED') AND e."processedAt" < ${before(now, 30)}
        AND NOT EXISTS (SELECT 1 FROM "SyncJob" j WHERE j."eventId" = e.id)
      LIMIT ${BATCH}`,
    async (ids) =>
      (
        await prisma.webhookEvent.deleteMany({
          where: { id: { in: ids }, status: { in: ["PROCESSED", "IGNORED"] } },
        })
      ).count,
  );
  counts.jobs = await inBatches(
    () => prisma.$queryRaw<{ id: string }[]>`
      SELECT j.id FROM "SyncJob" j
      WHERE j.operation IN (${Prisma.join([...NEW_OPERATIONS])})
        AND j.status IN ('SUCCEEDED','CANCELLED','DEAD_LETTER')
        AND COALESCE(j."completedAt", j."availableAt") < ${before(now, 30)}
        AND NOT EXISTS (SELECT 1 FROM "SyncAttempt" a WHERE a."jobId" = j.id AND a.status = 'RUNNING')
      LIMIT ${BATCH}`,
    async (ids) =>
      (
        await prisma.syncJob.deleteMany({
          where: {
            id: { in: ids },
            status: { in: ["SUCCEEDED", "CANCELLED", "DEAD_LETTER"] },
          },
        })
      ).count,
  );
  // Package 7: the archive expires after 1 year. A delete still in progress keeps its row,
  // because no saved product data means no delete; a row whose link left the delete flow
  // some other way (Stop syncing) goes like a finished one.
  counts.productArchive = await inBatches(
    () => prisma.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM "ProductArchive" a
      WHERE COALESCE(a."appliedAt", a."seenAt") < ${before(now, 365)}
        AND (a.status IN ('APPLIED','BOTH_GONE','KEPT','CANCELLED')
          OR NOT EXISTS (SELECT 1 FROM "ProductMapping" m WHERE m.id = a."productMappingId"
            AND m.state IN ('DELETE_WAIT','DELETING','DELETE_HELD')))
      LIMIT ${BATCH}`,
    (ids) => prisma.$executeRaw`
      DELETE FROM "ProductArchive" a WHERE a.id IN (${Prisma.join(ids)})
        AND (a.status IN ('APPLIED','BOTH_GONE','KEPT','CANCELLED')
          OR NOT EXISTS (SELECT 1 FROM "ProductMapping" m WHERE m.id = a."productMappingId"
            AND m.state IN ('DELETE_WAIT','DELETING','DELETE_HELD')))`,
  );
  return counts;
}

/** Keys one retention transaction checkpoints, so the locks it holds stay short. */
const KEY_BATCH = 50;

/**
 * A CHECKPOINT restating each key's `agreed`, then the key's events older than the
 * cutoff, under the keys' locks: keys by id, as everything that changes them takes them.
 * Under Read Committed the lock waits for a stock update and reads the `agreed` it
 * committed. A key another run cleaned meanwhile has no old events left and is skipped;
 * a key that is gone gets no CHECKPOINT, but its old events still go.
 */
async function checkpointKeys(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  ids: string[],
  cutoff: Date,
) {
  const keys = await tx.$queryRaw<{ id: string; agreed: number | null }[]>`
    SELECT id, agreed FROM "StockKey" WHERE id IN (${Prisma.join(ids)})
    ORDER BY id FOR UPDATE`;
  const due = new Set(
    (
      await tx.$queryRaw<{ stockKeyId: string }[]>`
        SELECT DISTINCT "stockKeyId" FROM "StockEvent"
        WHERE "workspaceId" = ${workspaceId} AND "stockKeyId" IN (${Prisma.join(ids)})
          AND "at" < ${cutoff}`
    ).map((row) => row.stockKeyId),
  );
  await tx.stockEvent.createMany({
    data: keys
      .filter((key) => due.has(key.id))
      .map((key) => ({
        workspaceId,
        stockKeyId: key.id,
        kind: "CHECKPOINT",
        agreedAfter: key.agreed,
        source: "RETENTION",
        note: `Restates agreed before events older than ${cutoff.toISOString()} were removed.`,
      })),
  });
  return (
    await tx.stockEvent.deleteMany({
      where: { workspaceId, stockKeyId: { in: [...due] }, at: { lt: cutoff } },
    })
  ).count;
}

/**
 * Under a workspace's retention setting, the stock lane's history (WPAS-v2 section 7).
 * The stock log is kept at least 90 days, and a key's older events go only after a
 * CHECKPOINT that restates its `agreed`, so the nightly sum still adds up. Closed stock
 * writes go after 30 days and never under 48 hours; an open one never. A RETIRED key
 * goes after 90 days, only with no open write. Runs after the workspace's retention
 * transaction, `batch` rows a kind, and checkpoints keys in Read Committed transactions
 * of their own, `KEY_BATCH` keys each: there a key's lock waits for the stock lane's
 * update instead of failing, and holds the lane up for one batch only.
 */
export async function cleanStockHistory(
  workspaceId: string,
  retentionDays: number,
  now: Date,
  batch: number,
) {
  const eventCutoff = before(now, Math.max(90, retentionDays));
  const opCutoff = new Date(
    Math.min(
      before(now, Math.max(30, retentionDays)).getTime(),
      now.getTime() - 2 * DAY,
    ),
  );
  const keyCutoff = before(now, Math.max(90, retentionDays));
  const counts: Record<string, number> = {};
  const keys = await prisma.$queryRaw<{ stockKeyId: string }[]>`
    SELECT DISTINCT e."stockKeyId" FROM "StockEvent" e
    WHERE e."workspaceId" = ${workspaceId} AND e."at" < ${eventCutoff}
    ORDER BY e."stockKeyId" LIMIT ${batch}`;
  counts.stockEvents = 0;
  for (let at = 0; at < keys.length; at += KEY_BATCH)
    counts.stockEvents += await prisma.$transaction(
      (tx) =>
        checkpointKeys(
          tx,
          workspaceId,
          keys.slice(at, at + KEY_BATCH).map((row) => row.stockKeyId),
          eventCutoff,
        ),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 30_000,
      },
    );
  const ops = await prisma.stockOp.findMany({
    where: {
      workspaceId,
      status: { notIn: ["SENT", "AMBIGUOUS"] },
      OR: [
        { resolvedAt: { lt: opCutoff } },
        { resolvedAt: null, firstSentAt: { lt: opCutoff } },
      ],
    },
    select: { id: true },
    take: batch,
  });
  counts.stockOps = (
    await prisma.stockOp.deleteMany({
      where: {
        id: { in: ops.map((row) => row.id) },
        status: { notIn: ["SENT", "AMBIGUOUS"] },
      },
    })
  ).count;
  const retired = await prisma.$queryRaw<{ id: string }[]>`
    SELECT k.id FROM "StockKey" k
    WHERE k."workspaceId" = ${workspaceId} AND k.state = 'RETIRED'
      AND NOT EXISTS (SELECT 1 FROM "StockKeySide" s WHERE s."stockKeyId" = k.id
        AND (s."retiredAt" IS NULL OR s."retiredAt" >= ${keyCutoff}))
      AND NOT EXISTS (SELECT 1 FROM "StockOp" o WHERE o."stockKeyId" = k.id
        AND o.status IN ('SENT','AMBIGUOUS'))
    ORDER BY k.id LIMIT ${batch}`;
  counts.retiredKeys = (
    await prisma.stockKey.deleteMany({
      where: { id: { in: retired.map((row) => row.id) }, state: "RETIRED" },
    })
  ).count;
  return counts;
}
