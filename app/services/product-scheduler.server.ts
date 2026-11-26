import { createHash } from "node:crypto";
import {
  Prisma,
  type PairAutomation,
  type StorePair,
  type SyncJob,
} from "@prisma/client";
import prisma from "../db.server";
import { wipedStore } from "../domain/guard-limits";
import { jobKeys, type JobTrigger, LANES } from "../domain/job-operations";
import {
  CHANGED_PRODUCTS_QUERY,
  PRODUCT_SWEEP_PAGE_QUERY,
} from "../domain/product-operations";
import { jobMode } from "../domain/run-mode";
import { productSides, shopOfSide, type Side } from "../domain/sides";
import { SyncError } from "../domain/sync";
import { writeGates } from "../domain/write-gates";
import { databaseNow } from "./database-clock.server";
import { rearmDeletes } from "./delete-flow.server";
import { finishRuns, rearmCopies } from "./first-copy.server";
import { rearmMediaFollowups } from "./image-pass.server";
import { markDirty } from "./intake.server";
import "./new-product.server";
import { activeLinks, holdSide } from "./product-guard.server";
import "./product-pass.server";
import { ShopMismatch } from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import { signalPairSides } from "./stock-lane.server";
import { STOPPED, jobHandlers, queueJob } from "./sync-engine.server";

type Tx = Prisma.TransactionClient;
const SIDES = ["A", "B"] as const;
const MINUTE = 60_000;

/**
 * The scheduler (WPAS-v2 section 6) and the product sweeps (5.6). Due dirty rows become
 * one PRODUCT_PASS per link, keyed by the link and its rows' versions, or a NEW_PRODUCT
 * for a GID that no link holds; a job is created only when a row's version is above its
 * queuedVersion. While a first copy is RUNNING, an unlinked origin product in the run's
 * snapshot waits for the feed instead (5.3), whether a delivery or a sweep marked it.
 * Nothing is scheduled for a pair outside run mode, so its dirty rows wait (section 9).
 */

/** The changed sweep runs every 15 minutes per store, the full sweep hourly. */
export const CHANGED_SWEEP_MS = 15 * MINUTE;
export const FULL_SWEEP_MS = 60 * MINUTE;
/** The changed sweep looks back to its last run minus this, so nothing falls between. */
export const CHANGED_OVERLAP_MS = 10 * MINUTE;
/** Dead-lettered work keeps its dirty row and retries after 15 minutes (section 6). */
export const DEAD_LETTER_RETRY_MS = 15 * MINUTE;
/** Recovery's window (4.6), which a worker gap and Resume open. */
const RECOVERY_WINDOW_MS = 10 * MINUTE;
/** A RUNNING first copy keeps the pair's window open for at most 6 hours after its feed. */
const FIRST_COPY_WINDOW_MS = 6 * 60 * MINUTE;

type ProductSweepState = {
  changedQueuedAt?: string;
  changedSince?: string;
  fullQueuedAt?: string;
  fullAt?: string;
};
function productSweepState(
  automation: Pick<PairAutomation, "sweepState">,
): Partial<Record<Side, ProductSweepState>> {
  const state = automation.sweepState;
  if (!state || typeof state !== "object" || Array.isArray(state)) return {};
  const products = (state as Record<string, unknown>).products;
  return products && typeof products === "object" && !Array.isArray(products)
    ? (products as Partial<Record<Side, ProductSweepState>>)
    : {};
}
/** Writes this side's product sweep state, leaving every other key of sweepState alone. */
async function saveSweepState(
  db: Tx | typeof prisma,
  automationId: string,
  side: Side,
  patch: ProductSweepState,
) {
  await db.$executeRaw`UPDATE "PairAutomation" SET "sweepState" = jsonb_set(
      jsonb_set(COALESCE("sweepState", '{}'::jsonb), '{products}',
        COALESCE("sweepState"->'products', '{}'::jsonb), true),
      ARRAY['products', ${side}],
      COALESCE("sweepState"->'products'->${side}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
      true)
    WHERE id = ${automationId}`;
}

/**
 * The trigger the scheduler gives the work it queues: owner while a pair window covers
 * it (Sync now's manualUntil, or a RUNNING first copy on an ON pair), so that work runs
 * with AUTOMATIC off; automatic otherwise (section 6).
 */
export async function pairTrigger(
  automation: PairAutomation,
  now: Date,
  db: Tx | typeof prisma = prisma,
): Promise<JobTrigger> {
  if (automation.manualUntil && automation.manualUntil > now) {
    const manual = automation.lastManual as { startedAt?: string } | null;
    const at = manual?.startedAt ? new Date(manual.startedAt) : now;
    return { trigger: "owner", ownerAt: Number.isNaN(at.getTime()) ? now : at };
  }
  if (automation.status === "ON") {
    const runs = await db.firstCopyRun.findMany({
      where: { workspaceId: automation.workspaceId, status: "RUNNING" },
      orderBy: { startedAt: "asc" },
    });
    const open = runs.find((run) => {
      const counts = run.counts as { feedDoneAt?: string } | null;
      const done = counts?.feedDoneAt ? Date.parse(counts.feedDoneAt) : NaN;
      return Number.isNaN(done) || done + FIRST_COPY_WINDOW_MS > now.getTime();
    });
    if (open) return { trigger: "owner", ownerAt: open.startedAt };
  }
  return { trigger: "automatic" };
}
export const triggerPayload = (trigger: JobTrigger): Prisma.InputJsonObject =>
  trigger.trigger === "owner"
    ? {
        trigger: "owner",
        ownerAt: (trigger.ownerAt ?? new Date()).toISOString(),
      }
    : {};

/** One pass per link per state of its dirty rows; the row ids make a recreated row a new key. */
function passKey(linkId: string, rows: { id: string; version: bigint }[]) {
  const sum = rows.reduce((total, row) => total + row.version, 0n);
  const ids = createHash("sha256")
    .update(rows.map((row) => row.id).sort().join(","))
    .digest("hex")
    .slice(0, 12);
  return `${jobKeys.pass(linkId, sum)}:${ids}`;
}

async function schedulePasses(
  automation: PairAutomation,
  pair: StorePair,
  trigger: JobTrigger,
  now: Date,
  limit: number,
) {
  return prisma.$transaction(async (tx) => {
    const due = await tx.$queryRaw<{ id: string; productMappingId: string }[]>`
      SELECT d.id, d."productMappingId" FROM "DirtyResource" d
      JOIN "ProductMapping" m ON m.id = d."productMappingId"
      WHERE d."workspaceId" = ${automation.workspaceId} AND d.kind = 'PRODUCT'
        AND d."shopDomain" IN (${pair.sourceShop}, ${pair.targetShop})
        AND d."nextRunAt" <= ${now}::timestamp AND d.version > d."queuedVersion"
        AND m.state = 'ACTIVE' AND m."workspaceId" = ${automation.workspaceId}
        AND EXISTS (SELECT 1 FROM "LinkSide" s WHERE s."productMappingId" = m.id)
      ORDER BY d."nextRunAt", d.id
      LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED`;
    const links = [...new Set(due.map((row) => row.productMappingId))];
    for (const linkId of links) {
      const rows = await tx.dirtyResource.findMany({
        where: { productMappingId: linkId, kind: "PRODUCT" },
        select: { id: true, version: true },
      });
      await queueJob(tx, {
        idempotencyKey: passKey(linkId, rows),
        workspaceId: automation.workspaceId,
        operation: "PRODUCT_PASS",
        sourceShop: pair.sourceShop,
        targetShop: pair.targetShop,
        lane: LANES.LIVE,
        linkId,
        payload: triggerPayload(trigger),
        availableAt: now,
      });
      // Only the rows it queued: the other store's row may still be settling.
      const queued = due
        .filter((row) => row.productMappingId === linkId)
        .map((row) => row.id);
      await tx.$executeRaw`UPDATE "DirtyResource" SET "queuedVersion" = version
        WHERE id IN (${Prisma.join(queued)})`;
    }
    return links.length;
  });
}

/**
 * NEW_PRODUCT (5.3) for each due dirty row whose GID no link holds, keyed by the shop,
 * the GID and the row's version. An origin product in a RUNNING first copy's snapshot
 * waits for the feed, which links it, so none counts under the new-product guard.
 */
async function scheduleNewProducts(
  automation: PairAutomation,
  pair: StorePair,
  trigger: JobTrigger,
  now: Date,
  limit: number,
) {
  return prisma.$transaction(async (tx) => {
    const running = await tx.firstCopyRun.findFirst({
      where: { workspaceId: automation.workspaceId, status: "RUNNING" },
      orderBy: { startedAt: "asc" },
    });
    const waiting = running?.originShop ?? "";
    const due = await tx.$queryRaw<
      { id: string; shopDomain: string; gid: string; version: bigint }[]
    >`
      SELECT d.id, d."shopDomain", d.gid, d.version FROM "DirtyResource" d
      WHERE d."workspaceId" = ${automation.workspaceId} AND d.kind = 'PRODUCT'
        AND d."shopDomain" IN (${pair.sourceShop}, ${pair.targetShop})
        AND d."nextRunAt" <= ${now}::timestamp AND d.version > d."queuedVersion"
        AND d."productMappingId" IS NULL
        AND NOT (d."shopDomain" = ${waiting} AND EXISTS (
          SELECT 1 FROM "ProductSnapshot" s
          WHERE s."shopDomain" = d."shopDomain" AND s."productGid" = d.gid))
      ORDER BY d."nextRunAt", d.id
      LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED`;
    for (const row of due) {
      await queueJob(tx, {
        idempotencyKey: jobKeys.newProduct(row.shopDomain, row.gid, row.version),
        workspaceId: automation.workspaceId,
        operation: "NEW_PRODUCT",
        sourceShop: pair.sourceShop,
        targetShop: pair.targetShop,
        lane: LANES.LIVE,
        payload: {
          ...triggerPayload(trigger),
          shop: row.shopDomain,
          gid: row.gid,
          version: Number(row.version),
        },
        availableAt: now,
      });
      await tx.$executeRaw`UPDATE "DirtyResource" SET "queuedVersion" = version WHERE id = ${row.id}`;
    }
    return due.length;
  });
}

/**
 * Re-arm for unlinked rows (section 6): a row whose NEW_PRODUCT was cancelled, or dead-
 * lettered over 15 minutes ago, or is gone, has its queuedVersion reset. One that ended
 * held, by the guard or a row, keeps waiting for the owner's choice or a new delivery.
 */
export async function rearmNewProductRows(now: Date) {
  const before = new Date(now.getTime() - DEAD_LETTER_RETRY_MS);
  return prisma.$executeRaw`
    UPDATE "DirtyResource" d SET "queuedVersion" = d."processedVersion"
    FROM (
      SELECT d2.id FROM "DirtyResource" d2
      LEFT JOIN "SyncJob" j ON j."idempotencyKey" =
        'new:' || d2."shopDomain" || ':' || d2.gid || ':' || d2."queuedVersion"::text
      WHERE d2.kind = 'PRODUCT' AND d2."productMappingId" IS NULL
        AND d2."queuedVersion" > d2."processedVersion"
        AND (j.id IS NULL OR j.status = 'CANCELLED'
          OR (j.status = 'DEAD_LETTER'
            AND COALESCE(j."completedAt", j."updatedAt") < ${before}::timestamp))
      LIMIT 500
    ) due
    WHERE d.id = due.id`;
}

/** Whether a sweep of this mode and side is already queued or running. */
async function sweepLive(
  tx: Tx,
  workspaceId: string,
  side: Side,
  mode: "changed" | "full",
) {
  return (
    (await tx.syncJob.count({
      where: {
        workspaceId,
        operation: "CATALOG_SWEEP",
        status: { in: ["PENDING", "RETRY", "RUNNING"] },
        AND: [
          { payload: { path: ["side"], equals: side } },
          { payload: { path: ["mode"], equals: mode } },
        ],
      },
    })) > 0
  );
}

/** Queues a sweep of one store, under a key of its own. */
async function queueSweep(
  tx: Tx,
  input: {
    automation: PairAutomation;
    pair: StorePair;
    side: Side;
    mode: "changed" | "full";
    trigger: JobTrigger;
    reason: string;
  },
  now: Date,
) {
  const { automation, pair, side, mode } = input;
  return queueJob(tx, {
    idempotencyKey: `sweep:${mode}:${pair.id}:${side}:${input.reason}:${now.getTime()}`,
    workspaceId: automation.workspaceId,
    operation: "CATALOG_SWEEP",
    sourceShop: shopOfSide(pair, side),
    targetShop: shopOfSide(pair, side),
    lane: LANES.SWEEP,
    payload: { ...triggerPayload(input.trigger), mode, side },
    availableAt: now,
  });
}

/**
 * The full sweep of both stores, as resume, recovery after an outage and Sync now ask
 * for (5.6). A sweep already queued for a store is left to run.
 */
export async function queueFullSweeps(
  tx: Tx,
  input: {
    automation: PairAutomation;
    pair: StorePair;
    trigger: JobTrigger;
    reason: string;
  },
  now: Date,
) {
  const jobs: SyncJob[] = [];
  for (const side of SIDES) {
    if (
      input.trigger.trigger !== "owner" &&
      (await sweepLive(tx, input.automation.workspaceId, side, "full"))
    )
      continue;
    jobs.push(await queueSweep(tx, { ...input, side, mode: "full" }, now));
    await saveSweepState(tx, input.automation.id, side, {
      fullQueuedAt: now.toISOString(),
    });
  }
  return jobs;
}

async function scheduleSweeps(
  automation: PairAutomation,
  pair: StorePair,
  trigger: JobTrigger,
  now: Date,
) {
  const state = productSweepState(automation);
  let queued = 0;
  await prisma.$transaction(async (tx) => {
    for (const side of SIDES) {
      const own = state[side] ?? {};
      // Recovery after an outage, or a Resume, opens a 10-minute window (4.6): the
      // full sweep runs once inside it, whatever its hourly cadence says.
      const recovering =
        !!automation.recoveryUntil &&
        automation.recoveryUntil > now &&
        (!own.fullQueuedAt ||
          Date.parse(own.fullQueuedAt) <
            automation.recoveryUntil.getTime() - RECOVERY_WINDOW_MS);
      const due = (at: string | undefined, every: number) =>
        !at || now.getTime() - Date.parse(at) >= every;
      for (const [mode, at, every] of [
        ["changed", own.changedQueuedAt, CHANGED_SWEEP_MS],
        ["full", own.fullQueuedAt, FULL_SWEEP_MS],
      ] as const) {
        if (!due(at, every) && !(mode === "full" && recovering)) continue;
        if (await sweepLive(tx, automation.workspaceId, side, mode)) continue;
        await queueSweep(
          tx,
          { automation, pair, side, mode, trigger, reason: "cadence" },
          now,
        );
        await saveSweepState(
          tx,
          automation.id,
          side,
          mode === "changed"
            ? { changedQueuedAt: now.toISOString() }
            : { fullQueuedAt: now.toISOString() },
        );
        queued++;
      }
    }
  });
  return queued;
}

let lastRearm = 0;
/**
 * Re-arm from state (section 6): a dirty row whose queued pass is gone, cancelled, or
 * dead-lettered over 15 minutes ago gets its queuedVersion reset, so it is scheduled
 * again. A pass that ended leaving its rows unprocessed because a kind is held keeps
 * them waiting for the owner's choice.
 */
export async function rearmDirtyRows(now: Date) {
  const before = new Date(now.getTime() - DEAD_LETTER_RETRY_MS);
  return prisma.$executeRaw`
    UPDATE "DirtyResource" d SET "queuedVersion" = d."processedVersion"
    FROM (
      SELECT d2.id FROM "DirtyResource" d2
      LEFT JOIN LATERAL (
        SELECT j.status, j."completedAt", j."updatedAt" FROM "SyncJob" j
        WHERE j."linkId" = d2."productMappingId" AND j.operation = 'PRODUCT_PASS'
        ORDER BY j."createdAt" DESC LIMIT 1
      ) last ON true
      WHERE d2.kind = 'PRODUCT' AND d2."productMappingId" IS NOT NULL
        AND d2."queuedVersion" > d2."processedVersion"
        AND NOT EXISTS (SELECT 1 FROM "SyncJob" r WHERE r."linkId" = d2."productMappingId"
          AND r.operation = 'PRODUCT_PASS' AND r.status IN ('PENDING','RETRY','RUNNING'))
        AND (last.status IS NULL OR last.status = 'CANCELLED'
          OR (last.status = 'DEAD_LETTER'
            AND COALESCE(last."completedAt", last."updatedAt") < ${before}::timestamp))
      LIMIT 500
    ) due
    WHERE d.id = due.id`;
}

/**
 * One step of the scheduler, run by the worker's intake and stock loop: passes for due
 * dirty rows, sweeps on their cadence, and once a minute the re-arm.
 */
export async function runProductSchedulerOnce(limit = 500) {
  const switches = writeGates();
  const now = await databaseNow();
  const automations = await prisma.pairAutomation.findMany({
    where: { status: { not: "OFF" } },
  });
  let passes = 0,
    sweeps = 0,
    newProducts = 0;
  for (const automation of automations) {
    const pair = await prisma.storePair.findFirst({
      where: {
        id: automation.storePairId,
        workspaceId: automation.workspaceId,
        status: "VERIFIED",
      },
    });
    if (!pair) continue;
    const trigger = await pairTrigger(automation, now);
    if (jobMode(automation, switches, { trigger, writes: true }).claim) {
      passes += await schedulePasses(automation, pair, trigger, now, limit);
      newProducts += await scheduleNewProducts(
        automation,
        pair,
        trigger,
        now,
        limit,
      );
    }
    if (jobMode(automation, switches, { trigger, writes: false }).claim)
      sweeps += await scheduleSweeps(automation, pair, trigger, now);
  }
  // A first copy that ended: an immediate full sweep and a signal on every key (5.2 step 8).
  for (const { run } of await finishRuns(now)) {
    const pair = await prisma.storePair.findFirst({
      where: {
        workspaceId: run.workspaceId,
        status: "VERIFIED",
        OR: [
          { sourceShop: run.originShop, targetShop: run.targetShop },
          { sourceShop: run.targetShop, targetShop: run.originShop },
        ],
      },
    });
    const automation = pair
      ? await prisma.pairAutomation.findUnique({
          where: { storePairId: pair.id },
        })
      : null;
    if (!pair || !automation) continue;
    await prisma.$transaction((tx) =>
      queueFullSweeps(
        tx,
        {
          automation,
          pair,
          trigger: { trigger: "owner", ownerAt: run.startedAt },
          reason: `copy-end-${run.id}`,
        },
        now,
      ),
    );
    await signalPairSides(automation, "OWNER");
  }
  let rearmed = 0;
  if (Date.now() - lastRearm >= MINUTE) {
    lastRearm = Date.now();
    rearmed = await rearmDirtyRows(now);
    rearmed += await rearmNewProductRows(now);
    rearmed += await rearmCopies(now);
    // Package 7: waiting and deleting links whose delete job is gone get it back.
    rearmed += await rearmDeletes(now);
    // Package 6: an image in ADDING with no live MEDIA_FOLLOWUP gets one.
    rearmed += await rearmMediaFollowups(now);
  }
  return { passes, sweeps, newProducts, rearmed };
}

/** Test hook: the next scheduler step re-arms at once. */
export function rearmNow() {
  lastRearm = 0;
}

type SweepPayload = { mode: "changed" | "full"; side: Side };
function sweepPayloadOf(job: SyncJob): SweepPayload | null {
  const raw = job.payload as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  const mode = raw.mode,
    side = raw.side;
  if ((mode !== "changed" && mode !== "full") || (side !== "A" && side !== "B"))
    return null;
  return { mode, side };
}

/** The pair's links on one side, each by the GID it holds there (retired GIDs included). */
async function linksOnSide(
  workspaceId: string,
  pair: StorePair,
  side: Side,
) {
  const shops = [pair.sourceShop, pair.targetShop];
  const links = await prisma.productMapping.findMany({
    where: {
      workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
    },
    include: { linkSides: { where: { side } } },
  });
  const byGid = new Map<
    string,
    { id: string; state: string; lastRead: Date | null; linked: boolean }
  >();
  for (const link of links) {
    const gid = productSides(link, pair)[side].productGid;
    const entry = {
      id: link.id,
      state: link.state,
      lastRead: link.linkSides[0]?.lastReadUpdatedAt ?? null,
      linked: link.linkSides.length > 0,
    };
    if (gid) byGid.set(gid, entry);
    const retired = Array.isArray(link.retiredGids) ? link.retiredGids : [];
    for (const old of retired)
      if (typeof old === "string" && !byGid.has(old))
        byGid.set(old, { ...entry, state: "RETIRED_GID" });
  }
  return byGid;
}

const changedSince = (lastRead: Date | null, updatedAt: string) =>
  !lastRead || lastRead.getTime() !== Date.parse(updatedAt);

/**
 * CATALOG_SWEEP (5.6), lane 1. The changed sweep marks a linked product dirty when its
 * updatedAt differs from the side's lastReadUpdatedAt. The full sweep pages the whole
 * store: an unknown GID takes the new-product path (a dirty row with no link, which
 * waits until package 4), a different updatedAt is dirty, and a link GID the store no
 * longer lists is dirty at once so the pass confirms it with `nodes`. Both mark only
 * ACTIVE links; a GID of a link in any other state is known and ignored. A store that
 * answers for another, or a wiped store, stops everything from that side.
 */
async function runSweep(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  void workerId;
  const payload = sweepPayloadOf(job);
  if (!payload)
    throw new SyncError("INVALID_INPUT", "The sweep job is malformed.");
  const pair = await prisma.storePair.findFirst({
    where: {
      workspaceId: job.workspaceId,
      status: "VERIFIED",
      OR: [{ sourceShop: job.sourceShop }, { targetShop: job.sourceShop }],
    },
  });
  const automation = pair
    ? await prisma.pairAutomation.findUnique({
        where: { storePairId: pair.id },
      })
    : null;
  if (!automation || !pair || automation.workspaceId !== job.workspaceId)
    return;
  const { side, mode } = payload;
  const shop = shopOfSide(pair, side);
  const started = await databaseNow();
  const known = await linksOnSide(job.workspaceId, pair, side);
  const mark = async (
    rows: { gid: string; linkId: string | null; immediate?: boolean }[],
  ) => {
    if (!rows.length) return;
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      for (const row of rows)
        await markDirty(
          tx,
          {
            workspaceId: job.workspaceId,
            shopDomain: shop,
            gid: row.gid,
            productMappingId: row.linkId,
            immediate: row.immediate,
            source: "SWEEP",
          },
          now,
        );
    });
  };
  try {
    if (mode === "changed") {
      const state = productSweepState(automation)[side] ?? {};
      const from = state.changedSince
        ? new Date(state.changedSince)
        : new Date(started.getTime() - CHANGED_SWEEP_MS);
      const query = `updated_at:>'${new Date(from.getTime() - CHANGED_OVERLAP_MS).toISOString()}'`;
      let after: string | null = null;
      for (let page = 0; page < 1000; page++) {
        type Page = {
          products: {
            nodes: { id: string; updatedAt: string }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
        const body: Page = await shopifyRequest<Page>(
          shop,
          CHANGED_PRODUCTS_QUERY,
          { after, query },
        );
        await mark(
          body.products.nodes.flatMap((node) => {
            const link = known.get(node.id);
            return link?.state === "ACTIVE" &&
              link.linked &&
              changedSince(link.lastRead, node.updatedAt)
              ? [{ gid: node.id, linkId: link.id }]
              : [];
          }),
        );
        await renew();
        if (!body.products.pageInfo.hasNextPage) break;
        after = body.products.pageInfo.endCursor;
      }
      await saveSweepState(prisma, automation.id, side, {
        changedSince: started.toISOString(),
      });
      return;
    }
    const seen = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < 10_000; page++) {
      type Page = {
        shop?: { myshopifyDomain?: string | null } | null;
        productsCount?: { count: number; precision: string } | null;
        products: {
          nodes: { id: string; updatedAt: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      const body: Page = await shopifyRequest<Page>(
        shop,
        PRODUCT_SWEEP_PAGE_QUERY,
        { after },
      );
      const answered = body.shop?.myshopifyDomain?.trim().toLowerCase();
      if (answered !== shop) throw new ShopMismatch(shop, answered ?? null);
      if (page === 0) {
        const n = await prisma.$transaction((tx) =>
          activeLinks(tx, job.workspaceId, pair),
        );
        if (wipedStore(body.productsCount, n)) {
          await prisma.$transaction(async (tx) =>
            holdSide(
              tx,
              {
                automationId: automation.id,
                pair,
                kind: "WIPED",
                side,
                details: {
                  count: body.productsCount?.count ?? null,
                  activeLinks: n,
                },
              },
              await databaseNow(tx),
            ),
          );
          return;
        }
      }
      const rows: { gid: string; linkId: string | null }[] = [];
      for (const node of body.products.nodes) {
        seen.add(node.id);
        const link = known.get(node.id);
        if (!link) rows.push({ gid: node.id, linkId: null });
        else if (
          link.state === "ACTIVE" &&
          link.linked &&
          changedSince(link.lastRead, node.updatedAt)
        )
          rows.push({ gid: node.id, linkId: link.id });
      }
      await mark(rows);
      await renew();
      if (!body.products.pageInfo.hasNextPage) break;
      after = body.products.pageInfo.endCursor;
    }
    // A link GID the store no longer lists: the pass confirms it with nodes.
    await mark(
      [...known.entries()]
        .filter(
          ([gid, link]) =>
            link.state === "ACTIVE" && link.linked && !seen.has(gid),
        )
        .map(([gid, link]) => ({ gid, linkId: link.id, immediate: true })),
    );
    await saveSweepState(prisma, automation.id, side, {
      fullAt: started.toISOString(),
    });
  } catch (error) {
    if (!(error instanceof ShopMismatch)) throw error;
    await prisma.$transaction(async (tx) =>
      holdSide(
        tx,
        {
          automationId: automation.id,
          pair,
          kind: "SHOP_MISMATCH",
          side,
          details: { answeredFor: error.answeredFor },
        },
        await databaseNow(tx),
      ),
    );
  }
}

jobHandlers.CATALOG_SWEEP = runSweep;
