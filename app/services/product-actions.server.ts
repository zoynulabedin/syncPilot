import { Prisma, type PairAutomation, type StorePair } from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import {
  ALLOWANCE_MS,
  allowanceFor,
  holdKey,
  readHolds,
  type GuardKind,
} from "../domain/guard-limits";
import { DomainError } from "../domain/guards";
import { jobKeys, LANES } from "../domain/job-operations";
import { pausedByOwner } from "../domain/run-mode";
import { productSides } from "../domain/sides";
import { writeGates } from "../domain/write-gates";
import {
  type Actor,
  requireOwner,
  requireWorkspace,
} from "./authorization.server";
import { databaseNow } from "./database-clock.server";
import { signalSides } from "./intake.server";
import { lockAutomation } from "./product-guard.server";
import type { GuardChoice } from "./product-pass.server";
import { queueFullSweeps } from "./product-scheduler.server";
import { queueJob } from "./sync-engine.server";

type Tx = Prisma.TransactionClient;

/**
 * The product half of the owner's controls (WPAS-v2 sections 9 and 11): "Sync this
 * product", the product half of Sync now, the product guard's choices and "Resume this
 * product". Every action is owner only, audited and workspace scoped: the workspace
 * comes from the signed-in store, and every id is looked up within it.
 */

/** The key window "Sync this product" gives each of its stock keys (4.5). */
export const KEY_WINDOW_MS = 10 * 60_000;
const PRODUCT_JOBS = ["PRODUCT_PASS", "CATALOG_SWEEP"];

async function serial<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 15000,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034" &&
        attempt < 2
      )
        continue;
      throw error;
    }
  }
}
const audit = (
  tx: Tx,
  actor: Actor,
  action: string,
  workspaceId: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown>,
) =>
  tx.auditEvent.create({
    data: {
      actor: `${actor.shop}:${actor.userId}`,
      shopDomain: actor.shop,
      workspaceId,
      action,
      resourceType,
      resourceId,
      details: JSON.parse(JSON.stringify(details)) as Prisma.InputJsonObject,
    },
  });

/** The signed-in owner's workspace, pair and automation, inside this transaction. */
async function ownerContext(actor: Actor, tx: Tx) {
  requireOwner(actor);
  const { workspaceId, pair } = await requireWorkspace(actor, tx);
  const found = await tx.pairAutomation.findUnique({
    where: { storePairId: pair.id },
  });
  const automation =
    found && found.workspaceId === workspaceId
      ? await lockAutomation(tx, found.id)
      : null;
  return { workspaceId, pair, automation };
}
const notFound = () =>
  new DomainError("MAPPING_NOT_FOUND", "Mapping not found.", 404);

/** The sum of a link's dirty-row versions, which keys a pass to the state it covers. */
async function linkVersion(tx: Tx, linkId: string) {
  const rows = await tx.dirtyResource.findMany({
    where: { productMappingId: linkId, kind: "PRODUCT" },
    select: { version: true },
  });
  return rows.reduce((sum, row) => sum + row.version, 0n);
}

/** A pass carrying trigger owner, under a key of its own (section 6). */
async function queueOwnerPass(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    linkId: string;
    auditId: string;
    now: Date;
    choice?: GuardChoice;
  },
) {
  return queueJob(tx, {
    idempotencyKey: jobKeys.byOwner(
      jobKeys.pass(input.linkId, await linkVersion(tx, input.linkId)),
      input.auditId,
    ),
    workspaceId: input.workspaceId,
    operation: "PRODUCT_PASS",
    sourceShop: input.pair.sourceShop,
    targetShop: input.pair.targetShop,
    lane: LANES.LIVE,
    linkId: input.linkId,
    availableAt: input.now,
    payload: {
      trigger: "owner",
      ownerAt: input.now.toISOString(),
      full: true,
      ...(input.choice ? { choice: input.choice } : {}),
    },
  });
}

/** The pair writes for an owner only when ON or paused by the owner (section 9). */
function assertOwnerRun(automation: PairAutomation | null) {
  if (!automation || automation.status === "OFF")
    throw new DomainError(
      "AUTOMATION_OFF",
      "Turn on automatic sync before syncing a product.",
      409,
    );
  if (automation.status === "OBSERVING")
    throw new DomainError(
      "WATCHING_ONLY",
      "SyncPilot is watching only, so it does not write. Start it first.",
      409,
    );
  if (automation.status === "PAUSED" && !pausedByOwner(automation))
    throw new DomainError(
      "PAUSED",
      "Sync is paused for another reason. Resume it first.",
      409,
    );
  if (!writeGates().SYNC)
    throw new DomainError(
      "WRITES_DISABLED",
      "Writes are off on the server, so nothing can be synced now.",
      409,
    );
}

/**
 * "Sync this product" (section 9): one pass carrying trigger owner, which reads both
 * stores whatever is dirty, plus its stock keys, each with its own 10-minute window and
 * a signal on both sides. It never opens the pair's window, and it runs on a product
 * with no key.
 */
export async function syncThisProduct(actor: Actor, input: unknown) {
  const { linkId } = z
    .object({ linkId: z.string().min(1).max(100) })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const { workspaceId, pair, automation } = await ownerContext(actor, tx);
    const link = await tx.productMapping.findFirst({
      where: { id: linkId, workspaceId },
      include: { linkSides: { select: { side: true } } },
    });
    if (!link) throw notFound();
    if (link.state !== "ACTIVE" || link.linkSides.length < 2)
      throw new DomainError(
        "LINK_STATE",
        "Only a linked product that is syncing can be synced now.",
        409,
      );
    assertOwnerRun(automation);
    const now = await databaseNow(tx);
    const event = await audit(
      tx,
      actor,
      "SYNC_PRODUCT",
      workspaceId,
      "ProductMapping",
      link.id,
      {},
    );
    const job = await queueOwnerPass(tx, {
      workspaceId,
      pair,
      linkId: link.id,
      auditId: event.id,
      now,
    });
    const variants = await tx.variantMapping.findMany({
      where: { productMappingId: link.id, workspaceId, state: "ACTIVE" },
      select: { id: true },
    });
    const keys = await tx.stockKey.findMany({
      where: {
        workspaceId,
        storePairId: pair.id,
        state: { not: "RETIRED" },
        variantMappingId: { in: variants.map((row) => row.id) },
      },
      include: { sides: { where: { retiredAt: null }, select: { id: true } } },
    });
    if (keys.length) {
      await tx.stockKey.updateMany({
        where: { id: { in: keys.map((key) => key.id) } },
        data: { manualUntil: new Date(now.getTime() + KEY_WINDOW_MS) },
      });
      await signalSides(
        tx,
        keys.flatMap((key) => key.sides.map((side) => side.id)),
        "OWNER",
        now,
      );
    }
    return { jobId: job.id, keys: keys.length };
  });
}

/**
 * The product half of "Sync now" (section 9), for the stock half's service to call in
 * the same transaction once it has set the pair's window: the hourly-style full sweep
 * of both stores, carrying trigger owner and the window's start. The sweep marks what
 * changed, and the scheduler then queues those passes carrying trigger owner while the
 * window is open, so they write with AUTOMATIC off.
 */
export async function startProductSyncNow(
  tx: Tx,
  input: { automation: PairAutomation; pair: StorePair; ownerAt: Date },
  now: Date,
) {
  return queueFullSweeps(
    tx,
    {
      automation: input.automation,
      pair: input.pair,
      trigger: { trigger: "owner", ownerAt: input.ownerAt },
      reason: `syncnow-${input.ownerAt.getTime()}`,
    },
    now,
  );
}

/**
 * What the product half of a manual sync still has to do, and what it did since it
 * started, for the window's close and "Last manual sync" (section 9): jobs carrying
 * trigger owner still queued or running, dirty rows not yet scheduled, the writes that
 * landed and the jobs that failed.
 */
export async function productManualWork(
  db: Tx | typeof prisma,
  input: { workspaceId: string; pair: StorePair; since: Date },
) {
  const { workspaceId, pair, since } = input;
  const [jobs, unscheduled, changed, failed] = await Promise.all([
    db.syncJob.count({
      where: {
        workspaceId,
        operation: { in: PRODUCT_JOBS },
        status: { in: ["PENDING", "RETRY", "RUNNING"] },
        payload: { path: ["trigger"], equals: "owner" },
      },
    }),
    db.$queryRaw<{ count: bigint }[]>`
      SELECT count(*)::bigint AS count FROM "DirtyResource" d
      JOIN "ProductMapping" m ON m.id = d."productMappingId" AND m.state = 'ACTIVE'
      WHERE d."workspaceId" = ${workspaceId} AND d.kind = 'PRODUCT'
        AND d."shopDomain" IN (${pair.sourceShop}, ${pair.targetShop})
        AND d.version > d."queuedVersion"`.then((rows) =>
      Number(rows[0]?.count ?? 0),
    ),
    db.writeIntent.count({
      where: {
        status: "APPLIED",
        startedAt: { gte: since },
        productMapping: { workspaceId },
      },
    }),
    db.syncJob.count({
      where: {
        workspaceId,
        operation: { in: PRODUCT_JOBS },
        status: "DEAD_LETTER",
        updatedAt: { gte: since },
      },
    }),
  ]);
  return { waiting: jobs + unscheduled, changed, failed };
}

/** Edits and statuses this package writes; the kinds of later packages join them there. */
const EDIT_KINDS = [
  "CHANGED_FIELDS",
  "STATUS_AWAY",
  "AUTO_OVERWRITES",
  // Package 5's variant kinds.
  "PRICES",
  "SUSPICIOUS_PRICES",
  // Package 6: Undo adds the held images back where they were removed.
  "IMAGE_REMOVALS",
] as const;
type EditKind = (typeof EDIT_KINDS)[number];
/** Removals are let through, never undone (Restore is Keep it, package 7). */
const REMOVAL_KINDS = ["VARIANT_REMOVALS"] as const;
/** A wiped store, or one that answered for another, stops everything from its side. */
const STOP_KINDS = ["WIPED", "SHOP_MISMATCH"] as const;
const choiceInput = (action: GuardChoice["action"]) =>
  z
    .object({
      kind:
        action === "UNDO"
          ? z.enum(EDIT_KINDS)
          : z.enum([...EDIT_KINDS, ...REMOVAL_KINDS, ...STOP_KINDS]),
      side: z.enum(["A", "B"]),
    })
    .strict();

/**
 * The links a hold left waiting: those it names for a kind, or, behind a stopped side,
 * every live link of the pair whose dirty rows a pass left unprocessed.
 */
async function heldLinks(
  tx: Tx,
  workspaceId: string,
  pair: StorePair,
  named: string[] | undefined,
) {
  if (named)
    return (
      await tx.productMapping.findMany({
        where: { id: { in: named }, workspaceId, state: "ACTIVE" },
        select: { id: true },
      })
    ).map((row) => row.id);
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT m.id FROM "DirtyResource" d
    JOIN "ProductMapping" m ON m.id = d."productMappingId"
    WHERE d."workspaceId" = ${workspaceId} AND d.kind = 'PRODUCT'
      AND d."shopDomain" IN (${pair.sourceShop}, ${pair.targetShop})
      AND d."processedVersion" < d.version AND d."queuedVersion" >= d.version
      AND m.state = 'ACTIVE' AND m."workspaceId" = ${workspaceId}`;
  return rows.map((row) => row.id);
}

async function guardChoice(
  actor: Actor,
  input: unknown,
  action: GuardChoice["action"],
) {
  const { kind, side } = choiceInput(action).parse(input);
  const stop = (STOP_KINDS as readonly string[]).includes(kind);
  return serial(async (tx) => {
    const { workspaceId, pair, automation } = await ownerContext(actor, tx);
    if (!automation) throw notFound();
    const holds = readHolds(automation.holds);
    const key = holdKey(kind as GuardKind, side);
    const hold = holds[key];
    if (!hold?.held)
      throw new DomainError(
        "NOT_HELD",
        "Nothing of that kind is held from that store.",
        409,
      );
    const now = await databaseNow(tx);
    const links = await heldLinks(
      tx,
      workspaceId,
      pair,
      stop ? undefined : (hold.links ?? []),
    );
    if (stop)
      holds[key] = {
        held: false,
        since: hold.since,
        allowanceUntil: new Date(now.getTime() + ALLOWANCE_MS).toISOString(),
      };
    else if (action === "LET_THROUGH")
      holds[key] = {
        ...hold,
        held: false,
        allowance: allowanceFor(Math.max(hold.count ?? 0, links.length)),
        allowanceUntil: new Date(now.getTime() + ALLOWANCE_MS).toISOString(),
      };
    else delete holds[key];
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { holds: holds as Prisma.InputJsonObject },
    });
    const event = await audit(
      tx,
      actor,
      action === "LET_THROUGH" ? "GUARD_LET_THROUGH" : "GUARD_UNDO",
      workspaceId,
      "PairAutomation",
      automation.id,
      { kind, side, links: links.length, allowance: holds[key]?.allowance },
    );
    for (const linkId of links)
      await queueOwnerPass(tx, {
        workspaceId,
        pair,
        linkId,
        auditId: event.id,
        now,
        ...(stop ? {} : { choice: { action, kind: kind as EditKind, side } }),
      });
    return { links: links.length };
  });
}

/**
 * "Let these through" (section 11): one allowance, the count shown plus 10%, valid 60
 * minutes, audited; and a pass carrying trigger owner and the choice for every link the
 * hold left waiting. On a wiped store, or one that answered for another, it lifts the
 * stop once the owner has checked the store.
 */
export const letGuardThrough = (actor: Actor, input: unknown) =>
  guardChoice(actor, input, "LET_THROUGH");

/**
 * "Undo" for edits (section 11): the other store wins for the held links. Each pass
 * rebases the held kind with the other store as the winner, as the manual link does,
 * and writes it back.
 */
export const undoGuardHold = (actor: Actor, input: unknown) =>
  guardChoice(actor, input, "UNDO");

/**
 * "Resume this product" on LOOP_SUSPECTED (5.4 Loop stop): the link is ACTIVE again, its
 * row resolved, and a pass carrying trigger owner runs. The loop stop counts writes
 * only from this moment on.
 */
export async function resumeProduct(actor: Actor, input: unknown) {
  const { linkId } = z
    .object({ linkId: z.string().min(1).max(100) })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const { workspaceId, pair } = await ownerContext(actor, tx);
    const link = await tx.productMapping.findFirst({
      where: { id: linkId, workspaceId },
    });
    if (!link) throw notFound();
    if (link.state !== "HELD" || link.holdReason !== "LOOP_SUSPECTED")
      throw new DomainError(
        "LINK_STATE",
        "This product is not held as a suspected loop.",
        409,
      );
    const sides = productSides(link, pair);
    if (!sides.A.productGid || !sides.B.productGid) throw notFound();
    const now = await databaseNow(tx);
    await tx.productMapping.update({
      where: { id: link.id },
      data: { state: "ACTIVE", holdReason: null },
    });
    await tx.syncConflict.updateMany({
      where: {
        workspaceId,
        code: "LOOP_SUSPECTED",
        status: "OPEN",
        resourceId: link.id,
      },
      data: {
        status: "RESOLVED",
        resolvedAt: now,
        resolution: "RESUMED",
        resolvedBy: `${actor.shop}:${actor.userId}`,
      },
    });
    const event = await audit(
      tx,
      actor,
      "PRODUCT_RESUMED",
      workspaceId,
      "ProductMapping",
      link.id,
      {},
    );
    await queueOwnerPass(tx, {
      workspaceId,
      pair,
      linkId: link.id,
      auditId: event.id,
      now,
    });
    return { resumed: true };
  });
}
