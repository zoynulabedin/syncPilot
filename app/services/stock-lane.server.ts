import { createHash, randomUUID } from "node:crypto";
import {
  Prisma,
  type PairAutomation,
  type StockKey,
  type StockKeySide,
  type StockOp,
  type StorePair,
} from "@prisma/client";
import prisma from "../db.server";
import { keyMode, type Mode } from "../domain/run-mode";
import { productSides, variantSides, type Side } from "../domain/sides";
import {
  classifyApplyData,
  classifyApplyError,
  type ApplyAnswer,
} from "../domain/stock-codes";
import {
  SIDE_LEDGER_FIELDS,
  STOCK_READ_BATCH,
  applyRead,
  applyRebaseline,
  applyWriteResult,
  classifyRead,
  isDirty,
  isHeldOrBlocked,
  nextWake,
  resolveExpired,
  retryDelay,
  seedKey,
  signal,
  stockLimits,
  stockRequestJson,
  targetOf,
  writeBlocker,
  type SideState,
  type SizeContext,
  type StockEventDraft,
  type StockLimits,
  type StockRead,
} from "../domain/stock-sync";
import { SyncError } from "../domain/sync";
import {
  CHANGED_PRODUCTS_QUERY,
  STOCK_ACTIVATE_MUTATION,
  STOCK_APPLY_MUTATION,
  STOCK_HISTORY_LINK_QUERY,
  STOCK_READ_QUERY,
} from "../domain/sync-operations";
import {
  closedGate,
  requiredGates,
  writeGates,
  type Switches,
  type WriteTrigger,
} from "../domain/write-gates";
import { publishWhenDone } from "./copy-publish.server";
import { databaseNow } from "./database-clock.server";
import { markDirty, runIntakeOnce, signalSides } from "./intake.server";
import { logger } from "./logger.server";
import { budgetBelowHalf, shopifyRequest } from "./shopify-client.server";

type Tx = Prisma.TransactionClient;

/** Recovery covers the stock lane for 10 minutes after a gap (WPAS-v2 section 4.6). */
export const RECOVERY_WINDOW_MS = 10 * 60_000;
/** A worker start after this long without any worker's heartbeat runs recovery. */
export const HEARTBEAT_GAP_MS = 5 * 60_000;
/** Keys per claim, and per seed claim (4.2 Claim). */
export const STOCK_CLAIM_BATCH = 25;

/**
 * Test-only hooks. `crash` is called at every effect boundary of the lane, so the
 * crash enumeration can stop the worker there; `sabotage` turns one safety rule off,
 * so the suites can prove they would notice (section 13). Nothing sets either in the
 * app or the worker.
 */
export const stockTestHooks: {
  crash: ((point: string, workerId: string) => void | Promise<void>) | null;
  sabotage: Set<string>;
} = { crash: null, sabotage: new Set() };
let currentWorker = "";
const effect = async (point: string) => {
  if (!stockTestHooks.crash) return;
  const worker = currentWorker;
  await stockTestHooks.crash(point, worker);
  currentWorker = worker;
};
const sabotaged = (name: string) =>
  process.env.NODE_ENV === "test" && stockTestHooks.sabotage.has(name);

/** Limits the lane's claims and sweeps to these workspaces; tests only. */
export type LaneScope = { workspaceIds?: string[] };
const scopeSql = (scope: LaneScope, column: Prisma.Sql) =>
  scope.workspaceIds
    ? Prisma.sql`AND ${column} IN (${Prisma.join(scope.workspaceIds.length ? scope.workspaceIds : [""])})`
    : Prisma.empty;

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

/** Ids per statement, well under PostgreSQL's 32,767 bind parameters. */
const ID_CHUNK = 1000;

/** Retires keys and their sides. A key with an open op still wakes, to resolve it. */
export async function retireKeys(
  tx: Tx,
  keyIds: string[],
  now: Date,
): Promise<number> {
  if (!keyIds.length) return 0;
  const ids = [...new Set(keyIds)].sort();
  if (ids.length > ID_CHUNK) {
    let retired = 0;
    for (let at = 0; at < ids.length; at += ID_CHUNK)
      retired += await retireKeys(tx, ids.slice(at, at + ID_CHUNK), now);
    return retired;
  }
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

/**
 * Recovery for one pair in short transactions: the window first, then a signal on the
 * live sides of 1,000 keys at a time, lowest id first, so no statement nears
 * PostgreSQL's bind limit and no transaction holds the whole pair however large.
 */
export async function recoverPair(automation: {
  id: string;
  storePairId: string;
  workspaceId: string;
}) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { recoveryUntil: new Date(now.getTime() + RECOVERY_WINDOW_MS) },
    });
  });
  return signalPairSides(automation, "RECOVERY");
}

/** Every live side of the pair, signalled 1,000 keys a transaction. */
export async function signalPairSides(
  automation: { storePairId: string; workspaceId: string },
  source: "RECOVERY" | "OWNER" | "VERIFY",
  only?: { side?: string },
) {
  let after = "",
    signalled = 0;
  for (;;) {
    const page = await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      const keys = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "StockKey"
        WHERE "storePairId" = ${automation.storePairId}
          AND "workspaceId" = ${automation.workspaceId}
          AND state <> 'RETIRED' AND id > ${after}
        ORDER BY id LIMIT ${ID_CHUNK}`;
      if (!keys.length) return null;
      const sides = await tx.stockKeySide.findMany({
        where: {
          stockKeyId: { in: keys.map((key) => key.id) },
          retiredAt: null,
          ...(only?.side ? { side: only.side } : {}),
        },
        select: { id: true },
      });
      return {
        last: keys[keys.length - 1].id,
        count: await signalSides(
          tx,
          sides.map((side) => side.id),
          source,
          now,
        ),
      };
    });
    if (!page) return signalled;
    after = page.last;
    signalled += page.count;
  }
}

/** Recovery on every pair that is not OFF (4.6). */
export async function recoverAllPairs() {
  const pairs = await prisma.pairAutomation.findMany({
    where: { status: { not: "OFF" } },
    select: { id: true, storePairId: true, workspaceId: true },
  });
  let signalled = 0;
  for (const automation of pairs) signalled += await recoverPair(automation);
  return { pairs: pairs.length, signalled };
}

/**
 * Retires every live key of a pair, set-based so no id list is bound: keys locked
 * first, then sides, as everything that changes them does.
 */
export async function retirePairKeys(tx: Tx, storePairId: string, now: Date) {
  await tx.$queryRaw`SELECT id FROM "StockKey" WHERE "storePairId" = ${storePairId} AND state <> 'RETIRED' ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`
    SELECT s.id FROM "StockKeySide" s JOIN "StockKey" k ON k.id = s."stockKeyId"
    WHERE k."storePairId" = ${storePairId} AND k.state <> 'RETIRED' ORDER BY s.id FOR UPDATE OF s`;
  await tx.$executeRaw`
    UPDATE "StockKeySide" s SET "retiredAt" = ${now}::timestamp, "putBack" = false
    FROM "StockKey" k
    WHERE k.id = s."stockKeyId" AND k."storePairId" = ${storePairId}
      AND k.state <> 'RETIRED' AND s."retiredAt" IS NULL`;
  return tx.$executeRaw`
    UPDATE "StockKey" SET state = 'RETIRED', "manualUntil" = NULL
    WHERE "storePairId" = ${storePairId} AND state <> 'RETIRED'`;
}

/** The worker's heartbeat, which the dashboard and recovery read. */
export async function recordHeartbeat(workerId: string) {
  await prisma.workerHeartbeat.upsert({
    where: { id: workerId },
    create: { id: workerId, status: "RUNNING" },
    update: { seenAt: await databaseNow(), status: "RUNNING" },
  });
}

// ---- Store health: one failing call per interval (4.7) ----

const plus = (at: Date, ms: number) => new Date(at.getTime() + ms);

/** The time each store's backoff ends, for those in backoff now. */
async function backoffOf(db: Tx | typeof prisma, shops: string[], now: Date) {
  const rows = await db.shopStockHealth.findMany({
    where: { shopDomain: { in: [...new Set(shops)] }, nextTryAt: { gt: now } },
    select: { shopDomain: true, nextTryAt: true },
  });
  return new Map(rows.map((row) => [row.shopDomain, row.nextTryAt!]));
}

/** A call to this store failed: back off 1 s doubling to 5 minutes. */
export async function shopFailed(
  shop: string,
  options: { auth?: boolean } = {},
) {
  const now = await databaseNow();
  const current = await prisma.shopStockHealth.findUnique({
    where: { shopDomain: shop },
  });
  const failures = (current?.failures ?? 0) + 1;
  const data = {
    failures,
    state: options.auth ? "AUTH_LOST" : "BACKOFF",
    nextTryAt: plus(now, retryDelay(failures - 1)),
    lastFailedAt: now,
  };
  await prisma.shopStockHealth.upsert({
    where: { shopDomain: shop },
    create: { shopDomain: shop, ...data },
    update: data,
  });
}

/** A call to this store answered: its backoff ends. */
export async function shopAnswered(shop: string) {
  const now = await databaseNow();
  const data = { failures: 0, state: "OK", nextTryAt: null, lastOkAt: now };
  await prisma.shopStockHealth.upsert({
    where: { shopDomain: shop },
    create: { shopDomain: shop, ...data },
    update: data,
  });
}

/**
 * Reads grouped by (store, location), up to 100 items a call, each store with its own
 * token. A failed group sets that store's backoff and changes nothing.
 */
async function readGroups(
  entries: { shop: string; locationGid: string; itemGid: string }[],
) {
  const groups = new Map<
    string,
    { shop: string; locationGid: string; items: Set<string> }
  >();
  for (const entry of entries) {
    const id = `${entry.shop}|${entry.locationGid}`;
    const group = groups.get(id) ?? {
      shop: entry.shop,
      locationGid: entry.locationGid,
      items: new Set<string>(),
    };
    group.items.add(entry.itemGid);
    groups.set(id, group);
  }
  const reads = new Map<string, StockRead>();
  const failed = new Set<string>();
  await Promise.all(
    [...groups.values()].map(async (group) => {
      if (failed.has(group.shop)) return;
      try {
        const levels = await readStockLevels(group.shop, group.locationGid, [
          ...group.items,
        ]);
        for (const [item, read] of levels)
          reads.set(`${group.shop}|${group.locationGid}|${item}`, read);
        await shopAnswered(group.shop);
      } catch (error) {
        failed.add(group.shop);
        await shopFailed(group.shop, {
          auth: error instanceof SyncError && error.code === "AUTH_FAILURE",
        });
      }
    }),
  );
  return {
    get: (shop: string, locationGid: string, itemGid: string) =>
      reads.get(`${shop}|${locationGid}|${itemGid}`),
  };
}

// ---- Run mode for a key ----

type PairContext = {
  automation: PairAutomation;
  pair: StorePair;
  firstCopy: boolean;
  limits: StockLimits;
};

/** The run-mode predicate of section 9 in SQL, for keys `k` of automation `a`. */
function runModeSql(switches: Switches, now: Date) {
  const stockWrites = switches.SYNC && switches.INVENTORY;
  const window = Prisma.sql`(a."manualUntil" > ${now}::timestamp OR k."manualUntil" > ${now}::timestamp)`;
  const firstCopy = Prisma.sql`EXISTS (SELECT 1 FROM "FirstCopyRun" r WHERE r."workspaceId" = k."workspaceId" AND r.status = 'RUNNING')`;
  return Prisma.sql`a.status <> 'OFF' AND a."stockStop" IS NULL AND NOT a."needsRebaseline" AND (
    a.status = 'OBSERVING'
    OR (a.status = 'ON' AND (NOT ${stockWrites} OR ${switches.AUTOMATIC} OR ${window} OR ${firstCopy}))
    OR (a.status = 'PAUSED' AND a."pauseReason" = 'OWNER' AND a."pausedFrom" = 'ON' AND ${window})
  )`;
}

async function pairContexts(db: Tx | typeof prisma, storePairIds: string[]) {
  const ids = [...new Set(storePairIds)];
  const [automations, pairs] = await Promise.all([
    db.pairAutomation.findMany({ where: { storePairId: { in: ids } } }),
    db.storePair.findMany({ where: { id: { in: ids } } }),
  ]);
  const running = await db.firstCopyRun.findMany({
    where: {
      workspaceId: { in: automations.map((a) => a.workspaceId) },
      status: "RUNNING",
    },
    select: { workspaceId: true },
  });
  const copying = new Set(running.map((run) => run.workspaceId));
  const contexts = new Map<string, PairContext>();
  for (const automation of automations) {
    const pair = pairs.find((p) => p.id === automation.storePairId);
    if (pair)
      contexts.set(pair.id, {
        automation,
        pair,
        firstCopy: copying.has(automation.workspaceId),
        limits: stockLimits(automation.limits),
      });
  }
  return contexts;
}

const modeOf = (
  context: PairContext,
  key: { manualUntil: Date | null },
  switches: Switches,
  now: Date,
) => keyMode(context.automation, switches, key, now, context.firstCopy) as Mode;

/** Leases up to 25 due keys in run mode, lowest stock first (4.2 Claim). */
async function claimKeys(workerId: string, seeding: boolean, scope: LaneScope) {
  const switches = writeGates();
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const states = seeding
      ? Prisma.sql`k.state IN ('SEEDING','SEED_BLOCKED')`
      : Prisma.sql`(k.state = 'ACTIVE' OR (k.state = 'RETIRED' AND EXISTS (
          SELECT 1 FROM "StockKeySide" o WHERE o."stockKeyId" = k.id AND o."openOpId" IS NOT NULL)))`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT k.id FROM "StockKey" k
      JOIN "PairAutomation" a ON a."storePairId" = k."storePairId" AND a."workspaceId" = k."workspaceId"
      JOIN "StorePair" p ON p.id = k."storePairId" AND p.status = 'VERIFIED'
      WHERE k."wakeAt" IS NOT NULL AND k."wakeAt" <= ${now}::timestamp
        AND (k."leaseUntil" IS NULL OR k."leaseUntil" < ${now}::timestamp)
        AND ${states}
        AND ${runModeSql(switches, now)}
        ${scopeSql(scope, Prisma.sql`k."workspaceId"`)}
      ORDER BY k.agreed ASC NULLS LAST, k."wakeAt" ASC, k.id
      LIMIT ${STOCK_CLAIM_BATCH}
      FOR UPDATE OF k SKIP LOCKED`;
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    await tx.stockKey.updateMany({
      where: { id: { in: ids } },
      data: { leaseOwner: workerId, leaseUntil: plus(now, 120_000) },
    });
    return ids;
  });
}

/** Locks a key, then its sides, by id; null when the lease is no longer this worker's. */
async function lockKey(
  tx: Tx,
  keyId: string,
  workerId: string | null,
  now: Date,
) {
  await tx.$queryRaw`SELECT id FROM "StockKey" WHERE id = ${keyId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "StockKeySide" WHERE "stockKeyId" = ${keyId} ORDER BY id FOR UPDATE`;
  const key = await tx.stockKey.findUnique({
    where: { id: keyId },
    include: { sides: true },
  });
  if (!key) return null;
  if (
    workerId &&
    !sabotaged("NO_FENCE") &&
    (key.leaseOwner !== workerId || !key.leaseUntil || key.leaseUntil <= now)
  )
    return null;
  return key;
}
type LockedKey = NonNullable<Awaited<ReturnType<typeof lockKey>>>;

const sideOf = (key: { sides: StockKeySide[] }, side: string) =>
  key.sides.find((row) => row.side === side)!;
const otherOf = (key: { sides: StockKeySide[] }, side: string) =>
  key.sides.find((row) => row.side !== side)!;

const ledger = (state: SideState) =>
  Object.fromEntries(
    SIDE_LEDGER_FIELDS.map((field) => [field, state[field]]),
  ) as Prisma.StockKeySideUpdateInput;

async function saveSide(tx: Tx, id: string, state: SideState) {
  await tx.stockKeySide.update({ where: { id }, data: ledger(state) });
}

async function logEvents(
  tx: Tx,
  key: { id: string; workspaceId: string },
  events: StockEventDraft[],
  actor?: string,
) {
  for (const event of events)
    await tx.stockEvent.create({
      data: {
        workspaceId: key.workspaceId,
        stockKeyId: key.id,
        kind: event.kind,
        side: event.side ?? null,
        storeBefore: event.storeBefore ?? null,
        storeAfter: event.storeAfter ?? null,
        delta: event.delta ?? null,
        agreedAfter: event.agreedAfter ?? null,
        source: event.source ?? null,
        opId: event.opId ?? null,
        actor: actor ?? null,
        note: event.note ?? null,
      },
    });
}

/**
 * Every transaction that writes `seen` or `agreed` sets `settledAt` the first time
 * both sides' `seen` equal the target (4.4).
 */
export async function markSettled(
  tx: Tx,
  keyId: string,
  now: Date,
  targetMode?: string,
) {
  const key = await tx.stockKey.findUnique({
    where: { id: keyId },
    include: { sides: true },
  });
  // A key settled before was done then: nothing new can follow from it.
  if (!key || key.settledAt) return;
  if (key.agreed !== null) {
    const mode =
      targetMode ??
      (
        await tx.pairAutomation.findUnique({
          where: { storePairId: key.storePairId },
          select: { targetMode: true },
        })
      )?.targetMode ??
      "MIRROR";
    const target = targetOf(key.agreed, mode);
    if (key.sides.length === 2 && key.sides.every((s) => s.seen === target))
      await tx.stockKey.update({
        where: { id: keyId },
        data: { settledAt: now },
      });
  }
  // 4.4 Publishing: the transaction that makes a copy's last key done queues its publish.
  await publishWhenDone(tx, keyId, now);
}

const jsonOrNull = (value: unknown) =>
  value === undefined || value === null
    ? Prisma.JsonNull
    : (value as Prisma.InputJsonValue);

/** A new OPEN Needs a look row of this code for this key. */
async function openConflict(
  tx: Tx,
  key: { id: string; workspaceId: string },
  code: string,
  side: string | null,
  details: Record<string, unknown>,
  values: { A?: unknown; B?: unknown } = {},
) {
  return tx.syncConflict.create({
    data: {
      workspaceId: key.workspaceId,
      code,
      resourceId: key.id,
      field: side,
      details: details as Prisma.InputJsonValue,
      sourceValue: jsonOrNull(values.A),
      targetValue: jsonOrNull(values.B),
    },
  });
}

// ---- Observe ----

/** What the pair-wide size rules count, for side S of this pair, just before deciding. */
async function sizeContext(
  tx: Tx,
  context: PairContext,
  side: string,
  now: Date,
): Promise<SizeContext> {
  const cut = plus(now, -context.limits.rateWindowMs);
  const [row] = await tx.$queryRaw<
    { n: number; edits: number; up: number; down: number }[]
  >`
    SELECT
      (SELECT count(*)::int FROM "StockKey" n WHERE n."storePairId" = ${context.pair.id} AND n.state = 'ACTIVE') AS n,
      count(*) FILTER (WHERE s."lastEditAt" > ${cut}::timestamp)::int AS edits,
      count(*) FILTER (WHERE ((s."largeSince" IS NOT NULL OR s.status = 'HELD_LARGE') AND s."largeDelta" > 0)
        OR (s."lastLargeAt" > ${cut}::timestamp AND s."lastLargeDelta" > 0))::int AS up,
      count(*) FILTER (WHERE ((s."largeSince" IS NOT NULL OR s.status = 'HELD_LARGE') AND s."largeDelta" < 0)
        OR (s."lastLargeAt" > ${cut}::timestamp AND s."lastLargeDelta" < 0))::int AS down
    FROM "StockKeySide" s JOIN "StockKey" k ON k.id = s."stockKeyId"
    WHERE k."storePairId" = ${context.pair.id} AND k.state = 'ACTIVE'
      AND s.side = ${side} AND s."retiredAt" IS NULL`;
  const recovery = context.automation.recoveryUntil;
  return {
    limits: context.limits,
    n: row?.n ?? 0,
    inRecovery: !!recovery && recovery > now,
    editKeys: row?.edits ?? 0,
    largeUp: row?.up ?? 0,
    largeDown: row?.down ?? 0,
  };
}

/** GONE also tells the product layer: the product on that side is marked dirty. */
async function tellProductLayer(
  tx: Tx,
  key: StockKey,
  context: PairContext,
  side: Side,
  now: Date,
) {
  const variant = await tx.variantMapping.findUnique({
    where: { id: key.variantMappingId },
    include: { productMapping: true },
  });
  const link = variant?.productMapping;
  if (!variant || !link) return;
  const gid = productSides(link, context.pair)[side].productGid;
  if (!gid) return;
  await markDirty(
    tx,
    {
      workspaceId: key.workspaceId,
      shopDomain:
        side === "A" ? context.pair.sourceShop : context.pair.targetShop,
      gid,
      productMappingId: link.id,
      source: "STOCK_GONE",
    },
    now,
  );
}

type Captured = { e: number; q: bigint };

/** Observe for one side, in its own transaction, key row locked first (4.2). */
async function observe(
  workerId: string,
  keyId: string,
  sideName: string,
  read: StockRead,
  captured: Captured,
  context: PairContext,
) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const key = await lockKey(tx, keyId, workerId, now);
    if (!key) return "LEASE_LOST";
    const s = sideOf(key, sideName),
      o = otherOf(key, sideName);
    const automation = await tx.pairAutomation.findUniqueOrThrow({
      where: { storePairId: key.storePairId },
    });
    const ctx = { ...context, automation };
    // A side owed a read after a refusal: which code refused its last op.
    const last = s.needRead
      ? await tx.stockOp.findFirst({
          where: {
            stockKeyId: key.id,
            side: sideName,
            status: { not: "SENT" },
          },
          orderBy: { firstSentAt: "desc" },
          select: { status: true, lastErrorCode: true },
        })
      : null;
    const result = applyRead({
      key,
      side: s,
      other: o,
      read,
      capturedSeq: captured.q,
      capturedEpoch: captured.e,
      now,
      observing: automation.status === "OBSERVING",
      size: await sizeContext(tx, ctx, sideName, now),
      refusedCode: last?.status === "REFUSED" ? last.lastErrorCode : null,
      skipFence: sabotaged("NO_FENCE") || sabotaged("READ_WHILE_OPEN"),
    });
    if (result.outcome === "DISCARDED") return result.outcome;
    await saveSide(tx, s.id, result.side);
    if (result.other.signalSeq !== o.signalSeq)
      await saveSide(tx, o.id, result.other);
    await tx.stockKey.update({
      where: { id: key.id },
      data: {
        agreed: result.key.agreed,
        oversold: result.key.oversold,
        wakeAt: result.key.wakeAt,
        leaseUntil: plus(now, 120_000),
      },
    });
    await logEvents(tx, key, result.events);
    if (result.held)
      await openConflict(
        tx,
        key,
        result.held.code,
        sideName,
        {
          side: sideName,
          status: result.held.status,
          heldDelta: result.held.heldDelta,
          read: read.kind === "VALUE" ? read.available : null,
          seen: s.seen,
        },
        sideName === "A"
          ? { A: read.kind === "VALUE" ? read.available : null, B: o.seen }
          : { A: o.seen, B: read.kind === "VALUE" ? read.available : null },
      );
    if (result.bothInvalid) await bothInvalidRow(tx, key, sideName, result);
    if (result.stop)
      await tx.pairAutomation.updateMany({
        where: { id: automation.id, stockStop: null },
        data: { stockStop: "MANY_SMALL_EDITS", stockStopSide: sideName },
      });
    if (result.gone)
      await tellProductLayer(tx, key, ctx, sideName as Side, now);
    if (["ANCHORED", "ACCEPTED"].includes(result.outcome))
      await markSettled(tx, key.id, now, automation.targetMode);
    // A side held, blocked or not a value makes the key done for publishing (4.4).
    else if (result.side.status !== "OK")
      await publishWhenDone(tx, key.id, now);
    return result.outcome;
  });
}

/** One STOCK_BOTH_INVALID row per key and event: a second number joins the open row. */
async function bothInvalidRow(
  tx: Tx,
  key: { id: string; workspaceId: string },
  side: string,
  result: ReturnType<typeof applyRead>,
) {
  const value = result.bothInvalid!.value;
  const open = await tx.syncConflict.findFirst({
    where: {
      workspaceId: key.workspaceId,
      resourceId: key.id,
      code: "STOCK_BOTH_INVALID",
      status: "OPEN",
    },
  });
  if (open) {
    const details = (open.details ?? {}) as Record<string, unknown>;
    await tx.syncConflict.update({
      where: { id: open.id },
      data: {
        details: { ...details, [side]: value } as Prisma.InputJsonValue,
        ...(side === "A" ? { sourceValue: value } : { targetValue: value }),
      },
    });
    return;
  }
  await openConflict(
    tx,
    key,
    "STOCK_BOTH_INVALID",
    side,
    {
      [side]: value,
      oldAgreed: result.bothInvalid!.oldAgreed,
      agreed: result.key.agreed,
    },
    side === "A" ? { A: value } : { B: value },
  );
}

/** Re-baseline (4.2): both sides passed steps 1 to 3 in this pass. */
async function rebaseline(
  workerId: string,
  keyId: string,
  reads: Record<"A" | "B", { read: StockRead; captured: Captured }>,
) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const key = await lockKey(tx, keyId, workerId, now);
    if (!key?.rebaselineFrom) return false;
    const a = sideOf(key, "A"),
      b = sideOf(key, "B");
    if (
      a.epoch !== reads.A.captured.e ||
      b.epoch !== reads.B.captured.e ||
      a.openOpId ||
      b.openOpId
    )
      return false;
    const result = applyRebaseline(
      key,
      {
        A: { side: a, read: reads.A.read, q: reads.A.captured.q },
        B: { side: b, read: reads.B.read, q: reads.B.captured.q },
      },
      key.rebaselineFrom as "A" | "B",
    );
    if (!result) return false;
    await saveSide(tx, a.id, { ...result.A, readAt: now });
    await saveSide(tx, b.id, { ...result.B, readAt: now });
    await tx.stockKey.update({
      where: { id: key.id },
      data: {
        agreed: result.key.agreed,
        oversold: result.key.oversold,
        rebaselineFrom: null,
        leaseUntil: plus(now, 120_000),
      },
    });
    await logEvents(tx, key, result.events);
    await markSettled(tx, key.id, now);
    return true;
  });
}

// ---- Write and RECORD ----

/** `turnedOnBy` is still an ACTIVE OWNER of one of the pair's stores (assertApprover). */
async function ownerActive(
  tx: Tx,
  automation: PairAutomation,
  pair: StorePair,
) {
  const by = automation.turnedOnBy;
  if (!by) return false;
  const at = by.lastIndexOf(":");
  const shop = by.slice(0, at),
    userId = by.slice(at + 1);
  if (shop !== pair.sourceShop && shop !== pair.targetShop) return false;
  const member = await tx.workspaceMember.findUnique({
    where: {
      workspaceId_shopDomain_userId: {
        workspaceId: automation.workspaceId,
        shopDomain: shop,
        userId,
      },
    },
  });
  return member?.role === "OWNER" && member.status === "ACTIVE";
}

/** The pair is VERIFIED and both its stores are connected in its workspace. */
async function pairLive(tx: Tx, automation: PairAutomation, pair: StorePair) {
  if (pair.status !== "VERIFIED" || pair.workspaceId !== automation.workspaceId)
    return false;
  const connected = await tx.shopConnection.count({
    where: {
      shopDomain: { in: [pair.sourceShop, pair.targetShop] },
      workspaceId: automation.workspaceId,
      status: "CONNECTED",
      uninstalledAt: null,
    },
  });
  return connected === 2;
}

/** Whether a stock write under this trigger would meet a closed switch (section 10). */
function applyGatesClosed(trigger: WriteTrigger) {
  const verdict = requiredGates(
    STOCK_APPLY_MUTATION,
    {},
    { trigger, inventory: true },
  );
  return "refused" in verdict || !!closedGate(verdict.gates);
}

type PlannedWrite = {
  op: StockOp;
  trigger: WriteTrigger;
};

/** Write step 1: the fenced transaction inserts the op, or logs WOULD_WRITE (4.2). */
async function planWrite(
  workerId: string,
  keyId: string,
  sideName: string,
  passContext: PairContext,
): Promise<PlannedWrite | null> {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const key = await lockKey(tx, keyId, workerId, now);
    if (!key || key.state !== "ACTIVE") return null;
    // Gates and writing mode are read again here, right before the op exists.
    const [automation, pair] = await Promise.all([
      tx.pairAutomation.findUnique({ where: { storePairId: key.storePairId } }),
      tx.storePair.findUnique({ where: { id: key.storePairId } }),
    ]);
    if (!automation || !pair) return null;
    const context = { ...passContext, automation, pair };
    const s = sideOf(key, sideName),
      o = otherOf(key, sideName);
    const backoff = (await backoffOf(tx, [s.shopDomain], now)).has(
      s.shopDomain,
    );
    const blocker = writeBlocker(
      { ...key, targetMode: automation.targetMode },
      s,
      o,
      now,
      backoff,
    );
    if (blocker) return null;
    const target = targetOf(key.agreed, automation.targetMode)!;
    const switches = writeGates();
    const mode = modeOf(context, key, switches, now);
    const writing =
      mode.claim &&
      mode.writing &&
      !applyGatesClosed(mode.writing) &&
      (await pairLive(tx, automation, pair)) &&
      (await ownerActive(tx, automation, pair));
    if (!writing || !mode.writing) {
      const last = await tx.stockEvent.findFirst({
        where: { stockKeyId: key.id, side: sideName, kind: "WOULD_WRITE" },
        orderBy: [{ at: "desc" }, { id: "desc" }],
      });
      if (last?.storeAfter !== target)
        await logEvents(tx, key, [
          {
            kind: "WOULD_WRITE",
            side: sideName,
            storeBefore: s.seen,
            storeAfter: target,
            delta: target - s.seen!,
            agreedAfter: key.agreed,
          },
        ]);
      await tx.stockKeySide.update({
        where: { id: s.id },
        data: {
          writeNotBefore: plus(now, context.limits.wouldWriteRetryMs),
        },
      });
      return null;
    }
    const id = randomUUID();
    const fromQty = s.seen!;
    const idempotencyKey = sabotaged("KEY_FROM_NUMBERS")
      ? createHash("sha256")
          .update(`${s.itemGid}|${s.shopDomain}|${fromQty}|${target - fromQty}`)
          .digest("hex")
          .slice(0, 36)
      : id;
    const op = await tx.stockOp.create({
      data: {
        id,
        workspaceId: key.workspaceId,
        stockKeyId: key.id,
        side: sideName,
        shopDomain: s.shopDomain,
        fromQty,
        toQty: target,
        delta: target - fromQty,
        requestJson: stockRequestJson({
          id,
          delta: target - fromQty,
          fromQty,
          itemGid: s.itemGid,
          locationGid: s.locationGid,
          idempotencyKey,
        }),
        status: "SENT",
        origin: mode.writing === "owner" ? "OWNER" : "AUTOMATIC",
        firstSentAt: now,
        lastSentAt: now,
      },
    });
    await tx.stockKeySide.update({
      where: { id: s.id },
      data: {
        openOpId: id,
        epoch: { increment: 1 },
        // Sabotage: count the write before Shopify confirms it.
        ...(sabotaged("CREDIT_BEFORE_CONFIRM") ? { seen: target } : {}),
      },
    });
    await tx.stockKey.update({
      where: { id: key.id },
      data: { leaseUntil: plus(now, 120_000) },
    });
    return { op, trigger: mode.writing };
  });
}

/** Sends the stored text with its key, never a rebuilt input (4.2 Write 2). */
async function sendApply(
  op: Pick<StockOp, "shopDomain" | "requestJson">,
  trigger: WriteTrigger,
): Promise<ApplyAnswer> {
  const variables = JSON.parse(op.requestJson) as Record<string, unknown>;
  if (sabotaged("NEW_KEY_PER_SEND")) variables.idempotencyKey = randomUUID();
  try {
    const data = await shopifyRequest<unknown>(
      op.shopDomain,
      STOCK_APPLY_MUTATION,
      variables,
      { lane: "stock", write: true, inventory: true, trigger },
    );
    return classifyApplyData(data);
  } catch (error) {
    return classifyApplyError(error);
  }
}

/** RECORD (4.2 Write 3), guarded by the op being SENT, not by the lease. */
export async function recordAnswer(opId: string, answer: ApplyAnswer) {
  const shop = await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.$queryRaw`SELECT id FROM "StockOp" WHERE id = ${opId} FOR UPDATE`;
    const op = await tx.stockOp.findUnique({ where: { id: opId } });
    if (!op || op.status !== "SENT") return null;
    const key = await lockKey(tx, op.stockKeyId, null, now);
    if (!key) return null;
    const side = sideOf(key, op.side);
    const automation = await tx.pairAutomation.findUnique({
      where: { storePairId: key.storePairId },
    });
    const limits = stockLimits(automation?.limits);
    const previous = await tx.stockOp.findFirst({
      where: {
        stockKeyId: key.id,
        side: op.side,
        id: { not: op.id },
        status: { notIn: ["SENT", "AMBIGUOUS"] },
      },
      orderBy: { firstSentAt: "desc" },
    });
    const result = applyWriteResult(op, side, answer, now, {
      previousFailed:
        previous?.status === "REFUSED" && previous.failedAnswers > 0,
      limits,
    });
    await tx.stockOp.update({ where: { id: op.id }, data: result.op });
    if (result.side && side.openOpId === op.id) {
      await saveSide(tx, side.id, result.side);
      if (result.wakeNow)
        await tx.$executeRaw`UPDATE "StockKey" SET "wakeAt" = LEAST("wakeAt", ${now}::timestamp) WHERE id = ${key.id}`;
      await markSettled(tx, key.id, now, automation?.targetMode);
    }
    if (result.clamp && automation) {
      await tx.pairAutomation.update({
        where: { id: automation.id },
        data: { targetMode: "CLAMP" },
      });
      const others = await tx.stockKeySide.findMany({
        where: {
          retiredAt: null,
          stockKey: { storePairId: key.storePairId, state: { not: "RETIRED" } },
        },
        select: { id: true },
      });
      await signalSides(
        tx,
        others.map((row) => row.id),
        "VERIFY",
        now,
      );
    }
    await logEvents(tx, key, result.events);
    return { shop: op.shopDomain, health: result.shop };
  });
  if (shop?.health === "OK") await shopAnswered(shop.shop);
  else if (shop?.health === "FAIL") await shopFailed(shop.shop);
  else if (shop?.health === "AUTH") await shopFailed(shop.shop, { auth: true });
}

/** Write step 2 and 3 for a planned op. */
async function sendAndRecord(planned: PlannedWrite) {
  await effect("write:before-send");
  const answer = await sendApply(planned.op, planned.trigger);
  await effect("write:after-send");
  await recordAnswer(planned.op.id, answer);
  await effect("write:after-record");
}

// ---- RESOLVE (4.3) ----

async function historyLink(shop: string, itemGid: string) {
  try {
    const data = await shopifyRequest<{
      inventoryItem: { inventoryHistoryUrl?: string | null } | null;
    }>(shop, STOCK_HISTORY_LINK_QUERY, { id: itemGid }, { lane: "stock" });
    return data.inventoryItem?.inventoryHistoryUrl ?? null;
  } catch {
    return null;
  }
}

/** Settles one side's open op: resend under the key window, a read past it. */
async function resolveSide(
  workerId: string,
  key: LockedKey,
  side: StockKeySide,
  context: PairContext,
  switches: Switches,
) {
  const op = await prisma.stockOp.findUnique({ where: { id: side.openOpId! } });
  if (!op || op.status !== "SENT") return;
  const now = await databaseNow();
  const limits = context.limits;
  const backoff = (await backoffOf(prisma, [op.shopDomain], now)).get(
    op.shopDomain,
  );
  if (now.getTime() - op.firstSentAt.getTime() < limits.keyWindowMs) {
    if (
      op.concurrentSince &&
      now.getTime() - op.concurrentSince.getTime() >= limits.stuckLookMs
    )
      await prisma.$transaction(async (tx) => {
        const open = await tx.syncConflict.count({
          where: {
            workspaceId: key.workspaceId,
            resourceId: key.id,
            code: "STOCK_STUCK",
            status: "OPEN",
          },
        });
        if (!open)
          await openConflict(tx, key, "STOCK_STUCK", side.side, {
            side: side.side,
            opId: op.id,
            fromQty: op.fromQty,
            toQty: op.toQty,
            since: op.concurrentSince!.toISOString(),
            historyUrl: await historyLink(op.shopDomain, side.itemGid),
          });
      });
    if (op.nextAttemptAt && now < op.nextAttemptAt) return;
    if (backoff) return;
    const mode = modeOf(context, key, switches, now);
    // Not resent while writing is off: the key waits as a would-write does (Finish).
    if (!mode.claim || !mode.writing || applyGatesClosed(mode.writing))
      return "GATED" as const;
    const resent = await prisma.stockOp.updateMany({
      where: { id: op.id, status: "SENT" },
      data: { attempts: { increment: 1 }, lastSentAt: now },
    });
    if (!resent.count) return;
    await effect("resolve:before-send");
    const answer = await sendApply(op, mode.writing);
    await effect("resolve:after-send");
    await recordAnswer(op.id, answer);
    return "TRIED" as const;
  }
  // Past the key window: a read decides, allowed with the gates closed.
  if (backoff) return;
  let read: StockRead | undefined;
  try {
    read = (
      await readStockLevels(side.shopDomain, side.locationGid, [side.itemGid])
    ).get(side.itemGid);
    await shopAnswered(side.shopDomain);
  } catch {
    await shopFailed(side.shopDomain);
    return "TRIED" as const;
  }
  if (!read) return;
  const outcome = resolveExpired(op, read, limits);
  const url =
    outcome === "AMBIGUOUS"
      ? await historyLink(side.shopDomain, side.itemGid)
      : null;
  await prisma.$transaction(async (tx) => {
    const at = await databaseNow(tx);
    await tx.$queryRaw`SELECT id FROM "StockOp" WHERE id = ${op.id} FOR UPDATE`;
    const current = await tx.stockOp.findUnique({ where: { id: op.id } });
    if (current?.status !== "SENT") return;
    const locked = await lockKey(tx, key.id, workerId, at);
    if (!locked) return;
    const state: SideState = { ...sideOf(locked, side.side) };
    if (state.openOpId !== op.id) return;
    if (outcome === "AMBIGUOUS") {
      await tx.stockOp.update({
        where: { id: op.id },
        data: { status: "AMBIGUOUS" },
      });
      await tx.stockKeySide.update({
        where: { id: side.id },
        data: { status: "BLOCKED_AMBIGUOUS" },
      });
      await logEvents(tx, locked, [
        {
          kind: "AMBIGUOUS",
          side: side.side,
          storeBefore: op.fromQty,
          storeAfter: op.toQty,
          opId: op.id,
          note: "Past the key window; the read proves neither outcome",
        },
      ]);
      await openConflict(
        tx,
        locked,
        "STOCK_AMBIGUOUS",
        side.side,
        {
          side: side.side,
          opId: op.id,
          fromQty: op.fromQty,
          toQty: op.toQty,
          read: read.kind === "VALUE" ? read.available : read.kind,
          historyUrl: url,
        },
        side.side === "A"
          ? { A: read.kind === "VALUE" ? read.available : null }
          : { B: read.kind === "VALUE" ? read.available : null },
      );
      return;
    }
    const applied = outcome === "ASSUMED_APPLIED";
    await tx.stockOp.update({
      where: { id: op.id },
      data: {
        status: applied ? "ASSUMED_APPLIED" : "ASSUMED_NOT_APPLIED",
        resolvedAt: at,
        resolvedBy: "READ",
      },
    });
    if (applied) state.seen = op.toQty;
    if (outcome === "NON_VALUE") state.needsAnchor = true;
    state.openOpId = null;
    state.epoch += 1;
    signal(state, "VERIFY");
    await saveSide(tx, side.id, state);
    await tx.$executeRaw`UPDATE "StockKey" SET "wakeAt" = LEAST("wakeAt", ${at}::timestamp) WHERE id = ${key.id}`;
    if (applied) await markSettled(tx, key.id, at);
  });
  return "TRIED" as const;
}

// ---- One pass over claimed keys ----

/** Whether Read takes this side now (4.2 Read). */
function readable(side: StockKeySide, now: Date, backoff: Map<string, Date>) {
  return (
    isDirty(side) &&
    (!side.openOpId || sabotaged("READ_WHILE_OPEN")) &&
    !isHeldOrBlocked(side.status) &&
    (!side.readNotBefore || now >= side.readNotBefore) &&
    !backoff.has(side.shopDomain)
  );
}

async function loadKeys(ids: string[]) {
  return prisma.stockKey.findMany({
    where: { id: { in: ids } },
    include: { sides: { orderBy: { side: "asc" } } },
    orderBy: { id: "asc" },
  });
}

/** What one pass did for its keys, for Finish. */
type PassRecord = {
  /** Keys the pass tried something on: an op resent or read, a read, a write. */
  worked: Set<string>;
  /** Sides the pass read, resolved or tried to write. */
  touched: Set<string>;
  /** Sides whose op RESOLVE could not resend, because writing is off. */
  gated: Set<string>;
  /** Each side's signalSeq when the pass began. */
  seq: Map<string, bigint>;
};

/** Finish (4.2): release the lease and set `wakeAt` from state. */
async function finish(workerId: string, keyId: string, pass: PassRecord) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const key = await lockKey(tx, keyId, workerId, now);
    if (!key) return;
    const automation = await tx.pairAutomation.findUnique({
      where: { storePairId: key.storePairId },
    });
    const backoff = await backoffOf(
      tx,
      key.sides.map((s) => s.shopDomain),
      now,
    );
    const ops = await tx.stockOp.findMany({
      where: {
        id: {
          in: key.sides
            .map((s) => s.openOpId)
            .filter((id): id is string => !!id),
        },
      },
    });
    const sides =
      key.state === "RETIRED" ? key.sides.filter((s) => s.openOpId) : key.sides;
    const targetMode = automation?.targetMode ?? "MIRROR";
    const retry = plus(now, stockLimits(automation?.limits).wouldWriteRetryMs);
    // The pass did nothing, no signal came, and nothing became due that it did not
    // try: what is due waits a would-write retry, so a key that keeps waking with
    // nothing to do cannot shut other keys out of the claim.
    const idle =
      !pass.worked.has(key.id) &&
      key.sides.every((s) => s.signalSeq === pass.seq.get(s.id)) &&
      !key.sides.some(
        (s) =>
          !pass.touched.has(s.id) &&
          (readable(s, now, backoff) ||
            (key.state === "ACTIVE" &&
              !writeBlocker(
                { ...key, targetMode },
                s,
                otherOf(key, s.side),
                now,
                backoff.has(s.shopDomain),
              ))),
      );
    const wake = nextWake(
      { ...key, targetMode },
      sides.map((state) => {
        const op = ops.find((op) => op.id === state.openOpId) ?? null;
        return {
          state,
          other: otherOf(key, state.side),
          backoffUntil: backoff.get(state.shopDomain) ?? null,
          // An op RESOLVE may not resend waits as a would-write does.
          op:
            op && pass.gated.has(state.id)
              ? {
                  ...op,
                  nextAttemptAt:
                    op.nextAttemptAt && op.nextAttemptAt > retry
                      ? op.nextAttemptAt
                      : retry,
                }
              : op,
        };
      }),
      now,
      idle ? retry : null,
    );
    await tx.stockKey.update({
      where: { id: key.id },
      data: { wakeAt: wake, leaseOwner: null, leaseUntil: null },
    });
  });
}

/** Claim, settle, read, observe, re-baseline, write, finish (4.2 Steps). */
async function stockPass(workerId: string, scope: LaneScope) {
  const ids = await claimKeys(workerId, false, scope);
  if (!ids.length) return 0;
  await effect("pass:claimed");
  const switches = writeGates();
  let keys = await loadKeys(ids);
  const contexts = await pairContexts(
    prisma,
    keys.map((k) => k.storePairId),
  );
  const pass: PassRecord = {
    worked: new Set(),
    touched: new Set(),
    gated: new Set(),
    seq: new Map(
      keys.flatMap((k) => k.sides.map((s) => [s.id, s.signalSeq] as const)),
    ),
  };
  // Settle earlier writes.
  for (const key of keys) {
    const context = contexts.get(key.storePairId);
    if (!context) continue;
    for (const side of key.sides)
      if (side.openOpId) {
        pass.touched.add(side.id);
        const outcome = await resolveSide(
          workerId,
          key,
          side,
          context,
          switches,
        );
        if (outcome === "TRIED") pass.worked.add(key.id);
        if (outcome === "GATED") pass.gated.add(side.id);
      }
  }
  keys = await loadKeys(ids);
  // Read, shared across keys, grouped by store and location.
  const now = await databaseNow();
  const backoff = await backoffOf(
    prisma,
    keys.flatMap((k) => k.sides.map((s) => s.shopDomain)),
    now,
  );
  const wanted: {
    key: (typeof keys)[number];
    side: StockKeySide;
    captured: Captured;
  }[] = [];
  for (const key of keys)
    if (key.state === "ACTIVE")
      for (const side of key.sides)
        if (readable(side, now, backoff))
          wanted.push({
            key,
            side,
            captured: { e: side.epoch, q: side.signalSeq },
          });
  const reads = wanted.length
    ? await readGroups(
        wanted.map(({ side }) => ({
          shop: side.shopDomain,
          locationGid: side.locationGid,
          itemGid: side.itemGid,
        })),
      )
    : null;
  await effect("pass:read");
  // Observe each side; a re-baseline waits for both.
  const passed = new Map<
    string,
    Partial<Record<"A" | "B", { read: StockRead; captured: Captured }>>
  >();
  for (const entry of wanted) {
    const read = reads?.get(
      entry.side.shopDomain,
      entry.side.locationGid,
      entry.side.itemGid,
    );
    const context = contexts.get(entry.key.storePairId);
    pass.touched.add(entry.side.id);
    if (!read || !context) {
      // A failed read was still a try: the store's backoff decides the next one.
      pass.worked.add(entry.key.id);
      continue;
    }
    const outcome = await observe(
      workerId,
      entry.key.id,
      entry.side.side,
      read,
      entry.captured,
      context,
    );
    // A re-baseline side that only passed moved nothing until both sides pass.
    if (!["PASSED", "DISCARDED", "LEASE_LOST"].includes(outcome))
      pass.worked.add(entry.key.id);
    await effect("pass:observed");
    if (outcome === "PASSED") {
      const both = passed.get(entry.key.id) ?? {};
      both[entry.side.side as "A" | "B"] = { read, captured: entry.captured };
      passed.set(entry.key.id, both);
    }
  }
  for (const [keyId, both] of passed)
    if (
      both.A &&
      both.B &&
      both.A.read.kind === "VALUE" &&
      both.B.read.kind === "VALUE"
    ) {
      if (
        await rebaseline(workerId, keyId, {
          A: both.A,
          B: both.B,
        })
      )
        pass.worked.add(keyId);
      await effect("pass:rebaselined");
    }
  // Write each writable side; the fenced transaction checks it again.
  const fresh = await loadKeys(ids);
  const writeNow = await databaseNow();
  const writeBackoff = await backoffOf(
    prisma,
    fresh.flatMap((k) => k.sides.map((s) => s.shopDomain)),
    writeNow,
  );
  for (const key of fresh) {
    const context = contexts.get(key.storePairId);
    if (key.state !== "ACTIVE" || !context) continue;
    for (const side of key.sides) {
      const blocker = writeBlocker(
        { ...key, targetMode: context.automation.targetMode },
        side,
        otherOf(key, side.side),
        writeNow,
        writeBackoff.has(side.shopDomain),
      );
      if (blocker) continue;
      pass.touched.add(side.id);
      pass.worked.add(key.id);
      const planned = await planWrite(workerId, key.id, side.side, context);
      if (!planned) continue;
      await effect("pass:planned");
      await sendAndRecord(planned);
    }
  }
  for (const key of keys) await finish(workerId, key.id, pass);
  await effect("pass:finished");
  return ids.length;
}

// ---- Seed (4.4) ----

/** Activates Y's level at the mapped location, with a new key per attempt. */
async function activate(
  side: StockKeySide,
  trigger: WriteTrigger,
): Promise<boolean> {
  try {
    await shopifyRequest(
      side.shopDomain,
      STOCK_ACTIVATE_MUTATION,
      {
        inventoryItemId: side.itemGid,
        locationId: side.locationGid,
        idempotencyKey: randomUUID(),
      },
      { lane: "stock", write: true, inventory: true, trigger },
    );
    await shopAnswered(side.shopDomain);
    return true;
  } catch (error) {
    if (
      error instanceof SyncError &&
      ["UNKNOWN_OUTCOME", "SHOPIFY_5XX", "PARTIAL_GRAPHQL_ERROR"].includes(
        error.code,
      )
    )
      await shopFailed(side.shopDomain);
    return false;
  }
}

async function seedPass(workerId: string, scope: LaneScope) {
  const ids = await claimKeys(workerId, true, scope);
  if (!ids.length) return 0;
  const switches = writeGates();
  const keys = await loadKeys(ids);
  const contexts = await pairContexts(
    prisma,
    keys.map((k) => k.storePairId),
  );
  const read = async (sides: StockKeySide[]) =>
    readGroups(
      sides.map((side) => ({
        shop: side.shopDomain,
        locationGid: side.locationGid,
        itemGid: side.itemGid,
      })),
    );
  const captured = new Map(
    keys.flatMap((k) => k.sides.map((s) => [s.id, s.signalSeq] as const)),
  );
  const first = await read(keys.flatMap((k) => k.sides));
  for (const key of keys) {
    const context = contexts.get(key.storePairId);
    const now = await databaseNow();
    const lookup = (s: StockKeySide) =>
      first.get(s.shopDomain, s.locationGid, s.itemGid);
    let reads = {
      A: lookup(sideOf(key, "A")),
      B: lookup(sideOf(key, "B")),
    };
    let decision: ReturnType<typeof seedKey> | null = null;
    if (context && reads.A && reads.B) {
      const mode = modeOf(context, key, switches, now);
      const mapped = !!(await prisma.locationMapping.findUnique({
        where: { id: key.locationMappingId },
        select: { id: true },
      }));
      const trigger =
        mode.writing && !applyGatesClosed(mode.writing) && mapped
          ? mode.writing
          : null;
      decision = seedKey(
        key,
        { A: reads.A, B: reads.B },
        !!trigger && context.automation.status !== "OBSERVING",
      );
      if (decision.kind === "ACTIVATE" && trigger) {
        for (const name of decision.sides)
          await activate(sideOf(key, name), trigger);
        const again = await read(decision.sides.map((n) => sideOf(key, n)));
        const fresh = (n: "A" | "B") =>
          decision!.kind === "ACTIVATE" && decision!.sides.includes(n)
            ? again.get(
                sideOf(key, n).shopDomain,
                sideOf(key, n).locationGid,
                sideOf(key, n).itemGid,
              )
            : reads[n];
        reads = { A: fresh("A"), B: fresh("B") };
        decision =
          reads.A && reads.B
            ? seedKey(key, { A: reads.A, B: reads.B }, false)
            : { kind: "WAIT" };
      }
    }
    await commitSeed(workerId, key.id, decision, captured, reads);
  }
  return ids.length;
}

async function commitSeed(
  workerId: string,
  keyId: string,
  decision: ReturnType<typeof seedKey> | null,
  captured: Map<string, bigint>,
  reads: Partial<Record<"A" | "B", StockRead | undefined>>,
) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const key = await lockKey(tx, keyId, workerId, now);
    if (!key || !["SEEDING", "SEED_BLOCKED"].includes(key.state)) return;
    const automation = await tx.pairAutomation.findUnique({
      where: { storePairId: key.storePairId },
    });
    const limits = stockLimits(automation?.limits);
    const release = { leaseOwner: null, leaseUntil: null };
    if (!decision) {
      // A read failed: the store is in backoff; try again when it ends.
      const backoff = await backoffOf(
        tx,
        key.sides.map((s) => s.shopDomain),
        now,
      );
      const until = [...backoff.values()].sort((a, b) => +a - +b)[0];
      await tx.stockKey.update({
        where: { id: key.id },
        data: { wakeAt: until ?? plus(now, 1000), ...release },
      });
      return;
    }
    if (decision.kind === "BLOCKED") {
      await tx.stockKey.update({
        where: { id: key.id },
        data: {
          state: "SEED_BLOCKED",
          wakeAt: plus(now, limits.seedRetryMs),
          ...release,
        },
      });
      await publishWhenDone(tx, key.id, now);
      return;
    }
    if (decision.kind === "WAIT" || decision.kind === "ACTIVATE") {
      await tx.stockKey.update({
        where: { id: key.id },
        data: { wakeAt: plus(now, limits.seedActivateWaitMs), ...release },
      });
      return;
    }
    for (const name of ["A", "B"] as const) {
      const side = sideOf(key, name);
      const read = reads[name];
      await tx.stockKeySide.update({
        where: { id: side.id },
        data: {
          seen: decision.seen[name],
          seenCommitted: decision.committed[name],
          lastRead: read?.kind === "VALUE" ? read.available : null,
          readAt: now,
          readSeq: captured.get(side.id) ?? side.signalSeq,
          status: decision.heldBaseline ? "HELD_BASELINE" : "OK",
          needsAnchor: false,
          ...(decision.signalSide === name
            ? { signalSeq: { increment: 1 }, lastSignal: "VERIFY" }
            : {}),
        },
      });
    }
    await tx.stockKey.update({
      where: { id: key.id },
      data: {
        state: "ACTIVE",
        agreed: decision.agreed,
        oversold: decision.agreed !== null && decision.agreed < 0,
        wakeAt: now,
        ...release,
      },
    });
    await logEvents(tx, key, [
      {
        kind: "SEED",
        side: key.seedSide,
        agreedAfter: decision.agreed,
        note: decision.heldBaseline
          ? `The stores show ${decision.seen.A} and ${decision.seen.B}; a person picks`
          : null,
      },
    ]);
    await markSettled(tx, key.id, now, automation?.targetMode);
  });
}

// ---- Location map changes (4.4) ----

/**
 * Reads, before the transaction, both stores' levels at a newly mapped location for
 * every active variant row of the pair. A failed read leaves those numbers unknown.
 */
export async function readNewLocation(
  workspaceId: string,
  pair: StorePair,
  location: Record<Side, string>,
) {
  const rows = await activeVariantRows(prisma, workspaceId, pair);
  const levels: Record<Side, Map<string, StockRead>> = {
    A: new Map(),
    B: new Map(),
  };
  for (const side of ["A", "B"] as const) {
    const items = rows
      .map((row) => row.sides[side].inventoryGid)
      .filter((item): item is string => !!item);
    if (!items.length) continue;
    try {
      levels[side] = await readStockLevels(
        side === "A" ? pair.sourceShop : pair.targetShop,
        location[side],
        items,
      );
    } catch {
      levels[side] = new Map();
    }
  }
  return levels;
}

async function activeVariantRows(
  db: Tx | typeof prisma,
  workspaceId: string,
  pair: StorePair,
) {
  const shops = [pair.sourceShop, pair.targetShop];
  const rows = await db.variantMapping.findMany({
    where: {
      workspaceId,
      state: "ACTIVE",
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      productMapping: { state: "ACTIVE" },
    },
  });
  return rows
    .filter((row) => row.sourceShopDomain !== row.targetShopDomain)
    .map((row) => ({ row, sides: variantSides(row, pair) }));
}

/**
 * Adding a LocationMapping opens a key for each linked variant pair that both stores
 * track (4.4): where only one store has an active level there, that store is X; where
 * both or neither do, no side wins. Returns how many keys opened.
 */
export async function openLocationKeys(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    locationMappingId: string;
    location: Record<Side, string>;
    levels: Record<Side, Map<string, StockRead>>;
    /** Only these variant rows; all of the pair's when absent. */
    rows?: Awaited<ReturnType<typeof activeVariantRows>>;
  },
  now: Date,
) {
  const rows =
    input.rows ?? (await activeVariantRows(tx, input.workspaceId, input.pair));
  let opened = 0;
  for (const { row, sides } of rows) {
    const items = { A: sides.A.inventoryGid, B: sides.B.inventoryGid };
    if (!items.A || !items.B) continue;
    const reads = {
      A: input.levels.A.get(items.A),
      B: input.levels.B.get(items.B),
    };
    if (reads.A?.kind === "UNTRACKED" || reads.B?.kind === "UNTRACKED")
      continue;
    if (reads.A?.kind === "GONE" || reads.B?.kind === "GONE") continue;
    const live = await tx.stockKey.count({
      where: {
        variantMappingId: row.id,
        locationMappingId: input.locationMappingId,
        state: { not: "RETIRED" },
      },
    });
    if (live) continue;
    const stocked = (side: Side) => reads[side]?.kind === "VALUE";
    const seedSide: Side | null =
      stocked("A") && reads.B?.kind === "NOT_STOCKED"
        ? "A"
        : stocked("B") && reads.A?.kind === "NOT_STOCKED"
          ? "B"
          : null;
    await openSeedingKey(
      tx,
      {
        workspaceId: input.workspaceId,
        storePairId: input.pair.id,
        variantMappingId: row.id,
        locationMappingId: input.locationMappingId,
        seedSide,
        seedKnownOther: null,
        sides: {
          A: {
            shopDomain: input.pair.sourceShop,
            itemGid: items.A,
            locationGid: input.location.A,
          },
          B: {
            shopDomain: input.pair.targetShop,
            itemGid: items.B,
            locationGid: input.location.B,
          },
        },
      },
      now,
    );
    opened++;
  }
  return opened;
}

/** Variant rows per transaction when a new location's keys open. */
const LOCATION_KEY_BATCH = 200;

/**
 * Opens a new location's keys after its mapping row commits, 200 variant rows a short
 * transaction, so a large catalog never holds one transaction open. It stops if the
 * pair is no longer paused or the mapping is gone; a key still missing is opened later
 * as any missing key is (4.4). Returns how many keys opened.
 */
export async function openLocationKeysInBatches(
  input: Omit<Parameters<typeof openLocationKeys>[1], "rows">,
) {
  const rows = await activeVariantRows(prisma, input.workspaceId, input.pair);
  let opened = 0;
  for (let at = 0; at < rows.length; at += LOCATION_KEY_BATCH) {
    const batch = rows.slice(at, at + LOCATION_KEY_BATCH);
    const count = await prisma.$transaction(
      async (tx) => {
        const automation = await tx.pairAutomation.findUnique({
          where: { storePairId: input.pair.id },
          select: { status: true },
        });
        if (automation && !["PAUSED", "OFF"].includes(automation.status))
          return null;
        const mapping = await tx.locationMapping.count({
          where: { id: input.locationMappingId },
        });
        if (!mapping) return null;
        return openLocationKeys(
          tx,
          { ...input, rows: batch },
          await databaseNow(tx),
        );
      },
      { timeout: 15_000 },
    );
    if (count === null) break;
    opened += count;
  }
  return opened;
}

// ---- Sweeps (4.6) ----

const ROLLING_MS = 60_000,
  CHANGED_MS = 5 * 60_000,
  CHANGED_LOOKBACK_MS = 10 * 60_000,
  NIGHTLY_MS = 24 * 3_600_000,
  CHANGED_PAGES = 20;

type SweepState = {
  rolling?: Partial<Record<Side, string>>;
  changed?: Partial<Record<Side, string>>;
  nightly?: string;
};
const due = (last: string | undefined, every: number, now: Date) =>
  !last || now.getTime() - new Date(last).getTime() >= every;

/** Signals each side whose live read differs from what the ledger last accounted. */
async function compareAndSignal(sides: StockKeySide[], source: "SWEEP") {
  if (!sides.length) return 0;
  const reads = await readGroups(
    sides.map((side) => ({
      shop: side.shopDomain,
      locationGid: side.locationGid,
      itemGid: side.itemGid,
    })),
  );
  const changed: string[] = [];
  const swept: string[] = [];
  for (const side of sides) {
    const read = reads.get(side.shopDomain, side.locationGid, side.itemGid);
    if (!read) continue;
    swept.push(side.id);
    if (side.openOpId || isHeldOrBlocked(side.status)) continue;
    const differs =
      read.kind === "VALUE"
        ? side.status !== "OK" || read.available !== side.seen
        : read.kind !== side.status;
    if (differs || sabotaged("SWEEP_SIGNALS_ALL")) changed.push(side.id);
  }
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    if (swept.length)
      await tx.stockKeySide.updateMany({
        where: { id: { in: swept } },
        data: { sweptAt: now },
      });
    return signalSides(tx, changed, source, now);
  });
}

async function rollingSweep(context: PairContext, side: Side) {
  const n = await prisma.stockKey.count({
    where: { storePairId: context.pair.id, state: "ACTIVE" },
  });
  if (!n) return 0;
  const sides = await prisma.stockKeySide.findMany({
    where: {
      side,
      retiredAt: null,
      stockKey: { storePairId: context.pair.id, state: "ACTIVE" },
    },
    orderBy: [{ sweptAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    take: Math.ceil(n / 30),
  });
  return compareAndSignal(sides, "SWEEP");
}

async function changedSweep(
  context: PairContext,
  side: Side,
  last: string | undefined,
  now: Date,
) {
  const shop = side === "A" ? context.pair.sourceShop : context.pair.targetShop;
  const since = new Date(
    (last ? new Date(last).getTime() : now.getTime()) - CHANGED_LOOKBACK_MS,
  );
  const products: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < CHANGED_PAGES; page++) {
    const data: {
      products: {
        nodes: { id: string }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await shopifyRequest(
      shop,
      CHANGED_PRODUCTS_QUERY,
      { after, query: `updated_at:>'${since.toISOString()}'` },
      { lane: "stock" },
    );
    products.push(...data.products.nodes.map((node) => node.id));
    if (!data.products.pageInfo.hasNextPage) break;
    after = data.products.pageInfo.endCursor;
  }
  if (!products.length) return 0;
  const shops = [context.pair.sourceShop, context.pair.targetShop];
  const links = await prisma.productMapping.findMany({
    where: {
      workspaceId: context.automation.workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      OR: [
        { sourceShopDomain: shop, sourceProductGid: { in: products } },
        { targetShopDomain: shop, targetProductGid: { in: products } },
      ],
    },
    select: { id: true },
  });
  if (!links.length) return 0;
  const variants = await prisma.variantMapping.findMany({
    where: {
      productMappingId: { in: links.map((l) => l.id) },
      state: "ACTIVE",
    },
  });
  const items = variants
    .map((row) => variantSides(row, context.pair)[side].inventoryGid)
    .filter((item): item is string => !!item);
  if (!items.length) return 0;
  const sides = await prisma.stockKeySide.findMany({
    where: {
      shopDomain: shop,
      itemGid: { in: items },
      retiredAt: null,
      stockKey: { storePairId: context.pair.id, state: "ACTIVE" },
    },
  });
  return compareAndSignal(sides, "SWEEP");
}

/**
 * Nightly integrity (4.6), which never fixes anything: a key whose record does not
 * add up, or that nothing moves, is held LEDGER_INCONSISTENT for a person.
 */
export async function checkIntegrity(storePairId: string) {
  const now = await databaseNow();
  const contexts = await pairContexts(prisma, [storePairId]);
  const context = contexts.get(storePairId);
  if (!context) return [];
  const switches = writeGates();
  const keys = await prisma.stockKey.findMany({
    where: { storePairId, state: "ACTIVE", agreed: { not: null } },
    include: { sides: true },
  });
  if (!keys.length) return [];
  const ids = keys.map((k) => k.id);
  const sums: {
    stockKeyId: string;
    agreedAfter: number | null;
    deltas: number;
  }[] = [];
  const openOld: { stockKeyId: string; shopDomain: string }[] = [];
  // 1,000 keys a statement, well under PostgreSQL's bind limit.
  for (let at = 0; at < ids.length; at += ID_CHUNK) {
    const chunk = ids.slice(at, at + ID_CHUNK);
    sums.push(
      ...(await prisma.$queryRaw<
        { stockKeyId: string; agreedAfter: number | null; deltas: number }[]
      >`
    WITH last AS (
      SELECT DISTINCT ON (e."stockKeyId") e."stockKeyId", e."agreedAfter", e.at, e.id
      FROM "StockEvent" e
      WHERE e."stockKeyId" IN (${Prisma.join(chunk)})
        AND e.kind IN ('CHECKPOINT','SEED','MANUAL','REBASELINE','BOTH_INVALID')
      ORDER BY e."stockKeyId", e.at DESC, e.id DESC
    )
    SELECT l."stockKeyId", l."agreedAfter", COALESCE(SUM(o.delta), 0)::int AS deltas
    FROM last l LEFT JOIN "StockEvent" o ON o."stockKeyId" = l."stockKeyId"
      AND o.kind IN ('OBSERVED_ORDER','OBSERVED_EDIT')
      AND (o.at, o.id) > (l.at, l.id)
    GROUP BY l."stockKeyId", l."agreedAfter"`),
    );
    openOld.push(
      ...(await prisma.stockOp.findMany({
        where: {
          stockKeyId: { in: chunk },
          status: "SENT",
          firstSentAt: { lt: plus(now, -context.limits.keyWindowMs) },
        },
        select: { stockKeyId: true, shopDomain: true },
      })),
    );
  }
  const sumOf = new Map(sums.map((row) => [row.stockKeyId, row]));
  // A store whose last call failed is out: its old write waits for it (4.7, 40 h row).
  const out = new Set(
    (
      await prisma.shopStockHealth.findMany({
        where: {
          shopDomain: {
            in: [context.pair.sourceShop, context.pair.targetShop],
          },
          OR: [{ state: { not: "OK" } }, { nextTryAt: { gt: now } }],
        },
        select: { shopDomain: true },
      })
    ).map((row) => row.shopDomain),
  );
  // More due keys than one claim takes is a backlog, as after Resume or Sync now.
  const backlog =
    keys.filter(
      (k) =>
        k.wakeAt && k.wakeAt <= now && (!k.leaseUntil || k.leaseUntil < now),
    ).length > STOCK_CLAIM_BATCH;
  const gatesOpen = switches.SYNC && switches.INVENTORY;
  const mismatched: { keyId: string; reason: string }[] = [];
  for (const key of keys) {
    const sum = sumOf.get(key.id);
    if (
      sum &&
      sum.agreedAfter !== null &&
      sum.agreedAfter + sum.deltas !== key.agreed
    ) {
      mismatched.push({ keyId: key.id, reason: "SUM" });
      continue;
    }
    if (
      gatesOpen &&
      openOld.some((op) => op.stockKeyId === key.id && !out.has(op.shopDomain))
    ) {
      mismatched.push({ keyId: key.id, reason: "OPEN_PAST_WINDOW" });
      continue;
    }
    const mode = modeOf(context, key, switches, now);
    const clean = key.sides.every(
      (s) =>
        s.status === "OK" &&
        !isDirty(s) &&
        !s.needRead &&
        !s.needsAnchor &&
        !s.openOpId,
    );
    const target = targetOf(key.agreed, context.automation.targetMode);
    if (
      clean &&
      mode.writing &&
      !key.wakeAt &&
      !key.rebaselineFrom &&
      key.sides.some((s) => s.seen !== target)
    ) {
      mismatched.push({ keyId: key.id, reason: "UNSETTLED" });
      continue;
    }
    if (
      !backlog &&
      mode.claim &&
      key.wakeAt &&
      now.getTime() - key.wakeAt.getTime() > 10 * 60_000 &&
      (!key.leaseUntil || key.leaseUntil < now)
    )
      mismatched.push({ keyId: key.id, reason: "UNCLAIMED" });
  }
  for (const { keyId, reason } of mismatched)
    await prisma.$transaction(async (tx) => {
      const at = await databaseNow(tx);
      const key = await lockKey(tx, keyId, null, at);
      if (!key) return;
      for (const side of key.sides)
        if (!isHeldOrBlocked(side.status))
          await tx.stockKeySide.update({
            where: { id: side.id },
            data: { status: "LEDGER_INCONSISTENT" },
          });
      await logEvents(tx, key, [
        { kind: "HELD", agreedAfter: key.agreed, note: `Integrity: ${reason}` },
      ]);
    });
  return mismatched;
}

async function sweepPass(scope: LaneScope) {
  const now = await databaseNow();
  const switches = writeGates();
  const automations = await prisma.pairAutomation.findMany({
    where: {
      status: { in: ["OBSERVING", "ON", "PAUSED"] },
      stockStop: null,
      needsRebaseline: false,
      ...(scope.workspaceIds
        ? { workspaceId: { in: scope.workspaceIds } }
        : {}),
    },
  });
  if (!automations.length) return;
  const contexts = await pairContexts(
    prisma,
    automations.map((a) => a.storePairId),
  );
  for (const automation of automations) {
    const context = contexts.get(automation.storePairId);
    if (!context || context.pair.status !== "VERIFIED") continue;
    if (!modeOf(context, { manualUntil: null }, switches, now).claim) continue;
    if (sabotaged("NO_SWEEP")) continue;
    const state = (automation.sweepState ?? {}) as SweepState;
    const next: SweepState = {
      rolling: { ...state.rolling },
      changed: { ...state.changed },
      nightly: state.nightly,
    };
    const backoff = await backoffOf(
      prisma,
      [context.pair.sourceShop, context.pair.targetShop],
      now,
    );
    for (const side of ["A", "B"] as const) {
      const shop =
        side === "A" ? context.pair.sourceShop : context.pair.targetShop;
      if (backoff.has(shop) || budgetBelowHalf(shop)) continue;
      try {
        if (due(state.rolling?.[side], ROLLING_MS, now)) {
          await rollingSweep(context, side);
          next.rolling![side] = now.toISOString();
        }
        if (due(state.changed?.[side], CHANGED_MS, now)) {
          await changedSweep(context, side, state.changed?.[side], now);
          next.changed![side] = now.toISOString();
        }
      } catch (error) {
        await shopFailed(shop, {
          auth: error instanceof SyncError && error.code === "AUTH_FAILURE",
        });
      }
    }
    if (due(state.nightly, NIGHTLY_MS, now)) {
      // A failed check waits for the next night, and its time is saved, so it is not
      // run again on every loop.
      if (state.nightly)
        await checkIntegrity(automation.storePairId).catch((error) =>
          logger.error(
            {
              storePairId: automation.storePairId,
              code: "STOCK_INTEGRITY_FAILED",
              message:
                error instanceof Error ? error.message.slice(0, 300) : "",
            },
            "Nightly stock integrity check failed; it runs again tomorrow",
          ),
        );
      next.nightly = now.toISOString();
    }
    if (
      JSON.stringify(next) !==
      JSON.stringify({
        rolling: { ...state.rolling },
        changed: { ...state.changed },
        nightly: state.nightly,
      })
    )
      // Only the stock lane's keys: the product sweeps keep theirs under `products`.
      await prisma.$executeRaw`UPDATE "PairAutomation"
        SET "sweepState" = COALESCE("sweepState", '{}'::jsonb) || ${JSON.stringify(next)}::jsonb
        WHERE id = ${automation.id}`;
  }
}

// ---- Sync now's window (section 9) ----

/**
 * The pair's manual window closes once no stock side is dirty, none has a write due or
 * an op open, no job carrying trigger owner is pending, and the product half has nothing
 * left (productManualWork); or at the cap, which then says how many wait.
 */
export async function closeManualWindows(scope: LaneScope = {}) {
  const now = await databaseNow();
  const open = await prisma.pairAutomation.findMany({
    where: {
      manualUntil: { not: null },
      ...(scope.workspaceIds
        ? { workspaceId: { in: scope.workspaceIds } }
        : {}),
    },
  });
  for (const automation of open) {
    const manual = (automation.lastManual ?? {}) as Record<string, unknown>;
    if (manual.closedAt || typeof manual.startedAt !== "string") continue;
    const started = new Date(manual.startedAt);
    const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS waiting FROM "StockKeySide" s JOIN "StockKey" k ON k.id = s."stockKeyId"
      WHERE k."storePairId" = ${automation.storePairId} AND k.state <> 'RETIRED' AND s."retiredAt" IS NULL
        AND (s."signalSeq" > s."readSeq" OR s."openOpId" IS NOT NULL OR (
          k.state = 'ACTIVE' AND s.status = 'OK' AND NOT s."needsAnchor"
          AND s.seen IS DISTINCT FROM (CASE WHEN ${automation.targetMode} = 'CLAMP' THEN GREATEST(0, k.agreed) ELSE k.agreed END)))`;
    const ownerJobs = await prisma.syncJob.count({
      where: {
        workspaceId: automation.workspaceId,
        status: { in: ["PENDING", "RETRY", "RUNNING"] },
        payload: { path: ["trigger"], equals: "owner" },
        // The product half counts its own jobs, with the dirty rows not yet scheduled.
        operation: { notIn: ["PRODUCT_PASS", "CATALOG_SWEEP"] },
      },
    });
    // Imported here: the product services load the job engine, which loads this module.
    const { productManualWork } = await import("./product-actions.server");
    const pair = await prisma.storePair.findUnique({
      where: { id: automation.storePairId },
    });
    const products = pair
      ? await productManualWork(prisma, {
          workspaceId: automation.workspaceId,
          pair,
          since: started,
        })
      : { waiting: 0, changed: 0, failed: 0 };
    const waiting = (row?.waiting ?? 0) + ownerJobs + products.waiting;
    const capped = automation.manualUntil! <= now;
    if (waiting && !capped) continue;
    const [stockChanged, stockFailed] = await Promise.all([
      prisma.stockOp.count({
        where: {
          workspaceId: automation.workspaceId,
          origin: "OWNER",
          status: { in: ["APPLIED", "ASSUMED_APPLIED"] },
          firstSentAt: { gte: started },
        },
      }),
      prisma.stockOp.count({
        where: {
          workspaceId: automation.workspaceId,
          origin: "OWNER",
          status: { in: ["FAILED", "REFUSED"] },
          firstSentAt: { gte: started },
        },
      }),
    ]);
    const changed = stockChanged + products.changed,
      failed = stockFailed + products.failed;
    await prisma.pairAutomation.updateMany({
      where: { id: automation.id, manualUntil: automation.manualUntil },
      data: {
        manualUntil: capped ? automation.manualUntil : now,
        lastManual: {
          ...manual,
          finishedAt: waiting ? null : now.toISOString(),
          changed,
          failed,
          waiting,
          closedAt: now.toISOString(),
        } as Prisma.InputJsonValue,
      },
    });
  }
}

/**
 * One step of the worker's intake and stock loop, which runs beside the job loop so a
 * long import cannot delay a sale's signal: the heartbeat, one intake batch, the
 * seeds, one claim of keys, the sweeps that are due, and Sync now's window. The loop
 * sleeps at most 1 s, and not at all while intake or a claim has more waiting.
 */
export async function runStockOnce(workerId: string, scope: LaneScope = {}) {
  currentWorker = workerId;
  await recordHeartbeat(workerId);
  const intake = await runIntakeOnce();
  let seeded = 0,
    worked = 0;
  try {
    seeded = await seedPass(workerId, scope);
    worked = await stockPass(workerId, scope);
    await sweepPass(scope);
    await closeManualWindows(scope);
  } catch (error) {
    if (stockTestHooks.crash || process.env.NODE_ENV === "test") throw error;
    logger.error(
      {
        workerId,
        code: "STOCK_PASS_FAILED",
        message: error instanceof Error ? error.message.slice(0, 300) : "",
      },
      "Stock lane pass failed; leases expire and the keys are claimed again",
    );
  }
  const busy =
    intake.more || seeded >= STOCK_CLAIM_BATCH || worked >= STOCK_CLAIM_BATCH;
  return { intake, seeded, worked, sleepMs: busy ? 0 : 1000 };
}
