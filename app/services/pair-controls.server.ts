import { Prisma, type PairAutomation, type StorePair } from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import { NEW_OPERATIONS, NEW_WRITE_OPERATIONS } from "../domain/job-operations";
import { pausedByOwner } from "../domain/run-mode";
import { DomainError } from "../domain/guards";
import { writeGates } from "../domain/write-gates";
import {
  requireOwner,
  requireWorkspace,
  type Actor,
} from "./authorization.server";
import { databaseNow } from "./database-clock.server";
import {
  recoverPair,
  retirePairKeys,
  signalPairSides,
} from "./stock-lane.server";

/**
 * Pause, Resume, Sync now and Turn off (WPAS-v2 section 9), the pauses that uninstall,
 * disconnect, a scope change, a lost owner and a restore impose (4.7), and pairing the
 * same two stores again. Every owner action is owner only, audited and workspace
 * scoped; the routes add the CSRF check.
 */
type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;
const SYNC_NOW_CAP_MS = 6 * 3_600_000;
const actorKey = (actor: Actor) => `${actor.shop}:${actor.userId}`;

async function serial<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 30_000,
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

export async function audit(
  tx: Tx,
  actor: Actor | string,
  shopDomain: string,
  workspaceId: string,
  action: string,
  resourceType: string,
  resourceId: string,
  details?: Record<string, unknown>,
) {
  await tx.auditEvent.create({
    data: {
      actor: typeof actor === "string" ? actor : actorKey(actor),
      shopDomain,
      workspaceId,
      action,
      resourceType,
      resourceId,
      ...(details ? { details: details as Prisma.InputJsonValue } : {}),
    },
  });
}

/** The verified pair's automation row for an owner, inside the transaction. */
export async function ownerPair(actor: Actor, tx: Tx) {
  requireOwner(actor);
  const context = await requireWorkspace(actor, tx);
  const automation = await tx.pairAutomation.findUnique({
    where: { storePairId: context.pair.id },
  });
  if (!automation || automation.workspaceId !== context.workspaceId)
    throw new DomainError(
      "AUTOMATION_NOT_FOUND",
      "Automatic sync has not been set up for this pair.",
      404,
    );
  await tx.$queryRaw`SELECT id FROM "PairAutomation" WHERE id = ${automation.id} FOR UPDATE`;
  return {
    ...context,
    automation: await tx.pairAutomation.findUniqueOrThrow({
      where: { id: automation.id },
    }),
    now: await databaseNow(tx),
  };
}

/** Clears every owner window on the pair and its keys, as every pause does. */
async function clearWindows(tx: Tx, automation: PairAutomation) {
  await tx.stockKey.updateMany({
    where: { storePairId: automation.storePairId, manualUntil: { not: null } },
    data: { manualUntil: null },
  });
}

/**
 * A pause the system imposes (4.7): OBSERVING or ON becomes PAUSED with `pausedFrom`
 * that status; a paused pair keeps `pausedFrom` and takes the newer reason; OFF stays
 * OFF. Every `manualUntil` is cleared, as Pause does.
 */
export async function pausePairs(
  tx: Tx,
  where: Prisma.PairAutomationWhereInput,
  reason: "SCOPE" | "UNINSTALL" | "OWNER_ENDED" | "RESTORE",
  now: Date,
  extra: Prisma.PairAutomationUpdateInput = {},
) {
  const rows = await tx.pairAutomation.findMany({
    where: { ...where, status: { not: "OFF" } },
  });
  for (const row of rows) {
    await tx.pairAutomation.update({
      where: { id: row.id },
      data: {
        ...(row.status === "PAUSED"
          ? {}
          : { status: "PAUSED", pausedFrom: row.status, pausedAt: now }),
        pauseReason: reason,
        manualUntil: null,
        ...extra,
      },
    });
    await clearWindows(tx, row);
  }
  return rows.length;
}

/** Uninstall, disconnect and scope change pause every pair of the workspace (4.7). */
export async function pauseWorkspacePairs(
  tx: Tx,
  workspaceId: string,
  reason: "SCOPE" | "UNINSTALL",
) {
  return pausePairs(tx, { workspaceId }, reason, await databaseNow(tx));
}

/**
 * The owner who turned a pair on lost the role (4.7): the pair pauses with
 * OWNER_ENDED, and the delete approvals that person recorded are cleared.
 */
export async function endOwnerPairs(
  tx: Tx,
  workspaceId: string,
  owner: string,
) {
  const now = await databaseNow(tx);
  const paused = await pausePairs(
    tx,
    { workspaceId, turnedOnBy: owner },
    "OWNER_ENDED",
    now,
  );
  const rows = await tx.pairAutomation.findMany({ where: { workspaceId } });
  for (const row of rows) {
    const by = (approval: Prisma.JsonValue | null) =>
      !!approval &&
      typeof approval === "object" &&
      !Array.isArray(approval) &&
      (approval as Record<string, unknown>).by === owner;
    if (by(row.deleteAtoB) || by(row.deleteBtoA))
      await tx.pairAutomation.update({
        where: { id: row.id },
        data: {
          ...(by(row.deleteAtoB) ? { deleteAtoB: Prisma.JsonNull } : {}),
          ...(by(row.deleteBtoA) ? { deleteBtoA: Prisma.JsonNull } : {}),
        },
      });
  }
  return paused;
}

/** Pause, from OBSERVING or ON only (section 9). */
export async function pausePair(actor: Actor) {
  return serial(async (tx) => {
    const { automation, now, workspaceId } = await ownerPair(actor, tx);
    if (automation.status !== "OBSERVING" && automation.status !== "ON")
      throw new DomainError(
        "NOT_RUNNING",
        "Only a pair that is watching or on can be paused.",
        409,
      );
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: {
        status: "PAUSED",
        pausedFrom: automation.status,
        pauseReason: "OWNER",
        pausedAt: now,
        manualUntil: null,
      },
    });
    await clearWindows(tx, automation);
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "PAIR_PAUSED",
      "PairAutomation",
      automation.id,
      { from: automation.status },
    );
    return { status: "PAUSED", pausedFrom: automation.status };
  });
}

const resumeInput = z
  .object({ stockNumbers: z.enum(["COUNT_BOTH", "A", "B"]).optional() })
  .strict();

/**
 * Re-baseline every live key of the pair with this winner (4.5), set-based. A key with
 * a `seedSide` and no `settledAt` takes that side, because a first write that never
 * landed may still show 0 on the copy store. Recovery then signals both sides.
 */
async function rebaselinePair(
  tx: Tx,
  automation: PairAutomation,
  winner: "A" | "B",
  now: Date,
) {
  // The keys wake and their sides are signalled in this commit, so a crash before
  // recovery's signals still leaves every re-baseline read due.
  const keys = await tx.$executeRaw`
    UPDATE "StockKey" SET "rebaselineFrom" = CASE
      WHEN "seedSide" IS NOT NULL AND "settledAt" IS NULL THEN "seedSide" ELSE ${winner} END,
      "wakeAt" = LEAST("wakeAt", ${now}::timestamp)
    WHERE "storePairId" = ${automation.storePairId} AND state <> 'RETIRED'`;
  // A BLOCKED side keeps its status, as on one key: its op or code still needs a person.
  await tx.$executeRaw`
    UPDATE "StockKeySide" s SET
      status = CASE WHEN left(s.status, 8) = 'BLOCKED_' THEN s.status ELSE 'OK' END,
      "signalSeq" = s."signalSeq" + 1, "lastSignal" = 'RECOVERY'
    FROM "StockKey" k
    WHERE k.id = s."stockKeyId" AND k."storePairId" = ${automation.storePairId}
      AND k.state <> 'RETIRED' AND s."retiredAt" IS NULL`;
  return keys;
}

/**
 * Resume returns to `pausedFrom` (section 9), needs no new preview, and sets
 * `turnedOnBy` to the owner who resumes. While `needsRebaseline` is set it asks how
 * the stock numbers stand: after pairing again "Count changes in both stores" is the
 * default; after a restore only a store's numbers are offered. Then recovery runs.
 */
export async function resumePair(actor: Actor, input: unknown = {}) {
  const { stockNumbers } = resumeInput.parse(input ?? {});
  const result = await serial(async (tx) => {
    const { automation, now, workspaceId } = await ownerPair(actor, tx);
    if (automation.status !== "PAUSED" || !automation.pausedFrom)
      throw new DomainError(
        "NOT_PAUSED",
        "Only a paused pair that was watching or on can be resumed.",
        409,
      );
    let rebaselined = 0;
    if (automation.needsRebaseline) {
      const choice =
        stockNumbers ??
        (automation.pauseReason === "RESTORE" ? undefined : "COUNT_BOTH");
      if (
        !choice ||
        (choice === "COUNT_BOTH" && automation.pauseReason === "RESTORE")
      )
        throw new DomainError(
          "STOCK_CHOICE_REQUIRED",
          "After a restore, choose which store's stock numbers stand.",
          409,
        );
      if (choice !== "COUNT_BOTH")
        rebaselined = await rebaselinePair(tx, automation, choice, now);
    }
    const resumed = await tx.pairAutomation.update({
      where: { id: automation.id },
      data: {
        status: automation.pausedFrom,
        pausedFrom: null,
        pauseReason: null,
        pausedAt: null,
        needsRebaseline: false,
        turnedOnBy: actorKey(actor),
        turnedOnAt: now,
      },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "PAIR_RESUMED",
      "PairAutomation",
      automation.id,
      {
        to: automation.pausedFrom,
        reason: automation.pauseReason,
        stockNumbers: automation.needsRebaseline
          ? (stockNumbers ?? "COUNT_BOTH")
          : undefined,
        rebaselined,
      },
    );
    return { status: resumed.status, rebaselined, automation: resumed };
  });
  // Then the recovery window, signalled in short transactions after the commit.
  const signalled = await recoverPair(result.automation);
  return { status: result.status, rebaselined: result.rebaselined, signalled };
}

/**
 * Sync now (section 9): the pair's manual window for 6 hours at most, a signal on every
 * stock side under the stops, and the product half, a full sweep of both stores
 * carrying trigger owner, in the same transaction. Works with AUTOMATIC off and while
 * paused by the owner. Refused while OFF or watching, under any other pause, while a
 * re-baseline waits, and with writes off.
 */
export async function syncNow(actor: Actor) {
  const opened = await serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    if (!(automation.status === "ON" || pausedByOwner(automation)))
      throw new DomainError(
        "SYNC_NOW_REFUSED",
        automation.status === "OBSERVING"
          ? "Sync now writes, and a pair that is only watching never writes."
          : "Sync now needs the pair on, or paused by you.",
        409,
      );
    if (automation.needsRebaseline)
      throw new DomainError(
        "REBASELINE_REQUIRED",
        "Resume first: the stock numbers need a choice.",
        409,
      );
    const switches = writeGates();
    if (!switches.SYNC)
      throw new DomainError(
        "WRITES_DISABLED",
        "Writes are off on the server.",
        409,
      );
    const windowed = await tx.pairAutomation.update({
      where: { id: automation.id },
      data: {
        manualUntil: new Date(now.getTime() + SYNC_NOW_CAP_MS),
        lastManual: {
          startedAt: now.toISOString(),
          finishedAt: null,
          changed: 0,
          failed: 0,
          waiting: null,
        },
      },
    });
    // The product half (package 3). Imported here: the product services load the job
    // engine, which loads this module.
    const { startProductSyncNow } = await import("./product-actions.server");
    await startProductSyncNow(
      tx,
      { automation: windowed, pair, ownerAt: now },
      now,
    );
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "SYNC_NOW",
      "PairAutomation",
      automation.id,
      { stockStop: automation.stockStop },
    );
    return {
      automation,
      // Under a stock stop the stock waits for the stop's choice; without stock writes
      // it cannot move either. The products' sweeps are queued above either way.
      stock: !automation.stockStop && switches.INVENTORY,
      until: new Date(now.getTime() + SYNC_NOW_CAP_MS),
    };
  });
  const signalled = opened.stock
    ? await signalPairSides(opened.automation, "OWNER")
    : 0;
  return { signalled, until: opened.until };
}

const LIVE_LINKS = [
  "QUEUED",
  "COPYING",
  "ACTIVE",
  "FAILED",
  "HELD",
  "DELETE_WAIT",
  "DELETE_HELD",
];

/**
 * What Turn off changes (section 9), also used when a pair's store is paired with a
 * third store (4.7). Writes nothing to either store.
 */
export async function turnOffRows(
  tx: Tx,
  automation: PairAutomation,
  pair: Pick<StorePair, "id" | "sourceShop" | "targetShop">,
  now: Date,
) {
  const shops = [pair.sourceShop, pair.targetShop];
  const links = await tx.productMapping.findMany({
    where: {
      workspaceId: automation.workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      OR: [
        { state: { in: LIVE_LINKS } },
        { state: "EXCLUDED", holdReason: "TRIAL" },
      ],
    },
  });
  // Package 7: pending deletes are dropped and logged; their archive rows become CANCELLED.
  const dropped = links
    .filter((link) => ["DELETE_WAIT", "DELETE_HELD"].includes(link.state))
    .map((link) => link.id);
  if (dropped.length) {
    await tx.productArchive.updateMany({
      where: {
        productMappingId: { in: dropped },
        status: { in: ["WAITING", "SAVED", "HELD"] },
      },
      data: { status: "CANCELLED" },
    });
    await tx.auditEvent.create({
      data: {
        actor: "system:turn-off",
        shopDomain: pair.sourceShop,
        workspaceId: automation.workspaceId,
        action: "PENDING_DELETES_DROPPED",
        resourceType: "PairAutomation",
        resourceId: automation.id,
        details: { links: dropped },
      },
    });
  }
  for (const link of links)
    await tx.productMapping.update({
      where: { id: link.id },
      data: {
        state:
          link.sourceProductGid && link.targetProductGid
            ? "UNLINKED"
            : "ABANDONED",
        holdReason: "TURNED_OFF",
        deleteDueAt: null,
        deletedSide: null,
        deleteGatesOpenAtSeen: null,
      },
    });
  // No link of the pair copies any more, so none claims a SKU (5.1).
  await tx.$executeRaw`
    DELETE FROM "SkuClaim" c USING "ProductMapping" m
    WHERE m.id = c."productMappingId" AND m."workspaceId" = ${automation.workspaceId}
      AND m."sourceShopDomain" IN (${Prisma.join(shops)})
      AND m."targetShopDomain" IN (${Prisma.join(shops)})`;
  // Set-based: a large catalog binds no list of ids.
  const keys = await retirePairKeys(tx, pair.id, now);
  const jobs = await tx.syncJob.updateMany({
    where: {
      workspaceId: automation.workspaceId,
      status: { in: ["PENDING", "RETRY"] },
      operation: { not: "SWITCH_ON_PREVIEW" },
    },
    data: {
      status: "CANCELLED",
      lastError: "TURNED_OFF: The owner turned automatic sync off.",
      leaseOwner: null,
      leaseUntil: null,
    },
  });
  await tx.$executeRaw`
    UPDATE "DirtyResource" SET "processedVersion" = "version", "queuedVersion" = "version"
    WHERE "workspaceId" = ${automation.workspaceId} AND "shopDomain" IN (${Prisma.join(shops)})`;
  const conflicts = await tx.syncConflict.updateMany({
    where: { workspaceId: automation.workspaceId, status: "OPEN" },
    data: { status: "RESOLVED", resolution: "TURNED_OFF", resolvedAt: now },
  });
  await tx.firstCopyRun.updateMany({
    where: { workspaceId: automation.workspaceId, status: "RUNNING" },
    data: { status: "PARTIAL", finishedAt: now },
  });
  await tx.pairAutomation.update({
    where: { id: automation.id },
    data: {
      status: "OFF",
      pausedFrom: null,
      pauseReason: null,
      pausedAt: null,
      needsRebaseline: false,
      stockStop: null,
      stockStopSide: null,
      recoveryUntil: null,
      manualUntil: null,
      holds: {},
      trialTag: null,
      turnedOnBy: null,
      deleteAtoB: Prisma.JsonNull,
      deleteBtoA: Prisma.JsonNull,
    },
  });
  return {
    links: links.length,
    keys,
    jobs: jobs.count,
    conflicts: conflicts.count,
    deletesDropped: dropped.length,
  };
}

/**
 * Turn off (section 9): owner only, audited, the pair PAUSED. Refused while a stock
 * write is SENT or AMBIGUOUS, a product job RUNNING, or a link DELETING, because a
 * paused or OFF pair never resolves them.
 */
export async function turnOffPair(actor: Actor) {
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    if (automation.status !== "PAUSED")
      throw new DomainError(
        "PAUSE_REQUIRED",
        "Pause the pair before turning it off.",
        409,
      );
    const [[{ openOps }], runningJobs, deleting] = await Promise.all([
      tx.$queryRaw<{ openOps: number }[]>`
        SELECT count(*)::int AS "openOps" FROM "StockOp" o JOIN "StockKey" k ON k.id = o."stockKeyId"
        WHERE k."storePairId" = ${pair.id} AND o.status IN ('SENT','AMBIGUOUS')`,
      tx.syncJob.count({
        where: {
          workspaceId,
          status: "RUNNING",
          OR: [
            { linkId: { not: null } },
            { operation: { in: [...NEW_WRITE_OPERATIONS] } },
          ],
        },
      }),
      tx.productMapping.count({ where: { workspaceId, state: "DELETING" } }),
    ]);
    if (openOps || runningJobs || deleting)
      throw new DomainError(
        "TURN_OFF_WAITING",
        [
          openOps ? `${openOps} stock writes are not settled` : "",
          runningJobs ? `${runningJobs} product jobs are running` : "",
          deleting ? `${deleting} products are being deleted` : "",
        ]
          .filter(Boolean)
          .join("; ") +
          ". Resume until they settle, or answer Landed or Did not land where offered.",
        409,
      );
    const result = await turnOffRows(tx, automation, pair, now);
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "PAIR_TURNED_OFF",
      "PairAutomation",
      automation.id,
      result,
    );
    return result;
  });
}

/** Whether the old exact-plan path must refuse this workspace: its pair is not OFF. */
export async function oldPathRefused(db: Db, workspaceId: string) {
  const pairs = await db.storePair.findMany({
    where: { workspaceId, status: "VERIFIED" },
    select: { id: true },
  });
  if (!pairs.length) return false;
  return !!(await db.pairAutomation.count({
    where: {
      workspaceId,
      storePairId: { in: pairs.map((p) => p.id) },
      status: { not: "OFF" },
    },
  }));
}

/**
 * Pairing the same two stores again (4.7). Called in the `confirmPairing` transaction
 * before the new StorePair exists: the newest REVOKED pair of these two shops, whose
 * orientation the new pair keeps whoever initiated, so sides stay fixed for life.
 */
export async function revokedPairOf(tx: Tx, shops: [string, string]) {
  return tx.storePair.findFirst({
    where: {
      status: "REVOKED",
      OR: [
        { sourceShop: shops[0], targetShop: shops[1] },
        { sourceShop: shops[1], targetShop: shops[0] },
      ],
    },
    orderBy: [{ revokedAt: "desc" }, { verifiedAt: "desc" }],
  });
}

/**
 * Moves the revoked pair's rows to the new pair and workspace, so open holds keep their
 * rows and re-arm finds its jobs; a paused pair then needs a stock choice at Resume.
 * Any other revoked pair holding either shop is turned off, so pairing those shops
 * with each other later starts with Start.
 */
export async function adoptPairRows(
  tx: Tx,
  previous: StorePair | null,
  next: StorePair,
) {
  const now = await databaseNow(tx);
  const shops = [next.sourceShop, next.targetShop];
  const strays = await tx.storePair.findMany({
    where: {
      status: "REVOKED",
      id: { not: previous?.id ?? "" },
      OR: [{ sourceShop: { in: shops } }, { targetShop: { in: shops } }],
    },
  });
  for (const stray of strays) {
    if (shops.includes(stray.sourceShop) && shops.includes(stray.targetShop))
      continue;
    const automation = await tx.pairAutomation.findUnique({
      where: { storePairId: stray.id },
    });
    if (automation && automation.status !== "OFF")
      await turnOffRows(tx, automation, stray, now);
    else await retirePairKeys(tx, stray.id, now);
  }
  if (!previous) return { adopted: false };
  const from = previous.workspaceId,
    to = next.workspaceId;
  const inPair = {
    workspaceId: from,
    sourceShopDomain: { in: shops },
    targetShopDomain: { in: shops },
  };
  const automation = await tx.pairAutomation.findUnique({
    where: { storePairId: previous.id },
  });
  if (automation)
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: {
        workspaceId: to,
        storePairId: next.id,
        turnedOnBy: null,
        deleteAtoB: Prisma.JsonNull,
        deleteBtoA: Prisma.JsonNull,
        ...(automation.status === "PAUSED" ? { needsRebaseline: true } : {}),
      },
    });
  await tx.productMapping.updateMany({
    where: { ...inPair, state: { in: ["DELETE_WAIT", "DELETING"] } },
    data: { deleteGatesOpenAtSeen: null },
  });
  await tx.productMapping.updateMany({
    where: inPair,
    data: { workspaceId: to },
  });
  await tx.variantMapping.updateMany({
    where: inPair,
    data: { workspaceId: to },
  });
  await tx.locationMapping.updateMany({
    where: inPair,
    data: { workspaceId: to },
  });
  const keys = await tx.stockKey.findMany({
    where: { storePairId: previous.id },
    select: { id: true },
  });
  const keyIds = keys.map((k) => k.id);
  await tx.stockKey.updateMany({
    where: { storePairId: previous.id },
    data: { workspaceId: to, storePairId: next.id },
  });
  if (keyIds.length) {
    await tx.stockOp.updateMany({
      where: { stockKeyId: { in: keyIds } },
      data: { workspaceId: to },
    });
    await tx.stockEvent.updateMany({
      where: { stockKeyId: { in: keyIds } },
      data: { workspaceId: to },
    });
  }
  await tx.dirtyResource.updateMany({
    where: { workspaceId: from, shopDomain: { in: shops } },
    data: { workspaceId: to },
  });
  await tx.skuClaim.updateMany({
    where: { workspaceId: from },
    data: { workspaceId: to },
  });
  await tx.guardCounter.updateMany({
    where: { workspaceId: from },
    data: { workspaceId: to },
  });
  // Package 7: the archive moves with its links (4.7).
  await tx.productArchive.updateMany({
    where: { workspaceId: from },
    data: { workspaceId: to },
  });
  await tx.firstCopyRun.updateMany({
    where: { workspaceId: from, status: "RUNNING" },
    data: { status: "PARTIAL", finishedAt: now },
  });
  await tx.firstCopyRun.updateMany({
    where: { workspaceId: from },
    data: { workspaceId: to },
  });
  await tx.syncConflict.updateMany({
    where: { workspaceId: from },
    data: { workspaceId: to },
  });
  await tx.syncJob.updateMany({
    where: {
      workspaceId: from,
      operation: { in: [...NEW_OPERATIONS] },
      status: { not: "SUCCEEDED" },
    },
    data: { workspaceId: to },
  });
  return { adopted: true, keys: keyIds.length };
}

/**
 * The runbook step after a database restore (4.7): every pair that is not OFF pauses
 * with RESTORE and needs a store's numbers at Resume, because the restored ledger
 * would count every write since the backup twice.
 */
export async function pauseAllForRestore() {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const paused = await pausePairs(tx, {}, "RESTORE", now, {
      needsRebaseline: true,
    });
    if (paused)
      await tx.auditEvent.create({
        data: {
          actor: "runbook:stock-after-restore",
          shopDomain: "",
          action: "STOCK_AFTER_RESTORE",
          resourceType: "PairAutomation",
          details: { paused },
        },
      });
    return paused;
  });
}
