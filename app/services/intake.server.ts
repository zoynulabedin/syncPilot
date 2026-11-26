import { randomUUID } from "node:crypto";
import {
  Prisma,
  type PairAutomation,
  type StorePair,
  type WebhookEvent,
} from "@prisma/client";
import prisma from "../db.server";
import {
  productSides,
  sideOfShop,
  variantSides,
  type Side,
} from "../domain/sides";
import { databaseNow } from "./database-clock.server";
import { logger } from "./logger.server";

type Tx = Prisma.TransactionClient;

/**
 * Intake (WPAS-v2 sections 4.2 and 6), which replaces the old dispatch: a delivery is
 * only a signal. A stock delivery raises the signal on the stock key's side, a product
 * delivery marks its product dirty, and a sale on a linked product is told apart by its
 * hashes and needs no call to Shopify. Nothing here reads Shopify or queues a job.
 */
export const INTAKE_BATCH = 25;
/**
 * An event that fails alone this often is set FAILED rather than retried forever. Only
 * its own errors count, the kind that repeat the same way; the database's do not.
 */
const MAX_INTAKE_ATTEMPTS = 5;
/** Prisma's codes for a database that is unreachable, busy or out of connections. */
const PASSING_PRISMA_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "P2028",
  "P2034",
  "P2037",
]);
/**
 * SQLSTATEs that pass with time: connection loss (08), serialization failure, deadlock,
 * too many connections, lock not available, statement timeout, and a server shutting
 * down or starting.
 */
const PASSING_SQLSTATES =
  /^(08[0-9A-Z]{3}|40001|40P01|53300|55P03|57014|57P0[123])$/;

/**
 * Whether an error is the database's rather than the event's. A raw query's failure
 * carries its SQLSTATE in `meta.code` (P2010); any other query's carries it only in the
 * message of an unknown request error.
 */
export function isInfrastructureError(error: unknown) {
  if (error instanceof Prisma.PrismaClientInitializationError) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (PASSING_PRISMA_CODES.has(error.code)) return true;
    const state = (error.meta as { code?: unknown } | undefined)?.code;
    return typeof state === "string" && PASSING_SQLSTATES.test(state);
  }
  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    const state = /PostgresError \{ code: "([0-9A-Z]{5})"/.exec(
      error.message,
    )?.[1];
    return !!state && PASSING_SQLSTATES.test(state);
  }
  return false;
}
/** Debounce of a dirty product: 5 s after the latest delivery, at most 60 s after the first. */
const DIRTY_SETTLE_MS = 5_000;
const DIRTY_CAP_MS = 60_000;
/** A webhook wakes its key a quarter second later, so a burst is read once. */
const WEBHOOK_WAKE_MS = 250;
/** Ids per statement when signalling, well under PostgreSQL's bind limit. */
export const SIGNAL_CHUNK = 1000;

export type Signal = "WEBHOOK" | "SWEEP" | "VERIFY" | "RECOVERY" | "OWNER";
type Decision = {
  status: "PROCESSED" | "IGNORED";
  outcome: string;
  lastError?: string;
};
type Context = {
  workspaceId: string;
  pair: StorePair;
  automation: PairAutomation;
  side: Side;
};
const ignored = (outcome: string, lastError?: string): Decision => ({
  status: "IGNORED",
  outcome,
  lastError,
});
const processed = (outcome: string): Decision => ({
  status: "PROCESSED",
  outcome,
});

/**
 * Raises the signal on these sides: `signalSeq + 1`, who signalled, the newest signed
 * time, and the key woken no later than `wakeInMs` from now. Keys are locked first,
 * then sides, each by id, as everything that changes them does.
 */
export async function signalSides(
  tx: Tx,
  sideIds: string[],
  signal: Signal,
  now: Date,
  options: { signedUpdatedAt?: Date | null; wakeInMs?: number } = {},
): Promise<number> {
  if (!sideIds.length) return 0;
  const ids = [...new Set(sideIds)].sort();
  // PostgreSQL takes at most 32,767 bind parameters a statement: 1,000 ids at a time.
  if (ids.length > SIGNAL_CHUNK) {
    let signalled = 0;
    for (let at = 0; at < ids.length; at += SIGNAL_CHUNK)
      signalled += await signalSides(
        tx,
        ids.slice(at, at + SIGNAL_CHUNK),
        signal,
        now,
        options,
      );
    return signalled;
  }
  const sides = await tx.$queryRaw<{ id: string; stockKeyId: string }[]>`
    SELECT id, "stockKeyId" FROM "StockKeySide" WHERE id IN (${Prisma.join(ids)})`;
  const keys = [...new Set(sides.map((side) => side.stockKeyId))].sort();
  if (!keys.length) return 0;
  await tx.$queryRaw`SELECT id FROM "StockKey" WHERE id IN (${Prisma.join(keys)}) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "StockKeySide" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  const signed = options.signedUpdatedAt ?? null;
  await tx.$executeRaw`
    UPDATE "StockKeySide" SET
      "signalSeq" = "signalSeq" + 1,
      "lastSignal" = ${signal},
      "signalUpdatedAt" = CASE WHEN ${signed}::timestamp IS NULL THEN "signalUpdatedAt"
        ELSE GREATEST("signalUpdatedAt", ${signed}::timestamp) END
    WHERE id IN (${Prisma.join(ids)})`;
  const wakeAt = new Date(now.getTime() + (options.wakeInMs ?? 0));
  await tx.$executeRaw`
    UPDATE "StockKey" SET "wakeAt" = LEAST("wakeAt", ${wakeAt}::timestamp), "updatedAt" = ${now}::timestamp
    WHERE id IN (${Prisma.join(keys)})`;
  return sides.length;
}

/**
 * One dirty row per product and store: `version + 1`, ready 5 s after the latest
 * delivery but no later than 60 s after the first unprocessed one, or at once. A row
 * already due stays due.
 */
export async function markDirty(
  tx: Tx,
  row: {
    workspaceId: string;
    shopDomain: string;
    gid: string;
    productMappingId: string | null;
    immediate?: boolean;
    source?: string;
  },
  now: Date,
) {
  const immediate = !!row.immediate;
  const settle = new Date(now.getTime() + DIRTY_SETTLE_MS);
  await tx.$executeRaw`
    INSERT INTO "DirtyResource" ("id","workspaceId","shopDomain","kind","gid","productMappingId",
      "version","processedVersion","queuedVersion","firstSeenAt","lastSeenAt","nextRunAt","source")
    VALUES (${randomUUID()}, ${row.workspaceId}, ${row.shopDomain}, 'PRODUCT', ${row.gid},
      ${row.productMappingId}, 1, 0, 0, ${now}::timestamp, ${now}::timestamp,
      ${immediate ? now : settle}::timestamp, ${row.source ?? "WEBHOOK"})
    ON CONFLICT ("shopDomain","kind","gid") DO UPDATE SET
      "version" = "DirtyResource"."version" + 1,
      "workspaceId" = EXCLUDED."workspaceId",
      "productMappingId" = COALESCE(EXCLUDED."productMappingId", "DirtyResource"."productMappingId"),
      "firstSeenAt" = CASE WHEN "DirtyResource"."version" <= "DirtyResource"."processedVersion"
        THEN EXCLUDED."firstSeenAt" ELSE "DirtyResource"."firstSeenAt" END,
      "lastSeenAt" = EXCLUDED."lastSeenAt",
      "nextRunAt" = CASE
        WHEN ${immediate} THEN EXCLUDED."lastSeenAt"
        WHEN "DirtyResource"."version" > "DirtyResource"."processedVersion"
          AND "DirtyResource"."nextRunAt" <= EXCLUDED."lastSeenAt" THEN "DirtyResource"."nextRunAt"
        WHEN "DirtyResource"."version" <= "DirtyResource"."processedVersion" THEN EXCLUDED."nextRunAt"
        ELSE LEAST("DirtyResource"."firstSeenAt" + ${`${DIRTY_CAP_MS} milliseconds`}::interval, EXCLUDED."nextRunAt")
      END`;
}

/** The pair this shop syncs in, scoped to its current workspace; none means not syncing. */
async function contextOf(
  tx: Tx,
  shop: string,
  cache: Map<string, Context | Decision>,
): Promise<Context | Decision> {
  const cached = cache.get(shop);
  if (cached) return cached;
  const decide = async (): Promise<Context | Decision> => {
    const connection = await tx.shopConnection.findUnique({
      where: { shopDomain: shop },
    });
    if (
      !connection ||
      connection.status !== "CONNECTED" ||
      connection.uninstalledAt
    )
      return ignored("UNINSTALLED", "UNINSTALLED");
    if (!connection.workspaceId) return ignored("NOT_SYNCING");
    const pair = await tx.storePair.findFirst({
      where: {
        workspaceId: connection.workspaceId,
        status: "VERIFIED",
        OR: [{ sourceShop: shop }, { targetShop: shop }],
      },
    });
    if (!pair) return ignored("NOT_SYNCING");
    const automation = await tx.pairAutomation.findUnique({
      where: { storePairId: pair.id },
    });
    if (
      !automation ||
      automation.workspaceId !== connection.workspaceId ||
      automation.status === "OFF"
    )
      return ignored("NOT_SYNCING");
    return {
      workspaceId: connection.workspaceId,
      pair,
      automation,
      side: sideOfShop(pair, shop),
    };
  };
  const result = await decide();
  cache.set(shop, result);
  return result;
}
const isDecision = (value: Context | Decision): value is Decision =>
  "status" in value;

const pairShops = (pair: StorePair) => [pair.sourceShop, pair.targetShop];

/** Live sides of this pair at a store level, or of an item at every location. */
async function liveSides(
  tx: Tx,
  ctx: Context,
  shop: string,
  items: string[],
  locationGid?: string,
) {
  if (!items.length) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM "StockKeySide" s JOIN "StockKey" k ON k.id = s."stockKeyId"
    WHERE s."shopDomain" = ${shop} AND s."itemGid" IN (${Prisma.join(items)})
      AND s."retiredAt" IS NULL AND k."workspaceId" = ${ctx.workspaceId}
      AND k."storePairId" = ${ctx.pair.id}
      ${locationGid ? Prisma.sql`AND s."locationGid" = ${locationGid}` : Prisma.empty}`;
  return rows.map((row) => row.id);
}

/** The active variant row holding this item on this shop's side, with its link. */
async function variantOfItem(tx: Tx, ctx: Context, shop: string, item: string) {
  return tx.variantMapping.findFirst({
    where: {
      workspaceId: ctx.workspaceId,
      state: "ACTIVE",
      sourceShopDomain: { in: pairShops(ctx.pair) },
      targetShopDomain: { in: pairShops(ctx.pair) },
      OR: [
        { sourceShopDomain: shop, sourceInventoryGid: item },
        { targetShopDomain: shop, targetInventoryGid: item },
      ],
    },
    include: { productMapping: true },
    orderBy: { createdAt: "asc" },
  });
}

/** The product a variant row's item belongs to on this side, through its link if any. */
async function productOfVariant(
  tx: Tx,
  ctx: Context,
  variant: NonNullable<Awaited<ReturnType<typeof variantOfItem>>>,
) {
  const link = variant.productMapping;
  if (link && link.workspaceId === ctx.workspaceId) {
    const gid = productSides(link, ctx.pair)[ctx.side].productGid;
    if (gid) return { gid, productMappingId: link.id };
  }
  const variantGid = variantSides(variant, ctx.pair)[ctx.side].variantGid;
  const snapshot = await tx.variantSnapshot.findUnique({
    where: {
      shopDomain_variantGid: {
        shopDomain:
          ctx.side === "A" ? ctx.pair.sourceShop : ctx.pair.targetShop,
        variantGid,
      },
    },
  });
  return snapshot ? { gid: snapshot.productGid, productMappingId: null } : null;
}

async function locationMapped(tx: Tx, ctx: Context, shop: string, gid: string) {
  return !!(await tx.locationMapping.findFirst({
    where: {
      workspaceId: ctx.workspaceId,
      sourceShopDomain: { in: pairShops(ctx.pair) },
      targetShopDomain: { in: pairShops(ctx.pair) },
      OR: [
        { sourceShopDomain: shop, sourceLocationGid: gid },
        { targetShopDomain: shop, targetLocationGid: gid },
      ],
    },
    select: { id: true },
  }));
}

/** inventory_levels/update: one level, with the body's signed time. */
async function stockLevel(
  tx: Tx,
  ctx: Context,
  event: WebhookEvent,
  now: Date,
): Promise<Decision> {
  const item = event.resourceId,
    location = event.locationGid;
  if (!item || !location) return ignored("UNREADABLE");
  const sides = await liveSides(tx, ctx, event.shopDomain, [item], location);
  if (sides.length) {
    await signalSides(tx, sides, "WEBHOOK", now, {
      signedUpdatedAt: event.signedUpdatedAt,
      wakeInMs: WEBHOOK_WAKE_MS,
    });
    return processed("STOCK_SIGNAL");
  }
  // No key yet: a linked variant at a mapped location gets one from its product's pass.
  // Nothing is lost, because a link reads live.
  const variant = await variantOfItem(tx, ctx, event.shopDomain, item);
  if (variant && (await locationMapped(tx, ctx, event.shopDomain, location))) {
    const product = await productOfVariant(tx, ctx, variant);
    if (product) {
      await markDirty(
        tx,
        {
          workspaceId: ctx.workspaceId,
          shopDomain: event.shopDomain,
          gid: product.gid,
          productMappingId: product.productMappingId,
        },
        now,
      );
      return processed("DIRTY");
    }
  }
  return ignored("UNMAPPED");
}

/**
 * inventory_items/update: every live side of the item, with no time, and the product's
 * dirty row, because tracked, requires_shipping and weight have no other signal.
 */
async function stockItem(
  tx: Tx,
  ctx: Context,
  event: WebhookEvent,
  now: Date,
): Promise<Decision> {
  const item = event.resourceId;
  if (!item) return ignored("UNREADABLE");
  const sides = await liveSides(tx, ctx, event.shopDomain, [item]);
  await signalSides(tx, sides, "WEBHOOK", now, { wakeInMs: WEBHOOK_WAKE_MS });
  const variant = await variantOfItem(tx, ctx, event.shopDomain, item);
  const product = variant ? await productOfVariant(tx, ctx, variant) : null;
  if (product)
    await markDirty(
      tx,
      {
        workspaceId: ctx.workspaceId,
        shopDomain: event.shopDomain,
        gid: product.gid,
        productMappingId: product.productMappingId,
      },
      now,
    );
  if (sides.length) return processed("STOCK_SIGNAL");
  return product ? processed("DIRTY") : ignored("UNMAPPED");
}

/** The link holding this product on this shop's side, or one that retired the GID. */
async function linkOf(tx: Tx, ctx: Context, shop: string, gid: string) {
  const scope = {
    workspaceId: ctx.workspaceId,
    sourceShopDomain: { in: pairShops(ctx.pair) },
    targetShopDomain: { in: pairShops(ctx.pair) },
  };
  const link = await tx.productMapping.findFirst({
    where: {
      ...scope,
      OR: [
        { sourceShopDomain: shop, sourceProductGid: gid },
        { targetShopDomain: shop, targetProductGid: gid },
      ],
    },
  });
  if (link) return { link, retired: false };
  const retired = await tx.productMapping.findFirst({
    where: {
      ...scope,
      OR: [{ sourceShopDomain: shop }, { targetShopDomain: shop }],
      retiredGids: { array_contains: [gid] },
    },
  });
  return retired ? { link: retired, retired: true } : null;
}

/** Stock signal for every live side of a linked product's variants on this shop. */
async function signalProductStock(
  tx: Tx,
  ctx: Context,
  shop: string,
  productMappingId: string,
  now: Date,
) {
  const variants = await tx.variantMapping.findMany({
    where: { productMappingId, workspaceId: ctx.workspaceId, state: "ACTIVE" },
  });
  const items = variants
    .map((variant) => variantSides(variant, ctx.pair)[ctx.side].inventoryGid)
    .filter((item): item is string => !!item);
  const sides = await liveSides(tx, ctx, shop, items);
  return signalSides(tx, sides, "WEBHOOK", now, { wakeInMs: WEBHOOK_WAKE_MS });
}

const STOPPED_LINKS = new Set(["UNLINKED", "EXCLUDED", "ABANDONED"]);
const WAITING_FOR_COPY = new Set(["QUEUED", "COPYING"]);

/** products/create, products/update and products/delete. */
async function product(
  tx: Tx,
  ctx: Context,
  event: WebhookEvent,
  now: Date,
): Promise<Decision> {
  const gid = event.resourceId;
  if (!gid) return ignored("UNREADABLE");
  const deleted = event.topic === "PRODUCTS_DELETE";
  const dirty = (productMappingId: string | null) =>
    markDirty(
      tx,
      {
        workspaceId: ctx.workspaceId,
        shopDomain: event.shopDomain,
        gid,
        productMappingId,
        immediate: deleted,
      },
      now,
    );
  const found = await linkOf(tx, ctx, event.shopDomain, gid);
  if (!found) {
    // Kept for COPY_MAYBE_DELETED (5.2 e). A new product waits for NEW_PRODUCT.
    if (deleted) return processed("UNKNOWN_PRODUCT");
    await dirty(null);
    return processed("DIRTY");
  }
  const { link, retired } = found;
  // A GID the link no longer holds belongs to no product this app syncs.
  if (retired) return ignored("RETIRED_GID");
  if (link.state === "DELETED") return ignored("TOMBSTONE");
  if (STOPPED_LINKS.has(link.state)) return ignored(link.state);
  const oneGid = !link.sourceProductGid || !link.targetProductGid;
  if (
    WAITING_FOR_COPY.has(link.state) ||
    ((link.state === "FAILED" || link.state === "HELD") && oneGid)
  ) {
    // The dirty row waits for the copy to resolve.
    await dirty(link.id);
    return processed("DIRTY");
  }
  const linkSide = await tx.linkSide.findUnique({
    where: {
      productMappingId_side: { productMappingId: link.id, side: ctx.side },
    },
  });
  if (!linkSide) return ignored("NOT_LINKED");
  if (deleted) {
    await dirty(link.id);
    return processed("DIRTY");
  }
  const { catalogHash, stockHash, signedUpdatedAt } = event;
  const current =
    !!signedUpdatedAt &&
    (!linkSide.lastDeliveryUpdatedAt ||
      signedUpdatedAt >= linkSide.lastDeliveryUpdatedAt);
  const sale =
    !!catalogHash &&
    catalogHash === linkSide.lastCatalogHash &&
    !!stockHash &&
    !!linkSide.lastStockHash &&
    stockHash !== linkSide.lastStockHash;
  // Stock moved, or this delivery cannot show it did not: one read costs little.
  const stockMoved =
    !stockHash ||
    !linkSide.lastStockHash ||
    stockHash !== linkSide.lastStockHash;
  if (current)
    await tx.linkSide.update({
      where: { id: linkSide.id },
      data: {
        lastCatalogHash: catalogHash,
        lastStockHash: stockHash,
        lastDeliveryUpdatedAt: signedUpdatedAt,
      },
    });
  if (stockMoved)
    await signalProductStock(tx, ctx, event.shopDomain, link.id, now);
  if (sale) return processed("NO_CATALOG_CHANGE");
  await dirty(link.id);
  return processed("DIRTY");
}

async function decide(
  tx: Tx,
  event: WebhookEvent,
  now: Date,
  cache: Map<string, Context | Decision>,
): Promise<Decision> {
  const ctx = await contextOf(tx, event.shopDomain, cache);
  if (isDecision(ctx)) return ctx;
  switch (event.topic) {
    case "INVENTORY_LEVELS_UPDATE":
      return stockLevel(tx, ctx, event, now);
    case "INVENTORY_ITEMS_UPDATE":
      return stockItem(tx, ctx, event, now);
    case "PRODUCTS_CREATE":
    case "PRODUCTS_UPDATE":
    case "PRODUCTS_DELETE":
      return product(tx, ctx, event, now);
    default:
      return ignored("UNSUPPORTED_TOPIC");
  }
}

async function intakeEvent(
  tx: Tx,
  id: string,
  cache: Map<string, Context | Decision>,
) {
  const event = await tx.webhookEvent.findUniqueOrThrow({ where: { id } });
  const now = await databaseNow(tx);
  const result = await decide(tx, event, now, cache);
  await tx.webhookEvent.update({
    where: { id },
    data: {
      status: result.status,
      outcome: result.outcome,
      lastError: result.lastError ?? null,
      processedAt: now,
      attempts: { increment: 1 },
    },
  });
}

/**
 * One batch of received deliveries in one transaction, SKIP LOCKED so two workers
 * share the inbox. A batch that fails is retried one event at a time, so one bad
 * event cannot hold the rest back.
 */
export async function runIntakeOnce(limit = INTAKE_BATCH) {
  try {
    const count = await prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "WebhookEvent" WHERE status = 'RECEIVED'
          ORDER BY "receivedAt", id FOR UPDATE SKIP LOCKED LIMIT ${limit}`;
        const cache = new Map<string, Context | Decision>();
        for (const row of rows) await intakeEvent(tx, row.id, cache);
        return rows.length;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    return { processed: count, more: count === limit };
  } catch {
    return intakeOneByOne(limit);
  }
}

async function intakeOneByOne(limit: number) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "WebhookEvent" WHERE status = 'RECEIVED'
    ORDER BY "receivedAt", id LIMIT ${limit}`;
  let count = 0;
  for (const { id } of rows) {
    try {
      const done = await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "WebhookEvent" WHERE id = ${id} AND status = 'RECEIVED'
          FOR UPDATE SKIP LOCKED`;
        if (!locked.length) return false;
        await intakeEvent(tx, id, new Map());
        return true;
      });
      if (done) count++;
    } catch (error) {
      // The database failing, not the event: it stays RECEIVED with no attempt used, and
      // the error ends this pass, so the worker's dependency backoff waits it out.
      if (isInfrastructureError(error)) {
        logger.warn(
          { eventId: id, code: "INTAKE_DEFERRED" },
          "Webhook intake waits for the database",
        );
        throw error;
      }
      const message =
        error instanceof Error ? error.message.slice(0, 500) : "UNKNOWN";
      const failed = await prisma.webhookEvent.updateManyAndReturn({
        where: { id, status: "RECEIVED" },
        data: {
          attempts: { increment: 1 },
          lastError: `INTAKE_FAILED: ${message}`,
        },
        select: { attempts: true },
      });
      if ((failed[0]?.attempts ?? 0) >= MAX_INTAKE_ATTEMPTS)
        await prisma.webhookEvent.updateMany({
          where: { id, status: "RECEIVED" },
          data: {
            status: "FAILED",
            outcome: "INTAKE_FAILED",
            processedAt: await databaseNow(),
          },
        });
      logger.warn(
        { eventId: id, code: "INTAKE_FAILED" },
        "Webhook intake failed",
      );
      count++;
    }
  }
  return { processed: count, more: rows.length === limit };
}
