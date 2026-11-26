import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import type { Side } from "../domain/sides";
import {
  STOCK_READ_BATCH,
  classifyRead,
  type StockRead,
} from "../domain/stock-sync";
import { SyncError } from "../domain/sync";
import { STOCK_READ_QUERY } from "../domain/sync-operations";
import { databaseNow } from "./database-clock.server";
import { runIntakeOnce, signalSides } from "./intake.server";
import { shopifyRequest } from "./shopify-client.server";

type Tx = Prisma.TransactionClient;

/** Recovery covers the stock lane for 10 minutes after a gap (WPAS-v2 section 4.6). */
export const RECOVERY_WINDOW_MS = 10 * 60_000;
/** A worker start after this long without any worker's heartbeat runs recovery. */
export const HEARTBEAT_GAP_MS = 5 * 60_000;

/**
 * Live levels of up to 100 items per call at one location, in one store, with that
 * store's own token, on the stock lane of its budget. Each node is classified; a node
 * for another item, or a short answer, is a failed read and throws, so the caller
 * changes nothing.
 */
export async function readStockLevels(
  shop: string,
  locationGid: string,
  itemGids: string[],
): Promise<Map<string, StockRead>> {
  const reads = new Map<string, StockRead>();
  const items = [...new Set(itemGids)];
  for (let at = 0; at < items.length; at += STOCK_READ_BATCH) {
    const batch = items.slice(at, at + STOCK_READ_BATCH);
    const { nodes } = await shopifyRequest<{ nodes: unknown[] }>(
      shop,
      STOCK_READ_QUERY,
      { itemIds: batch, locationId: locationGid },
      { lane: "stock" },
    );
    if (!Array.isArray(nodes) || nodes.length !== batch.length)
      throw new SyncError(
        "PARTIAL_GRAPHQL_ERROR",
        "Shopify did not return one node for each inventory item.",
        true,
      );
    batch.forEach((id, index) => {
      const node = nodes[index] as { id?: unknown } | null;
      if (node !== null && node?.id !== id)
        throw new SyncError(
          "PARTIAL_GRAPHQL_ERROR",
          "Shopify returned inventory items out of order.",
          true,
        );
      reads.set(id, classifyRead(node));
    });
  }
  return reads;
}

/** Retires keys and their sides. A key with an open op still wakes, to resolve it. */
export async function retireKeys(tx: Tx, keyIds: string[], now: Date) {
  if (!keyIds.length) return 0;
  const ids = [...new Set(keyIds)].sort();
  // Keys first, then sides, by id.
  await tx.$queryRaw`SELECT id FROM "StockKey" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  await tx.stockKeySide.updateMany({
    where: { stockKeyId: { in: ids }, retiredAt: null },
    data: { retiredAt: now },
  });
  const { count } = await tx.stockKey.updateMany({
    where: { id: { in: ids }, state: { not: "RETIRED" } },
    data: { state: "RETIRED" },
  });
  return count;
}

/** The live keys of these variant rows, or of these location rows. */
export async function liveKeysOf(
  tx: Tx,
  where: { variantMappingIds?: string[]; locationMappingIds?: string[] },
) {
  const keys = await tx.stockKey.findMany({
    where: {
      state: { not: "RETIRED" },
      ...(where.variantMappingIds
        ? { variantMappingId: { in: where.variantMappingIds } }
        : {}),
      ...(where.locationMappingIds
        ? { locationMappingId: { in: where.locationMappingIds } }
        : {}),
    },
    select: { id: true },
  });
  return keys.map((key) => key.id);
}

/**
 * Opens a key in SEEDING with `wakeAt = now` (4.4): X = `seedSide`, and
 * `seedKnownOther` = Y's live number when the key opens, or null when Y has none.
 */
export async function openSeedingKey(
  tx: Tx,
  key: {
    workspaceId: string;
    storePairId: string;
    variantMappingId: string;
    locationMappingId: string;
    seedSide: Side | null;
    seedKnownOther: number | null;
    sides: Record<
      Side,
      { shopDomain: string; itemGid: string; locationGid: string }
    >;
  },
  now: Date,
) {
  return tx.stockKey.create({
    data: {
      workspaceId: key.workspaceId,
      storePairId: key.storePairId,
      variantMappingId: key.variantMappingId,
      locationMappingId: key.locationMappingId,
      state: "SEEDING",
      seedSide: key.seedSide,
      seedKnownOther: key.seedKnownOther,
      wakeAt: now,
      sides: {
        create: (["A", "B"] as const).map((side) => ({
          side,
          ...key.sides[side],
        })),
      },
    },
    include: { sides: true },
  });
}

/**
 * Recovery (4.6): `recoveryUntil = now + 10 min`, and a signal on every live side of the
 * pair, so each store is read once and its net change counted however long the gap.
 * Keys wake now; the claim takes the lowest stock first.
 */
export async function startRecovery(
  tx: Tx,
  automation: { id: string; storePairId: string; workspaceId: string },
  now: Date,
) {
  await tx.pairAutomation.update({
    where: { id: automation.id },
    data: { recoveryUntil: new Date(now.getTime() + RECOVERY_WINDOW_MS) },
  });
  const sides = await tx.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM "StockKeySide" s JOIN "StockKey" k ON k.id = s."stockKeyId"
    WHERE k."storePairId" = ${automation.storePairId}
      AND k."workspaceId" = ${automation.workspaceId}
      AND k.state <> 'RETIRED' AND s."retiredAt" IS NULL`;
  return signalSides(
    tx,
    sides.map((side) => side.id),
    "RECOVERY",
    now,
  );
}

/**
 * Read before this worker writes its own heartbeat: whether no worker has been seen
 * for over 5 minutes, which means signals may have been missed while none ran.
 */
export async function heartbeatGapBefore(workerId: string) {
  const now = await databaseNow();
  const latest = await prisma.workerHeartbeat.findFirst({
    where: { id: { not: workerId } },
    orderBy: { seenAt: "desc" },
    select: { seenAt: true },
  });
  return !latest || now.getTime() - latest.seenAt.getTime() > HEARTBEAT_GAP_MS;
}

/** Recovery on every pair that is not OFF, one transaction per pair. */
export async function recoverAllPairs() {
  const pairs = await prisma.pairAutomation.findMany({
    where: { status: { not: "OFF" } },
    select: { id: true, storePairId: true, workspaceId: true },
  });
  let signalled = 0;
  for (const automation of pairs)
    signalled += await prisma.$transaction(async (tx) =>
      startRecovery(tx, automation, await databaseNow(tx)),
    );
  return { pairs: pairs.length, signalled };
}

/** The worker's heartbeat, which the dashboard and recovery read. */
export async function recordHeartbeat(workerId: string) {
  await prisma.workerHeartbeat.upsert({
    where: { id: workerId },
    create: { id: workerId, status: "RUNNING" },
    update: { seenAt: await databaseNow(), status: "RUNNING" },
  });
}

/**
 * One step of the worker's intake and stock loop, which runs beside the job loop so a
 * long import cannot delay a sale's signal: the heartbeat, then one intake batch. The
 * scheduler stays off until package 3, and seeding, claims and sweeps join in package 2.
 * The loop sleeps at most 1 s, and not at all while intake has more waiting.
 */
export async function runStockOnce(workerId: string) {
  await recordHeartbeat(workerId);
  const intake = await runIntakeOnce();
  return { intake, sleepMs: intake.more ? 0 : 1000 };
}
