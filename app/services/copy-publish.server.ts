import { Prisma, type PairAutomation } from "@prisma/client";
import { jobKeys, LANES, type JobTrigger } from "../domain/job-operations";

/**
 * 4.4 Publishing (WPAS-v2, package 4). A copy is published once every stock key of its
 * link is done: settled, RETIRED or SEED_BLOCKED, or with a side that is held, blocked
 * or not a value. The transaction that makes a link's last key done queues
 * PRODUCT_PUBLISH as an upsert under `publish:<linkId>:<copyRound>`, so it runs once per
 * copy and no crash falls between the two. This module imports nothing that imports the
 * stock lane, because the stock lane calls it.
 */
type Tx = Prisma.TransactionClient;

/** A RUNNING first copy keeps the pair's window open for at most 6 hours after its feed. */
export const FIRST_COPY_WINDOW_MS = 6 * 3_600_000;

/** SQL: the key `k` is done (4.4 Publishing). */
export const KEY_DONE_SQL = Prisma.sql`(k."settledAt" IS NOT NULL OR k.state IN ('RETIRED','SEED_BLOCKED')
  OR EXISTS (SELECT 1 FROM "StockKeySide" s WHERE s."stockKeyId" = k.id AND s.status <> 'OK'))`;

/** The feed's finish time from a run's counts, if it has finished. */
export function feedDoneAt(counts: unknown): Date | null {
  if (!counts || typeof counts !== "object" || Array.isArray(counts))
    return null;
  const value = (counts as Record<string, unknown>).feedDoneAt;
  if (typeof value !== "string") return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The trigger work queued now carries: owner while a pair window covers it (Sync now's
 * manualUntil, or a RUNNING first copy on an ON pair within its cap), so it runs with
 * AUTOMATIC off; automatic otherwise (section 6).
 */
export async function windowTrigger(
  tx: Tx,
  automation: PairAutomation,
  now: Date,
): Promise<JobTrigger> {
  if (automation.manualUntil && automation.manualUntil > now) {
    const manual = automation.lastManual as { startedAt?: string } | null;
    const at = manual?.startedAt ? new Date(manual.startedAt) : now;
    return { trigger: "owner", ownerAt: Number.isNaN(at.getTime()) ? now : at };
  }
  if (automation.status === "ON") {
    const runs = await tx.firstCopyRun.findMany({
      where: { workspaceId: automation.workspaceId, status: "RUNNING" },
      orderBy: { startedAt: "asc" },
    });
    const open = runs.find((run) => {
      const done = feedDoneAt(run.counts);
      return !done || done.getTime() + FIRST_COPY_WINDOW_MS > now.getTime();
    });
    if (open) return { trigger: "owner", ownerAt: open.startedAt };
  }
  return { trigger: "automatic" };
}
export const triggerPayload = (trigger: JobTrigger) =>
  trigger.trigger === "owner"
    ? {
        trigger: "owner",
        ownerAt: (trigger.ownerAt ?? new Date()).toISOString(),
      }
    : {};

/**
 * Queues PRODUCT_PUBLISH for a link in a copy round once every key of it is done. Called
 * inside each transaction that may make a key done, and by step g for a copy with no
 * tracked key. A key already queued, running or finished is left alone; a cancelled one
 * is requeued in place, as queueJob does.
 */
export async function publishLinkWhenDone(
  tx: Tx,
  linkId: string,
  now: Date,
  options: { trigger?: JobTrigger } = {},
) {
  const link = await tx.productMapping.findUnique({ where: { id: linkId } });
  // Only a copy publishes: a manual link never went through a copy round's step d.
  if (!link || link.state !== "ACTIVE" || !link.copyStartedAt) return false;
  const key = jobKeys.publish(link.id, link.copyRound);
  const existing = await tx.syncJob.findUnique({
    where: { idempotencyKey: key },
  });
  if (existing && existing.status !== "CANCELLED") return false;
  const [{ open }] = await tx.$queryRaw<{ open: number }[]>`
    SELECT count(*)::int AS open FROM "StockKey" k
    JOIN "VariantMapping" v ON v.id = k."variantMappingId"
    WHERE v."productMappingId" = ${link.id} AND NOT ${KEY_DONE_SQL}`;
  if (open) return false;
  const pair = await tx.storePair.findFirst({
    where: {
      workspaceId: link.workspaceId,
      status: "VERIFIED",
      OR: [
        { sourceShop: link.sourceShopDomain, targetShop: link.targetShopDomain },
        { sourceShop: link.targetShopDomain, targetShop: link.sourceShopDomain },
      ],
    },
  });
  const automation = pair
    ? await tx.pairAutomation.findUnique({ where: { storePairId: pair.id } })
    : null;
  if (!pair || !automation) return false;
  const trigger = options.trigger ?? (await windowTrigger(tx, automation, now));
  const payload = {
    ...triggerPayload(trigger),
    round: link.copyRound,
  } as Prisma.InputJsonObject;
  if (existing)
    await tx.syncJob.update({
      where: { id: existing.id },
      data: {
        status: "PENDING",
        availableAt: now,
        leaseOwner: null,
        leaseUntil: null,
        lastError: null,
        completedAt: null,
        maxAttempts: existing.attempts + 5,
        payload,
      },
    });
  else
    await tx.syncJob.create({
      data: {
        idempotencyKey: key,
        workspaceId: link.workspaceId,
        policyId: "",
        operation: "PRODUCT_PUBLISH",
        sourceShop: pair.sourceShop,
        targetShop: pair.targetShop,
        lane: link.firstCopyRunId ? LANES.FIRST_COPY : LANES.LIVE,
        linkId: link.id,
        payload,
        availableAt: now,
      },
    });
  return true;
}

/** The same, from one of the link's keys: the stock lane's transactions call this. */
export async function publishWhenDone(tx: Tx, keyId: string, now: Date) {
  const key = await tx.stockKey.findUnique({
    where: { id: keyId },
    select: { variantMappingId: true },
  });
  if (!key) return false;
  const variant = await tx.variantMapping.findUnique({
    where: { id: key.variantMappingId },
    select: { productMappingId: true },
  });
  if (!variant?.productMappingId) return false;
  return publishLinkWhenDone(tx, variant.productMappingId, now);
}
