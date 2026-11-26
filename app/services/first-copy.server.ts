import { randomUUID } from "node:crypto";
import {
  Prisma,
  type FirstCopyRun,
  type PairAutomation,
  type ProductMapping,
  type StorePair,
  type SyncJob,
  type WriteIntent,
} from "@prisma/client";
import prisma from "../db.server";
import {
  MEDIA_STATUS_QUERY,
  NEW_PRODUCT_CLASSIFY_QUERY,
  PRODUCT_BY_PAIR_ID_QUERY,
  PRODUCT_OPERATION_QUERY,
  PRODUCT_PUBLICATIONS_QUERY,
  PRODUCT_SET_MUTATION,
  PUBLICATIONS_QUERY,
  PUBLISH_MUTATION,
  VARIANTS_BY_SKU_QUERY,
} from "../domain/first-copy-operations";
import {
  buildCreate,
  excludedKind,
  pairByOptions,
  pairImages,
  sameSku,
  skuQuery,
  skusOf,
  skuVerdict,
  tokenPosition,
  type CopyImage,
  type CopyRecord,
  type CreateRequest,
  type CoreNode,
  type MediaNode,
  type OriginRead,
  type SkuFinding,
  type SkuVerdict,
  type VariantNode,
} from "../domain/first-copy";
import { holdKey, readHolds } from "../domain/guard-limits";
import { DomainError, normalizeShop } from "../domain/guards";
import {
  jobKeys,
  jobTrigger,
  LANES,
  type JobTrigger,
} from "../domain/job-operations";
import {
  PRODUCT_CORE_QUERY,
  PRODUCT_FIELDS_MUTATION,
  PRODUCT_MEDIA_PAGE,
  PRODUCT_MEDIA_QUERY,
} from "../domain/product-operations";
import {
  productFieldsOf,
  sameIgnoringWhitespace,
  PRODUCT_FIELD_NAMES,
  type ProductFields,
  type ProductNode,
} from "../domain/product-merge";
import {
  fieldsRead,
  liveVariantOf,
  sameVariantValue,
  type ProductOption,
  type VariantBase,
  type VariantNode as FullVariantNode,
} from "../domain/variant-merge";
import { jobMode } from "../domain/run-mode";
import {
  otherSide,
  productSides,
  shopOfSide,
  sideOfShop,
  type Side,
} from "../domain/sides";
import { stableHash, SyncError } from "../domain/sync";
import {
  PRODUCT_VARIANTS_PAGE,
  PRODUCT_VARIANTS_QUERY,
} from "../domain/sync-operations";
import { writeGates } from "../domain/write-gates";
import {
  FIRST_COPY_WINDOW_MS,
  KEY_DONE_SQL,
  feedDoneAt,
  publishLinkWhenDone,
  triggerPayload,
  windowTrigger,
} from "./copy-publish.server";
import { databaseNow } from "./database-clock.server";
import { deleteSeen } from "./delete-flow.server";
import { endJobWith, rescheduleJob } from "./job-steps.server";
import {
  linkProductSides,
  linkVariants,
  mappedLocations,
  readProductLink,
} from "./product-links.server";
import { holdSide, lockAutomation } from "./product-guard.server";
import { ShopMismatch, productGone } from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import { liveKeysOf, openSeedingKey, retireKeys } from "./stock-lane.server";
import { structureOf } from "./variant-pass.server";
import {
  STOPPED,
  jobHandlers,
  queueJob,
  stopBeforeWrite,
} from "./sync-engine.server";

/**
 * The first copy (WPAS-v2 5.2): the feed that gives each origin product one link before
 * any write, PRODUCT_COPY's steps a to g, PRODUCT_PUBLISH (h) and MEDIA_FOLLOWUP (i), the
 * run's end, and re-arm from state. Every read and write names one shop and uses that
 * store's own token; no transaction stays open across a Shopify call. A gone origin, or
 * a copy a person deleted, enters the delete flow (delete-flow.server.ts, 5.5 stage 1).
 * Keep it and Restore queue PRODUCT_COPY too, from the twin's side into the store that
 * deleted the product.
 */
type Tx = Prisma.TransactionClient;
const MINUTE = 60_000;
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A send of this round less than this long ago may still land (5.2 e). */
export const COPY_UNCERTAIN_MS = 2 * MINUTE;
/** The feed keeps at most this many copies queued in lane 2, and waits on echo storms. */
export const FEED_QUEUE = 10;
export const FEED_STORM = 800;
/** MEDIA_FOLLOWUP polls for up to 30 minutes (5.2 i). */
export const MEDIA_TIMEOUT_MS = 30 * MINUTE;
/** The owner-action window keys a trigger-owner job opens get (4.5). */
const KEY_WINDOW_MS = 10 * MINUTE;
const DEFER_MS = MINUTE;
const LIVE_LINK_STATES = ["QUEUED", "COPYING"];
/** A copy that landed and then entered the delete flow still counts as copied. */
const COPY_LANDED_DELETES = ["DELETE_WAIT", "DELETE_HELD", "DELETING", "DELETED"];
/** Statuses a copy is created as a draft for, until PRODUCT_PUBLISH sets them (5.2 h). */
const DRAFT_FIRST = ["ACTIVE", "UNLISTED"];

/** Test-only crash points between the effects of a copy. Never set outside tests. */
export const copyHooks: {
  effect?: (
    point: "claims-committed" | "sent-marked" | "response" | "committed",
  ) => void | Promise<void>;
} = {};

// ---- Reads, each in its own store ----

const domainOf = (value: string | null | undefined) => {
  try {
    return value ? normalizeShop(value) : null;
  } catch {
    return null;
  }
};
const assertShop = (shop: string, answered: string | null | undefined) => {
  if (!answered || domainOf(answered) !== domainOf(shop))
    throw new ShopMismatch(shop, answered ?? null);
};

/** A product's core, every variant and every media node, live; null when it is gone. */
export async function readFullProduct(
  shop: string,
  gid: string,
): Promise<OriginRead | null> {
  const body = await shopifyRequest<{
    shop?: { myshopifyDomain?: string | null } | null;
    product: CoreNode | null;
  }>(shop, PRODUCT_CORE_QUERY, { id: gid });
  assertShop(shop, body.shop?.myshopifyDomain);
  if (!body.product) return null;
  if (body.product.id !== gid)
    throw new SyncError(
      "PARTIAL_GRAPHQL_ERROR",
      "Shopify returned a different product than the one asked for.",
      true,
    );
  const variants: VariantNode[] = [];
  let after: string | null = null;
  for (let page = 0; ; page++) {
    if (page > 100)
      throw new SyncError("PARTIAL_GRAPHQL_ERROR", "Too many pages.", true);
    type Page = {
      product: {
        variants: {
          nodes: VariantNode[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } | null;
    };
    const page$: Page = await shopifyRequest<Page>(shop, PRODUCT_VARIANTS_QUERY, {
      id: gid,
      first: PRODUCT_VARIANTS_PAGE,
      after,
    });
    if (!page$.product) return null;
    variants.push(...page$.product.variants.nodes);
    if (!page$.product.variants.pageInfo.hasNextPage) break;
    after = page$.product.variants.pageInfo.endCursor;
  }
  const media: MediaNode[] = [];
  after = null;
  for (let page = 0; ; page++) {
    if (page > 100)
      throw new SyncError("PARTIAL_GRAPHQL_ERROR", "Too many pages.", true);
    type Page = {
      product: {
        media: {
          nodes: MediaNode[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } | null;
    };
    const page$: Page = await shopifyRequest<Page>(shop, PRODUCT_MEDIA_QUERY, {
      id: gid,
      first: PRODUCT_MEDIA_PAGE,
      after,
    });
    if (!page$.product) return null;
    media.push(...page$.product.media.nodes);
    if (!page$.product.media.pageInfo.hasNextPage) break;
    after = page$.product.media.pageInfo.endCursor;
  }
  return { core: body.product, variants, media };
}

/** The product in this store whose `$app sync_id` is this link's key (5.1 item 2). */
export async function findCopy(shop: string, linkKey: string) {
  const body = await shopifyRequest<{
    productByIdentifier: { id: string; handle: string; updatedAt: string } | null;
  }>(shop, PRODUCT_BY_PAIR_ID_QUERY, {
    identifier: { customId: { key: "sync_id", value: linkKey } },
  });
  return body.productByIdentifier ?? null;
}
async function productByHandle(shop: string, handle: string) {
  const body = await shopifyRequest<{
    productByIdentifier: { id: string } | null;
  }>(shop, PRODUCT_BY_PAIR_ID_QUERY, { identifier: { handle } });
  return body.productByIdentifier?.id ?? null;
}

export type Classified = {
  id: string;
  createdAt: string;
  updatedAt: string;
  handle: string;
  title: string;
  status: string;
  isGiftCard?: boolean | null;
  combinedListingRole?: string | null;
  hasVariantsThatRequiresComponents?: boolean | null;
  requiresSellingPlan?: boolean | null;
  variantsCount?: { count: number } | null;
  marker?: { value: string } | null;
  variants: {
    nodes: { id: string; sku: string | null }[];
    pageInfo: { hasNextPage: boolean };
  };
};
/** SyncPilotNewProductClassify, in its own store; null when the product is gone. */
export async function classifyProduct(shop: string, gid: string) {
  const body = await shopifyRequest<{ product: Classified | null }>(
    shop,
    NEW_PRODUCT_CLASSIFY_QUERY,
    { id: gid },
  );
  return body.product ?? null;
}

// ---- The pair's links ----

type PairLinks = {
  links: ProductMapping[];
  /** The link holding a GID in a shop's own column. */
  holder: (shop: string, gid: string) => ProductMapping | undefined;
  byKey: Map<string, ProductMapping>;
};
export async function pairLinks(
  db: Tx | typeof prisma,
  workspaceId: string,
  pair: StorePair,
): Promise<PairLinks> {
  const shops = [pair.sourceShop, pair.targetShop];
  const links = await db.productMapping.findMany({
    where: {
      workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
    },
  });
  const held = new Map<string, ProductMapping>();
  for (const link of links)
    for (const side of ["A", "B"] as const) {
      const gid = productSides(link, pair)[side].productGid;
      if (gid) held.set(`${shopOfSide(pair, side)}|${gid}`, link);
    }
  return {
    links,
    holder: (shop, gid) => held.get(`${shop}|${gid}`),
    byKey: new Map(links.map((link) => [link.linkKey, link])),
  };
}
export const retiredOf = (link: ProductMapping) =>
  (Array.isArray(link.retiredGids) ? link.retiredGids : []).filter(
    (gid): gid is string => typeof gid === "string",
  );
const DELETING = new Set(["DELETE_WAIT", "DELETING"]);
/** The states in which a link holding both GIDs links its products (5.1's SKU guard table). */
const LINKED_STATES = ["ACTIVE", "DELETE_WAIT", "DELETING", "DELETE_HELD"];

/**
 * The SKU guard (5.1): before any copy, the product's SKUs are looked for in the other
 * store live (the search can lag and be fuzzy, so results are compared in code), in the
 * VariantSnapshot index, in SkuClaim, and in a live read of the other store's unlinked
 * dirty rows (which does not lag). Rows of the copying link itself never count.
 */
export async function skuGuard(input: {
  workspaceId: string;
  pair: StorePair;
  /** The store the product is copied from: "this store" in 5.1's table. */
  side: Side;
  skus: string[];
  own: { linkId?: string; gids: string[] };
}): Promise<{ verdict: SkuVerdict; findings: SkuFinding[] }> {
  const { pair, side, skus } = input;
  if (!skus.length) return { verdict: { action: "COPY" }, findings: [] };
  const here = shopOfSide(pair, side),
    there = shopOfSide(pair, otherSide(side));
  // Targeted lookups, so a large first copy does not read every link for every product.
  const shops = [pair.sourceShop, pair.targetShop];
  const scope = {
    workspaceId: input.workspaceId,
    sourceShopDomain: { in: shops },
    targetShopDomain: { in: shops },
  };
  const holders = new Map<string, ProductMapping | null>();
  const holderOf = async (shop: string, gid: string) => {
    const key = `${shop}|${gid}`;
    if (!holders.has(key))
      holders.set(
        key,
        await prisma.productMapping.findFirst({
          where: {
            ...scope,
            OR: [
              { sourceShopDomain: shop, sourceProductGid: gid },
              { targetShopDomain: shop, targetProductGid: gid },
            ],
          },
        }),
      );
    return holders.get(key) ?? undefined;
  };
  const byKey = (linkKey: string) =>
    prisma.productMapping.findFirst({ where: { ...scope, linkKey } });
  const own = new Set(input.own.gids);
  const ownLink = input.own.linkId
    ? ((await prisma.productMapping.findUnique({
        where: { id: input.own.linkId },
      })) ?? undefined)
    : undefined;
  if (ownLink) for (const gid of retiredOf(ownLink)) own.add(gid);
  const findings: SkuFinding[] = [];
  const has = (sku: string | null) =>
    skus.find((wanted) => sameSku(wanted, sku));
  const markerHolder = new Map<string, ProductMapping | null>();
  /** A product in the other store: held by a link (its GID or its marker), or unlinked. */
  const otherStore = async (gid: string, sku: string) => {
    if (own.has(gid)) return;
    let link = await holderOf(there, gid);
    if (!link) {
      if (!markerHolder.has(gid)) {
        const live = await classifyProduct(there, gid);
        markerHolder.set(
          gid,
          live?.marker?.value ? await byKey(live.marker.value) : null,
        );
      }
      link = markerHolder.get(gid) ?? undefined;
    }
    if (link && link.id === ownLink?.id) return;
    if (link && DELETING.has(link.state)) {
      findings.push({ kind: "TWIN_DELETING", sku, linkId: link.id });
      return;
    }
    // Only an ACTIVE link or one in the delete flow, holding both GIDs, links the
    // product (5.1's table). Any other (queued, held, excluded, abandoned, or stopped
    // by hand with both GIDs) links it to nothing: for the guard it is unlinked. A copy
    // under way is a claim, which the claim rule reads; a QUEUED link has none yet.
    const sides = link ? productSides(link, pair) : null;
    const linked =
      !!link &&
      LINKED_STATES.includes(link.state) &&
      !!sides?.A.productGid &&
      !!sides?.B.productGid;
    if (!linked && !(link && link.state === "COPYING"))
      findings.push({ kind: "OTHER_UNLINKED", sku, gid });
  };
  for (let at = 0; at < skus.length; at += 20) {
    const chunk = skus.slice(at, at + 20);
    let after: string | null = null;
    for (let page = 0; page < 20; page++) {
      type Page = {
        productVariants: {
          nodes: { id: string; sku: string | null; product: { id: string } }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      const body: Page = await shopifyRequest<Page>(there, VARIANTS_BY_SKU_QUERY, {
        query: skuQuery(chunk),
        after,
      });
      for (const node of body.productVariants.nodes) {
        const sku = has(node.sku);
        if (sku) await otherStore(node.product.id, sku);
      }
      if (!body.productVariants.pageInfo.hasNextPage) break;
      after = body.productVariants.pageInfo.endCursor;
    }
  }
  const indexed = await prisma.variantSnapshot.findMany({
    where: { shopDomain: { in: [here, there] }, sku: { in: skus } },
    select: { shopDomain: true, productGid: true, sku: true },
  });
  for (const row of indexed) {
    const sku = has(row.sku);
    if (!sku || own.has(row.productGid)) continue;
    if (row.shopDomain === there) {
      await otherStore(row.productGid, sku);
      continue;
    }
    const link = await holderOf(here, row.productGid);
    if (!link || link.id === ownLink?.id) continue;
    if (DELETING.has(link.state)) {
      findings.push({ kind: "TWIN_DELETING", sku, linkId: link.id });
      continue;
    }
    findings.push({
      kind: "SAME_STORE",
      sku,
      gid: row.productGid,
      // A link with no recorded origin (a manual link) reads as a Duplicate here.
      started: link.originSide && link.originSide !== side ? "OTHER" : "THIS",
    });
  }
  const claims = await prisma.skuClaim.findMany({
    where: {
      workspaceId: input.workspaceId,
      sku: { in: skus },
      ...(input.own.linkId
        ? { productMappingId: { not: input.own.linkId } }
        : {}),
    },
  });
  // Only a copy under way claims: a COPYING link, or an ACTIVE one whose pass is
  // creating variants (package 5's create, its VARIANTS or STRUCTURE intent PENDING). A
  // claim Turn off, a dead letter or a hold left behind stands for no copy under way.
  const copying = new Set(
    (
      await prisma.productMapping.findMany({
        where: {
          id: { in: [...new Set(claims.map((claim) => claim.productMappingId))] },
          OR: [
            { state: "COPYING" },
            {
              state: "ACTIVE",
              writeIntents: {
                some: { status: "PENDING", kind: { in: ["VARIANTS", "STRUCTURE"] } },
              },
            },
          ],
        },
        select: { id: true },
      })
    ).map((link) => link.id),
  );
  for (const claim of claims)
    if (copying.has(claim.productMappingId))
      findings.push({
        kind: "CLAIM",
        sku: claim.sku,
        linkId: claim.productMappingId,
        from: claim.originShop === here ? "THIS" : "OTHER",
      });
  const dirty = await prisma.$queryRaw<{ gid: string }[]>`
    SELECT gid FROM "DirtyResource" WHERE "workspaceId" = ${input.workspaceId}
      AND "shopDomain" = ${there} AND kind = 'PRODUCT' AND "productMappingId" IS NULL
      AND version > "processedVersion"
    ORDER BY "lastSeenAt" DESC LIMIT 50`;
  for (const { gid } of dirty) {
    if (own.has(gid) || (await holderOf(there, gid))) continue;
    const live = await classifyProduct(there, gid);
    if (!live) continue;
    if (live.marker?.value && (await byKey(live.marker.value))) continue;
    for (const variant of live.variants.nodes) {
      const sku = has(variant.sku);
      if (sku) findings.push({ kind: "OTHER_UNLINKED", sku, gid });
    }
  }
  return { verdict: skuVerdict(findings), findings };
}

/** `turnedOnBy` is still an ACTIVE OWNER of one of the pair's stores, as assertApprover checks. */
export async function ownerActive(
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

/** The verified pair and its automation for a link, or null. */
export async function pairOfLink(link: ProductMapping) {
  const pair = await prisma.storePair.findFirst({
    where: {
      workspaceId: link.workspaceId,
      status: "VERIFIED",
      OR: [
        { sourceShop: link.sourceShopDomain, targetShop: link.targetShopDomain },
        { sourceShop: link.targetShopDomain, targetShop: link.sourceShopDomain },
      ],
    },
  });
  if (!pair) return null;
  const automation = await prisma.pairAutomation.findUnique({
    where: { storePairId: pair.id },
  });
  if (!automation || automation.workspaceId !== link.workspaceId) return null;
  return { pair, automation };
}

/** The link's column for a side, in its own orientation. */
const columnOf = (link: ProductMapping, pair: StorePair, side: Side) =>
  link.sourceShopDomain === shopOfSide(pair, side)
    ? ("sourceProductGid" as const)
    : ("targetProductGid" as const);

async function releaseClaims(tx: Tx, linkId: string) {
  await tx.skuClaim.deleteMany({ where: { productMappingId: linkId } });
}

/** One OPEN Needs a look row per code and resource. */
export async function openRow(
  tx: Tx,
  input: {
    workspaceId: string;
    code: string;
    resourceId: string;
    jobId?: string;
    details: Record<string, unknown>;
  },
) {
  const open = await tx.syncConflict.findFirst({
    where: {
      workspaceId: input.workspaceId,
      code: input.code,
      resourceId: input.resourceId,
      status: "OPEN",
    },
  });
  if (open) return open;
  return tx.syncConflict.create({
    data: {
      workspaceId: input.workspaceId,
      code: input.code,
      resourceId: input.resourceId,
      jobId: input.jobId,
      details: json(input.details),
    },
  });
}
/** An information row: inserted RESOLVED and shown in Activity. */
export async function informationRow(
  tx: Tx,
  input: {
    workspaceId: string;
    code: string;
    resourceId: string;
    jobId?: string;
    details: Record<string, unknown>;
  },
  now: Date,
) {
  return tx.syncConflict.create({
    data: {
      workspaceId: input.workspaceId,
      code: input.code,
      status: "RESOLVED",
      resolvedAt: now,
      resolution: "INFORMATION",
      resourceId: input.resourceId,
      jobId: input.jobId,
      details: json(input.details),
    },
  });
}

// ---- PRODUCT_COPY (5.2 step 6) ----

export type CopyPayload = {
  round: number;
  /** The side copied from; the target is the other. */
  fromSide: Side;
  runId?: string;
  /** Copy anyway: skips the SKU guard for this round. */
  copyAnyway?: number;
  /** Copy again: products/delete deliveries before this are ignored. */
  copyAgainAt?: string;
  /** Copy with a new handle: sends none. */
  newHandle?: boolean;
  goneTries?: number;
  /** Keep it or Restore (5.5 stage 2): recreates the deleted product from its twin. */
  reason?: "KEEP_IT" | "RESTORE";
};
/** The round in a key `copy:<linkId>:<copyRound>`, as Keep it and Restore queue it. */
function roundOfKey(job: SyncJob) {
  const match = /^copy:(.+):(\d+)$/.exec(job.idempotencyKey ?? "");
  return match && match[1] === job.linkId ? Number(match[2]) : null;
}
function copyPayloadOf(job: SyncJob): CopyPayload | null {
  const raw = asObject(job.payload);
  const reason =
    raw.reason === "KEEP_IT" || raw.reason === "RESTORE" ? raw.reason : undefined;
  // Keep it and Restore carry no round: it is the key's.
  const round =
    typeof raw.round === "number" ? raw.round : reason ? roundOfKey(job) : null;
  if (round === null || (raw.fromSide !== "A" && raw.fromSide !== "B"))
    return null;
  return {
    round,
    reason,
    fromSide: raw.fromSide,
    runId: typeof raw.runId === "string" ? raw.runId : undefined,
    copyAnyway: typeof raw.copyAnyway === "number" ? raw.copyAnyway : undefined,
    copyAgainAt:
      typeof raw.copyAgainAt === "string" ? raw.copyAgainAt : undefined,
    newHandle: raw.newHandle === true,
    goneTries: typeof raw.goneTries === "number" ? raw.goneTries : 0,
  };
}

type CopyContext = {
  job: SyncJob;
  workerId: string;
  trigger: JobTrigger;
  payload: CopyPayload;
  link: ProductMapping;
  pair: StorePair;
  automation: PairAutomation;
  from: Side;
  to: Side;
  fromShop: string;
  toShop: string;
  originGid: string;
};

/** Ends the job unless the link is still copying in this round. */
async function stillCopying(tx: Tx, ctx: CopyContext, states = LIVE_LINK_STATES) {
  await tx.$queryRaw`SELECT id FROM "ProductMapping" WHERE id = ${ctx.link.id} FOR UPDATE`;
  const link = await tx.productMapping.findUnique({
    where: { id: ctx.link.id },
  });
  if (!link || link.copyRound !== ctx.payload.round || !states.includes(link.state))
    return null;
  return link;
}

/** HELD with a reason and its OPEN row; claims released, nothing sent. */
async function holdLink(
  ctx: CopyContext,
  code: string,
  details: Record<string, unknown>,
) {
  await prisma.$transaction(async (tx) => {
    const link = await stillCopying(tx, ctx);
    if (!link) return;
    await tx.productMapping.update({
      where: { id: link.id },
      data: { state: "HELD", holdReason: code },
    });
    await releaseClaims(tx, link.id);
    await openRow(tx, {
      workspaceId: link.workspaceId,
      code,
      resourceId: link.id,
      jobId: ctx.job.id,
      details: { link: link.id, side: ctx.from, ...details },
    });
  });
  return endJobWith(ctx.job, ctx.workerId, code, details);
}

/**
 * The delete flow (5.2 b and e): in one fenced transaction, the link takes the copy's GID
 * when one was found, the round's COPY intent becomes APPLIED because that copy landed,
 * the claims are released, and the link enters 5.5 stage 1 with the gone side deleted,
 * as a delete seen now. Nothing is deleted in either store here: PRODUCT_DELETE decides
 * at the due time, under the grace, the last copy, the guard and both delete gates.
 */
async function deleteFlow(
  ctx: CopyContext,
  input: { deletedSide: Side; targetGid: string | null; intentId?: string },
) {
  const seen = await prisma.$transaction(async (tx) => {
    const link = await stillCopying(tx, ctx);
    if (!link) return null;
    const now = await databaseNow(tx);
    const adopted = input.targetGid
      ? await tx.productMapping.update({
          where: { id: link.id },
          data: { [columnOf(link, ctx.pair, ctx.to)]: input.targetGid },
        })
      : link;
    if (input.intentId)
      await tx.writeIntent.updateMany({
        where: { id: input.intentId, status: "PENDING" },
        data: { status: "APPLIED", resolvedAt: now },
      });
    await releaseClaims(tx, link.id);
    return deleteSeen(
      tx,
      {
        automationId: ctx.automation.id,
        pair: ctx.pair,
        link: adopted,
        side: input.deletedSide,
        trigger: ctx.trigger,
        actor: "system:copy",
      },
      now,
    );
  });
  if (!seen) return endJobWith(ctx.job, ctx.workerId, "STALE_ROUND", {});
  return endJobWith(ctx.job, ctx.workerId, "DELETE_SEEN", {
    deletedSide: input.deletedSide,
    dueAt: seen.dueAt.toISOString(),
    gatesOpen: seen.gatesOpen,
  });
}

async function stopAt(ctx: CopyContext, reason: string, step: string) {
  await stopBeforeWrite(
    ctx.job,
    ctx.workerId,
    { link: ctx.link.id, reason, step },
    String(ctx.payload.round),
  );
  return STOPPED;
}

/**
 * Step b found the origin gone (5.2 b): if step e's lookup finds the copy, the link adopts
 * it and enters the delete flow with the origin side gone; otherwise ABANDONED.
 */
async function originGone(ctx: CopyContext, intent: WriteIntent | null) {
  let proven: boolean;
  try {
    proven = await productGone(ctx.fromShop, ctx.originGid);
  } catch (error) {
    if (error instanceof ShopMismatch) return shopMismatch(ctx, ctx.from, error);
    throw error;
  }
  if (!proven) {
    const tries = ctx.payload.goneTries ?? 0;
    if (tries < 3)
      return rescheduleJob(ctx.job, ctx.workerId, 5_000, "READ_LAG", {
        goneTries: tries + 1,
      });
    throw new SyncError(
      "READ_LAG",
      "The product read as missing but Shopify still lists it.",
      true,
    );
  }
  // Step e's wait holds here too: a create sent under 2 minutes ago can still land, and
  // a look now would leave it a stray.
  const now = await databaseNow();
  const sentAt = ctx.link.copySentAt;
  if (sentAt && now.getTime() - sentAt.getTime() < COPY_UNCERTAIN_MS)
    return rescheduleJob(
      ctx.job,
      ctx.workerId,
      sentAt.getTime() + COPY_UNCERTAIN_MS - now.getTime(),
      "COPY_SENT_RECENTLY",
    );
  const copy = await findCopy(ctx.toShop, ctx.link.linkKey);
  if (copy)
    return deleteFlow(ctx, {
      deletedSide: ctx.from,
      targetGid: copy.id,
      intentId: intent?.id,
    });
  await prisma.$transaction(async (tx) => {
    const link = await stillCopying(tx, ctx);
    if (!link) return;
    const now = await databaseNow(tx);
    await tx.productMapping.update({
      where: { id: link.id },
      data: { state: "ABANDONED", lastError: "ORIGIN_GONE" },
    });
    await tx.writeIntent.updateMany({
      where: { productMappingId: link.id, kind: "COPY", status: "PENDING" },
      data: { status: "NOT_APPLIED", resolvedAt: now },
    });
    await releaseClaims(tx, link.id);
  });
  return endJobWith(ctx.job, ctx.workerId, "ORIGIN_GONE", {});
}

async function shopMismatch(ctx: CopyContext, side: Side, error: ShopMismatch) {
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
  return endJobWith(ctx.job, ctx.workerId, "SHOP_MISMATCH", {
    side,
    answeredFor: error.answeredFor,
  });
}

/** The marker's type in each store, read at the switch-on checks (T7's fallback). */
const markerTypeOf = (automation: PairAutomation, side: Side) => {
  const types = asObject(asObject(automation.limits).markerTypes);
  return typeof types[side] === "string" ? (types[side] as string) : "id";
};

type SentCopy = Pick<
  CreateRequest,
  "input" | "identifier" | "synchronous" | "variantsFirst" | "mediaFirst"
> & { record: CopyRecord };
const sentOf = (intent: WriteIntent) => intent.sent as unknown as SentCopy;

/**
 * Step d: one short transaction before any call. The link becomes COPYING with
 * `copyStartedAt`, its SKUs are claimed, and the round's COPY intent holds the exact
 * values about to be sent; a PENDING one for the same target is reused, because those
 * values may already have landed.
 */
async function stepD(ctx: CopyContext, read: OriginRead) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const link = await stillCopying(tx, ctx);
    if (!link) return { stale: true as const };
    // The first copy is exempt from the new-product guard; its allowance is the
    // previewed count plus 5% (section 11).
    if (link.firstCopyRunId && ctx.payload.runId === link.firstCopyRunId) {
      const run = await tx.firstCopyRun.findUnique({
        where: { id: link.firstCopyRunId },
      });
      const allowance = asObject(run?.counts).allowance;
      if (typeof allowance === "number") {
        const started = await tx.productMapping.count({
          where: {
            firstCopyRunId: link.firstCopyRunId,
            id: { not: link.id },
            OR: [
              { state: { in: ["COPYING", "ACTIVE", ...COPY_LANDED_DELETES] } },
              { copySentAt: { not: null } },
            ],
          },
        });
        if (started >= allowance) {
          const automation = await lockAutomation(tx, ctx.automation.id);
          const holds = readHolds(automation.holds);
          const key = holdKey("NEW_PRODUCTS", ctx.from);
          holds[key] = {
            held: true,
            since: holds[key]?.since ?? now.toISOString(),
            count: started + 1,
            limit: allowance,
            links: [...new Set([...(holds[key]?.links ?? []), link.id])],
          };
          await tx.pairAutomation.update({
            where: { id: automation.id },
            data: { holds: holds as Prisma.InputJsonObject },
          });
          await tx.productMapping.update({
            where: { id: link.id },
            data: { state: "HELD", holdReason: "NEW_PRODUCTS" },
          });
          // Needs a look shows it; Retry failed releases it (5.2 step 7).
          await openRow(tx, {
            workspaceId: link.workspaceId,
            code: "NEW_PRODUCTS",
            resourceId: link.id,
            jobId: ctx.job.id,
            details: { link: link.id, side: ctx.from, count: started + 1, allowance },
          });
          return { held: true as const, allowance };
        }
      }
    }
    await tx.productMapping.update({
      where: { id: link.id },
      data: { state: "COPYING", copyStartedAt: link.copyStartedAt ?? now },
    });
    for (const sku of skusOf(read.variants))
      await tx.skuClaim.upsert({
        where: {
          workspaceId_sku_productMappingId: {
            workspaceId: link.workspaceId,
            sku,
            productMappingId: link.id,
          },
        },
        create: {
          workspaceId: link.workspaceId,
          sku,
          productMappingId: link.id,
          originShop: ctx.fromShop,
        },
        update: { originShop: ctx.fromShop },
      });
    const pending = await tx.writeIntent.findFirst({
      where: {
        productMappingId: link.id,
        kind: "COPY",
        status: "PENDING",
        shopDomain: ctx.toShop,
      },
      orderBy: { startedAt: "desc" },
    });
    if (pending)
      return {
        intent: pending,
        reused: true as const,
        link: await tx.productMapping.findUniqueOrThrow({
          where: { id: link.id },
        }),
      };
    const request = buildCreate(read, link.linkKey, {
      sendHandle: !ctx.payload.newHandle,
      markerType: markerTypeOf(ctx.automation, ctx.to),
    });
    // Nothing goes on sale before PRODUCT_PUBLISH (5.2 h, T10): a channel that publishes
    // new products by itself would show the copy before its stock lands. A copy of a
    // product on sale is created as a draft, and PRODUCT_PUBLISH gives it the status.
    if (DRAFT_FIRST.includes(String(request.input.status)))
      request.input.status = "DRAFT";
    const intent = await tx.writeIntent.create({
      data: {
        productMappingId: link.id,
        side: ctx.to,
        shopDomain: ctx.toShop,
        kind: "COPY",
        sent: json(request),
        jobId: ctx.job.id,
      },
    });
    return {
      intent,
      reused: false as const,
      link: await tx.productMapping.findUniqueOrThrow({ where: { id: link.id } }),
    };
  });
}

type SetVariant = {
  id: string;
  sku: string | null;
  price: string;
  compareAtPrice: string | null;
  taxable: boolean;
  inventoryPolicy: string;
  position: number;
  updatedAt?: string | null;
  selectedOptions: { name: string; value: string }[];
  inventoryItem: {
    id: string;
    tracked: boolean;
    requiresShipping?: boolean | null;
    measurement?: { weight?: { value: number; unit: string } | null } | null;
  } | null;
};
type SetProduct = {
  id: string;
  title?: string | null;
  handle?: string | null;
  status?: string | null;
  descriptionHtml?: string | null;
  vendor?: string | null;
  productType?: string | null;
  tags?: string[] | null;
  updatedAt?: string | null;
  seo?: { title?: string | null; description?: string | null } | null;
  category?: { id?: string | null } | null;
  options?: ProductOption[] | null;
  media?: { nodes: { id: string; alt?: string | null; status?: string | null; mediaContentType: string }[] };
  variants?: { nodes: SetVariant[] };
};
type SetAnswer = {
  product: SetProduct | null;
  productSetOperation: { id: string; status?: string | null } | null;
  userErrors: { code?: string | null; field?: string[] | null; message: string }[];
};

/**
 * Step f, Every mutation step 1 for this copy: in one short transaction, writing mode for
 * the job's trigger (which covers pause and OBSERVING), the switches, the owner who
 * turned the pair on, and the link still COPYING in this round; then `copySentAt`, so a
 * pause or a lost owner during step e's wait stops the create.
 */
async function markSent(ctx: CopyContext) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const automation = await lockAutomation(tx, ctx.automation.id);
    const mode = jobMode(automation, writeGates(), {
      trigger: ctx.trigger,
      writes: true,
    });
    if (!mode.writing) return "WOULD_WRITE" as const;
    if (!(await ownerActive(tx, automation, ctx.pair)))
      return "OWNER_INACTIVE" as const;
    const { count } = await tx.productMapping.updateMany({
      where: { id: ctx.link.id, state: "COPYING", copyRound: ctx.payload.round },
      data: { copySentAt: now },
    });
    return count ? ("GO" as const) : ("STALE" as const);
  });
}

async function sendCreate(ctx: CopyContext, sent: SentCopy): Promise<SetAnswer> {
  try {
    const body = await shopifyRequest<{ productSet: SetAnswer }>(
      ctx.toShop,
      PRODUCT_SET_MUTATION,
      {
        input: sent.input,
        identifier: sent.identifier,
        synchronous: sent.synchronous,
        variantsFirst: sent.variantsFirst,
        mediaFirst: sent.mediaFirst,
      },
      { trigger: ctx.trigger.trigger },
    );
    return body.productSet;
  } catch (error) {
    // The outcome is unknown: RETRY, not HELD. The intent stays PENDING, and the next
    // attempt finds the copy by its custom ID after step e's wait.
    if (error instanceof SyncError && error.uncertain)
      throw new SyncError(error.code, error.message, true, false);
    throw error;
  }
}

/** A refused create (5.2 f): a taken handle sends none or holds; anything else is FAILED. */
async function refusedCreate(
  ctx: CopyContext,
  intent: WriteIntent,
  sent: SentCopy,
  answer: SetAnswer,
  retried: boolean,
): Promise<void | typeof STOPPED> {
  const codes = answer.userErrors.map((error) => error.code ?? "");
  const handle =
    typeof sent.input.handle === "string" ? sent.input.handle : null;
  if (codes.includes("HANDLE_NOT_UNIQUE") && handle && !retried) {
    const holderId = await productByHandle(ctx.toShop, handle);
    const links = await pairLinks(prisma, ctx.link.workspaceId, ctx.pair);
    if (holderId && links.holder(ctx.toShop, holderId)) {
      // A linked product holds it: send without one and let Shopify add a suffix.
      const input = { ...sent.input };
      delete input.handle;
      const without: SentCopy = { ...sent, input };
      await prisma.writeIntent.update({
        where: { id: intent.id },
        data: { sent: json(without) },
      });
      return sendAndCommit(ctx, { ...intent, sent: json(without) } as WriteIntent, true);
    }
    await prisma.writeIntent.update({
      where: { id: intent.id },
      data: { status: "NOT_APPLIED", resolvedAt: await databaseNow() },
    });
    return holdLink(ctx, "HANDLE_TAKEN", { handle, holder: holderId });
  }
  const message = answer.userErrors
    .map((error) => `${error.code ?? ""} ${error.message}`.trim())
    .join("; ")
    .slice(0, 500);
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.writeIntent.updateMany({
      where: { id: intent.id, status: "PENDING" },
      data: { status: "NOT_APPLIED", resolvedAt: now },
    });
    const link = await stillCopying(tx, ctx);
    if (!link) return;
    await tx.productMapping.update({
      where: { id: link.id },
      data: { state: "FAILED", lastError: message || "COPY_REFUSED" },
    });
    await releaseClaims(tx, link.id);
  });
  return endJobWith(ctx.job, ctx.workerId, "COPY_REFUSED", { message });
}

/** Steps f and g: the call, then the bases, or what its answer asks for. */
async function sendAndCommit(
  ctx: CopyContext,
  intent: WriteIntent,
  retried = false,
  read?: OriginRead,
): Promise<void | typeof STOPPED> {
  const marked = await markSent(ctx);
  if (marked === "WOULD_WRITE" || marked === "OWNER_INACTIVE")
    return stopAt(ctx, marked, "f");
  if (marked === "STALE")
    return endJobWith(ctx.job, ctx.workerId, "STALE_ROUND", {});
  await copyHooks.effect?.("sent-marked");
  const sent = sentOf(intent);
  const answer = await sendCreate(ctx, sent);
  await copyHooks.effect?.("response");
  if (answer.userErrors?.length)
    return refusedCreate(ctx, intent, sent, answer, retried);
  if (answer.product?.id)
    return commitCopy(ctx, {
      intent,
      targetGid: answer.product.id,
      response: answer.product,
      originRead: read,
    });
  if (answer.productSetOperation?.id) {
    await prisma.writeIntent.update({
      where: { id: intent.id },
      data: { operationId: answer.productSetOperation.id },
    });
    return rescheduleJob(ctx.job, ctx.workerId, 5_000, "COPY_RUNNING");
  }
  throw new SyncError(
    "UNKNOWN_OUTCOME",
    "Shopify answered the create with neither a product nor an error.",
    true,
    false,
  );
}

/** An asynchronous create: its operation, polled without assuming status names (5.2 f). */
async function pollOperation(ctx: CopyContext, intent: WriteIntent) {
  const body = await shopifyRequest<{
    productOperation: {
      status?: string | null;
      product?: { id: string } | null;
      userErrors?: { code?: string | null; message: string }[] | null;
    } | null;
  }>(ctx.toShop, PRODUCT_OPERATION_QUERY, { id: intent.operationId });
  const operation = body.productOperation;
  const refused = operation?.userErrors ?? [];
  if (refused.length) return { kind: "refused" as const, refused };
  const product = operation?.product?.id;
  if (product) return { kind: "product" as const, product };
  return { kind: "waiting" as const };
}

async function runCopy(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  const payload = copyPayloadOf(job);
  if (!payload || !job.linkId)
    throw new SyncError("INVALID_INPUT", "The copy job is malformed.");
  const link = await prisma.productMapping.findFirst({
    where: { id: job.linkId, workspaceId: job.workspaceId },
  });
  // a. The link, its round, the pair, writing mode and the owner.
  if (!link) return;
  const found = await pairOfLink(link);
  if (!found) return;
  const { pair, automation } = found;
  const from = payload.fromSide,
    to = otherSide(from);
  const originGid = productSides(link, pair)[from].productGid;
  if (
    link.copyRound !== payload.round ||
    !LIVE_LINK_STATES.includes(link.state) ||
    !originGid
  )
    return endJobWith(job, workerId, "STALE_ROUND", {
      state: link.state,
      round: link.copyRound,
    });
  const ctx: CopyContext = {
    job,
    workerId,
    trigger: jobTrigger(job.payload),
    payload,
    link,
    pair,
    automation,
    from,
    to,
    fromShop: shopOfSide(pair, from),
    toShop: shopOfSide(pair, to),
    originGid,
  };
  const mode = jobMode(automation, writeGates(), {
    trigger: ctx.trigger,
    writes: true,
  });
  if (!mode.writing) return stopAt(ctx, "WOULD_WRITE", "a");
  const pendingIntent = await prisma.writeIntent.findFirst({
    where: {
      productMappingId: link.id,
      kind: "COPY",
      status: "PENDING",
      shopDomain: ctx.toShop,
    },
    orderBy: { startedAt: "desc" },
  });
  // b. A live read of the origin with its own token, never a snapshot or a body.
  let read: OriginRead | null;
  try {
    read = await readFullProduct(ctx.fromShop, originGid);
  } catch (error) {
    if (error instanceof ShopMismatch) return shopMismatch(ctx, from, error);
    throw error;
  }
  if (!read) return originGone(ctx, pendingIntent);
  await renew();
  const excluded = excludedKind(read.core);
  if (excluded) {
    await prisma.$transaction(async (tx) => {
      const current = await stillCopying(tx, ctx);
      if (!current) return;
      await tx.productMapping.update({
        where: { id: current.id },
        data: { state: "EXCLUDED", holdReason: excluded },
      });
      await releaseClaims(tx, current.id);
    });
    return endJobWith(job, workerId, "EXCLUDED", { reason: excluded });
  }
  // c. The SKU guard, unless the owner chose Copy anyway for this round.
  let warning: string | null = null;
  if (payload.copyAnyway !== payload.round) {
    const { verdict } = await skuGuard({
      workspaceId: link.workspaceId,
      pair,
      side: from,
      skus: skusOf(read.variants),
      own: {
        linkId: link.id,
        gids: [
          originGid,
          ...(productSides(link, pair)[to].productGid
            ? [productSides(link, pair)[to].productGid!]
            : []),
        ],
      },
    });
    if (verdict.action === "DEFER")
      return rescheduleJob(job, workerId, DEFER_MS, "SKU_DEFERRED");
    if (verdict.action === "HOLD")
      return holdLink(ctx, verdict.code, { sku: verdict.sku });
    if (verdict.action === "COPY_WARN") warning = verdict.sku;
  }
  await renew();
  // d. Claims and the COPY intent.
  const d = await stepD(ctx, read);
  if ("stale" in d) return endJobWith(job, workerId, "STALE_ROUND", {});
  if ("held" in d)
    return endJobWith(job, workerId, "ALLOWANCE_HELD", {
      allowance: d.allowance,
    });
  ctx.link = d.link;
  const { intent } = d;
  if (warning)
    await prisma.$transaction(async (tx) =>
      informationRow(
        tx,
        {
          workspaceId: link.workspaceId,
          code: "DUPLICATE_SKU",
          resourceId: link.id,
          jobId: job.id,
          details: { sku: warning, side: from },
        },
        await databaseNow(tx),
      ),
    );
  await copyHooks.effect?.("claims-committed");
  const now = await databaseNow();
  // An asynchronous create of this round still running: poll it first.
  if (intent.operationId) {
    const polled = await pollOperation(ctx, intent);
    if (polled.kind === "product")
      return commitCopy(ctx, { intent, targetGid: polled.product, originRead: read });
    if (polled.kind === "refused")
      return refusedCreate(
        ctx,
        intent,
        sentOf(intent),
        { product: null, productSetOperation: null, userErrors: polled.refused },
        true,
      );
    const sentAt = ctx.link.copySentAt?.getTime() ?? now.getTime();
    if (now.getTime() - sentAt < MEDIA_TIMEOUT_MS)
      return rescheduleJob(job, workerId, 5_000, "COPY_RUNNING");
  }
  // e. A create that timed out can still land: wait, then look for it by its custom ID.
  const sentAt = ctx.link.copySentAt;
  if (sentAt && now.getTime() - sentAt.getTime() < COPY_UNCERTAIN_MS)
    return rescheduleJob(
      job,
      workerId,
      sentAt.getTime() + COPY_UNCERTAIN_MS - now.getTime(),
      "COPY_SENT_RECENTLY",
    );
  const copy = await findCopy(ctx.toShop, link.linkKey);
  if (copy)
    return commitCopy(ctx, { intent, targetGid: copy.id, originRead: read });
  const ownTarget = productSides(ctx.link, pair)[to].productGid;
  if (ownTarget)
    // A person deleted the copy: the delete flow, with the copy's side gone.
    return deleteFlow(ctx, {
      deletedSide: to,
      targetGid: null,
      intentId: intent.id,
    });
  // Only a round that may have sent anything can have had its copy deleted.
  if (sentAt || d.reused) {
    const since = new Date(
      Math.max(
        ctx.link.copyStartedAt?.getTime() ?? 0,
        payload.copyAgainAt ? Date.parse(payload.copyAgainAt) : 0,
      ),
    );
    const deletes = await prisma.webhookEvent.count({
      where: {
        shopDomain: ctx.toShop,
        topic: "PRODUCTS_DELETE",
        outcome: "UNKNOWN_PRODUCT",
        receivedAt: { gte: since },
      },
    });
    if (deletes) return holdLink(ctx, "COPY_MAYBE_DELETED", { deletes });
  }
  // f. The create.
  return sendAndCommit(ctx, intent, false, read);
}

type TargetVariant = {
  id: string;
  /** The node as the response or the read gave it, for package 5's variant bases. */
  node: FullVariantNode;
  selectedOptions: { name: string; value: string }[];
  inventoryItem: { id: string; tracked: boolean } | null;
  sku?: string | null;
  price?: string;
  compareAtPrice?: string | null;
  taxable?: boolean;
  inventoryPolicy?: string;
  requiresShipping?: boolean | null;
  weight?: { value: number; unit: string } | null;
};

/** A fresh stamp for the snapshots, as the import takes one (catalog.server.ts). */
async function snapshotStamp(tx: Tx) {
  const [stamp] = await tx.$queryRaw<
    { generation: number; observedAt: Date }[]
  >`SELECT nextval('"CatalogSnapshot_generation_seq"')::int AS "generation",
      (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS "observedAt"`;
  return stamp;
}

/**
 * Step g: the bases, in one short fenced transaction that changes nothing unless the
 * link is still COPYING in this round. With a response, the copy's base is the
 * response's values for the fields it selects and the sent value for the rest; adopted
 * or asynchronous, the copy is read and a field that differs from what was sent keeps
 * the sent value, logged READ_BACK_DIFFERS, so a person's edit during the copy is never
 * absorbed. The origin's base is the sent record. Then the variant rows, image rows,
 * snapshots and SEEDING keys, and the claims are released.
 */
async function commitCopy(
  ctx: CopyContext,
  input: {
    intent: WriteIntent;
    targetGid: string;
    response?: SetProduct;
    originRead?: OriginRead;
  },
): Promise<void | typeof STOPPED> {
  const sent = sentOf(input.intent);
  const record = sent.record;
  let fields: ProductFields;
  let tags: string[];
  let updatedAt: string | null;
  let variants: TargetVariant[];
  let images: (CopyImage & { status: string | null; alt: string | null; fileSize: number | null })[];
  const differs: { field: string; sent: unknown; stored: unknown }[] = [];
  let copyOptions: ProductOption[] | undefined;
  const sentFields: ProductFields = {
    ...record.fields,
    handle: typeof sent.input.handle === "string" ? sent.input.handle : null,
    // A copy created as a draft has the draft as its base until PRODUCT_PUBLISH.
    status:
      typeof sent.input.status === "string" ? sent.input.status : record.fields.status,
  };
  if (input.response) {
    const node = input.response;
    copyOptions = node.options ?? undefined;
    fields = productFieldsOf(node);
    tags = [...(node.tags ?? [])];
    updatedAt = node.updatedAt ?? null;
    variants = (node.variants?.nodes ?? []).map((variant) => ({
      id: variant.id,
      node: variant as unknown as FullVariantNode,
      selectedOptions: variant.selectedOptions,
      inventoryItem: variant.inventoryItem
        ? { id: variant.inventoryItem.id, tracked: variant.inventoryItem.tracked }
        : null,
      sku: variant.sku,
      price: variant.price,
      compareAtPrice: variant.compareAtPrice,
      taxable: variant.taxable,
      inventoryPolicy: variant.inventoryPolicy,
      requiresShipping: variant.inventoryItem?.requiresShipping ?? null,
      weight: variant.inventoryItem?.measurement?.weight ?? null,
    }));
    images = (node.media?.nodes ?? [])
      .filter((media) => media.mediaContentType === "IMAGE")
      .map((media, index) => ({
        id: media.id,
        url: null,
        width: null,
        height: null,
        position: index + 1,
        status: media.status ?? null,
        alt: media.alt ?? null,
        fileSize: null,
      }));
  } else {
    let live: OriginRead | null;
    try {
      live = await readFullProduct(ctx.toShop, input.targetGid);
    } catch (error) {
      if (error instanceof ShopMismatch) return shopMismatch(ctx, ctx.to, error);
      throw error;
    }
    if (!live)
      // The copy was found, then a person deleted it: the delete flow, its side gone.
      return deleteFlow(ctx, {
        deletedSide: ctx.to,
        targetGid: input.targetGid,
        intentId: input.intent.id,
      });
    const read = productFieldsOf(live.core);
    copyOptions = (live.core.options ?? undefined) as ProductOption[] | undefined;
    fields = { ...read };
    for (const field of PRODUCT_FIELD_NAMES) {
      const value = sentFields[field];
      // A field the create did not send (the handle, under Copy with a new handle) is Shopify's own.
      if (field === "handle" && value === null) continue;
      if (sameIgnoringWhitespace(read[field], value)) continue;
      fields[field] = value;
      differs.push({ field, sent: value, stored: read[field] });
    }
    tags = record.tags;
    updatedAt = live.core.updatedAt ?? null;
    variants = live.variants.map((variant) => ({
      id: variant.id,
      node: variant as unknown as FullVariantNode,
      selectedOptions: variant.selectedOptions,
      inventoryItem: variant.inventoryItem
        ? { id: variant.inventoryItem.id, tracked: variant.inventoryItem.tracked }
        : null,
      sku: variant.sku,
      price: variant.price,
      compareAtPrice: variant.compareAtPrice,
      taxable: variant.taxable,
      inventoryPolicy: variant.inventoryPolicy,
      requiresShipping: variant.inventoryItem?.requiresShipping ?? null,
      weight: variant.inventoryItem?.measurement?.weight ?? null,
    }));
    images = live.media
      .filter((media) => media.mediaContentType === "IMAGE")
      .map((media, index) => ({
        id: media.id,
        url: media.image?.url ?? null,
        width: media.image?.width ?? null,
        height: media.image?.height ?? null,
        position: index + 1,
        status: media.status ?? null,
        alt: media.alt ?? null,
        fileSize: media.originalSource?.fileSize ?? null,
      }));
  }
  const { pair, from, to } = ctx;
  const committed = await prisma.$transaction(
    async (tx) => {
      const link = await stillCopying(tx, ctx, ["COPYING"]);
      if (!link) return null;
      const now = await databaseNow(tx);
      // The bases: each side in its own form (5.4 Base), with the structure each side
      // shows (package 5), so the first pass after the copy finds nothing to do.
      const originStructure = input.originRead
        ? {
            structure: structureOf(
              (input.originRead.core.options ?? undefined) as ProductOption[] | undefined,
              input.originRead.variants.map((v) =>
                liveVariantOf(v as unknown as FullVariantNode),
              ),
            ),
          }
        : {};
      const originBase = {
        ...record.fields,
        mediaOrder: record.mediaOrder,
        ...originStructure,
      };
      const targetBase = {
        ...fields,
        mediaOrder: images.map((image) => image.id),
        ...(copyOptions
          ? {
              structure: structureOf(
                copyOptions,
                variants.map((variant) => liveVariantOf(variant.node)),
              ),
            }
          : {}),
      };
      const originUpdated = input.originRead?.core.updatedAt ?? null;
      for (const [side, base, read, write] of [
        [from, originBase, originUpdated, null],
        [to, targetBase, updatedAt, updatedAt],
      ] as const) {
        const data = {
          shopDomain: shopOfSide(pair, side),
          base: json(base),
          lastReadUpdatedAt: read ? new Date(read) : null,
          lastWriteUpdatedAt: write ? new Date(write) : null,
          lastDeliveryUpdatedAt: null,
          lastCatalogHash: null,
          lastStockHash: null,
          mediaJobId: null,
          rejected: {},
        };
        await tx.linkSide.upsert({
          where: { productMappingId_side: { productMappingId: link.id, side } },
          create: { productMappingId: link.id, side, ...data },
          update: { ...data, baseVersion: { increment: 1 } },
        });
      }
      await tx.productMapping.update({
        where: { id: link.id },
        data: {
          [columnOf(link, pair, to)]: input.targetGid,
          state: "ACTIVE",
          tagBase: record.tags,
          holdReason: null,
          lastError: null,
          verifiedAt: now,
        },
      });
      await tx.writeIntent.update({
        where: { id: input.intent.id },
        data: { status: "APPLIED", resolvedAt: now },
      });
      for (const item of differs)
        await informationRow(
          tx,
          {
            workspaceId: link.workspaceId,
            code: "READ_BACK_DIFFERS",
            resourceId: link.id,
            jobId: ctx.job.id,
            details: { side: to, ...item },
          },
          now,
        );
      const opened = await linkCopyVariants(tx, ctx, link, record, variants, now, {
        adopted: !input.response,
      });
      const adding = await linkCopyImages(tx, ctx, link, record, images, now);
      await releaseClaims(tx, link.id);
      await saveCopySnapshots(tx, ctx, input.targetGid, fields, tags, updatedAt, variants);
      // Deliveries for the copy that arrived before its GID was known belong to the link.
      await tx.dirtyResource.updateMany({
        where: { shopDomain: ctx.toShop, gid: input.targetGid, kind: "PRODUCT" },
        data: { productMappingId: link.id },
      });
      await tx.auditEvent.create({
        data: {
          actor: "system:copy",
          shopDomain: ctx.toShop,
          workspaceId: link.workspaceId,
          action: "PRODUCT_COPIED",
          resourceType: "ProductMapping",
          resourceId: link.id,
          details: json({
            from,
            to,
            origin: ctx.originGid,
            copy: input.targetGid,
            round: link.copyRound,
            adopted: !input.response,
            keys: opened,
            warnings: record.warnings,
          }),
        },
      });
      // A copy with no tracked key is published now (5.2 g); the others when their
      // keys are done (4.4 Publishing).
      if (opened === 0)
        await publishLinkWhenDone(tx, link.id, now, { trigger: ctx.trigger });
      if (adding)
        await queueJob(tx, {
          idempotencyKey: jobKeys.media(link.id, link.copyRound),
          workspaceId: link.workspaceId,
          operation: "MEDIA_FOLLOWUP",
          sourceShop: pair.sourceShop,
          targetShop: pair.targetShop,
          lane: ctx.job.lane,
          linkId: link.id,
          payload: {
            ...triggerPayload(ctx.trigger),
            round: link.copyRound,
            startedAt: now.toISOString(),
          },
          availableAt: new Date(now.getTime() + 5_000),
        });
      return { opened, adding };
    },
    { timeout: 30_000 },
  );
  if (!committed) return endJobWith(ctx.job, ctx.workerId, "STALE_ROUND", {});
  await copyHooks.effect?.("committed");
}

/**
 * The copy's VariantMapping rows, paired with the sent variants by option values and
 * stored in pair orientation; a row the link already has is rebound, never inserted
 * twice. Each pair both stores track gets a SEEDING key at each mapped location with X
 * the store copied from and `seedKnownOther` 0, because the app created the item with
 * no quantities (4.4). Returns how many keys opened.
 */
async function linkCopyVariants(
  tx: Tx,
  ctx: CopyContext,
  link: ProductMapping,
  record: CopyRecord,
  variants: TargetVariant[],
  now: Date,
  options: { adopted: boolean },
) {
  const { pair, from, to } = ctx;
  const pairs = pairByOptions(record.variants, variants);
  const existing = await tx.variantMapping.findMany({
    where: { productMappingId: link.id },
  });
  const locations = await mappedLocations(tx, link.workspaceId, pair);
  const opened: string[] = [];
  for (const { origin, copy } of pairs) {
    const ids: Record<Side, { variant: string; item: string | null }> = {
      [from]: { variant: origin.originId, item: origin.originItem },
      [to]: { variant: copy.id, item: copy.inventoryItem?.id ?? null },
    } as Record<Side, { variant: string; item: string | null }>;
    // Variant bases in package 5's form (5.2 g, 5.4 Base). The origin's is the sent
    // record. The copy's: with a response, its values for the fields it selects and the
    // sent value for the rest (barcodes); adopted or asynchronous, the read value where
    // it equals the sent one, otherwise the sent value, logged READ_BACK_DIFFERS, so the
    // next pass carries it and a person's edit during the copy is never absorbed.
    const sentSide: VariantBase = origin.base ?? {
      sku: origin.sku,
      barcodes: (origin.barcodes ?? []).map((b) => ({ value: b.value, type: b.type ?? null })),
      tracked: origin.tracked,
    };
    const copyLive = liveVariantOf(copy.node);
    const copySide: VariantBase = { ...sentSide, options: copyLive.options };
    for (const field of fieldsRead(copy.node)) {
      const read = copyLive.fields[field];
      if (!options.adopted || !(field in sentSide)) {
        (copySide as Record<string, unknown>)[field] = read;
        continue;
      }
      const sent = sentSide[field];
      if (sameVariantValue(field, read, sent)) {
        (copySide as Record<string, unknown>)[field] = read;
        continue;
      }
      await informationRow(
        tx,
        {
          workspaceId: link.workspaceId,
          code: "READ_BACK_DIFFERS",
          resourceId: link.id,
          jobId: ctx.job.id,
          details: { side: to, variant: copy.id, field, sent, stored: read },
        },
        now,
      );
    }
    const bases: Record<Side, VariantBase> =
      from === "A"
        ? { A: sentSide, B: copySide }
        : { A: copySide, B: sentSide };
    const columns = {
      workspaceId: link.workspaceId,
      sourceShopDomain: pair.sourceShop,
      sourceVariantGid: ids.A.variant,
      sourceInventoryGid: ids.A.item,
      targetShopDomain: pair.targetShop,
      targetVariantGid: ids.B.variant,
      targetInventoryGid: ids.B.item,
      productMappingId: link.id,
      state: "ACTIVE",
      verifiedAt: now,
      baseA: json(bases.A),
      baseB: json(bases.B),
    };
    const own = existing.find(
      (row) =>
        row.sourceVariantGid === ids.A.variant ||
        row.targetVariantGid === ids.A.variant ||
        row.sourceVariantGid === ids.B.variant ||
        row.targetVariantGid === ids.B.variant,
    );
    // A row of no live link that blocks the unique indexes gives way.
    const blocking = await tx.variantMapping.findMany({
      where: {
        sourceShopDomain: pair.sourceShop,
        targetShopDomain: pair.targetShop,
        id: own ? { not: own.id } : undefined,
        OR: [
          { sourceVariantGid: ids.A.variant },
          { targetVariantGid: ids.B.variant },
        ],
      },
      include: { productMapping: true },
    });
    for (const row of blocking) {
      if (
        row.productMapping &&
        !["UNLINKED", "ABANDONED", "DELETED"].includes(row.productMapping.state)
      )
        throw new SyncError(
          "MAPPING_COLLISION",
          "A variant of this copy is already linked through another product.",
        );
      await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: [row.id] }), now);
      await tx.variantMapping.delete({ where: { id: row.id } });
    }
    let row;
    if (own) {
      await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: [own.id] }), now);
      row = await tx.variantMapping.update({ where: { id: own.id }, data: columns });
    } else row = await tx.variantMapping.create({ data: columns });
    if (!origin.tracked || !copy.inventoryItem?.tracked || !ids.A.item || !ids.B.item)
      continue;
    for (const location of locations) {
      const key = await openSeedingKey(
        tx,
        {
          workspaceId: link.workspaceId,
          storePairId: pair.id,
          variantMappingId: row.id,
          locationMappingId: location.id,
          seedSide: from,
          seedKnownOther: 0,
          sides: {
            A: {
              shopDomain: pair.sourceShop,
              itemGid: ids.A.item,
              locationGid: location.A,
            },
            B: {
              shopDomain: pair.targetShop,
              itemGid: ids.B.item,
              locationGid: location.B,
            },
          },
        },
        now,
      );
      opened.push(key.id);
    }
  }
  // Keys a trigger-owner job opens get the owner-action window (section 6).
  if (opened.length && ctx.trigger.trigger === "owner")
    await tx.stockKey.updateMany({
      where: { id: { in: opened } },
      data: { manualUntil: new Date(now.getTime() + KEY_WINDOW_MS) },
    });
  return opened.length;
}

/**
 * The copy's MediaLink rows: paired by the filename token in `image.url` when the copy's
 * image is READY, falling back to position plus width and height; ADDING otherwise,
 * which MEDIA_FOLLOWUP confirms. A mismatch holds MEDIA_PAIRING. Video and 3D on the
 * origin are SKIPPED, listed and never copied. Returns whether any row is ADDING.
 */
async function linkCopyImages(
  tx: Tx,
  ctx: CopyContext,
  link: ProductMapping,
  record: CopyRecord,
  images: (CopyImage & { status: string | null; alt: string | null; fileSize: number | null })[],
  now: Date,
) {
  void now;
  const { from, to } = ctx;
  const gid = (side: Side) => (side === "A" ? "gidA" : "gidB");
  const alt = (side: Side) => (side === "A" ? "altA" : "altB");
  const stamp = (side: Side) => (side === "A" ? "stampA" : "stampB");
  const ready = images.filter((image) => image.status === "READY" && image.url);
  const byToken = ready.length
    ? pairImages(record.images, ready, link.linkKey)
    : { pairs: [], mismatched: [] };
  const paired = new Map(byToken.pairs.map((p) => [p.origin.position, p.copy]));
  let adding = false;
  const existing = await tx.mediaLink.findMany({
    where: { productMappingId: link.id },
  });
  for (const origin of record.images) {
    const copy =
      paired.get(origin.position) ??
      images.find(
        (image) =>
          !(image.status === "READY" && image.url) &&
          image.position === origin.position,
      );
    if (!copy) continue;
    const isReady = paired.has(origin.position);
    const data = {
      [gid(from)]: origin.originId,
      [gid(to)]: copy.id,
      [alt(from)]: origin.alt,
      [alt(to)]: copy.alt ?? origin.alt,
      [stamp(from)]:
        origin.width !== null
          ? json({ width: origin.width, height: origin.height, fileSize: origin.fileSize })
          : Prisma.DbNull,
      [stamp(to)]: isReady
        ? json({ width: copy.width, height: copy.height, fileSize: copy.fileSize })
        : Prisma.DbNull,
      state: isReady ? "ACTIVE" : "ADDING",
      mediaType: "IMAGE",
      lastErrorCode: null,
    };
    if (!isReady) adding = true;
    const own = existing.find((row) => row[gid(from)] === origin.originId);
    if (own)
      await tx.mediaLink.update({
        where: { id: own.id },
        data: data as Prisma.MediaLinkUncheckedUpdateInput,
      });
    else
      await tx.mediaLink.create({
        data: {
          productMappingId: link.id,
          ...data,
        } as Prisma.MediaLinkUncheckedCreateInput,
      });
  }
  for (const image of byToken.mismatched)
    await openRow(tx, {
      workspaceId: link.workspaceId,
      code: "MEDIA_PAIRING",
      resourceId: link.id,
      jobId: ctx.job.id,
      details: { link: link.id, side: to, media: image.id },
    });
  return adding;
}

async function saveCopySnapshots(
  tx: Tx,
  ctx: CopyContext,
  gid: string,
  fields: ProductFields,
  tags: string[],
  updatedAt: string | null,
  variants: TargetVariant[],
) {
  const stamp = await snapshotStamp(tx);
  const connection = await tx.shopConnection.findUnique({
    where: { shopDomain: ctx.toShop },
    select: { currency: true },
  });
  const product = {
    id: gid,
    title: fields.title ?? "",
    status: fields.status ?? "",
    handle: fields.handle ?? "",
    descriptionHtml: fields.descriptionHtml ?? "",
    vendor: fields.vendor ?? "",
    productType: fields.productType ?? "",
    tags,
    updatedAt: updatedAt ?? "",
    seo: { title: fields.seoTitle, description: fields.seoDescription },
  };
  const data = {
    title: product.title,
    status: product.status,
    handle: product.handle,
    descriptionHtml: product.descriptionHtml,
    vendor: product.vendor,
    productType: product.productType,
    tags,
    currency: connection?.currency ?? null,
    data: json(product),
    hash: stableHash(product),
    shopifyUpdatedAt: updatedAt ? new Date(updatedAt) : null,
    ...stamp,
  };
  await tx.productSnapshot.upsert({
    where: { shopDomain_productGid: { shopDomain: ctx.toShop, productGid: gid } },
    create: { shopDomain: ctx.toShop, productGid: gid, ...data },
    update: data,
  });
  for (const variant of variants) {
    const record = {
      id: variant.id,
      sku: variant.sku ?? null,
      barcode: null,
      price: variant.price ?? "0",
      compareAtPrice: variant.compareAtPrice ?? null,
      taxable: variant.taxable,
      inventoryPolicy: variant.inventoryPolicy,
      selectedOptions: variant.selectedOptions,
      product: { id: gid },
      inventoryItem: variant.inventoryItem,
    };
    const values = {
      productGid: gid,
      inventoryItemGid: variant.inventoryItem?.id ?? null,
      sku: record.sku,
      barcode: null,
      price: record.price,
      compareAtPrice: record.compareAtPrice,
      options: json(variant.selectedOptions),
      tracked: variant.inventoryItem?.tracked ?? false,
      data: json(record),
      hash: stableHash(record),
      ...stamp,
    };
    await tx.variantSnapshot.upsert({
      where: {
        shopDomain_variantGid: { shopDomain: ctx.toShop, variantGid: variant.id },
      },
      create: { shopDomain: ctx.toShop, variantGid: variant.id, ...values },
      update: values,
    });
  }
}

jobHandlers.PRODUCT_COPY = runCopy;

// ---- PRODUCT_PUBLISH (5.2 h) ----

type PublicationNode = {
  publication: { id: string; catalog?: { title?: string | null } | null };
  isPublished?: boolean | null;
};
async function productPublications(shop: string, gid: string) {
  const body = await shopifyRequest<{
    product: {
      id: string;
      resourcePublicationsV2: { nodes: PublicationNode[] };
    } | null;
  }>(shop, PRODUCT_PUBLICATIONS_QUERY, { id: gid });
  return body.product
    ? body.product.resourcePublicationsV2.nodes.filter(
        (node) => node.isPublished !== false,
      )
    : null;
}
/** A store's sales channels, id to catalog title (SyncPilotPublications, every page). */
export async function storePublications(shop: string) {
  const all: { id: string; title: string | null; autoPublish: boolean | null }[] =
    [];
  let after: string | null = null;
  for (let page = 0; page < 50; page++) {
    type Page = {
      publications: {
        nodes: {
          id: string;
          autoPublish?: boolean | null;
          catalog?: { title?: string | null } | null;
        }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
    const body: Page = await shopifyRequest<Page>(shop, PUBLICATIONS_QUERY, {
      after,
    });
    for (const node of body.publications.nodes)
      all.push({
        id: node.id,
        title: node.catalog?.title ?? null,
        autoPublish: node.autoPublish ?? null,
      });
    if (!body.publications.pageInfo.hasNextPage) break;
    after = body.publications.pageInfo.endCursor;
  }
  return all;
}

/**
 * PRODUCT_PUBLISH: the origin's publications are read, and the copy is published only to
 * chosen publications whose same-named publication (`catalog.title`) holds the origin
 * product, and not where the copy already is. A product on none stays unpublished.
 */
async function runPublish(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  if (!job.linkId) return;
  const round = asObject(job.payload).round;
  const link = await prisma.productMapping.findFirst({
    where: { id: job.linkId, workspaceId: job.workspaceId },
  });
  if (!link || link.state !== "ACTIVE" || link.copyRound !== round) return;
  const found = await pairOfLink(link);
  if (!found) return;
  const { pair, automation } = found;
  const trigger = jobTrigger(job.payload);
  const from = (link.originSide as Side | null) ?? "A";
  const to = otherSide(from);
  const sides = productSides(link, pair);
  const origin = sides[from].productGid,
    copy = sides[to].productGid;
  if (!origin || !copy) return;
  if (!jobMode(automation, writeGates(), { trigger, writes: true }).writing) {
    await stopBeforeWrite(job, workerId, { link: link.id, reason: "WOULD_WRITE" });
    return STOPPED;
  }
  const originOn = await productPublications(shopOfSide(pair, from), origin);
  if (!originOn) return endJobWith(job, workerId, "ORIGIN_GONE", {});
  const titles = new Set(
    originOn
      .map((node) => node.publication.catalog?.title)
      .filter((title): title is string => !!title),
  );
  const chosen = asObject(automation.publicationMap)[to];
  const chosenIds = new Set(
    Array.isArray(chosen) ? chosen.filter((id) => typeof id === "string") : [],
  );
  const there = await storePublications(shopOfSide(pair, to));
  const copyOn = await productPublications(shopOfSide(pair, to), copy);
  if (!copyOn) return endJobWith(job, workerId, "COPY_GONE", {});
  await renew();
  const already = new Set(copyOn.map((node) => node.publication.id));
  const wanted = there.filter(
    (publication) =>
      chosenIds.has(publication.id) &&
      !!publication.title &&
      titles.has(publication.title) &&
      !already.has(publication.id),
  );
  const lift = () => liftDraft(job, workerId, { link, pair, automation, trigger });
  if (!wanted.length) {
    if ((await lift()) === STOPPED) return STOPPED;
    return endJobWith(job, workerId, originOn.length ? "PUBLISHED" : "NOT_ON_SALE", {
      origin: originOn.map((node) => node.publication.id),
    });
  }
  const go = await prisma.$transaction(async (tx) => {
    const locked = await lockAutomation(tx, automation.id);
    if (!jobMode(locked, writeGates(), { trigger, writes: true }).writing)
      return "WOULD_WRITE";
    if (!(await ownerActive(tx, locked, pair))) return "OWNER_INACTIVE";
    // The publication must still be in the owner's choice.
    const map = asObject(locked.publicationMap)[to];
    if (!Array.isArray(map) || !wanted.every((p) => map.includes(p.id)))
      return "UNCHOSEN";
    const current = await tx.productMapping.findUnique({ where: { id: link.id } });
    return current?.state === "ACTIVE" ? "GO" : "STALE";
  });
  if (go === "WOULD_WRITE" || go === "OWNER_INACTIVE") {
    await stopBeforeWrite(job, workerId, { link: link.id, reason: go });
    return STOPPED;
  }
  if (go === "UNCHOSEN" && (await lift()) === STOPPED) return STOPPED;
  if (go !== "GO") return endJobWith(job, workerId, go, {});
  const body = await shopifyRequest<{
    publishablePublish: { userErrors: { message: string }[] };
  }>(
    shopOfSide(pair, to),
    PUBLISH_MUTATION,
    { id: copy, input: wanted.map((p) => ({ publicationId: p.id })) },
    { trigger: trigger.trigger },
  );
  const errors = body.publishablePublish?.userErrors ?? [];
  await prisma.auditEvent.create({
    data: {
      actor: "system:copy",
      shopDomain: shopOfSide(pair, to),
      workspaceId: link.workspaceId,
      action: errors.length ? "PRODUCT_PUBLISH_REFUSED" : "PRODUCT_PUBLISHED",
      resourceType: "ProductMapping",
      resourceId: link.id,
      details: json({
        publications: wanted.map((p) => p.id),
        errors: errors.map((e) => e.message),
      }),
    },
  });
  if ((await lift()) === STOPPED) return STOPPED;
  if (errors.length)
    return endJobWith(job, workerId, "PUBLISH_REFUSED", {
      errors: errors.map((e) => e.message),
    });
}
jobHandlers.PRODUCT_PUBLISH = runPublish;

/**
 * A copy of a product on sale was created as a draft (step d), so nothing was on sale
 * before its stock landed. PRODUCT_PUBLISH now gives it the origin's status, as Every
 * mutation does (5.4): the intent, the call, then the copy's base in a fenced
 * transaction, so the next pass sees no change. Only a copy leaves the two bases apart
 * like this: the draft on one side and the origin's status on the other.
 */
async function liftDraft(
  job: SyncJob,
  workerId: string,
  input: {
    link: ProductMapping;
    pair: StorePair;
    automation: PairAutomation;
    trigger: JobTrigger;
  },
): Promise<typeof STOPPED | null> {
  const { link, pair, trigger } = input;
  const rows = await prisma.linkSide.findMany({ where: { productMappingId: link.id } });
  const statusOf = (side: Side) =>
    asObject(rows.find((row) => row.side === side)?.base).status;
  const draft = (["A", "B"] as const).find(
    (side) =>
      statusOf(side) === "DRAFT" &&
      typeof statusOf(otherSide(side)) === "string" &&
      statusOf(otherSide(side)) !== "DRAFT",
  );
  const row = rows.find((side) => side.side === draft);
  const gid = draft ? productSides(link, pair)[draft].productGid : null;
  if (!draft || !row || !gid) return null;
  const status = statusOf(otherSide(draft)) as string;
  const shop = shopOfSide(pair, draft);
  const intent = await prisma.$transaction(async (tx) => {
    const locked = await lockAutomation(tx, input.automation.id);
    if (!jobMode(locked, writeGates(), { trigger, writes: true }).writing)
      return "WOULD_WRITE" as const;
    if (!(await ownerActive(tx, locked, pair))) return "OWNER_INACTIVE" as const;
    const current = await tx.productMapping.findUnique({ where: { id: link.id } });
    if (current?.state !== "ACTIVE") return null;
    return tx.writeIntent.create({
      data: {
        productMappingId: link.id,
        side: draft,
        shopDomain: shop,
        kind: "FIELDS",
        sent: json({ fields: { status } }),
        previousBase: json({ fields: { status: "DRAFT" }, other: { status } }),
        jobId: job.id,
      },
    });
  });
  if (intent === "WOULD_WRITE" || intent === "OWNER_INACTIVE") {
    await stopBeforeWrite(job, workerId, { link: link.id, reason: intent });
    return STOPPED;
  }
  if (!intent) return null;
  type Answer = {
    productUpdate: {
      product: ProductNode | null;
      userErrors: { field?: string[] | null; message: string }[];
    };
  };
  let body: Answer;
  try {
    body = await shopifyRequest<Answer>(
      shop,
      PRODUCT_FIELDS_MUTATION,
      { product: { id: gid, status } },
      { trigger: trigger.trigger },
    );
  } catch (error) {
    // An unknown outcome retries, the intent PENDING: setting the status again is safe.
    if (error instanceof SyncError && error.uncertain)
      throw new SyncError(error.code, error.message, true, false);
    throw error;
  }
  const node = body.productUpdate?.product;
  const refused = body.productUpdate?.userErrors ?? [];
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    if (!node || node.id !== gid || refused.length) {
      await tx.writeIntent.update({
        where: { id: intent.id },
        data: { status: "NOT_APPLIED", resolvedAt: now },
      });
      return;
    }
    const written = productFieldsOf(node).status;
    const { count } = await tx.linkSide.updateMany({
      where: { id: row.id, baseVersion: row.baseVersion },
      data: {
        base: json({ ...asObject(row.base), status: written }),
        baseVersion: { increment: 1 },
        ...(node.updatedAt ? { lastWriteUpdatedAt: new Date(node.updatedAt) } : {}),
      },
    });
    // Another job moved the base meanwhile: the intent stays PENDING, and the next pass
    // resolves it from a read (5.4).
    if (!count) return;
    await tx.writeIntent.update({
      where: { id: intent.id },
      data: { status: "APPLIED", resolvedAt: now },
    });
    await tx.auditEvent.create({
      data: {
        actor: "system:copy",
        shopDomain: shop,
        workspaceId: link.workspaceId,
        action: "SYNC_RESOURCE_APPLIED",
        resourceType: "ProductMapping",
        resourceId: link.id,
        details: json({
          side: draft,
          fields: { status: { before: "DRAFT", after: written } },
        }),
      },
    });
  });
  // A refused status stays a draft, and Recent errors shows the job.
  if (!node || node.id !== gid || refused.length)
    throw new SyncError(
      "STATUS_REFUSED",
      refused.map((error) => error.message).join("; ").slice(0, 500) ||
        "Shopify did not set the copy's status.",
      false,
    );
  return null;
}

// ---- MEDIA_FOLLOWUP (5.2 i) ----

/**
 * Polls the copy's images with backoff for up to 30 minutes, rescheduling itself rather
 * than holding the worker. READY confirms the pairing by the filename token and stores
 * the content stamp; FAILED keeps Shopify's code; neither after 30 minutes is FAILED
 * with TIMEOUT and a MEDIA_FAILED row. The product stays ACTIVE.
 */
async function runMediaFollowup(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  if (!job.linkId) return;
  const payload = asObject(job.payload);
  const link = await prisma.productMapping.findFirst({
    where: { id: job.linkId, workspaceId: job.workspaceId },
  });
  if (!link || link.state !== "ACTIVE") return;
  const found = await pairOfLink(link);
  if (!found) return;
  const { pair } = found;
  const copySide = otherSide((link.originSide as Side | null) ?? "A");
  const gidKey = copySide === "A" ? "gidA" : "gidB";
  const stampKey = copySide === "A" ? "stampA" : "stampB";
  const originKey = copySide === "A" ? "gidB" : "gidA";
  const rows = await prisma.mediaLink.findMany({
    where: { productMappingId: link.id, state: "ADDING" },
  });
  if (!rows.length) return;
  const intent = await prisma.writeIntent.findFirst({
    where: { productMappingId: link.id, kind: "COPY", status: "APPLIED" },
    orderBy: { startedAt: "desc" },
  });
  const positions = new Map(
    (intent ? sentOf(intent).record.images : []).map((image) => [
      image.originId,
      image,
    ]),
  );
  const ids = rows
    .map((row) => row[gidKey])
    .filter((id): id is string => !!id);
  type Node = {
    id: string;
    status?: string | null;
    alt?: string | null;
    mediaErrors?: { code: string }[] | null;
    image?: { url: string; width?: number | null; height?: number | null } | null;
    originalSource?: { fileSize?: number | null } | null;
  } | null;
  const nodes = new Map<string, Node>();
  for (let at = 0; at < ids.length; at += 50) {
    const batch = ids.slice(at, at + 50);
    const body = await shopifyRequest<{ nodes: Node[] }>(
      shopOfSide(pair, copySide),
      MEDIA_STATUS_QUERY,
      { ids: batch },
    );
    batch.forEach((id, index) => nodes.set(id, body.nodes?.[index] ?? null));
  }
  await renew();
  const now = await databaseNow();
  const startedAt = Date.parse(String(payload.startedAt ?? "")) || now.getTime();
  const timedOut = now.getTime() - startedAt >= MEDIA_TIMEOUT_MS;
  let waiting = 0;
  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      const node = nodes.get(row[gidKey] ?? "") ?? null;
      const origin = row[originKey] ? positions.get(row[originKey]!) : undefined;
      const fail = async (code: string, open: string) => {
        await tx.mediaLink.update({
          where: { id: row.id },
          data: { state: "FAILED", lastErrorCode: code },
        });
        await openRow(tx, {
          workspaceId: link.workspaceId,
          code: open,
          resourceId: link.id,
          jobId: job.id,
          details: { link: link.id, media: row.id, code },
        });
      };
      if (!node) {
        await fail("GONE", "MEDIA_FAILED");
        continue;
      }
      if (node.status === "READY" && node.image?.url) {
        const token = tokenPosition(node.image.url, link.linkKey);
        const matches =
          !origin ||
          (token !== null
            ? token === origin.position
            : origin.width === (node.image.width ?? null) &&
              origin.height === (node.image.height ?? null));
        if (!matches) {
          await fail("MEDIA_PAIRING", "MEDIA_PAIRING");
          continue;
        }
        await tx.mediaLink.update({
          where: { id: row.id },
          data: {
            state: "ACTIVE",
            [stampKey]: json({
              width: node.image.width ?? null,
              height: node.image.height ?? null,
              fileSize: node.originalSource?.fileSize ?? null,
            }),
          },
        });
        continue;
      }
      if (node.status === "FAILED") {
        await fail(node.mediaErrors?.[0]?.code ?? "FAILED", "MEDIA_FAILED");
        continue;
      }
      if (timedOut) await fail("TIMEOUT", "MEDIA_FAILED");
      else waiting++;
    }
  });
  if (!waiting) return;
  const polls = typeof payload.polls === "number" ? payload.polls : 0;
  return rescheduleJob(
    job,
    workerId,
    Math.min(60_000, 5_000 * 2 ** polls),
    "MEDIA_PROCESSING",
    { polls: polls + 1 },
  );
}
jobHandlers.MEDIA_FOLLOWUP = runMediaFollowup;

// ---- FIRST_COPY_FEED (5.2 step 5) ----

type FeedCursor = {
  phase: "relink" | "snapshots" | "turnedOff" | "trial";
  after: string | null;
};
const cursorOf = (counts: unknown): FeedCursor => {
  const cursor = asObject(asObject(counts).cursor);
  const phase = cursor.phase;
  return {
    phase:
      phase === "relink" || phase === "turnedOff" || phase === "trial"
        ? phase
        : "snapshots",
    after: typeof cursor.after === "string" ? cursor.after : null,
  };
};
const HELD_BY_ROW = ["SKU_AMBIGUOUS", "DUPLICATE_SKU_CROSS", "ORPHAN_MARKER"];

/** Queues one copy of a link, as the feed, Retry failed and re-arm do. */
export async function queueCopy(
  tx: Tx,
  input: {
    link: ProductMapping;
    pair: StorePair;
    fromSide: Side;
    trigger: JobTrigger;
    lane: number;
    runId?: string | null;
    extra?: Record<string, unknown>;
    now: Date;
  },
) {
  return queueJob(tx, {
    idempotencyKey: jobKeys.copy(input.link.id, input.link.copyRound),
    workspaceId: input.link.workspaceId,
    operation: "PRODUCT_COPY",
    sourceShop: input.pair.sourceShop,
    targetShop: input.pair.targetShop,
    lane: input.lane,
    linkId: input.link.id,
    payload: json({
      ...triggerPayload(input.trigger),
      round: input.link.copyRound,
      fromSide: input.fromSide,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.extra ?? {}),
    }) as Prisma.InputJsonObject,
    availableAt: input.now,
  });
}

/** A page of the rows Turn off left that this run has not reused yet, after a cursor. */
const turnedOffPage = (
  db: Tx | typeof prisma,
  run: FirstCopyRun,
  pair: StorePair,
  after: string | null,
  take: number,
) =>
  db.productMapping.findMany({
    where: {
      workspaceId: run.workspaceId,
      sourceShopDomain: { in: [pair.sourceShop, pair.targetShop] },
      targetShopDomain: { in: [pair.sourceShop, pair.targetShop] },
      OR: [{ firstCopyRunId: null }, { firstCopyRunId: { not: run.id } }],
      holdReason: "TURNED_OFF",
      state: { in: ["UNLINKED", "ABANDONED"] },
      ...(after ? { id: { gt: after } } : {}),
    },
    orderBy: { id: "asc" },
    take,
  });

/**
 * The rows Start links again with the link transaction (5.1, 5.2 step 2): a link made
 * by hand before the upgrade (ACTIVE with no LinkSide), and an UNLINKED row Turn off
 * left, each holding both GIDs.
 */
function relinkWhere(run: FirstCopyRun, pair: StorePair): Prisma.ProductMappingWhereInput {
  const shops = [pair.sourceShop, pair.targetShop];
  return {
    workspaceId: run.workspaceId,
    sourceShopDomain: { in: shops },
    targetShopDomain: { in: shops },
    sourceProductGid: { not: null },
    targetProductGid: { not: null },
    OR: [
      { state: "UNLINKED", holdReason: "TURNED_OFF" },
      { state: "ACTIVE", linkSides: { none: {} } },
    ],
  };
}

type Relinked = "LINKED" | "GONE" | "REFUSED" | "STALE";
/**
 * The link transaction on one such row, its two products read live first with each
 * store's own token, the run's origin the winner (Start's default). GONE when either
 * product no longer exists: the row is then copied again, or left. A variant another
 * live link holds refuses it, and Needs a look shows it.
 */
async function relinkRow(
  run: FirstCopyRun,
  pair: StorePair,
  automation: PairAutomation,
  origin: Side,
  link: ProductMapping,
): Promise<Relinked> {
  const sides = productSides(link, pair);
  const gids = { A: sides.A.productGid, B: sides.B.productGid };
  if (!gids.A || !gids.B) return "GONE";
  let reads: Awaited<ReturnType<typeof readProductLink>>;
  try {
    reads = await readProductLink(
      pair,
      run.workspaceId,
      { A: gids.A, B: gids.B },
      origin,
      prisma,
    );
  } catch (error) {
    if (error instanceof DomainError && error.code === "PRODUCT_NOT_FOUND")
      return "GONE";
    throw error;
  }
  try {
    return await prisma.$transaction(
      async (tx) => {
        const locked = await lockAutomation(tx, automation.id);
        await tx.$queryRaw`SELECT id FROM "ProductMapping" WHERE id = ${link.id} FOR UPDATE`;
        const current = await tx.productMapping.findFirst({
          where: { id: link.id, ...relinkWhere(run, pair) },
        });
        const live = await tx.firstCopyRun.findUnique({ where: { id: run.id } });
        const held = current ? productSides(current, pair) : null;
        if (
          locked.status === "OFF" ||
          live?.status !== "RUNNING" ||
          held?.A.productGid !== gids.A ||
          held?.B.productGid !== gids.B
        )
          return "STALE" as const;
        const now = await databaseNow(tx);
        const row = await tx.productMapping.update({
          where: { id: link.id },
          data: { state: "ACTIVE", holdReason: null },
        });
        await linkProductSides(
          tx,
          { workspaceId: run.workspaceId, pair, link: row, winner: origin, products: reads.products },
          now,
        );
        await linkVariants(
          tx,
          {
            workspaceId: run.workspaceId,
            pair,
            link: row,
            winner: origin,
            pairs: reads.pairs,
            levels: reads.levels,
            locationsRead: reads.locations,
          },
          now,
        );
        return "LINKED" as const;
      },
      { timeout: 30_000 },
    );
  } catch (error) {
    if (!(error instanceof DomainError && error.code === "MAPPING_COLLISION"))
      throw error;
    await prisma.$transaction((tx) =>
      openRow(tx, {
        workspaceId: run.workspaceId,
        code: "MAPPING_COLLISION",
        resourceId: link.id,
        details: { link: link.id, message: error.message },
      }),
    );
    return "REFUSED";
  }
}

/**
 * The feed's first phase: every row Start links again (`relinkWhere`) that Start itself
 * did not, a page at a time, so the preview's sample of 100 caps nothing. A row whose
 * product is gone is left to the turnedOff phase, which copies it again.
 */
async function relinkStep(
  run: FirstCopyRun,
  pair: StorePair,
  automation: PairAutomation,
  origin: Side,
  cursor: FeedCursor,
): Promise<{ queued: number; next: FeedCursor }> {
  const rows = await prisma.productMapping.findMany({
    where: {
      ...relinkWhere(run, pair),
      ...(cursor.after ? { id: { gt: cursor.after } } : {}),
    },
    orderBy: { id: "asc" },
    take: FEED_QUEUE,
  });
  for (const link of rows) await relinkRow(run, pair, automation, origin, link);
  const next: FeedCursor =
    rows.length < FEED_QUEUE
      ? { phase: "snapshots", after: null }
      : { phase: "relink", after: rows[rows.length - 1].id };
  await prisma.$executeRaw`UPDATE "FirstCopyRun" SET counts = counts || ${JSON.stringify({ cursor: next })}::jsonb WHERE id = ${run.id}`;
  return { queued: 0, next };
}

/**
 * FIRST_COPY_FEED: links again the rows Start did not (the relink phase), pages the
 * origin's snapshots and gives each product one link before
 * any write, then walks the rows Turn off left and, on a second Start, the EXCLUDED
 * (TRIAL) links. It keeps at most 10 copies queued in lane 2, waits while the target
 * receives over 800 catalog deliveries a minute, keeps its cursor in
 * `FirstCopyRun.counts` and re-arms itself; `counts.feedDoneAt` marks the end.
 */
async function runFeed(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  const runId = asObject(job.payload).runId;
  if (typeof runId !== "string") return;
  const run = await prisma.firstCopyRun.findFirst({
    where: { id: runId, workspaceId: job.workspaceId },
  });
  if (!run || run.status !== "RUNNING" || feedDoneAt(run.counts)) return;
  const pair = await prisma.storePair.findFirst({
    where: {
      workspaceId: job.workspaceId,
      status: "VERIFIED",
      OR: [
        { sourceShop: run.originShop, targetShop: run.targetShop },
        { sourceShop: run.targetShop, targetShop: run.originShop },
      ],
    },
  });
  const automation = pair
    ? await prisma.pairAutomation.findUnique({ where: { storePairId: pair.id } })
    : null;
  if (!pair || !automation) return;
  const trigger: JobTrigger = { trigger: "owner", ownerAt: run.startedAt };
  const origin = sideOfShop(pair, run.originShop);
  const now = await databaseNow();
  const storm = await prisma.webhookEvent.count({
    where: {
      shopDomain: run.targetShop,
      topic: { in: ["PRODUCTS_CREATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE"] },
      receivedAt: { gt: new Date(now.getTime() - MINUTE) },
    },
  });
  if (storm > FEED_STORM)
    return rescheduleJob(job, workerId, 10_000, "FEED_ECHO_STORM");
  const queued = await prisma.syncJob.count({
    where: {
      workspaceId: job.workspaceId,
      operation: "PRODUCT_COPY",
      lane: LANES.FIRST_COPY,
      status: { in: ["PENDING", "RETRY", "RUNNING"] },
    },
  });
  let room = FEED_QUEUE - queued;
  if (room <= 0) return rescheduleJob(job, workerId, 2_000, "FEED_WAITING");
  let cursor = cursorOf(run.counts);
  while (room > 0) {
    const step = await feedStep(run, pair, automation, origin, cursor, room, trigger);
    room -= step.queued;
    await renew();
    if (step.next) {
      // A relink page reads both stores live and queues nothing: other jobs run between.
      if (step.next.phase === "relink")
        return rescheduleJob(job, workerId, 0, "FEED_RELINKING");
      cursor = step.next;
      continue;
    }
    // Every phase done.
    await prisma.$executeRaw`UPDATE "FirstCopyRun" SET counts = counts || ${JSON.stringify({ feedDoneAt: (await databaseNow()).toISOString(), cursor })}::jsonb WHERE id = ${run.id}`;
    return;
  }
  return rescheduleJob(job, workerId, 1_000, "FEED_PACING");
}

/**
 * One page of the feed, in one transaction with its cursor: link state is the
 * checkpoint. Returns how many copies it queued and the cursor to continue from, or no
 * cursor when every phase is done.
 */
async function feedStep(
  run: FirstCopyRun,
  pair: StorePair,
  automation: PairAutomation,
  origin: Side,
  cursor: FeedCursor,
  room: number,
  trigger: JobTrigger,
): Promise<{ queued: number; next: FeedCursor | null }> {
  if (cursor.phase === "relink")
    return relinkStep(run, pair, automation, origin, cursor);
  // Reads a reused UNLINKED row needs (are both its products still there?) happen
  // before the transaction; one whose two products exist is linked again right there.
  const verdicts = new Map<string, Relinked>();
  if (cursor.phase === "turnedOff")
    for (const link of await turnedOffPage(prisma, run, pair, cursor.after, room + 1))
      if (link.state === "UNLINKED")
        verdicts.set(link.id, await relinkRow(run, pair, automation, origin, link));
  return prisma.$transaction(
    async (tx) => {
      const now = await databaseNow(tx);
      const shops = [pair.sourceShop, pair.targetShop];
      const scope = {
        workspaceId: run.workspaceId,
        sourceShopDomain: { in: shops },
        targetShopDomain: { in: shops },
      };
      const notThisRun = {
        OR: [{ firstCopyRunId: null }, { firstCopyRunId: { not: run.id } }],
      };
      const trialTag = automation.trialTag;
      let queued = 0;
      let after = cursor.after;
      const save = async (next: FeedCursor | null) => {
        await tx.$executeRaw`UPDATE "FirstCopyRun" SET counts = counts || ${JSON.stringify({ cursor: next ?? cursor })}::jsonb WHERE id = ${run.id}`;
      };
      const reuse = async (link: ProductMapping, from: Side) => {
        const updated = await tx.productMapping.update({
          where: { id: link.id },
          data: {
            state: "QUEUED",
            copyRound: link.copyRound + 1,
            holdReason: null,
            copySentAt: null,
            copyStartedAt: null,
            lastError: null,
            firstCopyRunId: run.id,
            originSide: from,
          },
        });
        await queueCopy(tx, {
          link: updated,
          pair,
          fromSide: from,
          trigger,
          lane: LANES.FIRST_COPY,
          runId: run.id,
          now,
        });
        queued++;
      };
      if (cursor.phase === "snapshots") {
        const page = await tx.productSnapshot.findMany({
          where: {
            shopDomain: run.originShop,
            ...(after ? { productGid: { gt: after } } : {}),
          },
          orderBy: { productGid: "asc" },
          take: 50,
        });
        const gids = page.map((snapshot) => snapshot.productGid);
        const holding = await tx.productMapping.findMany({
          where: {
            ...scope,
            OR: [
              { sourceShopDomain: run.originShop, sourceProductGid: { in: gids } },
              { targetShopDomain: run.originShop, targetProductGid: { in: gids } },
            ],
          },
        });
        const holderOf = (gid: string) =>
          holding.find(
            (link) => productSides(link, pair)[origin].productGid === gid,
          );
        let stopped = false;
        for (const snapshot of page) {
          if (queued >= room) {
            stopped = true;
            break;
          }
          after = snapshot.productGid;
          const held = holderOf(snapshot.productGid);
          if (held) {
            // ABANDONED rows Turn off left are reused; the TURNED_OFF walk does the rest.
            if (held.state === "ABANDONED" && held.holdReason === "TURNED_OFF")
              await reuse(held, origin);
            continue;
          }
          const rowHeld = await tx.syncConflict.count({
            where: {
              workspaceId: run.workspaceId,
              status: "OPEN",
              code: { in: HELD_BY_ROW },
              resourceId: snapshot.productGid,
            },
          });
          if (rowHeld) continue;
          const tagged = !trialTag || snapshot.tags.includes(trialTag);
          const link = await tx.productMapping.create({
            data: {
              workspaceId: run.workspaceId,
              sourceShopDomain: pair.sourceShop,
              targetShopDomain: pair.targetShop,
              [origin === "A" ? "sourceProductGid" : "targetProductGid"]:
                snapshot.productGid,
              linkKey: randomUUID(),
              state: tagged ? "QUEUED" : "EXCLUDED",
              holdReason: tagged ? null : "TRIAL",
              originSide: origin,
              createdBy: "FIRST_COPY",
              firstCopyRunId: run.id,
            },
          });
          // A delivery that arrived before the feed belongs to the link now (5.3).
          await tx.dirtyResource.updateMany({
            where: {
              shopDomain: run.originShop,
              gid: snapshot.productGid,
              kind: "PRODUCT",
            },
            data: { productMappingId: link.id },
          });
          if (!tagged) continue;
          await queueCopy(tx, {
            link,
            pair,
            fromSide: origin,
            trigger,
            lane: LANES.FIRST_COPY,
            runId: run.id,
            now,
          });
          queued++;
        }
        const next: FeedCursor | null =
          !stopped && page.length < 50
            ? { phase: "turnedOff", after: null }
            : { phase: "snapshots", after };
        await save(next);
        return { queued, next };
      }
      if (cursor.phase === "turnedOff") {
        const rows = await turnedOffPage(tx, run, pair, cursor.after, room + 1);
        let stopped = false;
        for (const link of rows) {
          if (queued >= room) {
            stopped = true;
            break;
          }
          const sides = productSides(link, pair);
          if (link.state === "ABANDONED") {
            const from: Side = sides.A.productGid ? "A" : "B";
            await reuse(link, (link.originSide as Side | null) ?? from);
            after = link.id;
            continue;
          }
          // Read live before this transaction: a row whose two products both still exist
          // was linked again (5.2 step 2), never copied. Only one whose product is gone is
          // copied again, the old copy's GID moved to retiredGids.
          const verdict = verdicts.get(link.id);
          if (!verdict) {
            stopped = true;
            break;
          }
          after = link.id;
          if (verdict !== "GONE") continue;
          const from = ((link.originSide as Side | null) ?? "A") as Side;
          const copyGid = sides[otherSide(from)].productGid;
          await tx.productMapping.update({
            where: { id: link.id },
            data: {
              [columnOf(link, pair, otherSide(from))]: null,
              retiredGids: [...retiredOf(link), ...(copyGid ? [copyGid] : [])],
              state: "ABANDONED",
            },
          });
          await reuse(
            await tx.productMapping.findUniqueOrThrow({ where: { id: link.id } }),
            from,
          );
        }
        const next: FeedCursor | null =
          stopped || rows.length > room
            ? { phase: "turnedOff", after }
            : { phase: "trial", after: null };
        await save(next);
        return { queued, next };
      }
      // The trial phase: only a second Start (the tag cleared) returns these.
      const rows = trialTag
        ? []
        : await tx.productMapping.findMany({
            where: { ...scope, ...notThisRun, state: "EXCLUDED", holdReason: "TRIAL" },
            orderBy: { id: "asc" },
            take: room + 1,
          });
      for (const link of rows) {
        if (queued >= room) break;
        const sides = productSides(link, pair);
        const from: Side = sides.A.productGid ? "A" : "B";
        await reuse(link, (link.originSide as Side | null) ?? from);
      }
      const next = rows.length - queued > 0 ? cursor : null;
      await save(next);
      return { queued, next };
    },
    { timeout: 30_000 },
  );
}
jobHandlers.FIRST_COPY_FEED = runFeed;

/**
 * The run's end (5.2 step 8): once its feed has paged everything, no link is QUEUED or
 * COPYING, no publish of the run is pending and every key it created is done; or at the
 * cap, 6 hours after the feed finished, as PARTIAL. Returns the runs that ended, for the
 * scheduler's immediate full sweep and signal on every key.
 */
export async function finishRuns(now: Date) {
  const runs = await prisma.firstCopyRun.findMany({
    where: { status: "RUNNING" },
  });
  const ended: { run: FirstCopyRun; status: string }[] = [];
  for (const run of runs) {
    const done = feedDoneAt(run.counts);
    if (!done) continue;
    const capped = now.getTime() - done.getTime() >= FIRST_COPY_WINDOW_MS;
    const [copying, publishing, keys] = await Promise.all([
      prisma.productMapping.count({
        where: { firstCopyRunId: run.id, state: { in: LIVE_LINK_STATES } },
      }),
      prisma.syncJob.count({
        where: {
          workspaceId: run.workspaceId,
          operation: "PRODUCT_PUBLISH",
          status: { in: ["PENDING", "RETRY", "RUNNING"] },
          linkId: {
            in: (
              await prisma.productMapping.findMany({
                where: { firstCopyRunId: run.id },
                select: { id: true },
              })
            ).map((link) => link.id),
          },
        },
      }),
      prisma.$queryRaw<{ open: number }[]>`
        SELECT count(*)::int AS open FROM "StockKey" k
        JOIN "VariantMapping" v ON v.id = k."variantMappingId"
        JOIN "ProductMapping" m ON m.id = v."productMappingId"
        WHERE m."firstCopyRunId" = ${run.id} AND NOT ${KEY_DONE_SQL}`.then(
        (rows) => rows[0]?.open ?? 0,
      ),
    ]);
    const open = copying + publishing + keys;
    if (open && !capped) continue;
    const status = open ? "PARTIAL" : "COMPLETED";
    const counts = await runCounts(run.id);
    const { count } = await prisma.firstCopyRun.updateMany({
      where: { id: run.id, status: "RUNNING" },
      data: {
        status,
        finishedAt: now,
        counts: { ...asObject(run.counts), ...counts } as Prisma.InputJsonObject,
      },
    });
    if (count) ended.push({ run, status });
  }
  return ended;
}

/** The run's links by state, for the status line. */
export async function runCounts(runId: string) {
  const rows = await prisma.productMapping.groupBy({
    by: ["state"],
    where: { firstCopyRunId: runId },
    _count: { _all: true },
  });
  const by = Object.fromEntries(rows.map((row) => [row.state, row._count._all]));
  const excluded = by.EXCLUDED ?? 0;
  const failed = by.FAILED ?? 0;
  const copied =
    (by.ACTIVE ?? 0) +
    (by.UNLINKED ?? 0) +
    COPY_LANDED_DELETES.reduce((sum, state) => sum + (by[state] ?? 0), 0);
  const total =
    rows.reduce((sum, row) => sum + row._count._all, 0) - excluded;
  return { copied, failed, excluded, total, held: by.HELD ?? 0 };
}

/**
 * Re-arm from state (section 6), once a minute: QUEUED or COPYING links with no live
 * copy get PRODUCT_COPY (a dead-lettered copy makes its link FAILED, for Retry failed);
 * a RUNNING run without `feedDoneAt` and no live feed gets FIRST_COPY_FEED, which
 * continues from its cursor; an ADDING image with no live poll gets MEDIA_FOLLOWUP; a
 * cancelled PRODUCT_PUBLISH is requeued.
 */
export async function rearmCopies(now: Date) {
  let rearmed = 0;
  const live = ["PENDING", "RETRY", "RUNNING"];
  const links = await prisma.productMapping.findMany({
    where: { state: { in: LIVE_LINK_STATES } },
    take: 500,
  });
  for (const link of links) {
    const key = jobKeys.copy(link.id, link.copyRound);
    const job = await prisma.syncJob.findUnique({ where: { idempotencyKey: key } });
    if (job && live.includes(job.status)) continue;
    if (
      await prisma.syncJob.count({
        where: { linkId: link.id, operation: "PRODUCT_COPY", status: { in: live } },
      })
    )
      continue;
    if (job?.status === "DEAD_LETTER") {
      // A FAILED link copies nothing, so it claims no SKU until Retry failed.
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.productMapping.updateMany({
          where: { id: link.id, state: { in: LIVE_LINK_STATES }, copyRound: link.copyRound },
          data: { state: "FAILED", lastError: job.lastError?.slice(0, 500) ?? "COPY_FAILED" },
        });
        if (count) await releaseClaims(tx, link.id);
      });
      rearmed++;
      continue;
    }
    if (job?.status === "SUCCEEDED") continue;
    const found = await pairOfLink(link);
    if (!found) continue;
    const previous = asObject(job?.payload);
    // The side the round copies from: its own job's, else the one side holding a GID
    // (Keep it copies from the twin, which need not be the origin), else the origin.
    const sides = productSides(link, found.pair);
    const only: Side | null =
      sides.A.productGid && !sides.B.productGid
        ? "A"
        : sides.B.productGid && !sides.A.productGid
          ? "B"
          : null;
    const from = (
      previous.fromSide === "A" || previous.fromSide === "B"
        ? previous.fromSide
        : (only ?? (link.originSide as Side | null) ?? (sides.A.productGid ? "A" : "B"))
    ) as Side;
    const reason =
      previous.reason === "KEEP_IT" || previous.reason === "RESTORE"
        ? { reason: previous.reason }
        : {};
    await prisma.$transaction(async (tx) => {
      await queueCopy(tx, {
        link,
        pair: found.pair,
        fromSide: from,
        trigger: job ? jobTrigger(job.payload) : { trigger: "automatic" },
        lane: job?.lane ?? (link.firstCopyRunId ? LANES.FIRST_COPY : LANES.LIVE),
        // A Keep it or Restore copy belongs to no run, so no run's allowance holds it.
        runId:
          typeof previous.runId === "string"
            ? previous.runId
            : "reason" in reason
              ? null
              : link.firstCopyRunId,
        extra: reason,
        now,
      });
    });
    rearmed++;
  }
  const runs = await prisma.firstCopyRun.findMany({ where: { status: "RUNNING" } });
  for (const run of runs) {
    if (feedDoneAt(run.counts)) continue;
    const feed = await prisma.syncJob.findUnique({
      where: { idempotencyKey: jobKeys.feed(run.id) },
    });
    if (feed && feed.status !== "CANCELLED" && feed.status !== "DEAD_LETTER") continue;
    await prisma.$transaction((tx) => queueFeed(tx, run, now));
    rearmed++;
  }
  const adding = await prisma.mediaLink.findMany({
    where: { state: "ADDING" },
    select: { productMappingId: true },
    distinct: ["productMappingId"],
    take: 500,
  });
  for (const { productMappingId } of adding) {
    if (
      await prisma.syncJob.count({
        where: {
          linkId: productMappingId,
          operation: "MEDIA_FOLLOWUP",
          status: { in: live },
        },
      })
    )
      continue;
    const link = await prisma.productMapping.findUnique({
      where: { id: productMappingId },
    });
    if (!link || link.state !== "ACTIVE") continue;
    const found = await pairOfLink(link);
    if (!found) continue;
    await prisma.$transaction(async (tx) => {
      const last = await tx.syncJob.findFirst({
        where: { linkId: link.id, operation: "MEDIA_FOLLOWUP" },
        orderBy: { createdAt: "desc" },
      });
      const requeue =
        last && (last.status === "CANCELLED" || last.status === "DEAD_LETTER");
      await queueJob(tx, {
        idempotencyKey: requeue
          ? last.idempotencyKey!
          : jobKeys.media(link.id, `${link.copyRound}:${now.getTime()}`),
        workspaceId: link.workspaceId,
        operation: "MEDIA_FOLLOWUP",
        sourceShop: found.pair.sourceShop,
        targetShop: found.pair.targetShop,
        lane: LANES.LIVE,
        linkId: link.id,
        payload: {
          ...(await windowPayload(tx, found.automation, now)),
          round: link.copyRound,
          startedAt: now.toISOString(),
        },
        availableAt: now,
      });
    });
    rearmed++;
  }
  const publishes = await prisma.syncJob.findMany({
    where: { operation: "PRODUCT_PUBLISH", status: "CANCELLED" },
    take: 200,
  });
  for (const job of publishes) {
    const link = job.linkId
      ? await prisma.productMapping.findUnique({ where: { id: job.linkId } })
      : null;
    if (!link || link.state !== "ACTIVE") continue;
    await prisma.$transaction((tx) => publishLinkWhenDone(tx, link.id, now));
    rearmed++;
  }
  return rearmed;
}
async function windowPayload(tx: Tx, automation: PairAutomation, now: Date) {
  return triggerPayload(await windowTrigger(tx, automation, now));
}

/** Queues (or requeues) the run's feed, carrying trigger owner and the run's start. */
export async function queueFeed(tx: Tx, run: FirstCopyRun, now: Date) {
  return queueJob(tx, {
    idempotencyKey: jobKeys.feed(run.id),
    workspaceId: run.workspaceId,
    operation: "FIRST_COPY_FEED",
    sourceShop: run.originShop,
    targetShop: run.targetShop,
    lane: LANES.FIRST_COPY,
    payload: {
      trigger: "owner",
      ownerAt: run.startedAt.toISOString(),
      runId: run.id,
    },
    availableAt: now,
  });
}


/**
 * An EXCLUDED link holding one GID, so the product's deliveries are ignored: Leave it on
 * ORPHAN_MARKER gives one with reason LEFT_ALONE (5.3 step 2).
 */
export async function insertCopyHoldExclusion(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    shop: string;
    gid: string;
    reason: string;
  },
) {
  const side = sideOfShop(input.pair, input.shop);
  const link = await tx.productMapping.create({
    data: {
      workspaceId: input.workspaceId,
      sourceShopDomain: input.pair.sourceShop,
      targetShopDomain: input.pair.targetShop,
      [side === "A" ? "sourceProductGid" : "targetProductGid"]: input.gid,
      linkKey: randomUUID(),
      state: "EXCLUDED",
      holdReason: input.reason,
      originSide: side,
      createdBy: "NEW_PRODUCT",
    },
  });
  await tx.$executeRaw`UPDATE "DirtyResource" SET "processedVersion" = version,
      "queuedVersion" = version, "productMappingId" = ${link.id}
    WHERE "shopDomain" = ${input.shop} AND kind = 'PRODUCT' AND gid = ${input.gid}`;
  return link;
}
