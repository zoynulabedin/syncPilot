import {
  Prisma,
  type PairAutomation,
  type ProductArchive,
  type ProductMapping,
  type StorePair,
  type SyncJob,
} from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import {
  ALLOWANCE_MS,
  allowanceFor,
  holdKey,
  readHolds,
} from "../domain/guard-limits";
import {
  PRODUCT_OPERATION_QUERY,
  PRODUCT_PUBLICATIONS_QUERY,
} from "../domain/first-copy-operations";
import { DomainError } from "../domain/guards";
import {
  jobKeys,
  jobTrigger,
  LANES,
  type JobTrigger,
} from "../domain/job-operations";
import { PRODUCT_FIELD_NAMES, sameValue } from "../domain/product-merge";
import {
  ITEM_LEVELS_QUERY,
  PRODUCT_DELETE_MUTATION,
  PRODUCT_MEDIA_PAGE,
  PRODUCT_MEDIA_QUERY,
} from "../domain/product-operations";
import { jobMode, pausedByOwner } from "../domain/run-mode";
import {
  otherSide,
  productSides,
  shopOfSide,
  sideOfShop,
  type Side,
} from "../domain/sides";
import { SyncError } from "../domain/sync";
import {
  PRODUCT_VARIANTS_PAGE,
  PRODUCT_VARIANTS_QUERY,
} from "../domain/sync-operations";
import { writeGates, type Switches } from "../domain/write-gates";
import { requireWorkspace, type Actor } from "./authorization.server";
import { databaseNow } from "./database-clock.server";
import { audit, ownerPair } from "./pair-controls.server";
import {
  holdSide,
  lockAutomation,
  reserveGuard,
  sideStopped,
} from "./product-guard.server";
import {
  linkProductSides,
  linkVariants,
  readProductLink,
} from "./product-links.server";
import {
  ShopMismatch,
  productGone,
  readProductCore,
  type LiveProduct,
} from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import { liveKeysOf, retireKeys } from "./stock-lane.server";
import {
  STOPPED,
  jobHandlers,
  queueJob,
  stopBeforeWrite,
} from "./sync-engine.server";

/**
 * Deletes (WPAS-v2 5.5, section 11's delete rows, section 9's delete controls). A product
 * gone from one store is proven gone with that store's own token, waits out a grace, and
 * is then deleted from the other store only when the delete switch and the approval of
 * its direction were both on when it was seen and are both on now; otherwise it holds as
 * DELETE_HELD, which only Delete now or Keep it ends. The last copy goes to the archive
 * before any write. Every stage decides from live reads, never from the delivery alone.
 */

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;
const MINUTE = 60_000;
const SIDES = ["A", "B"] as const;
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
const actorKey = (actor: Actor) => `${actor.shop}:${actor.userId}`;

/** The grace: 10 minutes by default, 5 minutes to 24 hours, never zero (5.5 stage 1). */
export const GRACE = { default: 10, min: 5, max: 24 * 60 } as const;
export const graceMinutesOf = (
  automation: Pick<PairAutomation, "graceMinutes">,
) =>
  Math.min(
    GRACE.max,
    Math.max(GRACE.min, Math.floor(automation.graceMinutes || GRACE.default)),
  );
/** An asynchronous delete still running is waited for this long before stage 3 again. */
export const ASYNC_DELETE_WAIT_MS = 10 * MINUTE;
/** A delete is sent asynchronously above these, the copy's first guesses (5.2 f, T15). */
const ASYNC_VARIANTS = 100;
const ASYNC_MEDIA = 20;
/** A held kind or a stopped side is looked at again this often. */
const HELD_RECHECK_MS = 5 * MINUTE;
const STILL_THERE_MS = MINUTE;

/** Archive rows of a delete still in progress. */
const LIVE_ARCHIVE = ["WAITING", "SAVED", "HELD"];

/** Test-only crash points between the effects of a delete. */
export const deleteHooks: {
  effect?: (
    point: "intent-committed" | "mutation-returned" | "applied",
  ) => void | Promise<void>;
} = {};

// ---- Directions and gates ----

/** "A_TO_B": deletes in store A reach store B (PairAutomation.deleteAtoB). */
export type Direction = "A_TO_B" | "B_TO_A";
const DIRECTIONS = ["A_TO_B", "B_TO_A"] as const;
/** A delete seen on side S travels from S to the other store. */
export const directionOf = (deletedSide: Side): Direction =>
  deletedSide === "A" ? "A_TO_B" : "B_TO_A";
const losingSide = (direction: Direction): Side =>
  direction === "A_TO_B" ? "B" : "A";
const approvalOf = (
  automation: Pick<PairAutomation, "deleteAtoB" | "deleteBtoA">,
  direction: Direction,
) => {
  const value =
    direction === "A_TO_B" ? automation.deleteAtoB : automation.deleteBtoA;
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as { by?: string; at?: string })
    : null;
};
/** Both delete gates for a delete seen on this side: the switch and its direction's approval. */
export function deleteGatesOpen(
  automation: Pick<PairAutomation, "deleteAtoB" | "deleteBtoA">,
  deletedSide: Side,
  switches: Switches = writeGates(),
) {
  return switches.DELETE && !!approvalOf(automation, directionOf(deletedSide));
}

/**
 * The two confirmations (section 9), each naming both shop domains and which one is the
 * origin, never side letters alone. `copyStore` marks the one the switch-on page offers:
 * deletes that reach the copy store. The other is given on the dashboard, after the
 * project owner confirms it at go-live.
 */
export function deleteDirections(
  pair: Pick<StorePair, "sourceShop" | "targetShop">,
  automation: Pick<PairAutomation, "deleteAtoB" | "deleteBtoA" | "originSide">,
) {
  const origin =
    automation.originSide === "A" || automation.originSide === "B"
      ? automation.originSide
      : null;
  const name = (side: Side) =>
    `${shopOfSide(pair, side)}${origin === side ? " (the origin)" : ""}`;
  return DIRECTIONS.map((direction) => {
    const from: Side = direction === "A_TO_B" ? "A" : "B";
    const approval = approvalOf(automation, direction);
    return {
      direction,
      from: shopOfSide(pair, from),
      to: shopOfSide(pair, otherSide(from)),
      statement: `Deleting a product in ${name(from)} deletes it in ${name(otherSide(from))}.`,
      copyStore: origin ? from === origin : null,
      approvedBy: approval?.by ?? null,
      approvedAt: approval?.at ?? null,
    };
  });
}

/** The direction the switch-on page offers: deletes in the origin reach the copy store. */
export const switchOnDirection = (originSide: Side): Direction =>
  directionOf(originSide);

const triggerPayload = (trigger: JobTrigger): Record<string, string> =>
  trigger.trigger === "owner"
    ? {
        trigger: "owner",
        ownerAt: (trigger.ownerAt ?? new Date()).toISOString(),
      }
    : {};

// ---- Stage 1: seen ----

type Bases = Partial<Record<Side, Record<string, unknown>>>;
const objectOf = (value: Prisma.JsonValue | null | undefined) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const tagsOf = (value: Prisma.JsonValue | null | undefined) =>
  Array.isArray(value)
    ? value.filter((tag): tag is string => typeof tag === "string")
    : [];

async function basesOf(db: Db, linkId: string): Promise<Bases> {
  const rows = await db.linkSide.findMany({
    where: { productMappingId: linkId },
  });
  const bases: Bases = {};
  for (const row of rows)
    if (row.side === "A" || row.side === "B")
      bases[row.side] = objectOf(row.base);
  return bases;
}

/**
 * Stage 1 (5.5), inside the caller's transaction once the product is proven gone from
 * `side` by `nodes`: the link waits (DELETE_WAIT) with its grace and whether both delete
 * gates are open now, an archive row is written from both bases, the guard counts the
 * delete now, and PRODUCT_DELETE is queued for the due time. In OBSERVING the caller logs
 * WOULD_DELETE instead and never calls this.
 */
export async function deleteSeen(
  tx: Tx,
  input: {
    automationId: string;
    pair: StorePair;
    link: ProductMapping;
    side: Side;
    bases?: Bases;
    tagBase?: string[];
    trigger: JobTrigger;
    actor: string;
    stray?: boolean;
  },
  now: Date,
) {
  const { pair, link, side } = input;
  const automation = await lockAutomation(tx, input.automationId);
  const twin = otherSide(side);
  const gatesOpen = deleteGatesOpen(automation, side);
  const dueAt = new Date(now.getTime() + graceMinutesOf(automation) * MINUTE);
  const bases = input.bases ?? (await basesOf(tx, link.id));
  await tx.productMapping.update({
    where: { id: link.id },
    data: {
      state: "DELETE_WAIT",
      deletedSide: side,
      deleteDueAt: dueAt,
      deleteGatesOpenAtSeen: gatesOpen,
    },
  });
  // A delete seen again supersedes whatever an earlier one of this link left.
  await tx.productArchive.updateMany({
    where: { productMappingId: link.id, status: { in: LIVE_ARCHIVE } },
    data: { status: "CANCELLED" },
  });
  await tx.productArchive.create({
    data: {
      workspaceId: link.workspaceId,
      productMappingId: link.id,
      linkKey: link.linkKey,
      deletedFromShop: shopOfSide(pair, side),
      survivorShop: shopOfSide(pair, twin),
      seenAt: now,
      dueAt,
      status: "WAITING",
      lastCopy: json({
        source: "BASES",
        ...(input.stray ? { stray: true } : {}),
        side: twin,
        fields: bases[twin] ?? {},
        tags: input.tagBase ?? tagsOf(link.tagBase),
      }),
      otherSideBase: json(bases[side] ?? {}),
    },
  });
  // Deletes reserve when first seen (section 11); over the limit the kind holds for this
  // side, and stage 3 then waits for the owner's choice. A stray is no delete yet: its
  // origin may well exist, so it reserves before the write instead (stepOne).
  const refused = input.stray
    ? new Set<string>()
    : await reserveGuard(
        tx,
        {
          automation,
          pair,
          reservations: [{ kind: "PRODUCT_DELETES", side, units: 1 }],
          linkId: link.id,
        },
        now,
      );
  await queueJob(tx, {
    idempotencyKey: jobKeys.delete(link.id, dueAt),
    workspaceId: link.workspaceId,
    operation: "PRODUCT_DELETE",
    sourceShop: pair.sourceShop,
    targetShop: pair.targetShop,
    lane: LANES.LIVE,
    linkId: link.id,
    payload: { ...triggerPayload(input.trigger), dueAt: dueAt.toISOString() },
    availableAt: dueAt,
  });
  await tx.auditEvent.create({
    data: {
      actor: input.actor,
      shopDomain: shopOfSide(pair, side),
      workspaceId: link.workspaceId,
      action: "PRODUCT_DELETE_SEEN",
      resourceType: "ProductMapping",
      resourceId: link.id,
      details: json({
        side,
        gid: productSides(link, pair)[side].productGid,
        dueAt: dueAt.toISOString(),
        gatesOpen,
        guardHeld: refused.size > 0,
        ...(input.stray ? { stray: true } : {}),
      }) as Prisma.InputJsonObject,
    },
  });
  return { dueAt, gatesOpen, guardHeld: refused.size > 0 };
}

/**
 * The stray rule (5.3 step 2), for NEW_PRODUCT (package 4) to call in its transaction: a
 * product whose marker names an ABANDONED or DELETED link is the app's own stray. The
 * link takes the stray's GID on its side, an older GID there moving to `retiredGids`, and
 * enters stage 1 with the other side deleted, as a delete seen now. Stage 3 then keeps the
 * stray as the copy while the other side's product exists, and otherwise deletes it under
 * the grace, the last copy, the guard, the switch and the approval of the direction whose
 * store loses it. Returns false, changing nothing, when the link holds no GID on the other
 * side: the caller then holds ORPHAN_MARKER.
 */
export async function takeStray(
  tx: Tx,
  input: {
    automationId: string;
    pair: StorePair;
    link: ProductMapping;
    side: Side;
    gid: string;
    trigger: JobTrigger;
  },
  now: Date,
) {
  const { pair, side, gid } = input;
  const link = await tx.productMapping.findUniqueOrThrow({
    where: { id: input.link.id },
  });
  if (link.state !== "ABANDONED" && link.state !== "DELETED")
    throw new DomainError(
      "LINK_STATE",
      "Only an abandoned or deleted link takes a stray.",
      409,
    );
  const sides = productSides(link, pair);
  if (!sides[otherSide(side)].productGid) return false;
  const old = sides[side].productGid;
  const retired = [
    ...tagsOf(link.retiredGids).filter((value) => value !== gid),
    ...(old && old !== gid ? [old] : []),
  ];
  const column =
    link.sourceShopDomain === shopOfSide(pair, side)
      ? { sourceProductGid: gid }
      : { targetProductGid: gid };
  // One statement: the CHECK asks for both GIDs once the link waits to delete.
  const moved = await tx.productMapping.update({
    where: { id: link.id },
    data: {
      ...column,
      retiredGids: retired.length ? retired : Prisma.DbNull,
      state: "DELETE_WAIT",
      holdReason: null,
    },
  });
  await deleteSeen(
    tx,
    {
      automationId: input.automationId,
      pair,
      link: moved,
      side: otherSide(side),
      trigger: input.trigger,
      actor: "system:new-product",
      stray: true,
    },
    now,
  );
  return true;
}

// ---- Stages 3 to 6: PRODUCT_DELETE ----

type DeletePayload = { dueAt?: string; deleteNow?: boolean };
function payloadOf(job: SyncJob): DeletePayload {
  const raw = objectOf(job.payload as Prisma.JsonValue);
  return {
    dueAt: typeof raw.dueAt === "string" ? raw.dueAt : undefined,
    deleteNow: raw.deleteNow === true,
  };
}

type Ctx = {
  job: SyncJob;
  workerId: string;
  renew: () => Promise<void>;
  payload: DeletePayload;
  trigger: JobTrigger;
  link: ProductMapping;
  pair: StorePair;
  automation: PairAutomation;
  deleted: Side;
  twin: Side;
  gids: Record<Side, string>;
};

/** The state a job was queued for (5.5 stage 3); any other state ends it with no call. */
function actsOn(link: ProductMapping, job: SyncJob, payload: DeletePayload) {
  if (link.state === "DELETING") return true;
  if (payload.deleteNow) return link.state === "DELETE_HELD";
  if (link.state !== "DELETE_WAIT" || !link.deleteDueAt) return false;
  const due = payload.dueAt ? Date.parse(payload.dueAt) : NaN;
  return (
    due === link.deleteDueAt.getTime() ||
    job.idempotencyKey === jobKeys.delete(link.id, link.deleteDueAt)
  );
}
/** The link still in the state this job acts on, for a fenced update. */
const actedWhere = (ctx: Ctx): Prisma.ProductMappingWhereInput =>
  ctx.link.state === "DELETING"
    ? { id: ctx.link.id, state: "DELETING" }
    : ctx.payload.deleteNow
      ? { id: ctx.link.id, state: "DELETE_HELD" }
      : {
          id: ctx.link.id,
          state: "DELETE_WAIT",
          deleteDueAt: ctx.link.deleteDueAt,
        };

/** The job waits and runs again, with one more attempt allowed. */
async function reschedule(ctx: Ctx, delayMs: number, code: string) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const fenced = await tx.syncJob.updateMany({
      where: { id: ctx.job.id, status: "RUNNING", leaseOwner: ctx.workerId },
      data: {
        status: "PENDING",
        availableAt: new Date(now.getTime() + delayMs),
        maxAttempts: { increment: 1 },
        leaseOwner: null,
        leaseUntil: null,
        lastError: code,
      },
    });
    if (fenced.count)
      await tx.syncAttempt.updateMany({
        where: {
          jobId: ctx.job.id,
          attempt: ctx.job.attempts,
          status: "RUNNING",
        },
        data: { status: "RESCHEDULED", errorCode: code, completedAt: now },
      });
  });
  return STOPPED;
}

/** The job ends here, with what it found on its attempt row, where Activity reads it. */
async function endWith(
  ctx: Pick<Ctx, "job" | "workerId">,
  code: string,
  details: Record<string, unknown> = {},
) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const fenced = await tx.syncJob.updateMany({
      where: { id: ctx.job.id, status: "RUNNING", leaseOwner: ctx.workerId },
      data: {
        status: "SUCCEEDED",
        completedAt: now,
        leaseOwner: null,
        leaseUntil: null,
        lastError: null,
      },
    });
    if (fenced.count)
      await tx.syncAttempt.updateMany({
        where: {
          jobId: ctx.job.id,
          attempt: ctx.job.attempts,
          status: "RUNNING",
        },
        data: {
          status: "SUCCEEDED",
          errorCode: code,
          details: json(details),
          completedAt: now,
        },
      });
  });
  return STOPPED;
}

async function liveArchive(db: Db, linkId: string) {
  return db.productArchive.findFirst({
    where: { productMappingId: linkId, status: { in: LIVE_ARCHIVE } },
    orderBy: { seenAt: "desc" },
  });
}

/** A waiting link from before this package has no archive row: one from its bases. */
async function ensureArchive(tx: Tx, ctx: Ctx, now: Date) {
  const found = await liveArchive(tx, ctx.link.id);
  if (found) return found;
  const bases = await basesOf(tx, ctx.link.id);
  return tx.productArchive.create({
    data: {
      workspaceId: ctx.link.workspaceId,
      productMappingId: ctx.link.id,
      linkKey: ctx.link.linkKey,
      deletedFromShop: shopOfSide(ctx.pair, ctx.deleted),
      survivorShop: shopOfSide(ctx.pair, ctx.twin),
      seenAt: now,
      dueAt: ctx.link.deleteDueAt,
      status: "WAITING",
      lastCopy: json({
        source: "BASES",
        side: ctx.twin,
        fields: bases[ctx.twin] ?? {},
        tags: tagsOf(ctx.link.tagBase),
      }),
      otherSideBase: json(bases[ctx.deleted] ?? {}),
    },
  });
}

/**
 * A store that answers for another stops everything from that store, as everywhere else:
 * under one app per store a crossed credential would read as a mass delete (5.5 stage 1).
 */
async function stopSide(ctx: Ctx, side: Side, error: ShopMismatch) {
  await prisma.$transaction(async (tx) =>
    holdSide(
      tx,
      {
        automationId: ctx.automation.id,
        pair: ctx.pair,
        kind: "SHOP_MISMATCH",
        side,
        details: { answeredFor: error.answeredFor },
      },
      await databaseNow(tx),
    ),
  );
  return reschedule(ctx, HELD_RECHECK_MS, "SHOP_MISMATCH");
}

/** Whether the product is gone from this side, proven by `nodes` with its own token. */
async function proveGone(
  ctx: Ctx,
  side: Side,
): Promise<boolean | typeof STOPPED> {
  try {
    return await productGone(shopOfSide(ctx.pair, side), ctx.gids[side]);
  } catch (error) {
    if (!(error instanceof ShopMismatch)) throw error;
    return stopSide(ctx, side, error);
  }
}

type Page<T> = {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};
type VariantNode = {
  id: string;
  title?: string | null;
  sku?: string | null;
  price?: string | null;
  compareAtPrice?: string | null;
  barcodes?: { nodes?: { value: string; type?: string | null }[] } | null;
  selectedOptions?: { name: string; value: string }[];
  inventoryItem?: { id: string; tracked?: boolean | null } | null;
};
type MediaNode = {
  id: string;
  alt?: string | null;
  mediaContentType?: string | null;
  image?: {
    url?: string | null;
    width?: number | null;
    height?: number | null;
  } | null;
};
type LevelNode = {
  id: string;
  isActive?: boolean | null;
  location?: { id: string; isActive?: boolean | null } | null;
  quantities?: { name: string; quantity: number }[];
};

/** Every page of a connection, up to a bound; null when the product is gone. */
async function allPages<T>(
  fetchPage: (after: string | null) => Promise<Page<T> | null>,
  what: string,
) {
  const nodes: T[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const result = await fetchPage(after);
    if (!result) return null;
    nodes.push(...result.nodes);
    if (!result.pageInfo.hasNextPage) return nodes;
    after = result.pageInfo.endCursor;
  }
  throw new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    `Shopify kept returning pages of ${what}.`,
    true,
  );
}

export type TwinCopy = {
  core: LiveProduct;
  variants: VariantNode[];
  media: MediaNode[];
  levels: { item: string; levels: LevelNode[] }[];
  publications: { id: string; title: string | null }[];
};

/**
 * The twin in full (5.5 stage 3), with its own store's token: core, all variants, all
 * media, levels at all locations and publications. Null when it is gone too, as `nodes`
 * proves.
 */
async function readTwin(ctx: Ctx): Promise<TwinCopy | null | typeof STOPPED> {
  const shop = shopOfSide(ctx.pair, ctx.twin),
    gid = ctx.gids[ctx.twin];
  let core: LiveProduct | null;
  try {
    core = await readProductCore(shop, gid);
  } catch (error) {
    if (!(error instanceof ShopMismatch)) throw error;
    return stopSide(ctx, ctx.twin, error);
  }
  if (!core) {
    const gone = await proveGone(ctx, ctx.twin);
    if (gone === STOPPED) return STOPPED;
    if (gone) return null;
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify did not return the twin, though nodes still lists it.",
      true,
    );
  }
  const variants = await allPages<VariantNode>(async (after) => {
    const body = await shopifyRequest<{
      product: { variants: Page<VariantNode> } | null;
    }>(shop, PRODUCT_VARIANTS_QUERY, {
      id: gid,
      first: PRODUCT_VARIANTS_PAGE,
      after,
    });
    return body.product?.variants ?? null;
  }, "variants");
  const media = await allPages<MediaNode>(async (after) => {
    const body = await shopifyRequest<{
      product: { media: Page<MediaNode> } | null;
    }>(shop, PRODUCT_MEDIA_QUERY, {
      id: gid,
      first: PRODUCT_MEDIA_PAGE,
      after,
    });
    return body.product?.media ?? null;
  }, "media");
  await ctx.renew();
  const levels: TwinCopy["levels"] = [];
  for (const variant of variants ?? []) {
    const item = variant.inventoryItem?.id;
    if (!item) continue;
    // One read per variant, up to 250 of them, against a 120 s lease: renewed before each.
    await ctx.renew();
    const nodes = await allPages<LevelNode>(async (after) => {
      const body = await shopifyRequest<{
        inventoryItem: { inventoryLevels: Page<LevelNode> } | null;
      }>(shop, ITEM_LEVELS_QUERY, { id: item, after });
      return (
        body.inventoryItem?.inventoryLevels ?? {
          nodes: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        }
      );
    }, "inventory levels");
    levels.push({ item, levels: nodes ?? [] });
  }
  await ctx.renew();
  const published = await shopifyRequest<{
    product: {
      resourcePublicationsV2?: {
        nodes?: {
          publication?: {
            id: string;
            catalog?: { title?: string | null } | null;
          } | null;
        }[];
      } | null;
    } | null;
  }>(shop, PRODUCT_PUBLICATIONS_QUERY, { id: gid });
  if (!variants || !media || !published.product) {
    const gone = await proveGone(ctx, ctx.twin);
    if (gone === STOPPED) return STOPPED;
    if (gone) return null;
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify did not return the twin in full.",
      true,
    );
  }
  return {
    core,
    variants,
    media,
    levels,
    publications: (published.product.resourcePublicationsV2?.nodes ?? [])
      .map((node) => node.publication)
      .filter(
        (p): p is { id: string; catalog?: { title?: string | null } | null } =>
          !!p,
      )
      .map((p) => ({ id: p.id, title: p.catalog?.title ?? null })),
  };
}

/** The archive's last copy of the twin: text, variants, and each image's URL, alt and position. */
function lastCopyOf(ctx: Ctx, twin: TwinCopy, stray: boolean, now: Date) {
  const quantity = (level: LevelNode, name: string) =>
    level.quantities?.find((q) => q.name === name)?.quantity ?? null;
  return {
    source: "LIVE",
    ...(stray ? { stray: true } : {}),
    side: ctx.twin,
    shop: shopOfSide(ctx.pair, ctx.twin),
    gid: ctx.gids[ctx.twin],
    readAt: now.toISOString(),
    updatedAt: twin.core.updatedAt,
    fields: twin.core.fields,
    tags: twin.core.tags,
    variants: twin.variants.map((v) => ({
      // The whole node as read: taxable, inventoryPolicy, position and the rest. The
      // keys below normalise what the page shows, and `item` keeps the inventory item's
      // fields (requiresShipping, unitCost, country of origin, HS code, weight).
      ...v,
      item: v.inventoryItem ?? null,
      id: v.id,
      title: v.title ?? null,
      sku: v.sku ?? null,
      price: v.price ?? null,
      compareAtPrice: v.compareAtPrice ?? null,
      barcodes: v.barcodes?.nodes ?? [],
      options: v.selectedOptions ?? [],
      inventoryItem: v.inventoryItem?.id ?? null,
      tracked: v.inventoryItem?.tracked ?? null,
    })),
    media: twin.media.map((m, index) => ({
      id: m.id,
      position: index + 1,
      type: m.mediaContentType ?? null,
      alt: m.alt ?? null,
      url: m.image?.url ?? null,
    })),
    levels: twin.levels.map(({ item, levels }) => ({
      item,
      locations: levels.map((level) => ({
        location: level.location?.id ?? null,
        active: level.isActive ?? null,
        available: quantity(level, "available"),
        onHand: quantity(level, "on_hand"),
        committed: quantity(level, "committed"),
      })),
    })),
    publications: twin.publications,
  };
}

/** The fields the twin changed since its base, which the delete loses (5.5 "delete wins"). */
function editedSince(
  base: Record<string, unknown> | undefined,
  tagBase: string[],
  twin: TwinCopy,
) {
  if (!base || !Object.keys(base).length) return null;
  const edited: Record<string, unknown> = {};
  for (const field of PRODUCT_FIELD_NAMES) {
    const value = base[field];
    const was = typeof value === "string" ? value : null;
    const now = twin.core.fields[field];
    if (!sameValue(field, now, was)) edited[field] = { base: was, now };
  }
  const added = twin.core.tags.filter((tag) => !tagBase.includes(tag));
  const removed = tagBase.filter((tag) => !twin.core.tags.includes(tag));
  if (added.length || removed.length) edited.tags = { added, removed };
  return Object.keys(edited).length ? edited : null;
}

/**
 * Stage 4: the last copy goes to the archive before any write. With `hold`, the delete
 * holds here (DELETE_HELD) and the copy is kept for the person who decides. Fenced: it
 * changes nothing unless the link is still in the state this job acts on.
 */
async function saveLastCopy(ctx: Ctx, twin: TwinCopy, hold: string | null) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const current = await tx.productMapping.findFirst({
      where: actedWhere(ctx),
    });
    if (!current) return false;
    const archive = await ensureArchive(tx, ctx, now);
    const stray = objectOf(archive.lastCopy).stray === true;
    const bases = await basesOf(tx, ctx.link.id);
    await tx.productArchive.update({
      where: { id: archive.id },
      data: {
        status: hold ? "HELD" : "SAVED",
        survivorShop: shopOfSide(ctx.pair, ctx.twin),
        lastCopy: json(lastCopyOf(ctx, twin, stray, now)),
        otherSideBase: json(
          bases[ctx.deleted] ?? objectOf(archive.otherSideBase),
        ),
        editedSinceBase: json(
          editedSince(bases[ctx.twin], tagsOf(ctx.link.tagBase), twin),
        ),
      },
    });
    if (hold) {
      await tx.productMapping.update({
        where: { id: ctx.link.id },
        data: { state: "DELETE_HELD" },
      });
      await tx.auditEvent.create({
        data: {
          actor: "system:delete",
          shopDomain: shopOfSide(ctx.pair, ctx.twin),
          workspaceId: ctx.link.workspaceId,
          action: "PRODUCT_DELETE_HELD",
          resourceType: "ProductMapping",
          resourceId: ctx.link.id,
          details: { side: ctx.deleted, reason: hold },
        },
      });
    }
    return true;
  });
}

/** The pair's owner who turned it on is still an active owner, as assertApprover checks. */
async function ownerActive(
  tx: Tx,
  automation: PairAutomation,
  pair: StorePair,
) {
  const key = automation.turnedOnBy;
  if (!key) return false;
  const colon = key.lastIndexOf(":");
  const shop = key.slice(0, colon),
    userId = key.slice(colon + 1);
  if (colon < 1 || ![pair.sourceShop, pair.targetShop].includes(shop))
    return false;
  const member = await tx.workspaceMember.findUnique({
    where: {
      workspaceId_shopDomain_userId: {
        workspaceId: automation.workspaceId,
        shopDomain: shop,
        userId,
      },
    },
  });
  return member?.status === "ACTIVE" && member.role === "OWNER";
}

type StepOne =
  | "go"
  | "WOULD_WRITE"
  | "LEASE_LOST"
  | "GATES_CLOSED"
  | "GUARD_HELD"
  | "STATE_CHANGED";

/**
 * Stage 5's transaction, Every mutation step 1 (5.4): the job's lease, writing mode for
 * its trigger, the owner who turned the pair on, both delete gates, the guard, stage 3's
 * state condition again and a saved last copy; then DELETING with its intent.
 */
async function stepOne(ctx: Ctx): Promise<StepOne> {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const automation = await lockAutomation(tx, ctx.automation.id);
    ctx.automation = automation;
    const lease = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "SyncJob"
      WHERE id = ${ctx.job.id} AND status = 'RUNNING' AND "leaseOwner" = ${ctx.workerId}
        AND "leaseUntil" > ${now}::timestamp
      FOR UPDATE`;
    if (!lease.length) return "LEASE_LOST";
    const switches = writeGates();
    if (
      !jobMode(automation, switches, { trigger: ctx.trigger, writes: true })
        .writing
    )
      return "WOULD_WRITE";
    if (!(await ownerActive(tx, automation, ctx.pair))) return "WOULD_WRITE";
    if (!deleteGatesOpen(automation, ctx.deleted, switches))
      return "GATES_CLOSED";
    const holds = readHolds(automation.holds);
    if (
      holds[holdKey("PRODUCT_DELETES", ctx.deleted)]?.held ||
      sideStopped(holds, ctx.deleted) ||
      sideStopped(holds, ctx.twin)
    )
      return "GUARD_HELD";
    const archive = await liveArchive(tx, ctx.link.id);
    // No saved product data means no delete.
    if (
      archive?.status !== "SAVED" ||
      objectOf(archive.lastCopy).source !== "LIVE"
    )
      return "STATE_CHANGED";
    // A stray reserved nothing when taken; now that its origin is proven gone it is a
    // delete, and reserves before the write as section 11's other kinds do: once per job,
    // and not for Delete now, which reserved already.
    if (
      objectOf(archive.lastCopy).stray === true &&
      !ctx.payload.deleteNow &&
      !(await tx.writeIntent.count({
        where: {
          productMappingId: ctx.link.id,
          kind: "DELETE",
          jobId: ctx.job.id,
        },
      }))
    ) {
      const refused = await reserveGuard(
        tx,
        {
          automation,
          pair: ctx.pair,
          reservations: [
            { kind: "PRODUCT_DELETES", side: ctx.deleted, units: 1 },
          ],
          linkId: ctx.link.id,
        },
        now,
      );
      if (refused.size) return "GUARD_HELD";
    }
    const moved = await tx.productMapping.updateMany({
      where: actedWhere(ctx),
      data: { state: "DELETING" },
    });
    if (!moved.count) return "STATE_CHANGED";
    await tx.writeIntent.create({
      data: {
        productMappingId: ctx.link.id,
        side: ctx.twin,
        shopDomain: shopOfSide(ctx.pair, ctx.twin),
        kind: "DELETE",
        sent: { id: ctx.gids[ctx.twin] },
        jobId: ctx.job.id,
      },
    });
    ctx.link = { ...ctx.link, state: "DELETING" };
    return "go";
  });
}

type DeleteAnswer = {
  deletedProductId?: string | null;
  productDeleteOperation?: {
    id?: string | null;
    status?: string | null;
    userErrors?: { field?: string[] | null; message: string }[];
  } | null;
  userErrors?: { field?: string[] | null; message: string }[];
};
const doesNotExist = (message: string) => /does not exist/i.test(message);

/** Stage 6: the tombstone, in the caller's transaction. */
async function tombstone(tx: Tx, ctx: Ctx, now: Date) {
  const variants = await tx.variantMapping.findMany({
    where: { productMappingId: ctx.link.id },
    select: { id: true },
  });
  const ids = variants.map((row) => row.id);
  await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: ids }), now);
  await tx.variantMapping.updateMany({
    where: { id: { in: ids }, state: { not: "REMOVED" } },
    data: { state: "REMOVED" },
  });
  await tx.mediaLink.updateMany({
    where: { productMappingId: ctx.link.id, state: { not: "REMOVED" } },
    data: { state: "REMOVED" },
  });
  for (const side of SIDES) {
    const shopDomain = shopOfSide(ctx.pair, side);
    const productGid = ctx.gids[side];
    await tx.variantSnapshot.deleteMany({ where: { shopDomain, productGid } });
    await tx.productSnapshot.deleteMany({ where: { shopDomain, productGid } });
  }
  await tx.$executeRaw`UPDATE "DirtyResource" SET "processedVersion" = version, "queuedVersion" = version
    WHERE "productMappingId" = ${ctx.link.id}`;
  await tx.skuClaim.deleteMany({ where: { productMappingId: ctx.link.id } });
}

/** The twin is gone: archive APPLIED, then the tombstone (stages 5 and 6). */
async function applied(ctx: Ctx) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const moved = await tx.productMapping.updateMany({
      where: { id: ctx.link.id, state: "DELETING" },
      data: {
        state: "DELETED",
        deleteDueAt: null,
        deleteGatesOpenAtSeen: null,
      },
    });
    if (!moved.count) return;
    await tx.writeIntent.updateMany({
      where: {
        productMappingId: ctx.link.id,
        kind: "DELETE",
        status: "PENDING",
      },
      data: { status: "APPLIED", resolvedAt: now },
    });
    await tx.productArchive.updateMany({
      where: { productMappingId: ctx.link.id, status: { in: LIVE_ARCHIVE } },
      data: { status: "APPLIED", appliedAt: now },
    });
    await tombstone(tx, ctx, now);
    await tx.auditEvent.create({
      data: {
        actor: "system:delete",
        shopDomain: shopOfSide(ctx.pair, ctx.twin),
        workspaceId: ctx.link.workspaceId,
        action: "PRODUCT_DELETED",
        resourceType: "ProductMapping",
        resourceId: ctx.link.id,
        details: {
          side: ctx.twin,
          gid: ctx.gids[ctx.twin],
          deletedFirstIn: ctx.deleted,
        },
      },
    });
  });
  await deleteHooks.effect?.("applied");
}

/**
 * Deleted in both stores: no call, archive BOTH_GONE with the bases only, then the
 * tombstone. Except when this job sent the app's own delete earlier and its answer was
 * lost (stillThere): the twin's going is then that delete landing late, so it is APPLIED,
 * with the live copy stage 4 saved.
 */
async function bothGone(ctx: Ctx) {
  let landedLate = false;
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const moved = await tx.productMapping.updateMany({
      where: actedWhere(ctx),
      data: {
        state: "DELETED",
        deleteDueAt: null,
        deleteGatesOpenAtSeen: null,
      },
    });
    if (!moved.count) return;
    await ensureArchive(tx, ctx, now);
    const sent = await tx.writeIntent.findFirst({
      where: {
        productMappingId: ctx.link.id,
        kind: "DELETE",
        jobId: ctx.job.id,
      },
      orderBy: { startedAt: "desc" },
    });
    landedLate = !!sent;
    await tx.productArchive.updateMany({
      where: { productMappingId: ctx.link.id, status: { in: LIVE_ARCHIVE } },
      data: { status: landedLate ? "APPLIED" : "BOTH_GONE", appliedAt: now },
    });
    await tx.writeIntent.updateMany({
      where: {
        productMappingId: ctx.link.id,
        kind: "DELETE",
        status: "PENDING",
      },
      data: { status: "NOT_APPLIED", resolvedAt: now },
    });
    if (sent)
      await tx.writeIntent.update({
        where: { id: sent.id },
        data: { status: "APPLIED", resolvedAt: now },
      });
    await tombstone(tx, ctx, now);
    await tx.auditEvent.create({
      data: {
        actor: "system:delete",
        shopDomain: shopOfSide(ctx.pair, landedLate ? ctx.twin : ctx.deleted),
        workspaceId: ctx.link.workspaceId,
        action: "PRODUCT_DELETED",
        resourceType: "ProductMapping",
        resourceId: ctx.link.id,
        details: landedLate
          ? {
              side: ctx.twin,
              gid: ctx.gids[ctx.twin],
              deletedFirstIn: ctx.deleted,
              landedLate: true,
            }
          : { bothGone: true },
      },
    });
  });
  return endWith(ctx, landedLate ? "APPLIED" : "BOTH_GONE");
}

/** The side whose values win when a link is linked again: the copy's origin. */
function originOf(ctx: Ctx): Side {
  const own = ctx.link.originSide;
  if (own === "A" || own === "B") return own;
  if (own)
    try {
      return sideOfShop(ctx.pair, own);
    } catch {
      // A shop outside the pair: fall through to the pair's origin.
    }
  const pairOrigin = ctx.automation.originSide;
  return pairOrigin === "A" || pairOrigin === "B" ? pairOrigin : ctx.deleted;
}

const clearedDelete = {
  state: "ACTIVE",
  deleteDueAt: null,
  deletedSide: null,
  deleteGatesOpenAtSeen: null,
} as const;

/**
 * The product exists after all (5.5 stage 3): back to ACTIVE, archive CANCELLED, logged.
 * A stray, or a link no pass has linked yet, is linked again with the link transaction
 * (5.1), so the stray becomes the copy with fresh bases and the origin's values win.
 */
async function existsAfterAll(ctx: Ctx) {
  const archive = await liveArchive(prisma, ctx.link.id);
  const stray = objectOf(archive?.lastCopy).stray === true;
  const sides = await prisma.linkSide.count({
    where: { productMappingId: ctx.link.id },
  });
  if (stray || sides < 2) {
    const winner = originOf(ctx);
    let reads: Awaited<ReturnType<typeof readProductLink>>;
    try {
      reads = await readProductLink(
        ctx.pair,
        ctx.link.workspaceId,
        ctx.gids,
        winner,
        prisma,
      );
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      // The twin went meanwhile. Proven gone, there is nothing to link or delete: the
      // link goes back to ABANDONED holding the product that exists, the twin's GID
      // retired, and the archive is cancelled. Otherwise stage 3 decides again.
      const twinGone = await proveGone(ctx, ctx.twin);
      if (twinGone === STOPPED) return STOPPED;
      if (!twinGone) return reschedule(ctx, HELD_RECHECK_MS, error.code);
      const gid = ctx.gids[ctx.twin];
      await prisma.$transaction(async (tx) => {
        const now = await databaseNow(tx);
        const moved = await tx.productMapping.updateMany({
          where: actedWhere(ctx),
          data: {
            ...(ctx.link.sourceShopDomain === shopOfSide(ctx.pair, ctx.twin)
              ? { sourceProductGid: null }
              : { targetProductGid: null }),
            state: "ABANDONED",
            retiredGids: [
              ...tagsOf(ctx.link.retiredGids).filter((value) => value !== gid),
              gid,
            ],
            deleteDueAt: null,
            deletedSide: null,
            deleteGatesOpenAtSeen: null,
          },
        });
        if (moved.count)
          await cancelArchive(tx, ctx, now, { stray, twinGone: gid });
      });
      return endWith(ctx, "TWIN_GONE");
    }
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      const moved = await tx.productMapping.updateMany({
        where: actedWhere(ctx),
        data: clearedDelete,
      });
      if (!moved.count) return;
      const link = await tx.productMapping.findUniqueOrThrow({
        where: { id: ctx.link.id },
      });
      await linkProductSides(
        tx,
        {
          workspaceId: link.workspaceId,
          pair: ctx.pair,
          link,
          winner,
          products: reads.products,
        },
        now,
      );
      await linkVariants(
        tx,
        {
          workspaceId: link.workspaceId,
          pair: ctx.pair,
          link,
          winner,
          pairs: reads.pairs,
          levels: reads.levels,
          locationsRead: reads.locations,
        },
        now,
      );
      await cancelArchive(tx, ctx, now, { stray, linkedAgain: true });
    });
    return endWith(ctx, "EXISTS_AFTER_ALL", { linkedAgain: true });
  }
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const moved = await tx.productMapping.updateMany({
      where: actedWhere(ctx),
      data: clearedDelete,
    });
    if (moved.count) await cancelArchive(tx, ctx, now, {});
  });
  return endWith(ctx, "EXISTS_AFTER_ALL");
}

async function cancelArchive(
  tx: Tx,
  ctx: Ctx,
  now: Date,
  details: Record<string, unknown>,
) {
  await tx.productArchive.updateMany({
    where: { productMappingId: ctx.link.id, status: { in: LIVE_ARCHIVE } },
    data: { status: "CANCELLED" },
  });
  await tx.auditEvent.create({
    data: {
      actor: "system:delete",
      shopDomain: shopOfSide(ctx.pair, ctx.deleted),
      workspaceId: ctx.link.workspaceId,
      action: "PRODUCT_DELETE_CANCELLED",
      resourceType: "ProductMapping",
      resourceId: ctx.link.id,
      details: json({
        reason: "EXISTS",
        side: ctx.deleted,
        at: now.toISOString(),
        ...details,
      }) as Prisma.InputJsonObject,
    },
  });
}

/** Still there after a delete that did not land: back to stage 3, a minute later. */
async function stillThere(ctx: Ctx) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.writeIntent.updateMany({
      where: {
        productMappingId: ctx.link.id,
        kind: "DELETE",
        status: "PENDING",
      },
      data: { status: "NOT_APPLIED", resolvedAt: now },
    });
    await tx.productMapping.updateMany({
      where: { id: ctx.link.id, state: "DELETING" },
      data: { state: ctx.payload.deleteNow ? "DELETE_HELD" : "DELETE_WAIT" },
    });
  });
  return reschedule(ctx, STILL_THERE_MS, "STILL_THERE");
}

/** Shopify refused the delete with a reason: it holds for a person (Delete now or Keep it). */
async function refusedDelete(ctx: Ctx, message: string) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.writeIntent.updateMany({
      where: {
        productMappingId: ctx.link.id,
        kind: "DELETE",
        status: "PENDING",
      },
      data: { status: "NOT_APPLIED", resolvedAt: now },
    });
    const moved = await tx.productMapping.updateMany({
      where: { id: ctx.link.id, state: "DELETING" },
      data: { state: "DELETE_HELD", lastError: message.slice(0, 500) },
    });
    if (!moved.count) return;
    await tx.productArchive.updateMany({
      where: { productMappingId: ctx.link.id, status: { in: LIVE_ARCHIVE } },
      data: { status: "HELD" },
    });
    await tx.auditEvent.create({
      data: {
        actor: "system:delete",
        shopDomain: shopOfSide(ctx.pair, ctx.twin),
        workspaceId: ctx.link.workspaceId,
        action: "PRODUCT_DELETE_REFUSED",
        resourceType: "ProductMapping",
        resourceId: ctx.link.id,
        details: { message: message.slice(0, 500) },
      },
    });
  });
  return endWith(ctx, "DELETE_REFUSED", { message });
}

/**
 * Stage 5's decision. A clean synchronous answer naming the twin is believed; anything
 * else, an uncertain outcome or "Product does not exist" included, is decided by `nodes`,
 * not by the message, since that UserError has no code. Gone: APPLIED. Still there: an
 * asynchronous delete is waited for, a refusal holds, and otherwise back to stage 3.
 */
async function decide(ctx: Ctx, answer?: DeleteAnswer | "uncertain") {
  const gid = ctx.gids[ctx.twin];
  const errors: string[] = [];
  if (answer && answer !== "uncertain") {
    errors.push(
      ...(answer.userErrors ?? []).map((e) => e.message),
      ...(answer.productDeleteOperation?.userErrors ?? []).map(
        (e) => e.message,
      ),
    );
    if (answer.deletedProductId === gid && !errors.length) {
      await applied(ctx);
      return;
    }
    const operationId = answer.productDeleteOperation?.id;
    if (operationId)
      await prisma.writeIntent.updateMany({
        where: {
          productMappingId: ctx.link.id,
          kind: "DELETE",
          status: "PENDING",
        },
        data: { operationId },
      });
  }
  const gone = await proveGone(ctx, ctx.twin);
  if (gone === STOPPED) return STOPPED;
  if (gone) {
    await applied(ctx);
    return;
  }
  const intent = await prisma.writeIntent.findFirst({
    where: { productMappingId: ctx.link.id, kind: "DELETE", status: "PENDING" },
    orderBy: { startedAt: "desc" },
  });
  if (intent?.operationId && !errors.length) {
    const body = await shopifyRequest<{
      productOperation: { userErrors?: { message: string }[] } | null;
    }>(shopOfSide(ctx.pair, ctx.twin), PRODUCT_OPERATION_QUERY, {
      id: intent.operationId,
    });
    errors.push(
      ...(body.productOperation?.userErrors ?? []).map((e) => e.message),
    );
    const now = await databaseNow();
    if (
      !errors.length &&
      now.getTime() - intent.startedAt.getTime() < ASYNC_DELETE_WAIT_MS
    )
      return reschedule(ctx, 15_000, "DELETE_RUNNING");
  }
  const refusal = errors.filter((message) => !doesNotExist(message));
  if (refusal.length) return refusedDelete(ctx, refusal.join("; "));
  return stillThere(ctx);
}

/** Stage 5: one short transaction, the delete with no transaction open, the decision. */
async function apply(ctx: Ctx, twin: TwinCopy) {
  const one = await stepOne(ctx);
  if (one === "LEASE_LOST") return STOPPED;
  if (one === "WOULD_WRITE") {
    await stopBeforeWrite(
      ctx.job,
      ctx.workerId,
      json({
        delete: ctx.gids[ctx.twin],
        side: ctx.twin,
      }) as Prisma.InputJsonObject,
      ctx.link.deleteDueAt?.toISOString() ?? "now",
    );
    return STOPPED;
  }
  if (one === "GUARD_HELD")
    return reschedule(ctx, HELD_RECHECK_MS, "GUARD_HELD");
  if (one === "GATES_CLOSED") return reschedule(ctx, 1_000, "GATES_CHANGED");
  if (one === "STATE_CHANGED") return endWith(ctx, "STATE_CHANGED");
  await deleteHooks.effect?.("intent-committed");
  const large =
    twin.variants.length > ASYNC_VARIANTS || twin.media.length > ASYNC_MEDIA;
  let answer: DeleteAnswer | "uncertain";
  try {
    const body = await shopifyRequest<{ productDelete: DeleteAnswer | null }>(
      shopOfSide(ctx.pair, ctx.twin),
      PRODUCT_DELETE_MUTATION,
      { input: { id: ctx.gids[ctx.twin] }, synchronous: !large },
      { trigger: ctx.trigger.trigger, kind: "delete" },
    );
    answer = body.productDelete ?? "uncertain";
  } catch (error) {
    if (!(error instanceof SyncError) || !error.uncertain) throw error;
    answer = "uncertain";
  }
  await deleteHooks.effect?.("mutation-returned");
  return decide(ctx, answer);
}

/** Stage 3: read S again, read the twin in full, re-read the gates; then stage 4 and 5. */
async function due(ctx: Ctx) {
  const holds = readHolds(ctx.automation.holds);
  if (sideStopped(holds, ctx.deleted) || sideStopped(holds, ctx.twin))
    return reschedule(ctx, HELD_RECHECK_MS, "SIDE_STOPPED");
  if (holds[holdKey("PRODUCT_DELETES", ctx.deleted)]?.held)
    return reschedule(ctx, HELD_RECHECK_MS, "GUARD_HELD");
  const deletedGone = await proveGone(ctx, ctx.deleted);
  if (deletedGone === STOPPED) return STOPPED;
  if (!deletedGone) return existsAfterAll(ctx);
  await ctx.renew();
  const twin = await readTwin(ctx);
  if (twin === STOPPED) return STOPPED;
  if (!twin) return bothGone(ctx);
  await ctx.renew();
  ctx.automation = await prisma.pairAutomation.findUniqueOrThrow({
    where: { id: ctx.automation.id },
  });
  // Only these two gates hold a delete: the switch and the direction's approval, both on
  // when it was seen and both on now. Delete now skips the seen-time condition.
  const open = deleteGatesOpen(ctx.automation, ctx.deleted);
  const seenOpen =
    ctx.payload.deleteNow || ctx.link.deleteGatesOpenAtSeen === true;
  const hold = !open
    ? writeGates().DELETE
      ? "DIRECTION_NOT_APPROVED"
      : "DELETES_OFF"
    : !seenOpen
      ? "GATES_CLOSED_WHEN_SEEN"
      : null;
  if (!(await saveLastCopy(ctx, twin, hold)))
    return endWith(ctx, "STATE_CHANGED");
  if (hold) return endWith(ctx, "DELETE_HELD", { reason: hold });
  return apply(ctx, twin);
}

async function runDelete(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  if (!job.linkId) return;
  const payload = payloadOf(job);
  const link = await prisma.productMapping.findFirst({
    where: { id: job.linkId, workspaceId: job.workspaceId },
  });
  if (!link || !actsOn(link, job, payload))
    return endWith({ job, workerId }, "STATE_CHANGED", {
      state: link?.state ?? null,
    });
  const pair = await prisma.storePair.findFirst({
    where: {
      workspaceId: job.workspaceId,
      status: "VERIFIED",
      OR: [
        {
          sourceShop: link.sourceShopDomain,
          targetShop: link.targetShopDomain,
        },
        {
          sourceShop: link.targetShopDomain,
          targetShop: link.sourceShopDomain,
        },
      ],
    },
  });
  const automation = pair
    ? await prisma.pairAutomation.findUnique({
        where: { storePairId: pair.id },
      })
    : null;
  const deleted = link.deletedSide;
  if (
    !pair ||
    !automation ||
    automation.workspaceId !== job.workspaceId ||
    (deleted !== "A" && deleted !== "B")
  )
    return endWith({ job, workerId }, "NOT_SYNCING");
  const sides = productSides(link, pair);
  if (!sides.A.productGid || !sides.B.productGid)
    return endWith({ job, workerId }, "STATE_CHANGED");
  const ctx: Ctx = {
    job,
    workerId,
    renew,
    payload,
    trigger: jobTrigger(job.payload),
    link,
    pair,
    automation,
    deleted,
    twin: otherSide(deleted),
    gids: { A: sides.A.productGid, B: sides.B.productGid },
  };
  // Run early (Retry on the Activity page sets availableAt to now): the grace is not
  // over, so the job waits for the due time, with no read.
  if (link.state === "DELETE_WAIT" && !payload.deleteNow && link.deleteDueAt) {
    const ahead = link.deleteDueAt.getTime() - (await databaseNow()).getTime();
    if (ahead > 0) return reschedule(ctx, ahead, "NOT_DUE");
  }
  // A DELETING link goes straight to stage 5's decision by nodes.
  if (link.state === "DELETING") return decide(ctx);
  return due(ctx);
}

jobHandlers.PRODUCT_DELETE = runDelete;

// ---- Re-arm (section 6) ----

/**
 * Every DELETE_WAIT link with no live job gets PRODUCT_DELETE at max(now, deleteDueAt),
 * and every DELETING link with no live job gets it now, whatever the gates; stage 3 then
 * holds the delete unless both gates were open when it was seen and are open now.
 */
export async function rearmDeletes(now: Date, linkId?: string) {
  const links = await prisma.$queryRaw<
    {
      id: string;
      workspaceId: string;
      state: string;
      deleteDueAt: Date | null;
      sourceShopDomain: string;
      targetShopDomain: string;
    }[]
  >`SELECT m.id, m."workspaceId", m.state, m."deleteDueAt", m."sourceShopDomain", m."targetShopDomain"
    FROM "ProductMapping" m
    WHERE m.state IN ('DELETE_WAIT','DELETING')
      AND (${linkId ?? null}::text IS NULL OR m.id = ${linkId ?? null}::text)
      AND EXISTS (SELECT 1 FROM "StorePair" p WHERE p."workspaceId" = m."workspaceId"
        AND p.status = 'VERIFIED'
        AND ((p."sourceShop" = m."sourceShopDomain" AND p."targetShop" = m."targetShopDomain")
          OR (p."sourceShop" = m."targetShopDomain" AND p."targetShop" = m."sourceShopDomain")))
      AND NOT EXISTS (SELECT 1 FROM "SyncJob" j WHERE j."linkId" = m.id
        AND j.operation = 'PRODUCT_DELETE' AND j.status IN ('PENDING','RETRY','RUNNING'))
    ORDER BY m.id LIMIT 500`;
  let queued = 0;
  for (const link of links) {
    const pair = await prisma.storePair.findFirst({
      where: {
        workspaceId: link.workspaceId,
        status: "VERIFIED",
        OR: [
          {
            sourceShop: link.sourceShopDomain,
            targetShop: link.targetShopDomain,
          },
          {
            sourceShop: link.targetShopDomain,
            targetShop: link.sourceShopDomain,
          },
        ],
      },
    });
    if (!pair) continue;
    const dueAt = link.deleteDueAt ?? now;
    const availableAt =
      link.state === "DELETING"
        ? now
        : new Date(Math.max(now.getTime(), dueAt.getTime()));
    // A DELETING link goes on under the trigger of the job that started it, its intent's:
    // a Delete now with AUTOMATIC off is claimed only as the owner's.
    let started: Record<string, string | boolean> = {};
    if (link.state === "DELETING") {
      const intent = await prisma.writeIntent.findFirst({
        where: { productMappingId: link.id, kind: "DELETE", status: "PENDING" },
        orderBy: { startedAt: "desc" },
      });
      const origin = intent?.jobId
        ? await prisma.syncJob.findUnique({ where: { id: intent.jobId } })
        : null;
      if (origin)
        started = {
          ...triggerPayload(jobTrigger(origin.payload)),
          ...(payloadOf(origin).deleteNow ? { deleteNow: true } : {}),
        };
    }
    await prisma.$transaction(async (tx) => {
      const job = {
        workspaceId: link.workspaceId,
        operation: "PRODUCT_DELETE",
        sourceShop: pair.sourceShop,
        targetShop: pair.targetShop,
        lane: LANES.LIVE,
        linkId: link.id,
        payload: { dueAt: dueAt.toISOString(), ...started },
        availableAt,
      };
      const queuedJob = await queueJob(tx, {
        ...job,
        idempotencyKey: jobKeys.delete(link.id, dueAt),
      });
      // A key that already ended SUCCEEDED is never reused: a new one under the re-arm.
      if (queuedJob.status === "SUCCEEDED")
        await queueJob(tx, {
          ...job,
          idempotencyKey: `${jobKeys.delete(link.id, dueAt)}:rearm:${now.getTime()}`,
        });
    });
    queued++;
  }
  return queued;
}

// ---- Owner actions (sections 9 and 11) ----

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
const notFound = () =>
  new DomainError("MAPPING_NOT_FOUND", "Product not found.", 404);
const directionInput = z.object({ direction: z.enum(DIRECTIONS) }).strict();
const linkInput = z.object({ linkId: z.string().min(1).max(100) }).strict();
const sideInput = z.object({ side: z.enum(["A", "B"]) }).strict();

/** A link of this workspace's pair, looked up within the workspace. */
async function pairLink(
  tx: Tx,
  workspaceId: string,
  pair: StorePair,
  linkId: string,
) {
  const link = await tx.productMapping.findFirst({
    where: { id: linkId, workspaceId },
  });
  if (!link) throw notFound();
  const shops = [pair.sourceShop, pair.targetShop];
  if (
    !shops.includes(link.sourceShopDomain) ||
    !shops.includes(link.targetShopDomain)
  )
    throw notFound();
  return link;
}

/** Records a direction's approval, for Start's transaction on the switch-on page as well. */
export async function recordDeleteApproval(
  tx: Tx,
  input: {
    automation: PairAutomation;
    direction: Direction;
    by: string;
    now: Date;
  },
) {
  await tx.pairAutomation.update({
    where: { id: input.automation.id },
    data:
      input.direction === "A_TO_B"
        ? { deleteAtoB: { by: input.by, at: input.now.toISOString() } }
        : { deleteBtoA: { by: input.by, at: input.now.toISOString() } },
  });
}

/**
 * Approve a delete direction (section 9): owner only, audited, during switch-on and
 * after it. Recommended from an owner signed in to the store that would lose products,
 * which the result says. It never releases a delete already held.
 */
export async function approveDeleteDirection(actor: Actor, input: unknown) {
  const { direction } = directionInput.parse(input);
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    await recordDeleteApproval(tx, {
      automation,
      direction,
      by: actorKey(actor),
      now,
    });
    const statement = deleteDirections(pair, automation).find(
      (d) => d.direction === direction,
    )!;
    const fromLosingStore =
      actor.shop === shopOfSide(pair, losingSide(direction));
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "DELETE_DIRECTION_APPROVED",
      "PairAutomation",
      automation.id,
      {
        direction,
        from: statement.from,
        to: statement.to,
        statement: statement.statement,
        fromLosingStore,
      },
    );
    return { direction, fromLosingStore };
  });
}

/**
 * Withdraw a delete direction (section 9): owner only, audited, clears that approval.
 * Stage 3's re-read then holds that direction's waiting deletes as DELETE_HELD.
 */
export async function withdrawDeleteDirection(actor: Actor, input: unknown) {
  const { direction } = directionInput.parse(input);
  return serial(async (tx) => {
    const { automation, workspaceId } = await ownerPair(actor, tx);
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data:
        direction === "A_TO_B"
          ? { deleteAtoB: Prisma.JsonNull }
          : { deleteBtoA: Prisma.JsonNull },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "DELETE_DIRECTION_WITHDRAWN",
      "PairAutomation",
      automation.id,
      {
        direction,
      },
    );
    return { direction };
  });
}

/** The grace a delete waits, 5 minutes to 24 hours (5.5 stage 1); deletes seen later use it. */
export async function setDeleteGrace(actor: Actor, input: unknown) {
  const { minutes } = z
    .object({ minutes: z.number().int().min(GRACE.min).max(GRACE.max) })
    .strict()
    .parse(input);
  return serial(async (tx) => {
    const { automation, workspaceId } = await ownerPair(actor, tx);
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { graceMinutes: minutes },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "DELETE_GRACE_SET",
      "PairAutomation",
      automation.id,
      {
        from: automation.graceMinutes,
        to: minutes,
      },
    );
    return { minutes };
  });
}

function assertDeleteRun(automation: PairAutomation) {
  if (automation.status === "OFF" || automation.status === "OBSERVING")
    throw new DomainError(
      "AUTOMATION_OFF",
      automation.status === "OFF"
        ? "Automatic sync is off, so nothing is waiting to delete."
        : "SyncPilot is watching only, so it deletes nothing.",
      409,
    );
  if (automation.status === "PAUSED" && !pausedByOwner(automation))
    throw new DomainError(
      "PAUSED",
      "Sync is paused for another reason. Resume it first.",
      409,
    );
}

/**
 * Keep it's transaction (5.5 stage 2), also Restore's for each held link (section 11):
 * the link's PENDING or RETRY PRODUCT_DELETE is cancelled; the deleted side's GID moves to
 * `retiredGids`; the link becomes QUEUED holding only the twin's GID, with copyRound + 1
 * and its copy and delete fields cleared; its live keys retire with their sides; the
 * archive row becomes KEPT; and PRODUCT_COPY is queued from the twin's side, carrying
 * trigger owner. Nothing is written to either store here.
 */
export async function keepTransaction(
  tx: Tx,
  input: {
    link: ProductMapping;
    pair: StorePair;
    by: string;
    ownerAt: Date;
    reason: "KEEP_IT" | "RESTORE";
  },
  now: Date,
) {
  const { link, pair } = input;
  const deleted = link.deletedSide;
  if (deleted !== "A" && deleted !== "B") throw notFound();
  const twin = otherSide(deleted);
  const sides = productSides(link, pair);
  const deletedGid = sides[deleted].productGid;
  await tx.syncJob.updateMany({
    where: {
      linkId: link.id,
      operation: "PRODUCT_DELETE",
      status: { in: ["PENDING", "RETRY"] },
    },
    data: {
      status: "CANCELLED",
      lastError: `${input.reason}: The owner kept this product.`,
      leaseOwner: null,
      leaseUntil: null,
    },
  });
  const retired = [
    ...tagsOf(link.retiredGids),
    ...(deletedGid && !tagsOf(link.retiredGids).includes(deletedGid)
      ? [deletedGid]
      : []),
  ];
  const column =
    link.sourceShopDomain === shopOfSide(pair, deleted)
      ? { sourceProductGid: null }
      : { targetProductGid: null };
  const copyRound = link.copyRound + 1;
  const moved = await tx.productMapping.updateMany({
    where: { id: link.id, state: { in: ["DELETE_WAIT", "DELETE_HELD"] } },
    data: {
      ...column,
      state: "QUEUED",
      copyRound,
      copySentAt: null,
      copyStartedAt: null,
      deleteDueAt: null,
      deletedSide: null,
      deleteGatesOpenAtSeen: null,
      lastError: null,
      retiredGids: retired,
    },
  });
  if (!moved.count)
    throw new DomainError(
      "LINK_STATE",
      "This product is no longer waiting to delete.",
      409,
    );
  const variants = await tx.variantMapping.findMany({
    where: { productMappingId: link.id },
    select: { id: true },
  });
  await retireKeys(
    tx,
    await liveKeysOf(tx, { variantMappingIds: variants.map((v) => v.id) }),
    now,
  );
  await tx.productArchive.updateMany({
    where: { productMappingId: link.id, status: { in: LIVE_ARCHIVE } },
    data: { status: "KEPT" },
  });
  const job = await queueJob(tx, {
    idempotencyKey: jobKeys.copy(link.id, copyRound),
    workspaceId: link.workspaceId,
    operation: "PRODUCT_COPY",
    sourceShop: pair.sourceShop,
    targetShop: pair.targetShop,
    lane: LANES.LIVE,
    linkId: link.id,
    payload: {
      trigger: "owner",
      ownerAt: input.ownerAt.toISOString(),
      fromSide: twin,
      reason: input.reason,
    },
    availableAt: now,
  });
  await tx.auditEvent.create({
    data: {
      actor: input.by,
      shopDomain: shopOfSide(pair, deleted),
      workspaceId: link.workspaceId,
      action: input.reason === "RESTORE" ? "PRODUCT_RESTORED" : "PRODUCT_KEPT",
      resourceType: "ProductMapping",
      resourceId: link.id,
      details: {
        deletedSide: deleted,
        retiredGid: deletedGid,
        copyFrom: twin,
        copyRound,
        jobId: job.id,
      },
    },
  });
  return { copyRound, jobId: job.id };
}

/** Keep it (5.5 stage 2), on a waiting or held delete: restores into the store that deleted it. */
export async function keepProduct(actor: Actor, input: unknown) {
  const { linkId } = linkInput.parse(input);
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    const link = await pairLink(tx, workspaceId, pair, linkId);
    if (link.state !== "DELETE_WAIT" && link.state !== "DELETE_HELD")
      throw new DomainError(
        "LINK_STATE",
        "This product is not waiting to delete.",
        409,
      );
    // A stray is SyncPilot's own leftover copy, not a product a person deleted: Keep it
    // would retire the product it copies and copy the stray back over it.
    if (objectOf((await liveArchive(tx, link.id))?.lastCopy).stray === true)
      throw new DomainError(
        "STRAY",
        "This is SyncPilot's own leftover copy, not a deleted product. It settles at the due time.",
        409,
      );
    assertDeleteRun(automation);
    return keepTransaction(
      tx,
      { link, pair, by: actorKey(actor), ownerAt: now, reason: "KEEP_IT" },
      now,
    );
  });
}

/**
 * Delete now (5.5 stage 3), on a held delete: needs both gates open now, runs stage 3 again
 * from a fresh read without the seen-time condition, under a key of its own, and counts in
 * the guard again. Over the guard's limit it records the hold and queues nothing.
 */
export async function deleteNow(actor: Actor, input: unknown) {
  const { linkId } = linkInput.parse(input);
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    const link = await pairLink(tx, workspaceId, pair, linkId);
    if (
      link.state !== "DELETE_HELD" ||
      (link.deletedSide !== "A" && link.deletedSide !== "B")
    )
      throw new DomainError(
        "LINK_STATE",
        "Only a held delete can be deleted now.",
        409,
      );
    assertDeleteRun(automation);
    const switches = writeGates();
    if (!switches.SYNC)
      throw new DomainError(
        "WRITES_DISABLED",
        "Writes are off on the server.",
        409,
      );
    const side = link.deletedSide as Side;
    if (!deleteGatesOpen(automation, side, switches))
      throw new DomainError(
        "DELETES_CLOSED",
        switches.DELETE
          ? `Deletes from ${shopOfSide(pair, side)} to ${shopOfSide(pair, otherSide(side))} are not approved. Approve that direction first.`
          : "Product deletes are off on the server.",
        409,
      );
    const holds = readHolds(automation.holds);
    if (holds[holdKey("PRODUCT_DELETES", side)]?.held)
      throw new DomainError(
        "GUARD_HELD",
        `Deletes from ${shopOfSide(pair, side)} are stopped by the safety limit. Choose Let these through or Restore first.`,
        409,
      );
    const refused = await reserveGuard(
      tx,
      {
        automation,
        pair,
        reservations: [{ kind: "PRODUCT_DELETES", side, units: 1 }],
        linkId: link.id,
      },
      now,
    );
    if (refused.size) return { queued: false, held: true };
    const event = await tx.auditEvent.create({
      data: {
        actor: actorKey(actor),
        shopDomain: actor.shop,
        workspaceId,
        action: "PRODUCT_DELETE_NOW",
        resourceType: "ProductMapping",
        resourceId: link.id,
        details: { side },
      },
    });
    const job = await queueJob(tx, {
      idempotencyKey: jobKeys.deleteNow(link.id, event.id),
      workspaceId,
      operation: "PRODUCT_DELETE",
      sourceShop: pair.sourceShop,
      targetShop: pair.targetShop,
      lane: LANES.LIVE,
      linkId: link.id,
      payload: {
        trigger: "owner",
        ownerAt: now.toISOString(),
        deleteNow: true,
      },
      availableAt: now,
    });
    return { queued: true, held: false, jobId: job.id };
  });
}

// ---- Held variant rows (5.4 Variants step 4, package 5) ----

const rowInput = z.object({ rowId: z.string().min(1).max(100) }).strict();

/** A DELETE_HELD variant row of an ACTIVE link of this workspace's pair, and its removed side. */
async function heldVariantRow(
  tx: Tx,
  workspaceId: string,
  pair: StorePair,
  rowId: string,
) {
  const row = await tx.variantMapping.findFirst({
    where: { id: rowId, workspaceId },
    include: { productMapping: true },
  });
  const link = row?.productMapping;
  if (!row || !link) throw notFound();
  await pairLink(tx, workspaceId, pair, link.id);
  const removed = objectOf(row.lastCopy).removedSide;
  if (row.state !== "DELETE_HELD" || (removed !== "A" && removed !== "B"))
    throw new DomainError(
      "VARIANT_STATE",
      "This variant is not waiting for a removal.",
      409,
    );
  if (link.state !== "ACTIVE")
    throw new DomainError(
      "LINK_STATE",
      "This product is not syncing, so its variants wait.",
      409,
    );
  return { row, link, removed: removed as Side };
}

/** The link's pass for an owner's choice on a held variant row, under a key of its own. */
async function queueVariantChoice(
  tx: Tx,
  input: {
    link: ProductMapping;
    pair: StorePair;
    rowId: string;
    action: "DELETE_NOW" | "KEEP_IT";
    auditId: string;
    now: Date;
  },
) {
  const rows = await tx.dirtyResource.findMany({
    where: { productMappingId: input.link.id, kind: "PRODUCT" },
    select: { version: true },
  });
  const version = rows.reduce((sum, row) => sum + row.version, 0n);
  return queueJob(tx, {
    idempotencyKey: jobKeys.byOwner(jobKeys.pass(input.link.id, version), input.auditId),
    workspaceId: input.link.workspaceId,
    operation: "PRODUCT_PASS",
    sourceShop: input.pair.sourceShop,
    targetShop: input.pair.targetShop,
    lane: LANES.LIVE,
    linkId: input.link.id,
    payload: {
      trigger: "owner",
      ownerAt: input.now.toISOString(),
      full: true,
      variantChoice: { rowId: input.rowId, action: input.action, auditId: input.auditId },
    },
    availableAt: input.now,
  });
}

/**
 * Delete now on a held variant row (5.4 Variants step 4): owner only, audited, needs both
 * delete gates open now for the direction whose store loses the variant, and counts in
 * the guard again at the pass's removal step, which removes the variant that stayed.
 */
export async function deleteVariantNow(actor: Actor, input: unknown) {
  const { rowId } = rowInput.parse(input);
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    const { row, link, removed } = await heldVariantRow(tx, workspaceId, pair, rowId);
    assertDeleteRun(automation);
    const switches = writeGates();
    if (!switches.SYNC)
      throw new DomainError("WRITES_DISABLED", "Writes are off on the server.", 409);
    if (!deleteGatesOpen(automation, removed, switches))
      throw new DomainError(
        "DELETES_CLOSED",
        switches.DELETE
          ? `Deletes from ${shopOfSide(pair, removed)} to ${shopOfSide(pair, otherSide(removed))} are not approved. Approve that direction first.`
          : "Product deletes are off on the server.",
        409,
      );
    if (readHolds(automation.holds)[holdKey("VARIANT_REMOVALS", removed)]?.held)
      throw new DomainError(
        "GUARD_HELD",
        `Variant removals from ${shopOfSide(pair, removed)} are stopped by the safety limit. Choose Let these through first.`,
        409,
      );
    const event = await tx.auditEvent.create({
      data: {
        actor: actorKey(actor),
        shopDomain: actor.shop,
        workspaceId,
        action: "VARIANT_DELETE_NOW",
        resourceType: "VariantMapping",
        resourceId: row.id,
        details: { removedSide: removed, link: link.id },
      },
    });
    const job = await queueVariantChoice(tx, {
      link,
      pair,
      rowId: row.id,
      action: "DELETE_NOW",
      auditId: event.id,
      now,
    });
    return { queued: true, jobId: job.id };
  });
}

/**
 * Keep it on a held variant row: owner only, audited. The pass creates the variant again
 * in the store that removed it, from the one that stayed, and the row returns to ACTIVE.
 */
export async function keepVariant(actor: Actor, input: unknown) {
  const { rowId } = rowInput.parse(input);
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair } = await ownerPair(actor, tx);
    const { row, link, removed } = await heldVariantRow(tx, workspaceId, pair, rowId);
    assertDeleteRun(automation);
    if (!writeGates().SYNC)
      throw new DomainError("WRITES_DISABLED", "Writes are off on the server.", 409);
    const event = await tx.auditEvent.create({
      data: {
        actor: actorKey(actor),
        shopDomain: actor.shop,
        workspaceId,
        action: "VARIANT_KEPT",
        resourceType: "VariantMapping",
        resourceId: row.id,
        details: { removedSide: removed, link: link.id },
      },
    });
    const job = await queueVariantChoice(tx, {
      link,
      pair,
      rowId: row.id,
      action: "KEEP_IT",
      auditId: event.id,
      now,
    });
    return { queued: true, jobId: job.id };
  });
}

/**
 * The links a delete hold on this side keeps waiting: every delete from that side still
 * in its grace. A DELETE_HELD link is held by the gates, not the guard, and only Delete
 * now or Keep it ends it; a stray is SyncPilot's own leftover copy, which no person
 * deleted. Neither is the guard's to restore.
 */
async function heldDeletes(
  tx: Tx,
  workspaceId: string,
  pair: StorePair,
  side: Side,
  take?: number,
) {
  const shops = [pair.sourceShop, pair.targetShop];
  const strays = await tx.productArchive.findMany({
    where: {
      workspaceId,
      status: { in: LIVE_ARCHIVE },
      lastCopy: { path: ["stray"], equals: true },
    },
    select: { productMappingId: true },
  });
  return tx.productMapping.findMany({
    where: {
      workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      state: "DELETE_WAIT",
      deletedSide: side,
      id: { notIn: strays.map((row) => row.productMappingId) },
    },
    orderBy: { id: "asc" },
    take,
  });
}

async function deleteHold(actor: Actor, tx: Tx, side: Side) {
  const context = await ownerPair(actor, tx);
  const holds = readHolds(context.automation.holds);
  const key = holdKey("PRODUCT_DELETES", side);
  if (!holds[key]?.held)
    throw new DomainError(
      "NOT_HELD",
      "No deletes from that store are held.",
      409,
    );
  return { ...context, holds, key, hold: holds[key] };
}

/**
 * Restore for deletes (section 11): Keep it for each held link, recreating from the twin
 * in the store that deleted them, which fully rescues an accidental bulk delete because
 * the twins still exist. The hold then ends.
 */
export async function restoreHeldDeletes(actor: Actor, input: unknown) {
  const { side } = sideInput.parse(input);
  // A transaction per 100 links, so a large bulk delete commits in parts instead of
  // rolling back at the timeout; the batch that finds the last ends the hold.
  const batch = 100;
  let restored = 0;
  for (;;) {
    const kept = await serial(async (tx) => {
      const { automation, now, workspaceId, pair, holds, key } =
        await deleteHold(actor, tx, side);
      const links = await heldDeletes(tx, workspaceId, pair, side, batch);
      for (const link of links)
        await keepTransaction(
          tx,
          { link, pair, by: actorKey(actor), ownerAt: now, reason: "RESTORE" },
          now,
        );
      if (links.length === batch) return { count: links.length, last: false };
      delete holds[key];
      await tx.pairAutomation.update({
        where: { id: automation.id },
        data: { holds: holds as Prisma.InputJsonObject },
      });
      await audit(
        tx,
        actor,
        actor.shop,
        workspaceId,
        "GUARD_RESTORE",
        "PairAutomation",
        automation.id,
        {
          kind: "PRODUCT_DELETES",
          side,
          links: restored + links.length,
        },
      );
      return { count: links.length, last: true };
    });
    restored += kept.count;
    if (kept.last) return { restored };
  }
}

/**
 * Let these through for deletes (section 11): one allowance, the count shown plus 10%,
 * valid 60 minutes, audited. The waiting deletes then run at their due times, under every
 * other gate; a delete seen with a gate closed still holds.
 */
export async function letDeletesThrough(actor: Actor, input: unknown) {
  const { side } = sideInput.parse(input);
  return serial(async (tx) => {
    const { automation, now, workspaceId, pair, holds, key, hold } =
      await deleteHold(actor, tx, side);
    const links = await heldDeletes(tx, workspaceId, pair, side);
    holds[key] = {
      ...hold,
      held: false,
      allowance: allowanceFor(Math.max(hold.count ?? 0, links.length)),
      allowanceUntil: new Date(now.getTime() + ALLOWANCE_MS).toISOString(),
    };
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: { holds: holds as Prisma.InputJsonObject },
    });
    for (const link of links)
      await tx.syncJob.updateMany({
        where: {
          linkId: link.id,
          operation: "PRODUCT_DELETE",
          status: "PENDING",
        },
        data: {
          availableAt: new Date(
            Math.max(now.getTime(), link.deleteDueAt?.getTime() ?? 0),
          ),
        },
      });
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "GUARD_LET_THROUGH",
      "PairAutomation",
      automation.id,
      {
        kind: "PRODUCT_DELETES",
        side,
        links: links.length,
        allowance: holds[key].allowance,
      },
    );
    return { links: links.length };
  });
}

// ---- The Deleted products page (5.5, section 9) ----

const PAGE_SIZE = 50;
export type ArchiveView = {
  id: string;
  status: string;
  title: string | null;
  deletedFromShop: string;
  survivorShop: string | null;
  seenAt: Date;
  appliedAt: Date | null;
  images: { url: string | null; alt: string | null; position: number }[];
  variants: {
    title: string | null;
    sku: string | null;
    price: string | null;
  }[];
  stock: { item: string; available: number | null; location: string | null }[];
  edited: Record<string, unknown> | null;
  lastCopy: Prisma.JsonValue;
};

function archiveView(row: ProductArchive): ArchiveView {
  const copy = objectOf(row.lastCopy);
  const fields = objectOf(copy.fields as Prisma.JsonValue);
  const list = (value: unknown) =>
    Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
  return {
    id: row.id,
    status: row.status,
    title: typeof fields.title === "string" ? fields.title : null,
    deletedFromShop: row.deletedFromShop,
    survivorShop: row.survivorShop,
    seenAt: row.seenAt,
    appliedAt: row.appliedAt,
    images: list(copy.media)
      .filter((m) => !m.type || m.type === "IMAGE")
      .map((m) => ({
        url: typeof m.url === "string" ? m.url : null,
        alt: typeof m.alt === "string" ? m.alt : null,
        position: Number(m.position) || 0,
      })),
    variants: list(copy.variants).map((v) => ({
      title: typeof v.title === "string" ? v.title : null,
      sku: typeof v.sku === "string" ? v.sku : null,
      price: typeof v.price === "string" ? v.price : null,
    })),
    stock: list(copy.levels).flatMap((entry) =>
      list(entry.locations).map((level) => ({
        item: String(entry.item),
        available: typeof level.available === "number" ? level.available : null,
        location: typeof level.location === "string" ? level.location : null,
      })),
    ),
    edited: row.editedSinceBase ? objectOf(row.editedSinceBase) : null,
    lastCopy: row.lastCopy,
  };
}

/**
 * What the Deleted products page shows, workspace scoped: archive rows APPLIED or
 * BOTH_GONE, newest first; the deletes waiting and held, with their choices; the two
 * directions; the grace; and any delete hold of the guard. No recreate: a person
 * recreates a product by hand from its last copy, and 5.3 copies it to the other store.
 */
export async function deletedProductsPage(actor: Actor, page = 1) {
  const { workspaceId, pair } = await requireWorkspace(actor);
  const automation = await prisma.pairAutomation.findUnique({
    where: { storePairId: pair.id },
  });
  const shops = [pair.sourceShop, pair.targetShop];
  const skip = (Math.max(1, Math.floor(page)) - 1) * PAGE_SIZE;
  const [archives, total, pending] = await Promise.all([
    prisma.productArchive.findMany({
      where: { workspaceId, status: { in: ["APPLIED", "BOTH_GONE"] } },
      orderBy: [{ seenAt: "desc" }, { id: "desc" }],
      skip,
      take: PAGE_SIZE,
    }),
    prisma.productArchive.count({
      where: { workspaceId, status: { in: ["APPLIED", "BOTH_GONE"] } },
    }),
    prisma.productMapping.findMany({
      where: {
        workspaceId,
        sourceShopDomain: { in: shops },
        targetShopDomain: { in: shops },
        state: { in: ["DELETE_WAIT", "DELETE_HELD", "DELETING"] },
      },
      orderBy: [{ deleteDueAt: "asc" }, { id: "asc" }],
      take: 500,
    }),
  ]);
  const live = pending.length
    ? await prisma.productArchive.findMany({
        where: {
          productMappingId: { in: pending.map((l) => l.id) },
          status: { in: LIVE_ARCHIVE },
        },
        orderBy: { seenAt: "desc" },
      })
    : [];
  // An edit to the twin during the wait is not synced; its delivery leaves the twin's
  // dirty row unprocessed, which is what the countdown's "Edited in ..." shows, with its
  // time. Stage 3 later saves the fields it changed with the last copy.
  const twinOf = (link: ProductMapping) =>
    link.deletedSide === "A" || link.deletedSide === "B"
      ? productSides(link, pair)[otherSide(link.deletedSide)]
      : null;
  const twins = pending.flatMap((link) => {
    const twin = twinOf(link);
    return twin?.productGid
      ? [{ shopDomain: twin.shop, gid: twin.productGid }]
      : [];
  });
  const twinRows = twins.length
    ? await prisma.dirtyResource.findMany({
        where: { kind: "PRODUCT", OR: twins },
      })
    : [];
  const editedAt = (link: ProductMapping, seenAt: Date | undefined) => {
    const twin = twinOf(link);
    const row = twinRows.find(
      (r) => r.shopDomain === twin?.shop && r.gid === twin?.productGid,
    );
    return row &&
      seenAt &&
      row.version > row.processedVersion &&
      row.lastSeenAt > seenAt
      ? row.lastSeenAt
      : null;
  };
  const holds = readHolds(automation?.holds);
  const now = await databaseNow();
  return {
    paired: true,
    canManage: actor.role === "OWNER",
    now,
    deletesSwitch: writeGates().DELETE,
    status: automation?.status ?? "OFF",
    graceMinutes: automation ? graceMinutesOf(automation) : GRACE.default,
    directions: automation ? deleteDirections(pair, automation) : [],
    guard: SIDES.filter(
      (side) => holds[holdKey("PRODUCT_DELETES", side)]?.held,
    ).map((side) => ({
      side,
      shop: shopOfSide(pair, side),
      count: holds[holdKey("PRODUCT_DELETES", side)]?.count ?? 0,
    })),
    pending: pending.map((link) => {
      const archive = live.find((row) => row.productMappingId === link.id);
      const side =
        link.deletedSide === "A" || link.deletedSide === "B"
          ? link.deletedSide
          : null;
      // The app's own leftover copy, not a product a person deleted: no Keep it.
      const stray = objectOf(archive?.lastCopy).stray === true;
      return {
        linkId: link.id,
        state: link.state,
        title: archive ? archiveView(archive).title : null,
        stray,
        note: !stray
          ? null
          : link.state === "DELETE_HELD"
            ? "SyncPilot's own leftover copy, held: Delete now removes it."
            : "SyncPilot's own leftover copy; it settles at the due time.",
        deletedFromShop: side && !stray ? shopOfSide(pair, side) : null,
        survivorShop: side ? shopOfSide(pair, otherSide(side)) : null,
        dueAt: link.deleteDueAt,
        // A delete seen with a gate closed waits for Delete now, not for a countdown.
        waitsForDeleteNow:
          link.state === "DELETE_WAIT" && link.deleteGatesOpenAtSeen !== true,
        edited: archive?.editedSinceBase
          ? objectOf(archive.editedSinceBase)
          : null,
        editedAt: editedAt(link, archive?.seenAt),
        lastError: link.lastError,
      };
    }),
    deleted: archives.map(archiveView),
    pages: { page: Math.max(1, Math.floor(page)), total, size: PAGE_SIZE },
  };
}
