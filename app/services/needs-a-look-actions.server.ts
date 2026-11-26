import { Prisma, type StorePair } from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import {
  ALLOWANCE_MS,
  allowanceFor,
  bucketStart,
  guardWindows,
  holdKey,
  readHolds,
} from "../domain/guard-limits";
import { DomainError } from "../domain/guards";
import { jobKeys, LANES } from "../domain/job-operations";
import { productSides, shopOfSide, type Side } from "../domain/sides";
import type { Actor } from "./authorization.server";
import { insertCopyHoldExclusion, queueCopy } from "./first-copy.server";
import { ownerPair } from "./pair-controls.server";
import { queueJob } from "./sync-engine.server";

/**
 * Owner choices on Needs a look rows that no earlier package released (WPAS-v2
 * sections 9 and 11): "Let these through" and "Ignore" on the new-products stop, which
 * holds both a first copy over its allowance and new products over the guard's limit,
 * and "Try again" and "Skip" on a refused value. Each is owner only, audited and
 * workspace scoped, and changes its links or rows and resolves the stop in one
 * transaction; the routes add the CSRF check.
 */
type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(100);
const actorKey = (actor: Actor) => `${actor.shop}:${actor.userId}`;
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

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

function auditEvent(
  tx: Tx,
  actor: Actor,
  workspaceId: string,
  action: string,
  resourceType: string,
  resourceId: string,
  details: Record<string, unknown>,
) {
  return tx.auditEvent.create({
    data: {
      actor: actorKey(actor),
      shopDomain: actor.shop,
      workspaceId,
      action,
      resourceType,
      resourceId,
      details: details as Prisma.InputJsonObject,
    },
  });
}

const sideInput = z.object({ side: z.enum(["A", "B"]) }).strict();

/**
 * The stop's two kinds of waiting work. The first copy holds its links (HELD with
 * reason NEW_PRODUCTS) and names their ids; NEW_PRODUCT names the product's GID and
 * leaves its dirty row unprocessed.
 */
async function heldWork(
  tx: Tx,
  input: {
    workspaceId: string;
    side: Side;
    holds: ReturnType<typeof readHolds>;
  },
) {
  const key = holdKey("NEW_PRODUCTS", input.side);
  const hold = input.holds[key];
  if (!hold?.held)
    throw new DomainError(
      "NOT_HELD",
      "No new products are held from that store.",
      409,
    );
  const entries = hold.links ?? [];
  const gids = entries.filter((entry) => entry.startsWith("gid://"));
  const links = await tx.productMapping.findMany({
    where: {
      workspaceId: input.workspaceId,
      id: { in: entries.filter((entry) => !entry.startsWith("gid://")) },
      state: "HELD",
      holdReason: "NEW_PRODUCTS",
    },
  });
  return { key, hold, gids, links };
}

/**
 * "Let these through" on the new-products stop (section 11). A first copy's held links
 * copy again under trigger owner, and their run's allowance rises to the count shown
 * plus 10%, so the rest of the run is not held again. Held new products get one
 * allowance on the guard, the count in its window plus 10% for 60 minutes, and each
 * one's NEW_PRODUCT runs again under a new key.
 */
export async function letNewProductsThrough(actor: Actor, input: unknown) {
  const { side } = sideInput.parse(input);
  return serial(async (tx) => {
    const { automation, pair, workspaceId, now } = await ownerPair(actor, tx);
    const holds = readHolds(automation.holds);
    const { key, hold, gids, links } = await heldWork(tx, {
      workspaceId,
      side,
      holds,
    });
    const event = await auditEvent(
      tx,
      actor,
      workspaceId,
      "GUARD_LET_THROUGH",
      "PairAutomation",
      automation.id,
      {
        kind: "NEW_PRODUCTS",
        side,
        links: links.length,
        products: gids.length,
      },
    );
    // The first copy: its allowance rises so every held link fits, plus 10%.
    for (const runId of new Set(
      links.map((link) => link.firstCopyRunId).filter((r): r is string => !!r),
    )) {
      const started = await tx.productMapping.count({
        where: {
          firstCopyRunId: runId,
          OR: [
            { state: { in: ["COPYING", "ACTIVE", "DELETE_HELD"] } },
            { copySentAt: { not: null } },
          ],
        },
      });
      const held = links.filter((link) => link.firstCopyRunId === runId).length;
      const allowance = allowanceFor(started + held);
      await tx.$executeRaw`UPDATE "FirstCopyRun" SET counts = counts || jsonb_build_object(
          'allowance', GREATEST(COALESCE((counts->>'allowance')::numeric, 0), ${allowance}::numeric))
        WHERE id = ${runId} AND "workspaceId" = ${workspaceId}`;
    }
    for (const link of links) {
      const updated = await tx.productMapping.update({
        where: { id: link.id },
        data: {
          state: "QUEUED",
          copyRound: link.copyRound + 1,
          holdReason: null,
          lastError: null,
          copyStartedAt: null,
        },
      });
      const sides = productSides(link, pair);
      await queueCopy(tx, {
        link: updated,
        pair,
        fromSide: ((link.originSide as Side | null) ??
          (sides.A.productGid ? "A" : "B")) as Side,
        trigger: { trigger: "owner", ownerAt: now },
        lane: LANES.LIVE,
        runId: link.firstCopyRunId,
        now,
      });
    }
    // New products: an allowance on the guard, and each one classified again.
    if (gids.length) {
      const window = guardWindows("NEW_PRODUCTS", { links: 0 })[0];
      const counted = await tx.guardCounter.aggregate({
        where: {
          workspaceId,
          kind: "NEW_PRODUCTS",
          side,
          bucketStart: {
            gte: bucketStart(new Date(now.getTime() - window.windowMs)),
          },
        },
        _sum: { count: true },
      });
      holds[key] = {
        held: false,
        since: hold.since,
        allowance: allowanceFor((counted._sum.count ?? 0) + gids.length),
        allowanceUntil: new Date(now.getTime() + ALLOWANCE_MS).toISOString(),
      };
      await queueNewProducts(tx, {
        workspaceId,
        pair,
        side,
        gids,
        auditId: event.id,
        now,
      });
    } else delete holds[key];
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { holds: holds as Prisma.InputJsonObject },
    });
    return { copies: links.length, products: gids.length };
  });
}

async function queueNewProducts(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    side: Side;
    gids: string[];
    auditId: string;
    now: Date;
  },
) {
  const shop = shopOfSide(input.pair, input.side);
  const dirty = await tx.dirtyResource.findMany({
    where: { shopDomain: shop, kind: "PRODUCT", gid: { in: input.gids } },
  });
  const versions = new Map(dirty.map((row) => [row.gid, row.version]));
  for (const gid of input.gids) {
    const version = versions.get(gid) ?? 0n;
    await queueJob(tx, {
      idempotencyKey: jobKeys.byOwner(
        jobKeys.newProduct(shop, gid, version),
        input.auditId,
      ),
      workspaceId: input.workspaceId,
      operation: "NEW_PRODUCT",
      sourceShop: input.pair.sourceShop,
      targetShop: input.pair.targetShop,
      lane: LANES.LIVE,
      payload: {
        trigger: "owner",
        ownerAt: input.now.toISOString(),
        shop,
        gid,
        version: Number(version),
      },
      availableAt: input.now,
    });
  }
}

/**
 * "Ignore" on the new-products stop (section 11): nothing held is copied. A first
 * copy's held links become EXCLUDED, and each held new product gets an EXCLUDED link
 * holding its GID, both with reason IGNORED, so their deliveries are ignored from now
 * on. The stop is cleared.
 */
export async function ignoreNewProducts(actor: Actor, input: unknown) {
  const { side } = sideInput.parse(input);
  return serial(async (tx) => {
    const { automation, pair, workspaceId, now } = await ownerPair(actor, tx);
    const holds = readHolds(automation.holds);
    const { key, gids, links } = await heldWork(tx, {
      workspaceId,
      side,
      holds,
    });
    for (const link of links) {
      await tx.productMapping.update({
        where: { id: link.id },
        data: { state: "EXCLUDED", holdReason: "IGNORED" },
      });
      await tx.skuClaim.deleteMany({ where: { productMappingId: link.id } });
    }
    const shop = shopOfSide(pair, side);
    let ignored = 0;
    for (const gid of gids) {
      // A product a link already holds needs no exclusion.
      const holder = await tx.productMapping.count({
        where: {
          workspaceId,
          OR: [
            { sourceShopDomain: shop, sourceProductGid: gid },
            { targetShopDomain: shop, targetProductGid: gid },
          ],
        },
      });
      if (holder) continue;
      await insertCopyHoldExclusion(tx, {
        workspaceId,
        pair,
        shop,
        gid,
        reason: "IGNORED",
      });
      ignored++;
    }
    delete holds[key];
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { holds: holds as Prisma.InputJsonObject },
    });
    await auditEvent(
      tx,
      actor,
      workspaceId,
      "GUARD_IGNORED",
      "PairAutomation",
      automation.id,
      {
        kind: "NEW_PRODUCTS",
        side,
        links: links.length,
        products: ignored,
        at: now.toISOString(),
      },
    );
    return { links: links.length, products: ignored };
  });
}

const conflictInput = z.object({ conflictId: id }).strict();

/** The OPEN FIELD_REJECTED row and its link, in this owner's workspace. */
async function rejectedRow(tx: Tx, workspaceId: string, conflictId: string) {
  const row = await tx.syncConflict.findFirst({
    where: { id: conflictId, workspaceId, code: "FIELD_REJECTED" },
  });
  if (!row) throw new DomainError("CONFLICT_NOT_FOUND", "Item not found.", 404);
  if (row.status !== "OPEN")
    throw new DomainError(
      "CONFLICT_RESOLVED",
      "This item was already answered.",
      409,
    );
  const link = row.resourceId
    ? await tx.productMapping.findFirst({
        where: { id: row.resourceId, workspaceId },
      })
    : null;
  if (!link)
    throw new DomainError("MAPPING_NOT_FOUND", "Mapping not found.", 404);
  return { row, link };
}

/** The sum of a link's dirty-row versions, which keys a pass to the state it covers. */
async function linkVersion(tx: Tx, linkId: string) {
  const rows = await tx.dirtyResource.findMany({
    where: { productMappingId: linkId, kind: "PRODUCT" },
    select: { version: true },
  });
  return rows.reduce((sum, row) => sum + row.version, 0n);
}

/**
 * "Try again" on FIELD_REJECTED (5.4 Rejected values): the refused value leaves the
 * store's `rejected` map, so the next pass writes it again; both sides' fence moves, so
 * a pass already running re-reads first. A pass carrying trigger owner is queued.
 */
export async function tryFieldAgain(actor: Actor, input: unknown) {
  const { conflictId } = conflictInput.parse(input);
  return serial(async (tx) => {
    const { workspaceId, pair, now } = await ownerPair(actor, tx);
    const { row, link } = await rejectedRow(tx, workspaceId, conflictId);
    const side = asObject(row.details).side;
    await tx.$queryRaw`SELECT id FROM "LinkSide" WHERE "productMappingId" = ${link.id} ORDER BY id FOR UPDATE`;
    const sides = await tx.linkSide.findMany({
      where: { productMappingId: link.id },
    });
    for (const linkSide of sides) {
      const rejected = { ...asObject(linkSide.rejected) };
      if (linkSide.side === side && row.field) delete rejected[row.field];
      await tx.linkSide.update({
        where: { id: linkSide.id },
        data: {
          rejected: rejected as Prisma.InputJsonObject,
          baseVersion: { increment: 1 },
        },
      });
    }
    await tx.syncConflict.update({
      where: { id: row.id },
      data: {
        status: "RESOLVED",
        resolution: "TRY_AGAIN",
        resolvedAt: now,
        resolvedBy: actorKey(actor),
      },
    });
    const event = await auditEvent(
      tx,
      actor,
      workspaceId,
      "FIELD_TRY_AGAIN",
      "SyncConflict",
      row.id,
      { field: row.field, side, link: link.id },
    );
    if (link.state === "ACTIVE")
      await queueJob(tx, {
        idempotencyKey: jobKeys.byOwner(
          jobKeys.pass(link.id, await linkVersion(tx, link.id)),
          event.id,
        ),
        workspaceId,
        operation: "PRODUCT_PASS",
        sourceShop: pair.sourceShop,
        targetShop: pair.targetShop,
        lane: LANES.LIVE,
        linkId: link.id,
        availableAt: now,
        payload: { trigger: "owner", ownerAt: now.toISOString(), full: true },
      });
    return { retried: true };
  });
}

/**
 * "Skip" on FIELD_REJECTED: the row is answered and the value stays skipped until
 * either store changes it, as the pass already does.
 */
export async function skipRejectedField(actor: Actor, input: unknown) {
  const { conflictId } = conflictInput.parse(input);
  return serial(async (tx) => {
    const { workspaceId, now } = await ownerPair(actor, tx);
    const { row } = await rejectedRow(tx, workspaceId, conflictId);
    await tx.syncConflict.update({
      where: { id: row.id },
      data: {
        status: "RESOLVED",
        resolution: "SKIPPED",
        resolvedAt: now,
        resolvedBy: actorKey(actor),
      },
    });
    await auditEvent(
      tx,
      actor,
      workspaceId,
      "FIELD_SKIPPED",
      "SyncConflict",
      row.id,
      {
        field: row.field,
      },
    );
    return { skipped: true };
  });
}
