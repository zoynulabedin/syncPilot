import { Prisma, type StockKeySide } from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import { DomainError } from "../domain/guards";
import { pausedByOwner } from "../domain/run-mode";
import { stockLimits } from "../domain/stock-sync";
import { writeGates } from "../domain/write-gates";
import type { Actor } from "./authorization.server";
import { signalSides } from "./intake.server";
import { audit, ownerPair } from "./pair-controls.server";
import { markSettled, signalPairSides } from "./stock-lane.server";

/**
 * The stock person actions (WPAS-v2 section 4.5): owner only, audited, workspace
 * scoped. Each changes its key or side first and resolves its Needs a look row, if
 * there is one, in the same transaction. Every signal it raises is the owner's.
 */
type Tx = Prisma.TransactionClient;
type Side = "A" | "B";
const sideSchema = z.enum(["A", "B"]);
const id = z.string().min(1).max(100);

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

type Context = Awaited<ReturnType<typeof ownerPair>>;

const notFound = () =>
  new DomainError("STOCK_KEY_NOT_FOUND", "Stock item not found.", 404);

/** The key, in this owner's workspace and pair, locked with its sides. */
async function ownKey(tx: Tx, context: Context, keyId: string) {
  const key = await tx.stockKey.findFirst({
    where: {
      id: keyId,
      workspaceId: context.workspaceId,
      storePairId: context.pair.id,
    },
  });
  if (!key) throw notFound();
  await tx.$queryRaw`SELECT id FROM "StockKey" WHERE id = ${key.id} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "StockKeySide" WHERE "stockKeyId" = ${key.id} ORDER BY id FOR UPDATE`;
  return tx.stockKey.findUniqueOrThrow({
    where: { id: key.id },
    include: { sides: true },
  });
}
const sideOf = (key: { sides: StockKeySide[] }, side: string) => {
  const row = key.sides.find((s) => s.side === side);
  if (!row) throw notFound();
  return row;
};

/**
 * With AUTOMATIC off, or while paused by the owner, an action opens its key's own
 * 10-minute window, so the lane moves that key (4.5).
 */
async function ownerWindow(tx: Tx, context: Context, keyIds: string[]) {
  if (writeGates().AUTOMATIC && !pausedByOwner(context.automation)) return;
  const limits = stockLimits(context.automation.limits);
  await tx.stockKey.updateMany({
    where: { id: { in: keyIds } },
    data: {
      manualUntil: new Date(context.now.getTime() + limits.ownerWindowMs),
    },
  });
}

async function resolveRows(
  tx: Tx,
  context: Context,
  actor: Actor,
  keyId: string,
  codes: string[],
  resolution: string,
  /** Only this side's rows; a row records its side in `field`. */
  side?: Side,
) {
  await tx.syncConflict.updateMany({
    where: {
      workspaceId: context.workspaceId,
      resourceId: keyId,
      code: { in: codes },
      status: "OPEN",
      ...(side ? { field: side } : {}),
    },
    data: {
      status: "RESOLVED",
      resolution,
      resolvedAt: context.now,
      resolvedBy: `${actor.shop}:${actor.userId}`,
    },
  });
}

async function stockEvent(
  tx: Tx,
  context: Context,
  actor: Actor,
  keyId: string,
  event: {
    kind: string;
    side?: string | null;
    agreedAfter?: number | null;
    note?: string;
    opId?: string;
  },
) {
  await tx.stockEvent.create({
    data: {
      workspaceId: context.workspaceId,
      stockKeyId: keyId,
      kind: event.kind,
      side: event.side ?? null,
      agreedAfter: event.agreedAfter ?? null,
      source: "MANUAL",
      actor: `${actor.shop}:${actor.userId}`,
      note: event.note ?? null,
      opId: event.opId ?? null,
    },
  });
}

const HELD = new Set(["HELD_LARGE", "HELD_RUNAWAY"]);
const itemsInput = z
  .union([
    z.object({ keyId: id, side: sideSchema }).strict(),
    z
      .object({
        items: z
          .array(z.object({ keyId: id, side: sideSchema }).strict())
          .min(1)
          .max(500),
      })
      .strict(),
  ])
  .transform((value) => ("items" in value ? value.items : [value]));

/**
 * Accept or Reject a held change, one side or in bulk on a mass hold (4.5). Accept
 * applies the current difference at the next read; Reject puts the store back to
 * `agreed` at its anchor, counting the orders taken since the hold.
 */
async function decideHeld(
  actor: Actor,
  input: unknown,
  decision: "ACCEPT" | "REJECT",
) {
  const items = itemsInput.parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const sides: string[] = [];
    for (const item of items) {
      const key = await ownKey(tx, context, item.keyId);
      const side = sideOf(key, item.side);
      if (!HELD.has(side.status))
        throw new DomainError(
          "NOT_HELD",
          "That stock change is not held.",
          409,
        );
      await tx.stockKeySide.update({
        where: { id: side.id },
        data:
          decision === "ACCEPT"
            ? {
                status: "OK",
                forceAccept: true,
                heldDelta: null,
                putBack: false,
                editCount: 0,
                editWindowStart: null,
              }
            : { status: "OK", needsAnchor: true },
      });
      sides.push(side.id);
      await stockEvent(tx, context, actor, key.id, {
        kind: decision === "ACCEPT" ? "ACCEPTED" : "REJECTED",
        side: item.side,
        agreedAfter: key.agreed,
      });
      await resolveRows(
        tx,
        context,
        actor,
        key.id,
        ["STOCK_HELD"],
        decision === "ACCEPT" ? "ACCEPTED" : "REJECTED",
        item.side,
      );
      await audit(
        tx,
        actor,
        actor.shop,
        context.workspaceId,
        decision === "ACCEPT" ? "STOCK_ACCEPTED" : "STOCK_REJECTED",
        "StockKey",
        key.id,
        { side: item.side, heldDelta: side.heldDelta },
      );
    }
    await ownerWindow(
      tx,
      context,
      items.map((i) => i.keyId),
    );
    await signalSides(tx, sides, "OWNER", context.now);
    return { decided: items.length };
  });
}
export const acceptStock = (actor: Actor, input: unknown) =>
  decideHeld(actor, input, "ACCEPT");
export const rejectStock = (actor: Actor, input: unknown) =>
  decideHeld(actor, input, "REJECT");

/**
 * Set both to N (4.5): `agreed = N`, holds cleared with an anchor. On BLOCKED_AMBIGUOUS
 * the op closes as not applied, since nothing can land past the key window; a stuck op
 * stays open, because Shopify may still run it.
 */
export async function setBothStock(actor: Actor, input: unknown) {
  const { keyId, quantity } = z
    .object({
      keyId: id,
      quantity: z.number().int().min(-1_000_000).max(1_000_000),
    })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const key = await ownKey(tx, context, keyId);
    if (key.state !== "ACTIVE")
      throw new DomainError(
        "KEY_NOT_ACTIVE",
        "This stock item is not syncing yet.",
        409,
      );
    for (const side of key.sides) {
      const data: Prisma.StockKeySideUpdateInput = { heldDelta: null };
      if (
        side.status.startsWith("HELD_") ||
        side.status === "LEDGER_INCONSISTENT"
      ) {
        data.status = "OK";
        data.needsAnchor = true;
      }
      // Any AMBIGUOUS op closes, also on a side an older Resume left OK.
      const op = side.openOpId
        ? await tx.stockOp.findUnique({ where: { id: side.openOpId } })
        : null;
      if (
        side.openOpId &&
        (side.status === "BLOCKED_AMBIGUOUS" || op?.status === "AMBIGUOUS")
      ) {
        if (op?.status === "AMBIGUOUS")
          await tx.stockOp.update({
            where: { id: op.id },
            data: {
              status: "ASSUMED_NOT_APPLIED",
              resolvedAt: context.now,
              resolvedBy: `${actor.shop}:${actor.userId}`,
            },
          });
        Object.assign(data, {
          status: "OK",
          needsAnchor: true,
          openOpId: null,
          epoch: { increment: 1 },
        });
      }
      await tx.stockKeySide.update({ where: { id: side.id }, data });
    }
    await tx.stockKey.update({
      where: { id: key.id },
      data: { agreed: quantity, oversold: quantity < 0 },
    });
    await stockEvent(tx, context, actor, key.id, {
      kind: "MANUAL",
      agreedAfter: quantity,
      note: "Set both",
    });
    await resolveRows(
      tx,
      context,
      actor,
      key.id,
      ["STOCK_HELD", "STOCK_AMBIGUOUS", "STOCK_STUCK", "STOCK_BOTH_INVALID"],
      "SET_BOTH",
    );
    await ownerWindow(tx, context, [key.id]);
    await signalSides(
      tx,
      key.sides.map((s) => s.id),
      "OWNER",
      context.now,
    );
    await markSettled(tx, key.id, context.now, context.automation.targetMode);
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      "STOCK_SET_BOTH",
      "StockKey",
      key.id,
      { quantity, before: key.agreed },
    );
    return { agreed: quantity };
  });
}

/** Leave it, on STOCK_BOTH_INVALID: resolves the row and changes no number. */
export async function leaveBothInvalid(actor: Actor, input: unknown) {
  const { conflictId } = z.object({ conflictId: id }).strict().parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const row = await tx.syncConflict.findFirst({
      where: {
        id: conflictId,
        workspaceId: context.workspaceId,
        code: "STOCK_BOTH_INVALID",
        status: "OPEN",
      },
    });
    if (!row)
      throw new DomainError("CONFLICT_NOT_FOUND", "Item not found.", 404);
    await tx.syncConflict.update({
      where: { id: row.id },
      data: {
        status: "RESOLVED",
        resolution: "LEAVE_IT",
        resolvedAt: context.now,
        resolvedBy: `${actor.shop}:${actor.userId}`,
      },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      "STOCK_LEFT_AS_IS",
      "SyncConflict",
      row.id,
    );
    return { resolved: true };
  });
}

/** The user errors a resend answers that leave its write open, other than CONCURRENT. */
const STOPPED_RUNNING = new Set([
  "ADJUST_QUANTITIES_FAILED",
  "SERVICE_UNAVAILABLE",
]);

/**
 * Landed or Did not land, on an ambiguous or stuck write (4.3, 4.5). "Did not land" is
 * offered on a stuck write only once a same-key resend stops answering that Shopify
 * still runs it, or past the key window, because answering it while Shopify still runs
 * the request can double a write.
 */
export async function answerStockWrite(actor: Actor, input: unknown) {
  const { keyId, side, landed } = z
    .object({ keyId: id, side: sideSchema, landed: z.boolean() })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const key = await ownKey(tx, context, keyId);
    const row = sideOf(key, side);
    const op = row.openOpId
      ? await tx.stockOp.findUnique({ where: { id: row.openOpId } })
      : null;
    const limits = stockLimits(context.automation.limits);
    const pastWindow =
      !!op &&
      context.now.getTime() - op.firstSentAt.getTime() >= limits.keyWindowMs;
    const stuck = op?.status === "SENT" && !!op.concurrentSince;
    if (
      !op ||
      !(
        op.status === "AMBIGUOUS" ||
        stuck ||
        (op.status === "SENT" && pastWindow)
      )
    )
      throw new DomainError(
        "NO_UNRESOLVED_WRITE",
        "There is no unresolved write to answer here.",
        409,
      );
    // Under the key window, only a same-key resend's own answer, other than
    // CONCURRENT, says Shopify stopped running it; a timeout or a throttle says nothing.
    if (
      !landed &&
      op.status === "SENT" &&
      !pastWindow &&
      !STOPPED_RUNNING.has(op.lastErrorCode ?? "")
    )
      throw new DomainError(
        "STILL_RUNNING",
        "Shopify still reports this write as running, or has not answered since, so it may yet land.",
        409,
      );
    await tx.stockOp.update({
      where: { id: op.id },
      data: {
        status: landed ? "ASSUMED_APPLIED" : "ASSUMED_NOT_APPLIED",
        resolvedAt: context.now,
        resolvedBy: `${actor.shop}:${actor.userId}`,
      },
    });
    await tx.stockKeySide.update({
      where: { id: row.id },
      data: {
        openOpId: null,
        epoch: { increment: 1 },
        ...(landed ? { seen: op.toQty } : {}),
        ...(row.status === "BLOCKED_AMBIGUOUS" ? { status: "OK" } : {}),
      },
    });
    await stockEvent(tx, context, actor, key.id, {
      kind: landed ? "APPLIED" : "REFUSED",
      side,
      opId: op.id,
      note: landed
        ? "A person answered: landed"
        : "A person answered: did not land",
    });
    await resolveRows(
      tx,
      context,
      actor,
      key.id,
      ["STOCK_AMBIGUOUS", "STOCK_STUCK"],
      landed ? "LANDED" : "NOT_LANDED",
    );
    await ownerWindow(tx, context, [key.id]);
    await signalSides(tx, [row.id], "OWNER", context.now);
    if (landed)
      await markSettled(tx, key.id, context.now, context.automation.targetMode);
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      landed ? "STOCK_WRITE_LANDED" : "STOCK_WRITE_NOT_LANDED",
      "StockOp",
      op.id,
      { side },
    );
    return { status: landed ? "ASSUMED_APPLIED" : "ASSUMED_NOT_APPLIED" };
  });
}

/**
 * Re-baseline one key with a winner (4.5); also "Use A's" and "Use B's" on a
 * HELD_BASELINE key. The chosen store wins: only the pair-wide Re-baseline makes a key
 * with a `seedSide` and no `settledAt` take that side.
 */
export async function rebaselineStockKey(actor: Actor, input: unknown) {
  const { keyId, winner } = z
    .object({ keyId: id, winner: sideSchema })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const key = await ownKey(tx, context, keyId);
    if (key.state !== "ACTIVE")
      throw new DomainError(
        "KEY_NOT_ACTIVE",
        "This stock item is not syncing yet.",
        409,
      );
    const from = winner;
    await tx.stockKey.update({
      where: { id: key.id },
      data: { rebaselineFrom: from },
    });
    for (const side of key.sides)
      if (!side.status.startsWith("BLOCKED_"))
        await tx.stockKeySide.update({
          where: { id: side.id },
          data: { status: "OK" },
        });
    await resolveRows(
      tx,
      context,
      actor,
      key.id,
      ["STOCK_HELD", "STOCK_BOTH_INVALID"],
      "REBASELINE",
    );
    await ownerWindow(tx, context, [key.id]);
    await signalSides(
      tx,
      key.sides.map((s) => s.id),
      "OWNER",
      context.now,
    );
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      "STOCK_REBASELINE",
      "StockKey",
      key.id,
      { winner: from },
    );
    return { winner: from };
  });
}

/**
 * Retry (4.5): a BLOCKED side goes back to OK and is read again; a SEED_BLOCKED key
 * seeds again now. If the same code returns, it blocks again.
 */
export async function retryStock(actor: Actor, input: unknown) {
  const { keyId, side } = z
    .object({ keyId: id, side: sideSchema.optional() })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const key = await ownKey(tx, context, keyId);
    if (key.state === "SEED_BLOCKED") {
      await tx.stockKey.update({
        where: { id: key.id },
        data: { wakeAt: context.now },
      });
    } else {
      const rows = key.sides.filter(
        (s) =>
          (!side || s.side === side) &&
          s.status.startsWith("BLOCKED_") &&
          s.status !== "BLOCKED_AMBIGUOUS",
      );
      if (!rows.length)
        throw new DomainError(
          "NOT_BLOCKED",
          "There is nothing to retry here.",
          409,
        );
      for (const row of rows)
        await tx.stockKeySide.update({
          where: { id: row.id },
          data: { status: "OK", refusedRun: 0 },
        });
      await signalSides(
        tx,
        rows.map((r) => r.id),
        "OWNER",
        context.now,
      );
    }
    await ownerWindow(tx, context, [key.id]);
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      "STOCK_RETRY",
      "StockKey",
      key.id,
      { side },
    );
    return { retried: true };
  });
}

/** Check now (4.5): both stores are read again, inside the key's own window. */
export async function checkStockNow(actor: Actor, input: unknown) {
  const { keyId } = z.object({ keyId: id }).strict().parse(input);
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const key = await ownKey(tx, context, keyId);
    await ownerWindow(tx, context, [key.id]);
    await signalSides(
      tx,
      key.sides.filter((s) => !s.retiredAt).map((s) => s.id),
      "OWNER",
      context.now,
    );
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      "STOCK_CHECK_NOW",
      "StockKey",
      key.id,
    );
    return { signalled: key.sides.length };
  });
}

/**
 * Switch this pair to CLAMP, on the row of a FAILED write whose `toQty` is below zero
 * while the pair mirrors (4.5).
 */
export async function switchPairToClamp(actor: Actor, input: unknown) {
  const { opId } = z.object({ opId: id }).strict().parse(input);
  const done = await serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const op = await tx.stockOp.findFirst({
      where: { id: opId, workspaceId: context.workspaceId },
    });
    if (!op)
      throw new DomainError("STOCK_OP_NOT_FOUND", "Write not found.", 404);
    if (
      op.status !== "FAILED" ||
      op.toQty >= 0 ||
      context.automation.targetMode !== "MIRROR"
    )
      throw new DomainError(
        "CLAMP_NOT_OFFERED",
        "Only a refused write below zero on a mirroring pair offers this.",
        409,
      );
    await tx.pairAutomation.update({
      where: { id: context.automation.id },
      data: { targetMode: "CLAMP" },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      "STOCK_TARGET_CLAMP",
      "PairAutomation",
      context.automation.id,
      { opId },
    );
    return context.automation;
  });
  // Every side is signalled after the commit, 1,000 keys a transaction.
  const signalled = await signalPairSides(done, "OWNER");
  return { targetMode: "CLAMP", signalled };
}

/**
 * Clear a stock stop (4.5). "These are real" counts the held differences, with the pair
 * stop unable to fire again for 10 minutes. "Put them back" marks every live side of
 * the stop's store: its next read rejects a change that is not an order, however long
 * it stays unread, and puts that store back to `agreed`.
 */
export async function clearStockStop(actor: Actor, input: unknown) {
  const { choice } = z
    .object({ choice: z.enum(["REAL", "PUT_BACK"]) })
    .strict()
    .parse(input);
  const done = await serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const { automation, now } = context;
    if (!automation.stockStop)
      throw new DomainError("NO_STOCK_STOP", "Stock is not stopped.", 409);
    const limits = stockLimits(automation.limits);
    if (choice === "PUT_BACK" && automation.stockStopSide)
      await tx.$executeRaw`
        UPDATE "StockKeySide" s SET "putBack" = true
        FROM "StockKey" k
        WHERE k.id = s."stockKeyId" AND k."storePairId" = ${context.pair.id}
          AND k.state <> 'RETIRED' AND s."retiredAt" IS NULL
          AND s.side = ${automation.stockStopSide}`;
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: {
        stockStop: null,
        stockStopSide: null,
        recoveryUntil: new Date(now.getTime() + limits.recoveryWindowMs),
      },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      context.workspaceId,
      choice === "REAL" ? "STOCK_STOP_REAL" : "STOCK_STOP_PUT_BACK",
      "PairAutomation",
      automation.id,
      { side: automation.stockStopSide, stop: automation.stockStop },
    );
    return automation;
  });
  const signalled = await signalPairSides(done, "OWNER");
  return { cleared: true, signalled };
}
