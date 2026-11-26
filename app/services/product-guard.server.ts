import { Prisma, type PairAutomation, type StorePair } from "@prisma/client";
import {
  bucketStart,
  effectiveLimit,
  holdKey,
  pairWindows,
  readHolds,
  type GuardCounts,
  type GuardKind,
  type Hold,
  type StopKind,
} from "../domain/guard-limits";
import { shopOfSide, type Side } from "../domain/sides";

type Tx = Prisma.TransactionClient;

/**
 * The product guard (WPAS-v2 section 11). Before a write, one short transaction locks
 * the pair's automation row, sums each kind's rolling window from the 5-minute
 * GuardCounter buckets and reserves units, so several workers cannot overshoot. Over the
 * limit it records the hold in PairAutomation.holds, audits it and refuses: only that
 * kind stops, from that side, and the rest of the pass runs.
 */

/** The pair's automation row, locked for this transaction. */
export async function lockAutomation(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "PairAutomation" WHERE id = ${id} FOR UPDATE`;
  return tx.pairAutomation.findUniqueOrThrow({ where: { id } });
}

/** n: the pair's ACTIVE links. */
export function activeLinks(tx: Tx, workspaceId: string, pair: StorePair) {
  const shops = [pair.sourceShop, pair.targetShop];
  return tx.productMapping.count({
    where: {
      workspaceId,
      state: "ACTIVE",
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
    },
  });
}

/** The pair's ACTIVE variant rows of ACTIVE links. */
export function activeVariants(tx: Tx, workspaceId: string, pair: StorePair) {
  const shops = [pair.sourceShop, pair.targetShop];
  return tx.variantMapping.count({
    where: {
      workspaceId,
      state: "ACTIVE",
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      productMapping: { state: "ACTIVE" },
    },
  });
}

export type Reservation = { kind: GuardKind; side: Side; units: number };

/**
 * Reserves units for each kind, or holds it. `automation` must be locked by this
 * transaction. Returns the kinds refused, as `kind:side` keys; a kind already held is
 * refused without counting, even for a reservation of 0 units (a link the window has
 * already counted).
 */
export async function reserveGuard(
  tx: Tx,
  input: {
    automation: PairAutomation;
    pair: StorePair;
    reservations: Reservation[];
    linkId: string;
    /** Counts besides n that a kind's limit reads: active images for image removals. */
    counts?: Partial<GuardCounts>;
  },
  now: Date,
) {
  const { automation, pair } = input;
  const holds = readHolds(automation.holds);
  const refused = new Set<string>();
  let changed = false;
  let links: number | undefined;
  let variants: number | undefined;
  for (const { kind, side, units } of input.reservations) {
    const key = holdKey(kind, side);
    const hold = holds[key];
    if (units <= 0 && !hold?.held) continue;
    if (hold?.held) {
      // The hold counts what it holds and names the links, for the owner's choice.
      holds[key] = {
        ...hold,
        count: (hold.count ?? 0) + units,
        links: [...new Set([...(hold.links ?? []), input.linkId])],
      };
      changed = true;
      refused.add(key);
      continue;
    }
    links ??= await activeLinks(tx, automation.workspaceId, pair);
    // Prices and variant removals scale with the pair's active variants (package 5);
    // image removals read the active images the caller counts (package 6).
    if (kind === "PRICES" || kind === "VARIANT_REMOVALS")
      variants ??= await activeVariants(tx, automation.workspaceId, pair);
    const windows = pairWindows(
      kind,
      { ...input.counts, links, variants },
      automation.limits,
    );
    let over: { count: number; limit: number } | null = null;
    for (const window of windows) {
      const since = bucketStart(new Date(now.getTime() - window.windowMs));
      const sum = await tx.guardCounter.aggregate({
        where: {
          workspaceId: automation.workspaceId,
          kind,
          side,
          bucketStart: { gte: since },
        },
        _sum: { count: true },
      });
      const count = (sum._sum.count ?? 0) + units;
      const limit = effectiveLimit(window.limit, hold, now);
      if (count > limit) {
        over = { count, limit };
        break;
      }
    }
    if (over) {
      holds[key] = {
        held: true,
        since: now.toISOString(),
        count: over.count,
        limit: over.limit,
        links: [input.linkId],
      };
      changed = true;
      refused.add(key);
      await tx.auditEvent.create({
        data: {
          actor: "system:guard",
          shopDomain: shopOfSide(pair, side),
          workspaceId: automation.workspaceId,
          action: "GUARD_HOLD",
          resourceType: "PairAutomation",
          resourceId: automation.id,
          details: { kind, side, ...over, link: input.linkId },
        },
      });
      continue;
    }
    const bucket = bucketStart(now);
    await tx.guardCounter.upsert({
      where: {
        workspaceId_kind_side_bucketStart: {
          workspaceId: automation.workspaceId,
          kind,
          side,
          bucketStart: bucket,
        },
      },
      create: {
        workspaceId: automation.workspaceId,
        kind,
        side,
        bucketStart: bucket,
        count: units,
      },
      update: { count: { increment: units } },
    });
  }
  if (changed)
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { holds: holds as Prisma.InputJsonObject },
    });
  return refused;
}

/** A hold that stops everything from one side: a wiped store, or a store that answered for another. */
export async function holdSide(
  tx: Tx,
  input: {
    automationId: string;
    pair: StorePair;
    kind: StopKind;
    side: Side;
    details: Record<string, unknown>;
  },
  now: Date,
) {
  const automation = await lockAutomation(tx, input.automationId);
  const holds = readHolds(automation.holds);
  const key = holdKey(input.kind, input.side);
  const current = holds[key];
  // Held already, or let through by the owner within the hour.
  if (
    current?.held ||
    (current?.allowanceUntil && Date.parse(current.allowanceUntil) > now.getTime())
  )
    return false;
  holds[key] = { held: true, since: now.toISOString(), ...input.details };
  await tx.pairAutomation.update({
    where: { id: automation.id },
    data: { holds: holds as Prisma.InputJsonObject },
  });
  await tx.auditEvent.create({
    data: {
      actor: "system:guard",
      shopDomain: shopOfSide(input.pair, input.side),
      workspaceId: automation.workspaceId,
      action: "GUARD_HOLD",
      resourceType: "PairAutomation",
      resourceId: automation.id,
      details: {
        kind: input.kind,
        side: input.side,
        ...input.details,
      } as Prisma.InputJsonObject,
    },
  });
  return true;
}

/** Whether everything from this side is stopped. */
export function sideStopped(holds: Record<string, Hold>, side: Side) {
  return (
    !!holds[holdKey("WIPED", side)]?.held ||
    !!holds[holdKey("SHOP_MISMATCH", side)]?.held
  );
}
