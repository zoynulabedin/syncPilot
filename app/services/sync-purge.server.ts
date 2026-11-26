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
  return counts;
}

/**
 * Under a workspace's retention setting, the stock lane's history (WPAS-v2 section 7).
 * The stock log is kept at least 90 days, and a key's older events go only after a
 * CHECKPOINT that restates its `agreed`, so the nightly sum still adds up. Closed stock
 * writes go after 30 days and never under 48 hours; an open one never. A RETIRED key
 * goes after 90 days, only with no open write. Runs inside the workspace's retention
 * transaction, `batch` rows a kind.
 */
export async function cleanStockHistory(
  tx: Prisma.TransactionClient,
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
  const keys = await tx.$queryRaw<{ stockKeyId: string }[]>`
    SELECT DISTINCT e."stockKeyId" FROM "StockEvent" e
    WHERE e."workspaceId" = ${workspaceId} AND e."at" < ${eventCutoff}
    ORDER BY e."stockKeyId" LIMIT ${batch}`;
  counts.stockEvents = 0;
  for (const { stockKeyId } of keys) {
    const [key] = await tx.$queryRaw<{ agreed: number | null }[]>`
      SELECT agreed FROM "StockKey" WHERE id = ${stockKeyId} FOR UPDATE`;
    if (key)
      await tx.stockEvent.create({
        data: {
          workspaceId,
          stockKeyId,
          kind: "CHECKPOINT",
          agreedAfter: key.agreed,
          source: "RETENTION",
          note: `Restates agreed before events older than ${eventCutoff.toISOString()} were removed.`,
        },
      });
    counts.stockEvents += (
      await tx.stockEvent.deleteMany({
        where: { workspaceId, stockKeyId, at: { lt: eventCutoff } },
      })
    ).count;
  }
  const ops = await tx.stockOp.findMany({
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
    await tx.stockOp.deleteMany({
      where: {
        id: { in: ops.map((row) => row.id) },
        status: { notIn: ["SENT", "AMBIGUOUS"] },
      },
    })
  ).count;
  const retired = await tx.$queryRaw<{ id: string }[]>`
    SELECT k.id FROM "StockKey" k
    WHERE k."workspaceId" = ${workspaceId} AND k.state = 'RETIRED'
      AND NOT EXISTS (SELECT 1 FROM "StockKeySide" s WHERE s."stockKeyId" = k.id
        AND (s."retiredAt" IS NULL OR s."retiredAt" >= ${keyCutoff}))
      AND NOT EXISTS (SELECT 1 FROM "StockOp" o WHERE o."stockKeyId" = k.id
        AND o.status IN ('SENT','AMBIGUOUS'))
    ORDER BY k.id LIMIT ${batch}`;
  counts.retiredKeys = (
    await tx.stockKey.deleteMany({
      where: { id: { in: retired.map((row) => row.id) }, state: "RETIRED" },
    })
  ).count;
  return counts;
}
