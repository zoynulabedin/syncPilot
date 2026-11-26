import { randomUUID } from "node:crypto";
import { Prisma, type SyncJob } from "@prisma/client";
import prisma from "../db.server";
import { excludedKind, skusOf } from "../domain/first-copy";
import { holdKey } from "../domain/guard-limits";
import { DomainError } from "../domain/guards";
import { jobTrigger, LANES } from "../domain/job-operations";
import { PRODUCT_CORE_QUERY } from "../domain/product-operations";
import { jobMode } from "../domain/run-mode";
import { productSides, sideOfShop, type Side } from "../domain/sides";
import { SyncError } from "../domain/sync";
import { PRODUCT_VARIANTS_PAGE, PRODUCT_VARIANTS_QUERY } from "../domain/sync-operations";
import { writeGates } from "../domain/write-gates";
import { databaseNow } from "./database-clock.server";
import { takeStray } from "./delete-flow.server";
import {
  classifyProduct,
  informationRow,
  openRow,
  queueCopy,
  skuGuard,
} from "./first-copy.server";
import { endJobWith, rescheduleJob } from "./job-steps.server";
import { lockAutomation, reserveGuard } from "./product-guard.server";
import { shopifyRequest } from "./shopify-client.server";
import { STOPPED, jobHandlers, stopBeforeWrite } from "./sync-engine.server";

/**
 * NEW_PRODUCT (WPAS-v2 5.3): a dirty row for a GID that no link holds. Nothing is
 * written until step 8: a live classify, the marker, the in-flight gate, the settle,
 * exclusions and the trial tag, the SKU guard and the new-product guard; then one short
 * transaction inserts the link and its claims, and PRODUCT_COPY runs in lane 0. A
 * product is never created from a delivery body. In OBSERVING steps 1 to 6 run as reads
 * only and the job logs WOULD_COPY or WOULD_EXCLUDE.
 */
type Tx = Prisma.TransactionClient;
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
/** A copy into this store that started before `createdAt + 60 s` may be this product (5.3 step 3). */
export const IN_FLIGHT_MS = 60_000;
export const IN_FLIGHT_RETRY_MS = 5_000;
/** One copy covers a person still adding variants (5.3 step 4). */
export const SETTLE_MS = 30_000;
/** How often a product waiting for a running first copy's feed looks again. */
const FEED_WAIT_MS = 60_000;
const HELD_BY_ROW = ["SKU_AMBIGUOUS", "DUPLICATE_SKU_CROSS", "ORPHAN_MARKER"];

/** Test-only crash point after the link's transaction. Never set outside tests. */
export const newProductHooks: {
  effect?: (point: "link-committed") => void | Promise<void>;
} = {};

type Payload = {
  shop: string;
  gid: string;
  version: number;
  /** Treat as new: skips the marker step for this GID. */
  treatAsNew?: boolean;
  /** Copy anyway: skips the SKU guard for this GID. */
  copyAnyway?: boolean;
};
function payloadOf(job: SyncJob): Payload | null {
  const raw = asObject(job.payload);
  if (typeof raw.shop !== "string" || typeof raw.gid !== "string") return null;
  return {
    shop: raw.shop,
    gid: raw.gid,
    version: typeof raw.version === "number" ? raw.version : 0,
    treatAsNew: raw.treatAsNew === true,
    copyAnyway: raw.copyAnyway === true,
  };
}

/** Marks the GID's dirty row processed at this job's version, optionally with its link. */
async function processed(
  tx: Tx,
  payload: Payload,
  linkId: string | null = null,
) {
  await tx.$executeRaw`UPDATE "DirtyResource"
    SET "processedVersion" = GREATEST("processedVersion", ${BigInt(payload.version)}),
      "productMappingId" = COALESCE(${linkId}, "productMappingId")
    WHERE "shopDomain" = ${payload.shop} AND kind = 'PRODUCT' AND gid = ${payload.gid}`;
}

async function tagsOf(shop: string, gid: string) {
  const body = await shopifyRequest<{ product: { tags?: string[] } | null }>(
    shop,
    PRODUCT_CORE_QUERY,
    { id: gid },
  );
  return body.product?.tags ?? null;
}
async function allSkus(shop: string, gid: string) {
  const skus: { sku: string | null }[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    type Page = {
      product: {
        variants: {
          nodes: { sku: string | null }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } | null;
    };
    const body: Page = await shopifyRequest<Page>(shop, PRODUCT_VARIANTS_QUERY, {
      id: gid,
      first: PRODUCT_VARIANTS_PAGE,
      after,
    });
    if (!body.product) return null;
    skus.push(...body.product.variants.nodes);
    if (!body.product.variants.pageInfo.hasNextPage) return skus;
    after = body.product.variants.pageInfo.endCursor;
  }
  throw new SyncError("PARTIAL_GRAPHQL_ERROR", "Too many pages.", true);
}

async function runNewProduct(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  const payload = payloadOf(job);
  if (!payload)
    throw new SyncError("INVALID_INPUT", "The new-product job is malformed.");
  const pair = await prisma.storePair.findFirst({
    where: {
      workspaceId: job.workspaceId,
      status: "VERIFIED",
      OR: [{ sourceShop: payload.shop }, { targetShop: payload.shop }],
    },
  });
  const automation = pair
    ? await prisma.pairAutomation.findUnique({ where: { storePairId: pair.id } })
    : null;
  if (!pair || !automation || automation.workspaceId !== job.workspaceId) return;
  const side = sideOfShop(pair, payload.shop);
  const observing = automation.status === "OBSERVING";
  const trigger = jobTrigger(job.payload);
  const end = (code: string, details: Record<string, unknown> = {}) =>
    endJobWith(job, workerId, code, { gid: payload.gid, side, ...details });
  const finish = async (
    code: string,
    details: Record<string, unknown> = {},
    linkId: string | null = null,
  ) => {
    await prisma.$transaction((tx) => processed(tx, payload, linkId));
    return end(code, details);
  };
  // A link already holds this GID (a column or a retired GID): nothing to classify.
  const shops = [pair.sourceShop, pair.targetShop];
  const holder = await prisma.productMapping.findFirst({
    where: {
      workspaceId: job.workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      OR: [
        { sourceShopDomain: payload.shop, sourceProductGid: payload.gid },
        { targetShopDomain: payload.shop, targetProductGid: payload.gid },
        { retiredGids: { array_contains: [payload.gid] } },
      ],
    },
  });
  if (holder) return finish("LINKED", { link: holder.id }, holder.id);
  // While a first copy runs, an origin product in its snapshot waits for the feed, which
  // links it (5.3); a job queued before Start waits here as the scheduler would.
  const running = await prisma.firstCopyRun.count({
    where: { workspaceId: job.workspaceId, status: "RUNNING", originShop: payload.shop },
  });
  if (
    running &&
    (await prisma.productSnapshot.count({
      where: { shopDomain: payload.shop, productGid: payload.gid },
    }))
  )
    return rescheduleJob(job, workerId, FEED_WAIT_MS, "WAITS_FOR_FEED");
  // An OPEN row holds the product, unless this is the owner's answer to it.
  if (!payload.treatAsNew && !payload.copyAnyway) {
    const held = await prisma.syncConflict.count({
      where: {
        workspaceId: job.workspaceId,
        status: "OPEN",
        code: { in: HELD_BY_ROW },
        resourceId: payload.gid,
      },
    });
    if (held) return finish("HELD_BY_ROW");
  }
  // 1. A live read, with this store's own token. Gone: dropped.
  const product = await classifyProduct(payload.shop, payload.gid);
  if (!product) return finish("GONE");
  await renew();
  // 2. The marker: a copy the app made of something.
  const marker = product.marker?.value;
  if (marker && !payload.treatAsNew) {
    const link = await prisma.productMapping.findFirst({
      where: { workspaceId: job.workspaceId, linkKey: marker },
    });
    const own = link ? productSides(link, pair)[side].productGid : undefined;
    if (link && own === payload.gid) return finish("OWN_COPY", {}, link.id);
    if (
      link &&
      own === null &&
      !["ABANDONED", "DELETED"].includes(link.state) &&
      !observing
    ) {
      // The link waits for this side's GID: attach it, fenced, and copy nothing back.
      const column =
        link.sourceShopDomain === payload.shop
          ? "sourceProductGid"
          : "targetProductGid";
      const attached = await prisma.$transaction(async (tx) => {
        const { count } = await tx.productMapping.updateMany({
          where: { id: link.id, [column]: null },
          data: { [column]: payload.gid },
        });
        if (count) await processed(tx, payload, link.id);
        return count;
      });
      if (attached) return end("ATTACHED", { link: link.id });
      return end("ATTACH_RACED", { link: link.id });
    }
    // A stray (the copy of an ABANDONED or DELETED link) or a marker no link explains.
    if (observing) return end("WOULD_HOLD", { code: "ORPHAN_MARKER", marker });
    if (link && ["ABANDONED", "DELETED"].includes(link.state)) {
      // The app's own stray (5.3 step 2): the link takes it and enters 5.5 stage 1 with
      // the other side deleted; stage 3 then keeps it as the copy or deletes it as a twin.
      let taken: boolean;
      try {
        taken = await prisma.$transaction(async (tx) => {
          const now = await databaseNow(tx);
          const took = await takeStray(
            tx,
            {
              automationId: automation.id,
              pair,
              link,
              side,
              gid: payload.gid,
              trigger,
            },
            now,
          );
          if (took) await processed(tx, payload, link.id);
          return took;
        });
      } catch (error) {
        // The link left ABANDONED or DELETED meanwhile: decide again from the start.
        if (error instanceof DomainError && error.code === "LINK_STATE")
          return rescheduleJob(job, workerId, 1_000, "LINK_CHANGED");
        throw error;
      }
      if (taken) return end("STRAY_TAKEN", { link: link.id, marker });
      // The link holds no GID on the other side: nothing to keep it against.
    }
    // ORPHAN_MARKER, whose Treat as new copies it as a new product.
    await prisma.$transaction(async (tx) => {
      await openRow(tx, {
        workspaceId: job.workspaceId,
        code: "ORPHAN_MARKER",
        resourceId: payload.gid,
        jobId: job.id,
        details: {
          shop: payload.shop,
          side,
          gid: payload.gid,
          marker,
          link: link?.id ?? null,
          linkState: link?.state ?? null,
        },
      });
      await processed(tx, payload);
    });
    return end("ORPHAN_MARKER", { marker });
  }
  const now = await databaseNow();
  const createdAt = Date.parse(product.createdAt);
  // 3. The in-flight gate: a copy into this store started before createdAt + 60 s may be it.
  const inFlight = await prisma.productMapping.count({
    where: {
      workspaceId: job.workspaceId,
      sourceShopDomain: { in: shops },
      targetShopDomain: { in: shops },
      state: { in: ["QUEUED", "COPYING"] },
      originSide: side === "A" ? "B" : "A",
      copyStartedAt: { lt: new Date(createdAt + IN_FLIGHT_MS) },
      // Links this design writes are in pair orientation: side A in the source columns.
      [side === "A" ? "sourceProductGid" : "targetProductGid"]: null,
    },
  });
  if (inFlight)
    return rescheduleJob(job, workerId, IN_FLIGHT_RETRY_MS, "COPY_IN_FLIGHT");
  // 4. Settle, so one copy covers a person still adding variants.
  if (now.getTime() < createdAt + SETTLE_MS)
    return rescheduleJob(
      job,
      workerId,
      createdAt + SETTLE_MS - now.getTime(),
      "SETTLING",
    );
  // 5. Exclusions and the trial tag.
  let reason: string | null = excludedKind(product);
  if (!reason && automation.trialTag) {
    const tags = await tagsOf(payload.shop, payload.gid);
    if (tags === null) return finish("GONE");
    if (!tags.includes(automation.trialTag)) reason = "TRIAL";
  }
  if (reason) {
    if (observing) return finish("WOULD_EXCLUDE", { reason });
    const linkId = await insertLink(job, pair, side, payload, {
      state: "EXCLUDED",
      holdReason: reason,
    });
    return end("EXCLUDED", { reason, link: linkId });
  }
  // 6. The SKU guard.
  const variants = product.variants.pageInfo.hasNextPage
    ? await allSkus(payload.shop, payload.gid)
    : product.variants.nodes;
  if (!variants) return finish("GONE");
  const skus = skusOf(variants);
  const guard = payload.copyAnyway
    ? null
    : await skuGuard({
        workspaceId: job.workspaceId,
        pair,
        side,
        skus,
        own: { gids: [payload.gid] },
      });
  await renew();
  if (observing)
    return finish("WOULD_COPY", { skuGuard: guard?.verdict ?? null });
  if (guard?.verdict.action === "DEFER")
    return rescheduleJob(job, workerId, 60_000, "SKU_DEFERRED");
  if (guard?.verdict.action === "HOLD") {
    const verdict = guard.verdict;
    await prisma.$transaction(async (tx) => {
      await openRow(tx, {
        workspaceId: job.workspaceId,
        code: verdict.code,
        resourceId: payload.gid,
        jobId: job.id,
        details: { shop: payload.shop, side, gid: payload.gid, sku: verdict.sku },
      });
      await processed(tx, payload);
    });
    return end(verdict.code, { sku: verdict.sku });
  }
  const mode = jobMode(automation, writeGates(), { trigger, writes: true });
  if (!mode.writing) {
    await stopBeforeWrite(
      job,
      workerId,
      { gid: payload.gid, reason: "WOULD_WRITE" },
      String(payload.version),
    );
    return STOPPED;
  }
  // 7 and 8. The guard's "new product" unit, then the link and its claims, in one short
  // transaction, so a crash cannot leave a unit reserved for a link that never existed.
  const outcome = await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const locked = await lockAutomation(tx, automation.id);
    const refused = await reserveGuard(
      tx,
      {
        automation: locked,
        pair,
        reservations: [{ kind: "NEW_PRODUCTS", side, units: 1 }],
        linkId: payload.gid,
      },
      now,
    );
    // Held: the dirty row stays unprocessed, so it waits for the owner's choice.
    if (refused.has(holdKey("NEW_PRODUCTS", side))) return { held: true as const };
    const columns = {
      workspaceId: job.workspaceId,
      sourceShopDomain: pair.sourceShop,
      targetShopDomain: pair.targetShop,
      [side === "A" ? "sourceProductGid" : "targetProductGid"]: payload.gid,
      linkKey: randomUUID(),
      state: "COPYING",
      originSide: side,
      createdBy: "NEW_PRODUCT",
      copyStartedAt: now,
    };
    let link;
    try {
      link = await tx.productMapping.create({ data: columns });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      )
        return { linked: true as const };
      throw error;
    }
    for (const sku of skus)
      await tx.skuClaim.create({
        data: {
          workspaceId: job.workspaceId,
          sku,
          productMappingId: link.id,
          originShop: payload.shop,
        },
      });
    await processed(tx, payload, link.id);
    if (guard?.verdict.action === "COPY_WARN")
      await informationRow(
        tx,
        {
          workspaceId: job.workspaceId,
          code: "DUPLICATE_SKU",
          resourceId: link.id,
          jobId: job.id,
          details: { sku: guard.verdict.sku, side },
        },
        now,
      );
    // 9. PRODUCT_COPY in lane 0, carrying this job's trigger.
    await queueCopy(tx, {
      link,
      pair,
      fromSide: side,
      trigger,
      lane: LANES.LIVE,
      extra: payload.copyAnyway ? { copyAnyway: link.copyRound } : {},
      now,
    });
    return { link: link.id };
  });
  if ("held" in outcome) return end("GUARD_HELD");
  if ("linked" in outcome) return finish("LINKED");
  await newProductHooks.effect?.("link-committed");
  return end("COPY_QUEUED", { link: outcome.link });
}

/** An EXCLUDED link holding this one GID, so its deliveries are ignored. */
async function insertLink(
  job: SyncJob,
  pair: { sourceShop: string; targetShop: string },
  side: Side,
  payload: Payload,
  data: { state: string; holdReason: string },
) {
  return prisma.$transaction(async (tx) => {
    try {
      const link = await tx.productMapping.create({
        data: {
          workspaceId: job.workspaceId,
          sourceShopDomain: pair.sourceShop,
          targetShopDomain: pair.targetShop,
          [side === "A" ? "sourceProductGid" : "targetProductGid"]: payload.gid,
          linkKey: randomUUID(),
          originSide: side,
          createdBy: "NEW_PRODUCT",
          ...data,
        },
      });
      await processed(tx, payload, link.id);
      return link.id;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        await processed(tx, payload);
        return null;
      }
      throw error;
    }
  });
}
export { insertLink as insertExcludedLink };

jobHandlers.NEW_PRODUCT = runNewProduct;
