import {
  Prisma,
  type LinkSide,
  type MediaLink,
  type PairAutomation,
  type ProductMapping,
  type StorePair,
  type SyncJob,
  type VariantMapping,
  type WriteIntent,
} from "@prisma/client";
import prisma from "../db.server";
import { tokenPosition, type CopyRecord } from "../domain/first-copy";
import type { GuardCounts } from "../domain/guard-limits";
import {
  decide,
  decideOrder,
  isImage,
  isReady,
  linkAltBases,
  linkOrderBases,
  mediaErrorCode,
  pairByStamp,
  reorderMoves,
  sameAlt,
  sameStamp,
  stampFrom,
  stampOf,
  type Decision,
  type MediaNode,
  type Stamp,
} from "../domain/image-merge";
import { LANES, type JobTrigger } from "../domain/job-operations";
import {
  FILE_DELETE_MUTATION,
  FILE_REFERENCES_MUTATION,
  JOB_STATUS_QUERY,
  MEDIA_STATUS_QUERY,
  PRODUCT_FIELDS_MUTATION,
  PRODUCT_MEDIA_PAGE,
  PRODUCT_MEDIA_QUERY,
  REORDER_MEDIA_MUTATION,
  STAGED_UPLOAD_MUTATION,
  VARIANT_MEDIA_ATTACH_MUTATION,
  VARIANT_MEDIA_DETACH_MUTATION,
} from "../domain/product-operations";
import {
  otherSide,
  productSides,
  shopOfSide,
  variantSides,
  type Side,
} from "../domain/sides";
import { SyncError } from "../domain/sync";
import {
  PRODUCT_VARIANTS_PAGE,
  PRODUCT_VARIANTS_QUERY,
} from "../domain/sync-operations";
import { databaseNow } from "./database-clock.server";
import { markDirty } from "./intake.server";
import type { Reservation } from "./product-guard.server";
import { shopifyRequest } from "./shopify-client.server";
// Bindings used only inside functions: product-links loads this module inside the job
// engine's own import cycle, so nothing here touches them at load time. product-pass
// registers MEDIA_FOLLOWUP's handler.
import { STOPPED, queueJob } from "./sync-engine.server";

type Tx = Prisma.TransactionClient;
const SIDES = ["A", "B"] as const;
const MINUTE = 60_000;

/**
 * Images (WPAS-v2 5.4 Images, 5.1 and package 6). A pass reads each side's media and
 * its variants' images, then, in the brief's write order: new images (one per
 * productUpdate(media:) call, ADDING until READY, polled by MEDIA_FOLLOWUP), and after
 * the product fields and tags, alt text and replaced files (fileUpdate), image removal
 * (fileUpdate referencesToRemove, under the image-removal guard), image order
 * (productReorderMedia, whose job a later pass polls) and variant images (detach, then
 * append). Every write goes through the pass's Every mutation steps and fence. Only
 * images sync: video, external video and 3D get SKIPPED rows and are never added or
 * removed. Deletes stay off: fileDelete runs only on a FAILED image the app added.
 */

/** An image the app added shows up within this long after its intent (5.4). */
export const IMAGE_ADD_WINDOW_MS = 2 * MINUTE;
/** Shopify's clock and the database's may differ by this much. */
export const IMAGE_SKEW_MS = 30_000;
/** MEDIA_FOLLOWUP polls for up to 30 minutes, then FAILED with TIMEOUT (5.2 step 6 i). */
export const MEDIA_POLL_MS = 30 * MINUTE;
const FIRST_POLL_MS = 5_000;
const POLL_CAP_MS = 5 * MINUTE;
/** A pass that waits on an image (processing, a reorder job, an add not yet seen) runs again. */
const WAIT_MS = 15_000;
const WAIT_TRIES = 40;
/** fileUpdate's temporary refusals: retried with backoff, never FIELD_REJECTED (5.4). */
export const TEMPORARY_CODES: ReadonlySet<string> = new Set([
  "NON_READY_STATE",
  "FILE_LOCKED",
  "MEDIA_CANNOT_BE_MODIFIED",
]);
const BUSY_BASE_MS = 10_000;
const LIVE_STATES = new Set(["ACTIVE", "ADDING"]);

/** Test-only crash points between the effects of an image write. */
export const imageHooks: {
  effect?: (
    point: "intent-committed" | "mutation-returned" | "bases-committed",
    op: string,
  ) => void | Promise<void>;
} = {};
/** Fetches image bytes from Shopify's CDN and uploads them to a staged target; replaced in tests. */
export const imageTransport: {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
} = { fetch: (url, init) => fetch(url, init) };

// ---- reads ----

type MediaPage = {
  product: {
    id: string;
    media: {
      nodes: MediaNode[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

/** Every media node of a product in position order, all pages; null when the product is gone. */
export async function readImages(shop: string, gid: string) {
  const nodes: MediaNode[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const body: MediaPage = await shopifyRequest<MediaPage>(
      shop,
      PRODUCT_MEDIA_QUERY,
      { id: gid, first: PRODUCT_MEDIA_PAGE, after },
    );
    if (!body.product) return null;
    if (body.product.id !== gid)
      throw new SyncError(
        "PARTIAL_GRAPHQL_ERROR",
        "Shopify returned a different product than the one asked for.",
        true,
      );
    nodes.push(...body.product.media.nodes);
    if (!body.product.media.pageInfo.hasNextPage) return nodes;
    after = body.product.media.pageInfo.endCursor;
  }
  throw new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    "Shopify kept returning pages of media.",
    true,
  );
}
/** A side's image GIDs in position order: its `mediaOrder` in its own form. */
export const imageOrder = (nodes: readonly MediaNode[]) =>
  nodes.filter(isImage).map((node) => node.id);

export type VariantMedia = {
  id: string;
  updatedAt: string | null;
  media: string | null;
};
/** A variant node's first media id, from SyncPilotProductVariants. */
export function variantMediaOf(node: unknown): string | null {
  const media = (node as { media?: { nodes?: { id?: string }[] } } | null)
    ?.media?.nodes?.[0]?.id;
  return typeof media === "string" ? media : null;
}
type VariantPage = {
  product: {
    id: string;
    variants: {
      nodes: { id: string; updatedAt?: string | null }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};
async function readVariantMedia(shop: string, gid: string) {
  const variants: VariantMedia[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const body: VariantPage = await shopifyRequest<VariantPage>(
      shop,
      PRODUCT_VARIANTS_QUERY,
      { id: gid, first: PRODUCT_VARIANTS_PAGE, after },
    );
    if (!body.product) return null;
    for (const node of body.product.variants.nodes)
      variants.push({
        id: node.id,
        updatedAt: node.updatedAt ?? null,
        media: variantMediaOf(node),
      });
    if (!body.product.variants.pageInfo.hasNextPage) return variants;
    after = body.product.variants.pageInfo.endCursor;
  }
  throw new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    "Shopify kept returning pages of variants.",
    true,
  );
}
async function mediaStatus(shop: string, ids: string[]) {
  const body = await shopifyRequest<{ nodes: (MediaNode | null)[] }>(
    shop,
    MEDIA_STATUS_QUERY,
    { ids },
  );
  return ids.map(
    (id) => body.nodes?.find((node) => node?.id === id) ?? null,
  );
}

// ---- rows ----

const gidOf = (row: MediaLink, side: Side) =>
  side === "A" ? row.gidA : row.gidB;
/** A null alt column means no base yet; an empty base is stored as "". */
const altBase = (row: MediaLink, side: Side) => {
  const value = side === "A" ? row.altA : row.altB;
  return value === null ? undefined : value;
};
const stampBase = (row: MediaLink, side: Side) =>
  stampFrom(side === "A" ? row.stampA : row.stampB);
const altColumn = (side: Side, value: string | null | undefined) =>
  side === "A" ? { altA: value ?? "" } : { altB: value ?? "" };
const stampColumn = (side: Side, stamp: Stamp | null) =>
  side === "A"
    ? { stampA: stamp ?? Prisma.DbNull }
    : { stampB: stamp ?? Prisma.DbNull };
const gidColumn = (side: Side, gid: string | null) =>
  side === "A" ? { gidA: gid } : { gidB: gid };
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
const sameList = (x: readonly string[], y: readonly string[]) =>
  x.length === y.length && x.every((item, index) => item === y[index]);
const baseMediaLink = (row: VariantMapping, side: Side) => {
  const base = side === "A" ? row.baseA : row.baseB;
  if (!base || typeof base !== "object" || Array.isArray(base)) return undefined;
  const value = (base as Record<string, unknown>).mediaLinkId;
  return value === undefined ? undefined : typeof value === "string" ? value : null;
};
/** The variant field mediaLinkId (5.4 Base), merged into baseA or baseB, never replacing it. */
export async function setVariantBase(
  tx: Tx,
  id: string,
  side: Side,
  value: string | null,
) {
  if (side === "A")
    await tx.$executeRaw`UPDATE "VariantMapping" SET "baseA" =
      COALESCE("baseA", '{}'::jsonb) || jsonb_build_object('mediaLinkId', ${value}::text)
      WHERE id = ${id}`;
  else
    await tx.$executeRaw`UPDATE "VariantMapping" SET "baseB" =
      COALESCE("baseB", '{}'::jsonb) || jsonb_build_object('mediaLinkId', ${value}::text)
      WHERE id = ${id}`;
}

const triggerPayload = (trigger: JobTrigger): Prisma.InputJsonObject =>
  trigger.trigger === "owner"
    ? {
        trigger: "owner",
        ownerAt: (trigger.ownerAt ?? new Date()).toISOString(),
      }
    : {};

/** MEDIA_FOLLOWUP for one image the app added or replaced: polls it until READY. */
export async function queueFollowup(
  tx: Tx,
  input: {
    link: Pick<ProductMapping, "id" | "workspaceId">;
    pair: Pick<StorePair, "sourceShop" | "targetShop">;
    rowId: string;
    side: Side;
    gid: string;
    trigger: JobTrigger;
    /** A replace: the file before it, which can still read as READY for a moment. */
    was?: { url: string | null; stamp: Stamp | null };
  },
  now: Date,
) {
  return queueJob(tx, {
    idempotencyKey: `media:${input.rowId}:${input.gid}:${now.getTime()}`,
    workspaceId: input.link.workspaceId,
    operation: "MEDIA_FOLLOWUP",
    sourceShop: input.pair.sourceShop,
    targetShop: input.pair.targetShop,
    lane: LANES.LIVE,
    linkId: input.link.id,
    payload: {
      ...triggerPayload(input.trigger),
      kind: "pass",
      rowId: input.rowId,
      side: input.side,
      gid: input.gid,
      startedAt: now.toISOString(),
      tries: 0,
      ...(input.was ? { was: json(input.was) } : {}),
    },
    availableAt: new Date(now.getTime() + FIRST_POLL_MS),
  });
}

async function openConflict(
  tx: Tx,
  input: {
    workspaceId: string;
    jobId?: string | null;
    code: "MEDIA_FAILED" | "MEDIA_PAIRING";
    linkId: string;
    field?: string | null;
    details: Record<string, unknown>;
  },
) {
  await tx.syncConflict.create({
    data: {
      workspaceId: input.workspaceId,
      jobId: input.jobId ?? null,
      code: input.code,
      resourceId: input.linkId,
      field: input.field ?? null,
      details: json({ link: input.linkId, ...input.details }) as Prisma.InputJsonObject,
    },
  });
}

// ---- the pass's view ----

export type WriteStop = "WOULD_WRITE" | "OWNER_INACTIVE" | "LEASE_LOST" | "LOOP";
/**
 * What PRODUCT_PASS lends the image step (product-pass.server.ts builds it): the link and
 * its sides, the pass's bases and fence, Every mutation step 1's checks and guard, and its
 * would-write record. `fenced` saves what the pass has learned and moves the fence.
 */
export type PassHandle = {
  job: SyncJob;
  trigger: JobTrigger;
  link: ProductMapping;
  pair: StorePair;
  gids: Record<Side, string>;
  linkSides: Record<Side, LinkSide>;
  automation: () => PairAutomation;
  payload: () => Record<string, unknown>;
  updatedAt: (side: Side) => string | null;
  base: (side: Side) => Record<string, unknown>;
  stage: (side: Side, key: string, value: unknown) => void;
  /** `sent` is the image write about to go, for the loop stop's value flips. */
  writeStep: <T>(
    work: (tx: Tx, now: Date) => Promise<T>,
    sent?: Record<string, unknown>,
  ) => Promise<{ go: false; reason: WriteStop } | { go: true; value: T }>;
  fenced: <T>(work: (tx: Tx, now: Date) => Promise<T>) => Promise<T>;
  /** Reserves the write's guard units; true when a kind it needs is held. */
  guard: (
    tx: Tx,
    to: Side,
    extra: Reservation[],
    now: Date,
    counts?: Partial<GuardCounts>,
  ) => Promise<boolean>;
  wrote: (tx: Tx, side: Side, updatedAt: string | null | undefined) => Promise<void>;
  would: (entry: Record<string, unknown>, reason?: string) => void;
  wouldPending: () => boolean;
  leaveWaiting: () => void;
  sideStopped: (side: Side) => boolean;
  stillRejected: (key: string, values: Record<Side, unknown>) => boolean;
  reject: (
    to: Side,
    key: string,
    values: Record<Side, unknown>,
    message: string,
  ) => void;
  reschedule: (
    delayMs: number,
    code: string,
    patch?: Record<string, unknown>,
  ) => Promise<typeof STOPPED>;
  endWith: (
    code: string,
    details: Record<string, unknown>,
  ) => Promise<typeof STOPPED>;
  observing: () => boolean;
};

type Live = {
  media: MediaNode[];
  byId: Map<string, MediaNode>;
  variants: VariantMedia[];
};
type Sent = {
  op:
    | "add"
    | "alt"
    | "remove"
    | "replace"
    | "order"
    | "detach"
    | "attach"
    | "delete";
  rowId?: string;
  [key: string]: unknown;
};
type Answer =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string | null; message: string }
  | { ok: "skip" };
type Spec = {
  sent: Sent;
  reservations?: Reservation[];
  overwrite?: {
    field: string;
    values: Record<Side, unknown>;
    winner: Side;
    tie: boolean;
    rule: "NEWEST" | "ORIGIN";
    times: Record<Side, string | null>;
    mediaLink?: string;
    variant?: string;
  };
  rejectKey?: string;
  rejectValues?: Record<Side, unknown>;
  /** The image a refusal names, for INVALID_FAILED_MEDIA_STATE. */
  failedGid?: string;
  send: () => Promise<Answer>;
  /** Step 3's changes; "open" leaves the intent PENDING for the next pass to resolve. */
  apply: (
    tx: Tx,
    now: Date,
    data: Record<string, unknown>,
    intent: WriteIntent,
  ) => Promise<void | "open">;
};
type Outcome = "ok" | "held" | "busy" | typeof STOPPED;
type UserError = { code?: string | null; field?: string[] | null; message: string };
const answerOf = (
  payload: { userErrors?: UserError[]; mediaUserErrors?: UserError[] } | null | undefined,
  data: Record<string, unknown>,
): Answer => {
  const errors = [
    ...(payload?.userErrors ?? []),
    ...(payload?.mediaUserErrors ?? []),
  ];
  if (errors.length)
    return {
      ok: false,
      code: errors.find((error) => error.code)?.code ?? null,
      message: errors.map((error) => error.message).join("; "),
    };
  return { ok: true, data };
};

/** The image step of one pass. */
export function imageStep(h: PassHandle) {
  const live: Partial<Record<Side, Live>> = {};
  let rows: MediaLink[] = [];
  let variantRows: VariantMapping[] = [];
  let intents: WriteIntent[] = [];
  let recentAdds: WriteIntent[] = [];
  let addedGids = new Set<string>();
  let staged = new Set<string>();
  /** The side an add, replace or delete of a row wrote: the fallback's target (5.4). */
  const targets = new Map<string, Side>();
  /** A replaced row's file before the replace, on the side replaced. */
  const replaced = new Map<string, { side: Side; url: string | null; stamp: Stamp | null }>();
  const ownBefore: Record<Side, Date | null> = { A: null, B: null };
  const jobBusy: Record<Side, boolean> = { A: false, B: false };
  let loaded = false;
  let now = new Date();
  let wait = false;
  let busy = false;
  let observed = 0;
  /** Images this pass already handled, by side and GID: claimed, paired or listed. */
  const claimed = new Set<string>();
  const blocked = new Set<string>();
  /** Rows an add of this pass wrote: nothing else in this pass decides on them. */
  const touched = new Set<string>();
  const origin = (): Side => (h.automation().originSide === "B" ? "B" : "A");
  const shop = (side: Side) => shopOfSide(h.pair, side);
  const rowOf = (side: Side, gid: string) =>
    rows.find((row) => gidOf(row, side) === gid);
  const key = (side: Side, gid: string) => `${side}:${gid}`;

  async function load() {
    now = await databaseNow();
    rows = await prisma.mediaLink.findMany({
      where: { productMappingId: h.link.id },
      orderBy: { id: "asc" },
    });
    variantRows = await prisma.variantMapping.findMany({
      where: { productMappingId: h.link.id, state: "ACTIVE" },
      orderBy: { createdAt: "asc" },
    });
    const media = await prisma.writeIntent.findMany({
      where: { productMappingId: h.link.id, kind: "MEDIA" },
      orderBy: { startedAt: "asc" },
    });
    intents = media.filter((intent) => intent.status === "PENDING");
    const sentOf = (intent: WriteIntent) => (intent.sent ?? {}) as Sent;
    recentAdds = media.filter(
      (intent) =>
        sentOf(intent).op === "add" &&
        intent.startedAt.getTime() >= now.getTime() - 10 * MINUTE,
    );
    addedGids = new Set(
      media
        .filter((intent) => sentOf(intent).op === "add" && intent.operationId)
        .map((intent) => key(intent.side as Side, intent.operationId!)),
    );
    // A staged add that never landed is tried again.
    staged = new Set(
      media
        .filter((intent) => sentOf(intent).via === "staged" && intent.status !== "NOT_APPLIED")
        .map((intent) => String(sentOf(intent).rowId)),
    );
    for (const intent of media) {
      const sent = sentOf(intent);
      if (!sent.rowId || !["add", "replace", "delete"].includes(sent.op)) continue;
      targets.set(String(sent.rowId), intent.side as Side);
      if (sent.op === "replace" && intent.status !== "NOT_APPLIED") {
        const was = (sent.was ?? {}) as { url?: string | null; stamp?: unknown };
        replaced.set(String(sent.rowId), {
          side: intent.side as Side,
          url: was.url ?? null,
          stamp: stampFrom(was.stamp),
        });
      }
    }
    // Images a copy made are the app's own: up to the commit of its COPY intent, or now
    // while one is unresolved (5.4, 5.2 step g).
    const copies = await prisma.writeIntent.findMany({
      where: { productMappingId: h.link.id, kind: "COPY" },
    });
    for (const copy of copies) {
      const side = copy.side as Side;
      const until = copy.status === "PENDING" ? now : copy.resolvedAt;
      if (until && (!ownBefore[side] || until > ownBefore[side]!))
        ownBefore[side] = until;
    }
  }

  /** Reads each side's media, and its variants' images where any can matter. */
  async function read(sides: readonly Side[]) {
    if (!loaded) {
      await load();
      loaded = true;
    }
    for (const side of sides) {
      if (live[side]) continue;
      const media = await readImages(shop(side), h.gids[side]);
      if (!media)
        throw new SyncError(
          "PARTIAL_GRAPHQL_ERROR",
          "The product's media could not be read; the pass runs again.",
          true,
        );
      let variants: VariantMedia[] = [];
      if (variantRows.length && (media.some(isImage) || rows.length)) {
        const read = await readVariantMedia(shop(side), h.gids[side]);
        if (!read)
          throw new SyncError(
            "PARTIAL_GRAPHQL_ERROR",
            "The product's variants could not be read; the pass runs again.",
            true,
          );
        variants = read;
      }
      live[side] = {
        media,
        byId: new Map(media.map((node) => [node.id, node])),
        variants,
      };
      const job = h.linkSides[side].mediaJobId;
      if (job) {
        const body = await shopifyRequest<{
          job: { id: string; done: boolean } | null;
        }>(shop(side), JOB_STATUS_QUERY, { id: job });
        jobBusy[side] = !!body.job && !body.job.done;
      }
    }
    // A side with no images still reads its variants when the other side's variants have
    // images, so a variant image can cross to a product that had none (5.4 Variant image).
    for (const side of SIDES) {
      const own = live[side];
      if (!own || own.variants.length || !variantRows.length) continue;
      if (!live[otherSide(side)]?.variants.some((variant) => variant.media)) continue;
      const read = await readVariantMedia(shop(side), h.gids[side]);
      if (!read)
        throw new SyncError(
          "PARTIAL_GRAPHQL_ERROR",
          "The product's variants could not be read; the pass runs again.",
          true,
        );
      own.variants = read;
    }
  }

  /** The rows whose images are READY on both sides, in a side's order. */
  const orderedRows = (side: Side, gids: readonly string[]) => {
    const ids: string[] = [];
    for (const gid of gids) {
      const row = rowOf(side, gid);
      if (row && row.state === "ACTIVE" && row.gidA && row.gidB) ids.push(row.id);
    }
    return ids;
  };
  const liveOrder = (side: Side) => imageOrder(live[side]!.media);
  const baseOrder = (side: Side) => {
    const value = h.base(side).mediaOrder;
    return Array.isArray(value)
      ? value.filter((gid): gid is string => typeof gid === "string")
      : [];
  };
  const mediaLinkOf = (side: Side, mediaId: string | null) => {
    if (!mediaId) return null;
    const row = rowOf(side, mediaId);
    return row && LIVE_STATES.has(row.state) ? row.id : undefined;
  };
  const variantOf = (row: VariantMapping, side: Side) => {
    const gid = variantSides(row, h.pair)[side].variantGid;
    return live[side]?.variants.find((variant) => variant.id === gid);
  };

  /** Whether this side, read alone, shows any image work. */
  function sideWork(side: Side) {
    const own = live[side]!;
    if (h.linkSides[side].mediaJobId) return true;
    for (const node of own.media) {
      const row = rowOf(side, node.id);
      if (!row) return true;
      if (row.state === "ADDING" && isReady(node)) return true;
      if (row.state !== "ACTIVE" || !isReady(node)) continue;
      if (altBase(row, side) === undefined || !sameAlt(node.alt, altBase(row, side)))
        return true;
      if (!sameStamp(stampOf(node), stampBase(row, side))) return true;
    }
    for (const row of rows) {
      const gid = gidOf(row, side);
      if (LIVE_STATES.has(row.state) && gid && !own.byId.has(gid)) return true;
      if (row.state === "FAILED" && fallbackDue(row)) return true;
    }
    const order = liveOrder(side);
    const base = baseOrder(side);
    const liveRows = orderedRows(side, order);
    const baseRows = orderedRows(side, base);
    if (!sameList(liveRows, baseRows)) return true;
    for (const row of variantRows) {
      const variant = variantOf(row, side);
      if (!variant) continue;
      const value = mediaLinkOf(side, variant.media);
      if (value === undefined) continue;
      if (baseMediaLink(row, side) !== value) return true;
    }
    return false;
  }

  function differs(sides: readonly Side[]) {
    if (intents.length) return true;
    return sides.some((side) => !!live[side] && sideWork(side));
  }

  // ---- writes ----

  const sentOf = (intent: WriteIntent) => (intent.sent ?? {}) as Sent;
  const entry = (to: Side, sent: Sent) => ({ side: to, image: sent });

  /** Every mutation's three steps for one image write (5.4). */
  async function write(to: Side, spec: Spec): Promise<Outcome> {
    if (busy) return "busy";
    if (h.wouldPending()) {
      h.would(entry(to, spec.sent));
      return "ok";
    }
    const removals = spec.reservations?.some(
      (item) => item.kind === "IMAGE_REMOVALS",
    );
    const one = await h.writeStep(async (tx, at) => {
      const held = await h.guard(
        tx,
        to,
        spec.reservations ?? [],
        at,
        removals ? { images: await activeImages(tx) } : undefined,
      );
      if (held) return null;
      const intent = await tx.writeIntent.create({
        data: {
          productMappingId: h.link.id,
          side: to,
          shopDomain: shop(to),
          kind: "MEDIA",
          sent: json(spec.sent),
          jobId: h.job.id,
        },
      });
      if (spec.overwrite)
        await tx.syncConflict.create({
          data: {
            workspaceId: h.link.workspaceId,
            jobId: h.job.id,
            code: "AUTO_OVERWRITE",
            status: "RESOLVED",
            resolvedAt: at,
            resolution:
              spec.overwrite.rule === "ORIGIN" ? "AUTO_ORIGIN" : "AUTO_NEWEST",
            resourceId: h.link.id,
            field: spec.overwrite.field,
            sourceValue: json(spec.overwrite.values.A),
            targetValue: json(spec.overwrite.values.B),
            details: json({
              timeA: spec.overwrite.times.A,
              timeB: spec.overwrite.times.B,
              clock: "APPROXIMATE",
              winner: spec.overwrite.winner,
              tie: spec.overwrite.tie,
              rule: spec.overwrite.rule,
              link: h.link.id,
              mediaLink: spec.overwrite.mediaLink ?? null,
              variant: spec.overwrite.variant ?? null,
              intentId: intent.id,
              landed: null,
            }) as Prisma.InputJsonObject,
          },
        });
      return intent;
    }, spec.sent);
    if (!one.go) {
      if (one.reason === "LEASE_LOST") return STOPPED;
      if (one.reason === "LOOP") return h.endWith("LOOP_SUSPECTED", {});
      h.would(entry(to, spec.sent), one.reason);
      return "ok";
    }
    if (!one.value) {
      h.leaveWaiting();
      return "held";
    }
    const intent = one.value;
    await imageHooks.effect?.("intent-committed", spec.sent.op);
    let answer: Answer;
    try {
      answer = await spec.send();
    } catch (error) {
      // The outcome is unknown: the intent stays PENDING, the job retries, and the next
      // pass reads that side. RETRY, never HELD.
      if (error instanceof SyncError && error.uncertain)
        throw new SyncError(error.code, error.message, true, false);
      throw error;
    }
    await imageHooks.effect?.("mutation-returned", spec.sent.op);
    if (answer.ok !== true) return refused(to, spec, intent, answer);
    await h.fenced(async (tx, at) => {
      if ((await spec.apply(tx, at, answer.data, intent)) === "open") return;
      await tx.writeIntent.updateMany({
        where: { id: intent.id, status: "PENDING" },
        data: { status: "APPLIED", resolvedAt: at },
      });
      if (spec.overwrite) await markLanded(tx, intent.id, true);
      await tx.auditEvent.create({
        data: {
          actor: "system:pass",
          shopDomain: shop(to),
          workspaceId: h.link.workspaceId,
          action: "SYNC_RESOURCE_APPLIED",
          resourceType: "ProductMapping",
          resourceId: h.link.id,
          details: json({ side: to, image: spec.sent }) as Prisma.InputJsonObject,
        },
      });
    });
    await imageHooks.effect?.("bases-committed", spec.sent.op);
    return "ok";
  }

  async function markLanded(tx: Tx, intentId: string, landed: boolean) {
    const logged = await tx.syncConflict.findMany({
      where: {
        workspaceId: h.link.workspaceId,
        code: "AUTO_OVERWRITE",
        details: { path: ["intentId"], equals: intentId },
      },
    });
    for (const row of logged)
      await tx.syncConflict.update({
        where: { id: row.id },
        data: {
          details: {
            ...(row.details as Record<string, unknown>),
            landed,
          } as Prisma.InputJsonObject,
        },
      });
  }

  /**
   * A refused image write. A temporary refusal ends this pass's image writes and the
   * pass runs again with backoff; INVALID_FAILED_MEDIA_STATE on an image the app added
   * removes it with fileDelete; anything else is a rejected value, skipped until either
   * side's value changes.
   */
  async function refused(
    to: Side,
    spec: Spec,
    intent: WriteIntent,
    answer: Exclude<Answer, { ok: true }>,
  ): Promise<Outcome> {
    await prisma.$transaction(async (tx) => {
      const at = await databaseNow(tx);
      await tx.writeIntent.updateMany({
        where: { id: intent.id, status: "PENDING" },
        data: { status: "NOT_APPLIED", resolvedAt: at },
      });
      if (spec.overwrite) await markLanded(tx, intent.id, false);
    });
    // The staged fallback did not run or failed: Needs a look, never sent again on its own.
    if (spec.sent.via === "staged" && spec.sent.rowId)
      return fallbackFailed(
        to,
        String(spec.sent.rowId),
        answer.ok === "skip" ? "SOURCE_NOT_READY" : (answer.code ?? "STAGED_UPLOAD_FAILED"),
      );
    if (answer.ok === "skip") return "ok";
    if (answer.code && TEMPORARY_CODES.has(answer.code)) {
      busy = true;
      return "busy";
    }
    if (
      answer.code === "INVALID_FAILED_MEDIA_STATE" &&
      spec.failedGid &&
      addedGids.has(key(to, spec.failedGid))
    )
      return removeFailed(
        to,
        spec.sent.rowId!,
        spec.failedGid,
        answer.code,
        spec.sent.op === "remove",
      );
    if (spec.rejectKey && spec.rejectValues)
      h.reject(to, spec.rejectKey, spec.rejectValues, answer.message.slice(0, 500));
    return "ok";
  }

  /**
   * A FAILED image the app added is removed with fileDelete. Its row becomes FAILED with
   * MEDIA_FAILED, or REMOVED when the write it refused was that image's removal.
   */
  async function removeFailed(
    to: Side,
    rowId: string,
    gid: string,
    code: string,
    removal: boolean,
  ): Promise<Outcome> {
    return write(to, {
      sent: { op: "delete", rowId, gid },
      send: async () => {
        const body = await shopifyRequest<{
          fileDelete: {
            deletedFileIds?: string[] | null;
            userErrors?: UserError[];
          };
        }>(shop(to), FILE_DELETE_MUTATION, { fileIds: [gid] }, {
          trigger: h.trigger.trigger,
        });
        return answerOf(body.fileDelete, {
          deleted: body.fileDelete?.deletedFileIds ?? [],
        });
      },
      apply: async (tx, at) => {
        if (removal) {
          keep(await tx.mediaLink.update({ where: { id: rowId }, data: { state: "REMOVED" } }));
          return;
        }
        keep(
          await tx.mediaLink.update({
            where: { id: rowId },
            data: { state: "FAILED", lastErrorCode: code, ...gidColumn(to, null) },
          }),
        );
        await openConflict(tx, {
          workspaceId: h.link.workspaceId,
          jobId: h.job.id,
          code: "MEDIA_FAILED",
          linkId: h.link.id,
          field: rowId,
          details: { mediaLink: rowId, side: to, gid, code, at: at.toISOString() },
        });
      },
    });
  }

  /**
   * The staged-upload fallback cannot run or failed (a source not READY, a failed
   * download, PUT or staged upload): the row stays FAILED with the code, and MEDIA_FAILED
   * opens a Needs a look row, so it is never dropped silently nor retried every pass.
   */
  async function fallbackFailed(to: Side, rowId: string, code: string): Promise<Outcome> {
    if (h.observing()) return "ok";
    await h.fenced(async (tx, at) => {
      const row = await tx.mediaLink.update({
        where: { id: rowId },
        data: { state: "FAILED", lastErrorCode: code },
      });
      keep(row);
      await openConflict(tx, {
        workspaceId: h.link.workspaceId,
        jobId: h.job.id,
        code: "MEDIA_FAILED",
        linkId: h.link.id,
        field: rowId,
        details: { mediaLink: rowId, side: to, gid: gidOf(row, to), code, at: at.toISOString() },
      });
    });
    return "ok";
  }

  /** This pass's copy of a row, after a write saved it. */
  const keep = (saved: MediaLink) => {
    rows = rows.some((row) => row.id === saved.id)
      ? rows.map((row) => (row.id === saved.id ? saved : row))
      : [...rows, saved];
  };

  async function activeImages(tx: Tx) {
    const shops = [h.pair.sourceShop, h.pair.targetShop];
    const [row] = await tx.$queryRaw<{ count: bigint }[]>`
      SELECT count(*)::bigint AS count FROM "MediaLink" m
      JOIN "ProductMapping" p ON p.id = m."productMappingId"
      WHERE p."workspaceId" = ${h.link.workspaceId} AND p.state = 'ACTIVE'
        AND p."sourceShopDomain" IN (${Prisma.join(shops)})
        AND p."targetShopDomain" IN (${Prisma.join(shops)})
        AND m.state = 'ACTIVE'`;
    return Number(row?.count ?? 0);
  }

  // ---- bookkeeping: what a read settles without a write ----

  type Book = {
    creates: Prisma.MediaLinkUncheckedCreateInput[];
    updates: { id: string; data: Prisma.MediaLinkUncheckedUpdateInput }[];
    closes: {
      id: string;
      status: "APPLIED" | "NOT_APPLIED";
      operationId?: string;
    }[];
    variantBases: { id: string; side: Side; value: string | null }[];
    /**
     * The app's own images left unpaired, SKIPPED and flagged; with the add's source, if
     * any, and the other side's unpaired images, so none of them is copied back.
     */
    pairing: { side: Side; gids: string[]; source?: string; others?: string[] }[];
    followups: { rowId: string; side: Side; gid: string }[];
    jobsDone: Side[];
  };
  const book = (): Book => ({
    creates: [],
    updates: [],
    closes: [],
    variantBases: [],
    pairing: [],
    followups: [],
    jobsDone: [],
  });

  /** Resolves the PENDING image intents from this pass's reads (5.4 Uncertain outcome). */
  function resolveIntents(b: Book) {
    for (const intent of intents) {
      const sent = sentOf(intent);
      const to = intent.side as Side;
      const target = live[to];
      if (!target) continue;
      if (sent.op === "add") {
        const before = new Set(
          Array.isArray(sent.before) ? (sent.before as string[]) : [],
        );
        const start = intent.startedAt.getTime();
        const candidates = target.media.filter((node) => {
          if (!isImage(node) || before.has(node.id) || rowOf(to, node.id))
            return false;
          if (claimed.has(key(to, node.id))) return false;
          const created = node.createdAt ? Date.parse(node.createdAt) : NaN;
          return (
            Number.isNaN(created) ||
            (created >= start - IMAGE_SKEW_MS &&
              created <= start + IMAGE_ADD_WINDOW_MS)
          );
        });
        const source = String(sent.source ?? "");
        const from = otherSide(to);
        if (candidates.length === 1) {
          const node = candidates[0];
          claimed.add(key(to, node.id));
          claimed.add(key(from, source));
          addedGids.add(key(to, node.id));
          const ready = isReady(node);
          const columns = {
            ...gidColumn(from, source),
            ...gidColumn(to, node.id),
            state: ready ? "ACTIVE" : "ADDING",
            ...altColumn(from, (sent.alt as string | null) ?? null),
            ...altColumn(to, node.alt ?? null),
            ...stampColumn(from, stampFrom(sent.stamp)),
            ...stampColumn(to, stampOf(node)),
            mediaType: "IMAGE",
            lastErrorCode: null,
          };
          if (sent.rowId) b.updates.push({ id: String(sent.rowId), data: columns });
          else b.creates.push({ productMappingId: h.link.id, ...columns });
          b.closes.push({ id: intent.id, status: "APPLIED", operationId: node.id });
          if (!ready) b.followups.push({ rowId: String(sent.rowId ?? ""), side: to, gid: node.id });
        } else if (candidates.length > 1) {
          // More than one unknown image where one was added: the app's own, never a
          // person's addition. Listed SKIPPED and flagged, so nothing is copied back.
          for (const node of candidates) claimed.add(key(to, node.id));
          claimed.add(key(from, source));
          b.closes.push({ id: intent.id, status: "APPLIED" });
          // The add's source is listed with them, so it is not sent again.
          b.pairing.push({
            side: to,
            gids: candidates.map((node) => node.id),
            // A re-add's row already holds its source.
            source: sent.rowId ? undefined : source,
          });
        } else if (now.getTime() - intent.startedAt.getTime() < IMAGE_ADD_WINDOW_MS) {
          // Not seen yet: the add may still land. Its source waits, so it is not sent twice.
          blocked.add(key(from, source));
          wait = true;
        } else b.closes.push({ id: intent.id, status: "NOT_APPLIED" });
        continue;
      }
      // Any other image write: the decisions below compare live values with the bases,
      // so a write that landed reads as the same edit on both sides and settles there.
      // Only a variant image's detach moves its own base, because it is half of a change.
      if (sent.op === "detach") {
        const variant = variantRows.find((row) => row.id === sent.variantRow);
        const now = variant ? variantOf(variant, to) : undefined;
        if (variant && now && now.media === null) {
          b.variantBases.push({ id: variant.id, side: to, value: null });
          b.closes.push({ id: intent.id, status: "APPLIED" });
          continue;
        }
      }
      b.closes.push({ id: intent.id, status: landed(intent) ? "APPLIED" : "NOT_APPLIED" });
    }
  }
  function landed(intent: WriteIntent) {
    const sent = sentOf(intent);
    const to = intent.side as Side;
    const target = live[to]!;
    const gid = typeof sent.gid === "string" ? sent.gid : "";
    switch (sent.op) {
      case "alt":
        return sameAlt(target.byId.get(gid)?.alt, sent.value as string | null);
      case "remove":
      case "delete":
        return !target.byId.has(gid);
      case "order":
        return sameList(
          imageOrder(target.media),
          (sent.target as string[]).filter((id) => target.byId.has(id) && isImage(target.byId.get(id)!)),
        );
      case "attach": {
        const variant = variantRows.find((row) => row.id === sent.variantRow);
        return !!variant && variantOf(variant, to)?.media === sent.media;
      }
      default:
        return false;
    }
  }

  /** What the reads settle: new rows, promotions, stamps, listed media, closed intents. */
  function settle(b: Book) {
    const A = live.A!,
      B = live.B!;
    const sides = { A, B };
    for (const row of rows) {
      if (!LIVE_STATES.has(row.state)) continue;
      const nodes = { A: row.gidA ? A.byId.get(row.gidA) : undefined, B: row.gidB ? B.byId.get(row.gidB) : undefined };
      if (row.gidA && row.gidB && !nodes.A && !nodes.B) {
        b.updates.push({ id: row.id, data: { state: "REMOVED" } });
        continue;
      }
      if (!nodes.A || !nodes.B) continue;
      const data: Prisma.MediaLinkUncheckedUpdateInput = {};
      for (const side of SIDES) {
        const node = nodes[side]!;
        if (!isReady(node) || oldFile(row, side, node)) continue;
        if (!stampBase(row, side)) Object.assign(data, stampColumn(side, stampOf(node)));
        if (altBase(row, side) === undefined && row.state === "ADDING")
          Object.assign(data, altColumn(side, node.alt));
      }
      if (
        row.state === "ADDING" &&
        isReady(nodes.A) &&
        isReady(nodes.B) &&
        !SIDES.some((side) => oldFile(row, side, nodes[side]!))
      )
        data.state = "ACTIVE";
      if (Object.keys(data).length) b.updates.push({ id: row.id, data });
    }
    // Unknown images on each side: listed, paired by stamp, the app's own, or new.
    const unknown: Record<Side, MediaNode[]> = { A: [], B: [] };
    const processingOn: Record<Side, boolean> = { A: false, B: false };
    for (const side of SIDES)
      for (const node of sides[side].media) {
        if (rowOf(side, node.id) || claimed.has(key(side, node.id))) continue;
        if (!isImage(node) || node.status === "FAILED") {
          claimed.add(key(side, node.id));
          b.creates.push({
            productMappingId: h.link.id,
            ...gidColumn(side, node.id),
            state: "SKIPPED",
            mediaType: node.mediaContentType ?? null,
            lastErrorCode: node.status === "FAILED" ? mediaErrorCode(node) : null,
          });
          continue;
        }
        if (!isReady(node)) {
          // A person's image still processing: the pass looks again soon, for 30 minutes.
          if (processing(node)) {
            wait = true;
            processingOn[side] = true;
          }
          claimed.add(key(side, node.id));
          continue;
        }
        unknown[side].push(node);
      }
    for (const pair of pairByStamp(unknown.A, unknown.B)) {
      claimed.add(key("A", pair.A.id));
      claimed.add(key("B", pair.B.id));
      // Fields with no base count as changed on both sides: alt is decided by the next
      // pass, newest wins (5.4 Variants step 2, by analogy).
      b.creates.push({
        productMappingId: h.link.id,
        gidA: pair.A.id,
        gidB: pair.B.id,
        state: "ACTIVE",
        stampA: stampOf(pair.A)!,
        stampB: stampOf(pair.B)!,
        mediaType: "IMAGE",
      });
    }
    for (const side of SIDES) {
      const own = unknown[side].filter(
        (node) => !claimed.has(key(side, node.id)) && appsOwn(side, node),
      );
      if (!own.length) continue;
      for (const node of own) claimed.add(key(side, node.id));
      // The other side's unpaired images are listed with them, as an add's source is, so
      // the source of the app's own image is never copied again (5.4).
      const other = otherSide(side);
      const others = unknown[other].filter((node) => !claimed.has(key(other, node.id)));
      for (const node of others) claimed.add(key(other, node.id));
      b.pairing.push({ side, gids: own.map((node) => node.id), others: others.map((node) => node.id) });
    }
    // While the other side has an unknown image still processing, this side's new images
    // wait: it may be the same picture (a person's, or an earlier add of the app's on a
    // reused link), which pairs by stamp once READY instead of being added twice.
    for (const side of SIDES)
      if (processingOn[otherSide(side)])
        for (const node of unknown[side])
          if (!claimed.has(key(side, node.id))) {
            blocked.add(key(side, node.id));
            wait = true;
          }
    for (const side of SIDES)
      if (h.linkSides[side].mediaJobId && !jobBusy[side]) b.jobsDone.push(side);
    // A variant image with no base yet takes the live values as its base when they are
    // equal; values that differ are left to the decision rule, so neither is lost.
    for (const row of variantRows) {
      const values = SIDES.map((side) => {
        const variant = variantOf(row, side);
        return variant ? mediaLinkOf(side, variant.media) : undefined;
      });
      if (values.some((value) => value === undefined) || values[0] !== values[1]) continue;
      if (SIDES.some((side) => baseMediaLink(row, side) === undefined))
        SIDES.forEach((side, index) =>
          b.variantBases.push({ id: row.id, side, value: values[index] as string | null }),
        );
    }
  }

  /** An image not READY that was created under 30 minutes ago: it may still become READY. */
  function processing(node: MediaNode) {
    const created = node.createdAt ? Date.parse(node.createdAt) : NaN;
    return Number.isNaN(created) || created > now.getTime() - MEDIA_POLL_MS;
  }
  /** A replaced image that still shows the file from before the replace (5.4). */
  function oldFile(row: MediaLink, side: Side, node: MediaNode) {
    const was = replaced.get(row.id);
    return (
      row.state === "ADDING" &&
      was?.side === side &&
      (node.image?.url ?? null) === was.url &&
      sameStamp(stampOf(node), was.stamp)
    );
  }

  /** An unknown image the app made: before a copy's commit, or just after an add to this side. */
  function appsOwn(side: Side, node: MediaNode) {
    const created = node.createdAt ? Date.parse(node.createdAt) : NaN;
    if (Number.isNaN(created)) return false;
    const before = ownBefore[side];
    if (before && created <= before.getTime() + IMAGE_SKEW_MS) return true;
    return recentAdds.some(
      (intent) =>
        intent.side === side &&
        created >= intent.startedAt.getTime() - IMAGE_SKEW_MS &&
        created <= intent.startedAt.getTime() + IMAGE_ADD_WINDOW_MS,
    );
  }

  async function saveBook(b: Book) {
    const empty =
      !b.creates.length &&
      !b.updates.length &&
      !b.closes.length &&
      !b.variantBases.length &&
      !b.pairing.length &&
      !b.jobsDone.length;
    if (empty) return;
    if (h.observing()) {
      // Watch only changes nothing; rows stand in memory for this pass's decisions.
      for (const create of b.creates)
        rows.push({
          id: `observing:${observed++}`,
          productMappingId: h.link.id,
          gidA: (create.gidA as string | null) ?? null,
          gidB: (create.gidB as string | null) ?? null,
          state: String(create.state ?? "ACTIVE"),
          altA: (create.altA as string | null) ?? null,
          altB: (create.altB as string | null) ?? null,
          stampA: (create.stampA as Prisma.JsonValue) ?? null,
          stampB: (create.stampB as Prisma.JsonValue) ?? null,
          mediaType: (create.mediaType as string | null) ?? null,
          lastErrorCode: null,
        });
      return;
    }
    await h.fenced(async (tx, at) => {
      for (const close of b.closes) {
        const { count } = await tx.writeIntent.updateMany({
          where: { id: close.id, status: "PENDING" },
          data: {
            status: close.status,
            resolvedAt: at,
            ...(close.operationId ? { operationId: close.operationId } : {}),
          },
        });
        // An overwrite the intent logged learns whether it landed (5.4 Overwrite log).
        if (count) await markLanded(tx, close.id, close.status === "APPLIED");
      }
      for (const item of b.updates) {
        const row = await tx.mediaLink.update({
          where: { id: item.id },
          data: item.data,
        });
        rows = rows.map((old) => (old.id === row.id ? row : old));
      }
      for (const create of b.creates) {
        const row = await tx.mediaLink.create({ data: create });
        rows.push(row);
        for (const follow of b.followups)
          if (!follow.rowId && gidOf(row, follow.side) === follow.gid)
            follow.rowId = row.id;
      }
      for (const follow of b.followups)
        if (follow.rowId)
          await queueFollowup(
            tx,
            { link: h.link, pair: h.pair, ...follow, trigger: h.trigger },
            at,
          );
      for (const base of b.variantBases)
        await setVariantBase(tx, base.id, base.side, base.value);
      for (const side of b.jobsDone)
        await tx.linkSide.update({
          where: { id: h.linkSides[side].id },
          data: { mediaJobId: null },
        });
      for (const flag of b.pairing) {
        for (const [side, gids] of [
          [flag.side, flag.gids],
          ...(flag.source ? [[otherSide(flag.side), [flag.source]] as const] : []),
          ...(flag.others?.length ? [[otherSide(flag.side), flag.others] as const] : []),
        ] as const)
          for (const gid of gids) {
            const row = await tx.mediaLink.create({
              data: {
                productMappingId: h.link.id,
                ...gidColumn(side, gid),
                state: "SKIPPED",
                mediaType: "IMAGE",
                lastErrorCode: "APP_OWN_UNPAIRED",
              },
            });
            rows.push(row);
          }
        await openConflict(tx, {
          workspaceId: h.link.workspaceId,
          jobId: h.job.id,
          code: "MEDIA_PAIRING",
          linkId: h.link.id,
          details: { side: flag.side, gids: flag.gids, source: flag.source ?? null, others: flag.others ?? [] },
        });
      }
    });
    for (const base of b.variantBases)
      variantRows = variantRows.map((row) =>
        row.id === base.id
          ? {
              ...row,
              [base.side === "A" ? "baseA" : "baseB"]: {
                ...((base.side === "A" ? row.baseA : row.baseB) as Record<string, unknown> | null),
                mediaLinkId: base.value,
              },
            }
          : row,
      );
    for (const side of b.jobsDone) h.linkSides[side] = { ...h.linkSides[side], mediaJobId: null };
    // A staged add that never landed: its fallback is due again in this pass.
    for (const close of b.closes) {
      const sent = intents.find((intent) => intent.id === close.id)?.sent as Sent | undefined;
      if (close.status === "NOT_APPLIED" && sent?.via === "staged") staged.delete(String(sent.rowId));
    }
    intents = intents.filter((intent) => !b.closes.some((close) => close.id === intent.id));
  }

  /** New images, after new variants and before variant fields (5.4 write order). */
  async function adds(): Promise<Outcome> {
    if (!live.A || !live.B) return "ok";
    const b = book();
    resolveIntents(b);
    settle(b);
    await saveBook(b);
    const choice = h.payload().choice as
      | { action?: string; kind?: string; side?: Side }
      | undefined;
    for (const from of SIDES) {
      const to = otherSide(from);
      const news = live[from]!.media.filter(
        (node) =>
          isImage(node) &&
          isReady(node) &&
          !rowOf(from, node.id) &&
          !claimed.has(key(from, node.id)) &&
          !blocked.has(key(from, node.id)),
      );
      for (const node of news) {
        if (h.sideStopped(from)) {
          h.leaveWaiting();
          break;
        }
        const result = await add(from, to, node);
        if (result === STOPPED) return STOPPED;
      }
      // Undo of a held image removal: the store that kept the image wins, so it is
      // added back where it was removed (section 11).
      if (choice?.action === "UNDO" && choice.kind === "IMAGE_REMOVALS" && choice.side === to)
        for (const row of rows) {
          const kept = gidOf(row, from),
            gone = gidOf(row, to);
          if (!LIVE_STATES.has(row.state) || !kept || !gone) continue;
          const node = live[from]!.byId.get(kept);
          if (!node || !isReady(node) || live[to]!.byId.has(gone)) continue;
          claimed.add(key(from, kept));
          const result = await add(from, to, node, row.id);
          if (result === STOPPED) return STOPPED;
        }
    }
    // Images whose download failed fall back to a staged upload of bytes from Shopify's
    // CDN (5.4): the failed image, which the app added, goes first.
    for (const row of rows) {
      if (row.state !== "FAILED" || !fallbackDue(row)) continue;
      // The side the add or replace wrote, as its intent recorded it: a crash after the
      // failed image's fileDelete leaves no GID there to derive it from.
      const to =
        targets.get(row.id) ??
        SIDES.find((side) => gidOf(row, side) && addedGids.has(key(side, gidOf(row, side)!)));
      if (!to) continue;
      const from = otherSide(to);
      const source = gidOf(row, from) ? live[from]!.byId.get(gidOf(row, from)!) : undefined;
      if (!source || !isReady(source)) {
        await fallbackFailed(to, row.id, "SOURCE_NOT_READY");
        continue;
      }
      const failed = gidOf(row, to);
      if (failed && live[to]!.byId.has(failed)) {
        const removed = await write(to, {
          sent: { op: "delete", rowId: row.id, gid: failed },
          send: async () => {
            const body = await shopifyRequest<{
              fileDelete: { deletedFileIds?: string[] | null; userErrors?: UserError[] };
            }>(shop(to), FILE_DELETE_MUTATION, { fileIds: [failed] }, {
              trigger: h.trigger.trigger,
            });
            return answerOf(body.fileDelete, {});
          },
          apply: async (tx) => {
            keep(await tx.mediaLink.update({ where: { id: row.id }, data: gidColumn(to, null) }));
          },
        });
        if (removed === STOPPED) return STOPPED;
        if (removed !== "ok") continue;
      }
      staged.add(row.id);
      const result = await add(from, to, source, row.id, true);
      if (result === STOPPED) return STOPPED;
    }
    return "ok";
  }
  function fallbackDue(row: MediaLink) {
    return row.lastErrorCode === "IMAGE_DOWNLOAD_FAILURE" && !staged.has(row.id);
  }

  /** One new image, one productUpdate(media:) call; the new GID is media(last: 5) minus the before-list. */
  async function add(
    from: Side,
    to: Side,
    node: MediaNode,
    rowId?: string,
    viaStaged = false,
  ): Promise<Outcome> {
    const target = live[to]!;
    const before = target.media.map((item) => item.id);
    const sent: Sent = {
      op: "add",
      source: node.id,
      from,
      before,
      alt: node.alt ?? null,
      stamp: stampOf(node),
      ...(rowId ? { rowId } : {}),
      ...(viaStaged ? { via: "staged" } : {}),
    };
    // A refused add is a rejected value, skipped until the source image changes (5.4).
    const rejectKey = `add:${node.id}`;
    const rejectValues = { [from]: { stamp: stampOf(node), alt: node.alt ?? null }, [to]: null } as Record<Side, unknown>;
    if (!viaStaged && h.stillRejected(rejectKey, rejectValues)) return "ok";
    // The add puts the image at the end of the other store: so it sits at the end of this
    // side's order base too, and a position a person chose reads as a change once ACTIVE.
    const order = baseOrder(from);
    if (order.length && !h.observing())
      h.stage(from, "mediaOrder", [...order.filter((gid) => gid !== node.id), node.id]);
    return write(to, {
      sent,
      ...(viaStaged ? {} : { rejectKey, rejectValues }),
      send: async () => {
        // The source URL is read just before use: an original source is short-lived.
        const [fresh] = await mediaStatus(shop(from), [node.id]);
        const url = fresh && isReady(fresh) ? fresh.image!.url! : null;
        if (!url) return { ok: "skip" };
        const source = viaStaged ? await stagedSource(to, url, node) : url;
        if (!source) return { ok: false, code: "STAGED_UPLOAD_FAILED", message: "The staged upload failed." };
        type Fields = {
          productUpdate: {
            product?: {
              id: string;
              updatedAt?: string | null;
              media?: { nodes: MediaNode[] } | null;
            } | null;
            userErrors?: UserError[];
          };
        };
        const body = await shopifyRequest<Fields>(
          shop(to),
          PRODUCT_FIELDS_MUTATION,
          {
            product: { id: h.gids[to] },
            media: [
              {
                originalSource: source,
                alt: node.alt ?? "",
                mediaContentType: "IMAGE",
              },
            ],
          },
          { trigger: h.trigger.trigger },
        );
        const answer = answerOf(body.productUpdate, {
          product: body.productUpdate?.product ?? null,
        });
        if (answer.ok === true && body.productUpdate?.product?.id !== h.gids[to])
          throw new SyncError(
            "UNKNOWN_OUTCOME",
            "Shopify's answer did not name the product written.",
            true,
            true,
          );
        return answer;
      },
      apply: async (tx, at, data, intent) => {
        const product = data.product as {
          updatedAt?: string | null;
          media?: { nodes: MediaNode[] } | null;
        };
        await h.wrote(tx, to, product.updatedAt);
        const known = new Set(before);
        const fresh = (product.media?.nodes ?? []).filter(
          (item) => !known.has(item.id) && isImage(item),
        );
        // Not exactly one new image: the intent stays open, and the next pass pairs the
        // image the add made within its window (5.4).
        if (fresh.length !== 1) return "open";
        const added = fresh[0];
        const columns = {
          ...gidColumn(from, node.id),
          ...gidColumn(to, added.id),
          state: "ADDING",
          ...altColumn(from, node.alt),
          ...altColumn(to, added.alt ?? node.alt),
          ...stampColumn(from, stampOf(node)),
          ...stampColumn(to, null),
          mediaType: "IMAGE",
          lastErrorCode: null,
        };
        const row = rowId
          ? await tx.mediaLink.update({ where: { id: rowId }, data: columns })
          : await tx.mediaLink.create({
              data: { productMappingId: h.link.id, ...columns },
            });
        keep(row);
        addedGids.add(key(to, added.id));
        // This pass read the target before the add: the new image joins its view, so
        // nothing later in the pass reads it as missing there.
        const view: MediaNode = { ...added, mediaContentType: "IMAGE" };
        target.media.push(view);
        target.byId.set(view.id, view);
        touched.add(row.id);
        await tx.writeIntent.update({
          where: { id: intent.id },
          data: { operationId: added.id },
        });
        await queueFollowup(
          tx,
          { link: h.link, pair: h.pair, rowId: row.id, side: to, gid: added.id, trigger: h.trigger },
          at,
        );
      },
    });
  }

  /** The staged upload fallback: bytes from Shopify's CDN, uploaded to the target store. */
  async function stagedSource(to: Side, url: string, node: MediaNode) {
    const response = await imageTransport.fetch(url);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    const mimeType =
      node.mimeType ?? response.headers.get("content-type") ?? "image/jpeg";
    const path = new URL(url).pathname;
    const filename = path.slice(path.lastIndexOf("/") + 1) || "image";
    type Staged = {
      stagedUploadsCreate: {
        stagedTargets?: {
          url: string;
          resourceUrl: string;
          parameters: { name: string; value: string }[];
        }[];
        userErrors?: UserError[];
      };
    };
    const body = await shopifyRequest<Staged>(
      shop(to),
      STAGED_UPLOAD_MUTATION,
      {
        input: [
          {
            resource: "IMAGE",
            filename,
            mimeType,
            httpMethod: "PUT",
            fileSize: String(bytes.length),
          },
        ],
      },
      { trigger: h.trigger.trigger },
    );
    const staged = body.stagedUploadsCreate?.stagedTargets?.[0];
    if (!staged || body.stagedUploadsCreate.userErrors?.length) return null;
    // With PUT, the target's parameters are sent as headers (open: T9).
    const put = await imageTransport.fetch(staged.url, {
      method: "PUT",
      headers: {
        "Content-Type": mimeType,
        ...Object.fromEntries(staged.parameters.map((p) => [p.name, p.value])),
      },
      body: bytes,
    });
    return put.ok ? staged.resourceUrl : null;
  }

  /** fileUpdate for one image: alt text, a replaced file, or removal from the product. */
  const fileUpdate = (to: Side, file: Record<string, unknown>) => async () => {
    const body = await shopifyRequest<{
      fileUpdate: {
        files?: { id: string; fileStatus?: string | null; alt?: string | null }[] | null;
        userErrors?: UserError[];
      };
    }>(shop(to), FILE_REFERENCES_MUTATION, { files: [file] }, {
      trigger: h.trigger.trigger,
    });
    return answerOf(body.fileUpdate, { files: body.fileUpdate?.files ?? [] });
  };

  /** Alt text, replaced files, removal, order and variant images (5.4 write order). */
  async function rest(): Promise<Outcome> {
    if (!live.A || !live.B) return "ok";
    const A = live.A,
      B = live.B;
    const lives = { A, B };
    const times = { A: h.updatedAt("A"), B: h.updatedAt("B") };
    const b = book();
    const settleAlt: { id: string; data: Prisma.MediaLinkUncheckedUpdateInput }[] = [];
    // Alt text and replaced files, on rows READY on both sides.
    for (const row of [...rows]) {
      if (row.state !== "ACTIVE" || !row.gidA || !row.gidB || touched.has(row.id)) continue;
      const nodes = { A: A.byId.get(row.gidA), B: B.byId.get(row.gidB) };
      if (!nodes.A || !nodes.B || !isReady(nodes.A) || !isReady(nodes.B)) continue;
      const alt = decide<string | null>({
        base: { A: altBase(row, "A"), B: altBase(row, "B") },
        live: { A: nodes.A.alt ?? null, B: nodes.B.alt ?? null },
        same: sameAlt,
        updatedAt: times,
        originSide: origin(),
      });
      if (alt.kind === "same-edit")
        settleAlt.push({ id: row.id, data: { altA: nodes.A.alt ?? "", altB: nodes.B.alt ?? "" } });
      if (alt.kind === "write") {
        const result = await altWrite(row, alt, nodes as Record<Side, MediaNode>);
        if (result === STOPPED) return STOPPED;
      }
      const stamps = { A: stampBase(row, "A"), B: stampBase(row, "B") };
      if (!stamps.A || !stamps.B) continue;
      const replace = decide<Stamp | null>({
        base: stamps,
        live: { A: stampOf(nodes.A), B: stampOf(nodes.B) },
        same: (x, y) => sameStamp(x, y),
        updatedAt: times,
        originSide: origin(),
      });
      if (replace.kind === "same-edit")
        settleAlt.push({ id: row.id, data: { stampA: stampOf(nodes.A)!, stampB: stampOf(nodes.B)! } });
      if (replace.kind === "write") {
        const result = await replaceWrite(row, replace, nodes as Record<Side, MediaNode>);
        if (result === STOPPED) return STOPPED;
      }
    }
    // Removal: a row gone from one side is removed from the other (fileUpdate
    // referencesToRemove; productDeleteMedia is deprecated), under the image-removal guard.
    const choice = h.payload().choice as { action?: string; kind?: string; side?: Side } | undefined;
    for (const row of [...rows]) {
      if (!LIVE_STATES.has(row.state) || !row.gidA || !row.gidB || touched.has(row.id)) continue;
      for (const gone of SIDES) {
        const to = otherSide(gone);
        if (lives[gone].byId.has(gidOf(row, gone)!)) continue;
        const node = lives[to].byId.get(gidOf(row, to)!);
        if (!node) continue;
        if (choice?.action === "UNDO" && choice.kind === "IMAGE_REMOVALS" && choice.side === gone) continue;
        if (h.sideStopped(gone)) {
          h.leaveWaiting();
          continue;
        }
        const result = await removeWrite(row, gone, to, node);
        if (result === STOPPED) return STOPPED;
      }
    }
    // Image order, once READY, and never on a side whose reorder job is not done.
    const order = await orderStep(lives, times);
    if (order === STOPPED) return STOPPED;
    // Variant images: detach, then append, READY only.
    for (const row of variantRows) {
      const variants = { A: variantOf(row, "A"), B: variantOf(row, "B") };
      if (!variants.A || !variants.B) continue;
      const values = {
        A: mediaLinkOf("A", variants.A.media),
        B: mediaLinkOf("B", variants.B.media),
      };
      if (values.A === undefined || values.B === undefined) continue;
      // The image a base names, gone from one side and still on the other: its removal is
      // pending or held, and the variant waits with it, so a held removal never detaches
      // the other store's variant image (section 11).
      const images = SIDES.map((side) => rows.find((item) => item.id === baseMediaLink(row, side)));
      const removing = images.some(
        (image) =>
          !!image?.gidA &&
          !!image.gidB &&
          LIVE_STATES.has(image.state) &&
          SIDES.some(
            (side) =>
              !lives[side].byId.has(gidOf(image, side)!) &&
              lives[otherSide(side)].byId.has(gidOf(image, otherSide(side))!),
          ),
      );
      if (removing) {
        h.leaveWaiting();
        continue;
      }
      // Undo of a held image removal: the image is back on the side that removed it, so
      // the variant link the removal took is given back too. Both bases go to that side's
      // live value, and the kept store's link crosses once the image is READY.
      const undo = choice?.action === "UNDO" && choice.kind === "IMAGE_REMOVALS" ? choice.side : undefined;
      const back = undo ? images[SIDES.indexOf(undo)] : undefined;
      if (undo && values[undo] === null && back && LIVE_STATES.has(back.state) && lives[undo].byId.has(gidOf(back, undo) ?? "")) {
        for (const side of SIDES) b.variantBases.push({ id: row.id, side, value: null });
        continue;
      }
      const decision = decide<string | null>({
        base: { A: baseMediaLink(row, "A"), B: baseMediaLink(row, "B") },
        live: values as Record<Side, string | null>,
        same: (x, y) => x === y,
        updatedAt: { A: variants.A.updatedAt, B: variants.B.updatedAt },
        originSide: origin(),
      });
      if (decision.kind === "same-edit")
        for (const side of SIDES)
          b.variantBases.push({ id: row.id, side, value: values[side] as string | null });
      if (decision.kind !== "write") continue;
      if (h.sideStopped(decision.from)) {
        h.leaveWaiting();
        continue;
      }
      const result = await variantWrite(row, decision, variants as Record<Side, VariantMedia>, values as Record<Side, string | null>);
      if (result === STOPPED) return STOPPED;
    }
    for (const item of settleAlt) b.updates.push(item);
    await saveBook(b);
    if (busy) {
      const tries = Number(h.payload().mediaBusy ?? 0);
      return h.reschedule(
        Math.min(POLL_CAP_MS, BUSY_BASE_MS * 2 ** tries),
        "MEDIA_BUSY",
        { mediaBusy: tries + 1 },
      );
    }
    if (wait && !h.wouldPending() && !h.observing()) {
      const tries = Number(h.payload().mediaWaits ?? 0);
      if (tries < WAIT_TRIES)
        return h.reschedule(WAIT_MS, "MEDIA_WAIT", { mediaWaits: tries + 1 });
    }
    return "ok";
  }

  async function altWrite(
    row: MediaLink,
    decision: Extract<Decision<string | null>, { kind: "write" }>,
    nodes: Record<Side, MediaNode>,
  ) {
    const { to, from, value } = decision;
    const rejectKey = `alt:${row.id}`;
    const values = { A: nodes.A.alt ?? null, B: nodes.B.alt ?? null };
    if (h.sideStopped(from)) {
      h.leaveWaiting();
      return "ok" as const;
    }
    if (h.stillRejected(rejectKey, values)) return "ok" as const;
    const gid = gidOf(row, to)!;
    return write(to, {
      sent: { op: "alt", rowId: row.id, gid, value, other: nodes[from].alt ?? null },
      reservations: decision.overwrite
        ? [{ kind: "AUTO_OVERWRITES", side: from, units: 1 }]
        : [],
      overwrite: decision.overwrite
        ? { field: "imageAlt", values, mediaLink: row.id, ...decision.overwrite }
        : undefined,
      rejectKey,
      rejectValues: values,
      failedGid: gid,
      send: fileUpdate(to, { id: gid, alt: value ?? "" }),
      apply: async (tx, _at, data) => {
        const file = (data.files as { id: string; alt?: string | null }[]).find(
          (item) => item.id === gid,
        );
        const stored = file?.alt !== undefined ? (file.alt ?? "") : (value ?? "");
        const columns = { ...altColumn(to, stored), ...altColumn(from, nodes[from].alt) };
        keep(await tx.mediaLink.update({ where: { id: row.id }, data: columns }));
        if (!sameAlt(stored, value))
          await tx.syncConflict.create({
            data: {
              workspaceId: h.link.workspaceId,
              jobId: h.job.id,
              code: "READ_BACK_DIFFERS",
              status: "RESOLVED",
              resolvedAt: _at,
              resourceId: h.link.id,
              field: "imageAlt",
              details: json({ side: to, mediaLink: row.id, sent: value, stored }) as Prisma.InputJsonObject,
            },
          });
      },
    });
  }

  async function replaceWrite(
    row: MediaLink,
    decision: Extract<Decision<Stamp | null>, { kind: "write" }>,
    nodes: Record<Side, MediaNode>,
  ) {
    const { to, from } = decision;
    if (h.sideStopped(from)) {
      h.leaveWaiting();
      return "ok" as const;
    }
    const gid = gidOf(row, to)!;
    const url = nodes[from].image!.url!;
    const values = { A: stampOf(nodes.A), B: stampOf(nodes.B) };
    const rejectKey = `file:${row.id}`;
    if (h.stillRejected(rejectKey, values)) return "ok" as const;
    // The file before the replace: it can still read as READY before reprocessing starts.
    const was = { url: nodes[to].image?.url ?? null, stamp: stampOf(nodes[to]) };
    return write(to, {
      sent: { op: "replace", rowId: row.id, gid, url, was },
      reservations: decision.overwrite
        ? [{ kind: "AUTO_OVERWRITES", side: from, units: 1 }]
        : [],
      overwrite: decision.overwrite
        ? {
            field: "imageFile",
            values: { A: nodes.A.image?.url ?? null, B: nodes.B.image?.url ?? null },
            mediaLink: row.id,
            ...decision.overwrite,
          }
        : undefined,
      rejectKey,
      rejectValues: values,
      failedGid: gid,
      send: fileUpdate(to, { id: gid, originalSource: url }),
      apply: async (tx, at) => {
        // The replaced image processes again: its stamp is read at READY, never before.
        const columns = {
          state: "ADDING",
          ...stampColumn(from, stampOf(nodes[from])),
          ...stampColumn(to, null),
        };
        keep(await tx.mediaLink.update({ where: { id: row.id }, data: columns }));
        replaced.set(row.id, { side: to, ...was });
        await queueFollowup(
          tx,
          { link: h.link, pair: h.pair, rowId: row.id, side: to, gid, trigger: h.trigger, was },
          at,
        );
      },
    });
  }

  async function removeWrite(row: MediaLink, gone: Side, to: Side, node: MediaNode) {
    const gid = gidOf(row, to)!;
    const edited = altBase(row, to) !== undefined && !sameAlt(node.alt, altBase(row, to));
    const values = {
      [gone]: null,
      [to]: { alt: node.alt ?? null, url: node.image?.url ?? null },
    } as Record<Side, unknown>;
    const rejectValues = { A: gidOf(row, "A"), B: gidOf(row, "B") };
    if (h.stillRejected(`remove:${row.id}`, rejectValues)) return "ok" as const;
    return write(to, {
      sent: { op: "remove", rowId: row.id, gid },
      reservations: [
        { kind: "IMAGE_REMOVALS", side: gone, units: 1 },
        ...(edited ? [{ kind: "AUTO_OVERWRITES" as const, side: gone, units: 1 }] : []),
      ],
      // Removal beats an alt edit: the old alt and URL are logged (5.4).
      overwrite: edited
        ? {
            field: "imageRemoved",
            values,
            winner: gone,
            tie: false,
            rule: "NEWEST",
            times: { A: h.updatedAt("A"), B: h.updatedAt("B") },
            mediaLink: row.id,
          }
        : undefined,
      failedGid: gid,
      rejectKey: `remove:${row.id}`,
      rejectValues,
      send: fileUpdate(to, { id: gid, referencesToRemove: [h.gids[to]] }),
      apply: async (tx) => {
        keep(await tx.mediaLink.update({ where: { id: row.id }, data: { state: "REMOVED" } }));
      },
    });
  }

  async function orderStep(
    lives: Record<Side, Live>,
    times: Record<Side, string | null>,
  ): Promise<Outcome> {
    if (jobBusy.A || jobBusy.B) {
      wait = true;
      return "ok";
    }
    const liveGids = { A: imageOrder(lives.A.media), B: imageOrder(lives.B.media) };
    // A row the base has not seen yet sits at the base's end, where an add puts a new
    // image, so the position a person chose for it reads as a change once it is ACTIVE.
    const baseRows = (side: Side) => {
      const base = orderedRows(side, baseOrder(side));
      return [...base, ...orderedRows(side, liveGids[side]).filter((id) => !base.includes(id))];
    };
    // An image still being added, or not yet known, on a side keeps that side's old base.
    const adding = (side: Side) =>
      lives[side].media.some((node) => {
        if (!isImage(node)) return false;
        const row = rowOf(side, node.id);
        return row ? row.state === "ADDING" : isReady(node) || processing(node);
      });
    const decision = decideOrder({
      live: { A: orderedRows("A", liveGids.A), B: orderedRows("B", liveGids.B) },
      base: { A: baseRows("A"), B: baseRows("B") },
      originSide: origin(),
      updatedAt: times,
    });
    if (decision.kind !== "write") {
      // Nothing to carry: each side's base becomes its live order, once no image there is
      // still being added or new, so a new image's chosen position is still compared.
      for (const side of SIDES)
        if (!sameList(baseOrder(side), liveGids[side]) && !h.observing() && !adding(side))
          h.stage(side, "mediaOrder", liveGids[side]);
      return "ok";
    }
    const { from, to } = decision;
    if (h.sideStopped(from)) {
      h.leaveWaiting();
      return "ok";
    }
    const byRow = new Map(rows.map((row) => [row.id, row]));
    const wanted = decision.value.map((id) => gidOf(byRow.get(id)!, to)!);
    const current = lives[to].media.map((node) => node.id);
    const { target, moves } = reorderMoves(current, wanted);
    const images = new Set(liveGids[to]);
    const targetImages = target.filter((gid) => images.has(gid));
    if (!moves.length) {
      h.stage(from, "mediaOrder", liveGids[from]);
      h.stage(to, "mediaOrder", targetImages);
      return "ok";
    }
    const values = {
      A: orderedRows("A", liveGids.A),
      B: orderedRows("B", liveGids.B),
    };
    if (h.stillRejected("mediaOrder", values)) return "ok";
    return write(to, {
      sent: { op: "order", target: targetImages, moves, other: liveGids[from] },
      reservations: decision.overwrite
        ? [{ kind: "AUTO_OVERWRITES", side: from, units: 1 }]
        : [],
      overwrite: decision.overwrite
        ? { field: "mediaOrder", values, ...decision.overwrite }
        : undefined,
      rejectKey: "mediaOrder",
      rejectValues: values,
      send: async () => {
        const body = await shopifyRequest<{
          productReorderMedia: {
            job?: { id: string; done: boolean } | null;
            mediaUserErrors?: UserError[];
          };
        }>(
          shop(to),
          REORDER_MEDIA_MUTATION,
          { id: h.gids[to], moves },
          { trigger: h.trigger.trigger },
        );
        return answerOf(body.productReorderMedia, {
          job: body.productReorderMedia?.job ?? null,
        });
      },
      apply: async (tx, _at, data) => {
        // Asynchronous, and the response holds only a job: the sent order is this side's
        // base, and until the job is done a pass does not compare order on this side.
        const job = data.job as { id: string; done: boolean } | null;
        h.stage(to, "mediaOrder", targetImages);
        h.stage(from, "mediaOrder", liveGids[from]);
        const mediaJobId = job && !job.done ? job.id : null;
        await tx.linkSide.update({ where: { id: h.linkSides[to].id }, data: { mediaJobId } });
        h.linkSides[to] = { ...h.linkSides[to], mediaJobId };
      },
    });
  }

  async function variantWrite(
    row: VariantMapping,
    decision: Extract<Decision<string | null>, { kind: "write" }>,
    variants: Record<Side, VariantMedia>,
    values: Record<Side, string | null>,
  ): Promise<Outcome> {
    const { to, from, value } = decision;
    const variantId = variants[to].id;
    const current = variants[to].media;
    const image = value ? rows.find((item) => item.id === value) : undefined;
    const media = image ? gidOf(image, to) : null;
    if (value && (!image || image.state !== "ACTIVE" || !media || !live[to]!.byId.get(media) || !isReady(live[to]!.byId.get(media)!))) {
      wait = true;
      return "ok";
    }
    const overwrite = decision.overwrite
      ? { field: "variantImage", values, variant: row.id, ...decision.overwrite }
      : undefined;
    const rejectKey = `variantImage:${row.id}`;
    if (h.stillRejected(rejectKey, values)) return "ok";
    if (current && current !== media) {
      const detached = await write(to, {
        sent: { op: "detach", variantRow: row.id, variantId, media: current },
        reservations: value || !overwrite ? [] : [{ kind: "AUTO_OVERWRITES", side: from, units: 1 }],
        overwrite: value ? undefined : overwrite,
        rejectKey,
        rejectValues: values,
        send: async () => {
          const body = await shopifyRequest<{
            productVariantDetachMedia: { userErrors?: UserError[] };
          }>(
            shop(to),
            VARIANT_MEDIA_DETACH_MUTATION,
            { productId: h.gids[to], variantMedia: [{ variantId, mediaIds: [current] }] },
            { trigger: h.trigger.trigger },
          );
          return answerOf(body.productVariantDetachMedia, {});
        },
        apply: async (tx) => {
          // Half of a change: only this side's base moves, so the other side's change
          // still reads as a change and its image is appended next.
          await setVariantBase(tx, row.id, to, null);
          if (!value) await setVariantBase(tx, row.id, from, values[from]);
        },
      });
      if (detached !== "ok" || !value) return detached;
    }
    if (!value || !media) return "ok";
    return write(to, {
      sent: { op: "attach", variantRow: row.id, variantId, media, value, other: values[from] },
      reservations: overwrite ? [{ kind: "AUTO_OVERWRITES", side: from, units: 1 }] : [],
      overwrite,
      rejectKey,
      rejectValues: values,
      send: async () => {
        const body = await shopifyRequest<{
          productVariantAppendMedia: { userErrors?: UserError[] };
        }>(
          shop(to),
          VARIANT_MEDIA_ATTACH_MUTATION,
          { productId: h.gids[to], variantMedia: [{ variantId, mediaIds: [media] }] },
          { trigger: h.trigger.trigger },
        );
        return answerOf(body.productVariantAppendMedia, {});
      },
      apply: async (tx) => {
        await setVariantBase(tx, row.id, to, value);
        await setVariantBase(tx, row.id, from, values[from]);
      },
    });
  }

  return { read, differs, adds, rest };
}

// ---- MEDIA_FOLLOWUP ----

type FollowupPayload = {
  kind: "pass";
  rowId: string;
  side: Side;
  gid: string;
  startedAt: string;
  tries: number;
  was: { url: string | null; stamp: Stamp | null } | null;
};
function followupOf(job: SyncJob): FollowupPayload | null {
  const raw = job.payload as Record<string, unknown> | null;
  if (!raw || raw.kind !== "pass") return null;
  if (typeof raw.rowId !== "string" || typeof raw.gid !== "string") return null;
  if (raw.side !== "A" && raw.side !== "B") return null;
  return {
    kind: "pass",
    rowId: raw.rowId,
    side: raw.side,
    gid: raw.gid,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    tries: typeof raw.tries === "number" ? raw.tries : 0,
    was:
      raw.was && typeof raw.was === "object"
        ? {
            url: String((raw.was as Record<string, unknown>).url ?? "") || null,
            stamp: stampFrom((raw.was as Record<string, unknown>).stamp),
          }
        : null,
  };
}

/** The verified pair a link belongs to, in its workspace. */
async function pairOf(link: ProductMapping) {
  return prisma.storePair.findFirst({
    where: {
      workspaceId: link.workspaceId,
      status: "VERIFIED",
      OR: [
        { sourceShop: link.sourceShopDomain, targetShop: link.targetShopDomain },
        { sourceShop: link.targetShopDomain, targetShop: link.sourceShopDomain },
      ],
    },
  });
}

/**
 * A copy's image at READY (5.2 step g and i): the row step g paired by position, while
 * the image was processing, is checked by the filename token in its URL, or by width
 * and height when the URL has none, against the origin image the COPY intent sent.
 * True when they do not match. A row no copy made is never checked here.
 */
async function copyPairingDiffers(
  link: ProductMapping,
  row: MediaLink,
  side: Side,
  node: MediaNode,
) {
  const intent = await prisma.writeIntent.findFirst({
    where: { productMappingId: link.id, kind: "COPY", status: "APPLIED", side },
    orderBy: { startedAt: "desc" },
  });
  const record = (intent?.sent as { record?: Pick<CopyRecord, "images"> } | null)?.record;
  const originGid = gidOf(row, otherSide(side));
  const origin = record?.images?.find((image) => image.originId === originGid);
  if (!origin) return false;
  const token = tokenPosition(node.image?.url, link.linkKey);
  return token !== null
    ? token !== origin.position
    : origin.width !== (node.image?.width ?? null) ||
        origin.height !== (node.image?.height ?? null);
}

/**
 * MEDIA_FOLLOWUP for an image a pass added or replaced (5.2 step 6 i, for passes): one
 * SyncPilotMediaStatus read per run, then the job reschedules itself with backoff, so
 * it never holds the worker. READY: the row is ACTIVE with its stamp, and the product
 * is marked dirty, so the first pass after READY settles order and variant images.
 * FAILED: the row is FAILED with Shopify's code; a failed download is left for the
 * pass's staged-upload fallback, anything else opens MEDIA_FAILED. Neither after 30
 * minutes: FAILED with TIMEOUT and MEDIA_FAILED. The product stays ACTIVE.
 */
export async function runPassMediaFollowup(
  job: SyncJob,
  _renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  const payload = followupOf(job);
  if (!payload) return;
  const row = await prisma.mediaLink.findUnique({
    where: { id: payload.rowId },
    include: { productMapping: true },
  });
  if (!row || row.state !== "ADDING" || gidOf(row, payload.side) !== payload.gid)
    return;
  const link = row.productMapping;
  if (link.workspaceId !== job.workspaceId || link.state !== "ACTIVE") return;
  const pair = await pairOf(link);
  if (!pair) return;
  const shop = shopOfSide(pair, payload.side);
  const gids = productSides(link, pair);
  const [node] = await mediaStatus(shop, [payload.gid]);
  const now = await databaseNow();
  const dirty = (tx: Tx, side: Side) =>
    markDirty(
      tx,
      {
        workspaceId: link.workspaceId,
        shopDomain: shopOfSide(pair, side),
        gid: gids[side].productGid!,
        productMappingId: link.id,
        immediate: true,
        source: "MEDIA",
      },
      now,
    );
  const failed = async (code: string, open: boolean) =>
    prisma.$transaction(async (tx) => {
      const { count } = await tx.mediaLink.updateMany({
        where: { id: row.id, state: "ADDING" },
        data: { state: "FAILED", lastErrorCode: code },
      });
      if (!count) return;
      if (open)
        await openConflict(tx, {
          workspaceId: link.workspaceId,
          jobId: job.id,
          code: "MEDIA_FAILED",
          linkId: link.id,
          field: row.id,
          details: { mediaLink: row.id, side: payload.side, gid: payload.gid, code },
        });
      // Both sides: the other side's variant image or order may wait on this image.
      for (const side of SIDES) await dirty(tx, side);
    });
  if (!node) {
    // Gone: an ADDING row whose image is gone is handled as an ACTIVE one by the pass, and
    // made one here, so re-arm never polls it again while its removal waits (a hold).
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.mediaLink.updateMany({
        where: { id: row.id, state: "ADDING" },
        data: { state: "ACTIVE" },
      });
      if (count) for (const side of SIDES) await dirty(tx, side);
    });
    return;
  }
  // A replaced file can still read as the old one, READY, before reprocessing starts: it
  // is READY only once its URL or stamp differs from the file before the replace (5.4).
  const old =
    !!payload.was &&
    (node.image?.url ?? null) === payload.was.url &&
    sameStamp(stampOf({ ...node, mediaContentType: "IMAGE" }), payload.was.stamp);
  if (isReady(node) && !old && (await copyPairingDiffers(link, row, payload.side, node))) {
    // A copy's image that is not the one it was paired with: MEDIA_PAIRING, which
    // Needs a look resolves (Pair by position, Skip). The product stays ACTIVE.
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.mediaLink.updateMany({
        where: { id: row.id, state: "ADDING" },
        data: { state: "FAILED", lastErrorCode: "MEDIA_PAIRING" },
      });
      if (!count) return;
      await openConflict(tx, {
        workspaceId: link.workspaceId,
        jobId: job.id,
        code: "MEDIA_PAIRING",
        linkId: link.id,
        field: row.id,
        details: { mediaLink: row.id, side: payload.side, gid: payload.gid },
      });
    });
    return;
  }
  if (isReady(node) && !old) {
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.mediaLink.updateMany({
        where: { id: row.id, state: "ADDING" },
        data: {
          state: "ACTIVE",
          ...stampColumn(payload.side, stampOf({ ...node, mediaContentType: "IMAGE" })),
          ...(altBase(row, payload.side) === undefined
            ? altColumn(payload.side, node.alt)
            : {}),
        },
      });
      // Both sides: the other side's variant image or order may wait on this image.
      if (count) for (const side of SIDES) await dirty(tx, side);
    });
    return;
  }
  if (node.status === "FAILED") {
    const code = mediaErrorCode(node);
    const stagedTried = await prisma.writeIntent.count({
      where: {
        productMappingId: link.id,
        kind: "MEDIA",
        sent: { path: ["via"], equals: "staged" },
        AND: [{ sent: { path: ["rowId"], equals: row.id } }],
      },
    });
    await failed(code, !(code === "IMAGE_DOWNLOAD_FAILURE" && !stagedTried));
    return;
  }
  const started = payload.startedAt ? Date.parse(payload.startedAt) : NaN;
  if (Number.isNaN(started) || now.getTime() - started >= MEDIA_POLL_MS) {
    await failed("TIMEOUT", true);
    return;
  }
  const delay = Math.min(POLL_CAP_MS, FIRST_POLL_MS * 2 ** (payload.tries + 1));
  await prisma.$transaction(async (tx) => {
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
      data: {
        status: "PENDING",
        availableAt: new Date(Math.min(now.getTime() + delay, started + MEDIA_POLL_MS)),
        maxAttempts: { increment: 1 },
        leaseOwner: null,
        leaseUntil: null,
        lastError: "MEDIA_PROCESSING",
        payload: json({
          ...(job.payload as Record<string, unknown>),
          tries: payload.tries + 1,
        }) as Prisma.InputJsonObject,
      },
    });
    if (fenced.count)
      await tx.syncAttempt.updateMany({
        where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
        data: { status: "RESCHEDULED", errorCode: "MEDIA_PROCESSING", completedAt: now },
      });
  });
  return STOPPED;
}

/**
 * Re-arm from state (section 6): a MediaLink in ADDING with no live MEDIA_FOLLOWUP gets
 * one, so a poll a disconnect or a scope change cancelled starts again after Resume.
 */
export async function rearmMediaFollowups(now: Date) {
  const due = await prisma.$queryRaw<
    {
      id: string;
      gidA: string | null;
      gidB: string | null;
      stampA: unknown;
      stampB: unknown;
      linkId: string;
    }[]
  >`SELECT m.id, m."gidA", m."gidB", m."stampA", m."stampB", p.id AS "linkId"
    FROM "MediaLink" m JOIN "ProductMapping" p ON p.id = m."productMappingId"
    WHERE m.state = 'ADDING' AND p.state = 'ACTIVE'
      AND NOT EXISTS (SELECT 1 FROM "SyncJob" j WHERE j.operation = 'MEDIA_FOLLOWUP'
        AND j.status IN ('PENDING','RETRY','RUNNING') AND j.payload->>'rowId' = m.id)
    ORDER BY m.id LIMIT 200`;
  let queued = 0;
  for (const row of due) {
    const link = await prisma.productMapping.findUnique({ where: { id: row.linkId } });
    if (!link) continue;
    const pair = await pairOf(link);
    if (!pair) continue;
    // The side still waiting for READY: the one with a GID and no stamp.
    const side: Side | undefined =
      row.gidB && !row.stampB ? "B" : row.gidA && !row.stampA ? "A" : row.gidB ? "B" : undefined;
    const gid = side === "A" ? row.gidA : row.gidB;
    if (!side || !gid) continue;
    await prisma.$transaction((tx) =>
      queueFollowup(
        tx,
        { link, pair, rowId: row.id, side, gid, trigger: { trigger: "automatic" } },
        now,
      ),
    );
    queued++;
  }
  return queued;
}

// ---- the manual link (5.1) ----

/**
 * Images pair by content stamp in the manual link transaction (5.1). The link's existing
 * MediaLink rows are rebound to the current GIDs with their bases replaced; rows that
 * pair nothing now are deleted, because a row holding an old GID would otherwise read as
 * a removal. Alt text that differs takes the winner's value at the next pass, logged
 * once as AUTO_OVERWRITE with resolution OWNER_LINK, and so does the media order. Images
 * left unpaired go to the image step as new. Each paired variant's image takes its
 * `mediaLinkId` bases by the same rule. Inside the link's transaction, no call to Shopify.
 */
export async function linkImages(
  tx: Tx,
  input: {
    workspaceId: string;
    pair: StorePair;
    link: ProductMapping;
    winner: Side;
    media: Record<Side, MediaNode[]>;
    variants: Record<Side, { id: string; media: string | null }[]>;
  },
  now: Date,
) {
  const { link, winner, media } = input;
  const loser = otherSide(winner);
  const pairs = pairByStamp(media.A.filter(isImage), media.B.filter(isImage));
  const existing = await tx.mediaLink.findMany({
    where: { productMappingId: link.id },
    orderBy: { id: "asc" },
  });
  const used = new Set<string>();
  const overwrites: { field: string; A: unknown; B: unknown; mediaLink?: string }[] = [];
  const pending: { pair: Record<Side, MediaNode>; holder?: MediaLink }[] = [];
  for (const pair of pairs) {
    const holder =
      existing.find((row) => !used.has(row.id) && row.gidA === pair.A.id && row.gidB === pair.B.id) ??
      existing.find((row) => !used.has(row.id) && (row.gidA === pair.A.id || row.gidB === pair.B.id));
    if (holder) used.add(holder.id);
    pending.push({ pair, holder });
  }
  const stale = existing.filter((row) => !used.has(row.id)).map((row) => row.id);
  if (stale.length) await tx.mediaLink.deleteMany({ where: { id: { in: stale } } });
  // Clear the GIDs of every row about to be rebound first, so two rows that swap
  // images never collide on the unique indexes.
  const holders = pending.flatMap((item) => (item.holder ? [item.holder.id] : []));
  if (holders.length)
    await tx.mediaLink.updateMany({
      where: { id: { in: holders } },
      data: { gidA: null, gidB: null },
    });
  const kept: MediaLink[] = [];
  for (const { pair, holder } of pending) {
    const alts = linkAltBases(pair, winner);
    const data = {
      gidA: pair.A.id,
      gidB: pair.B.id,
      state: "ACTIVE",
      altA: alts.base.A ?? "",
      altB: alts.base.B ?? "",
      stampA: stampOf(pair.A)!,
      stampB: stampOf(pair.B)!,
      mediaType: "IMAGE",
      lastErrorCode: null,
    };
    const saved = holder
      ? await tx.mediaLink.update({ where: { id: holder.id }, data })
      : await tx.mediaLink.create({ data: { productMappingId: link.id, ...data } });
    kept.push(saved);
    if (alts.differs)
      overwrites.push({
        field: "imageAlt",
        A: pair.A.alt ?? null,
        B: pair.B.alt ?? null,
        mediaLink: saved.id,
      });
  }
  // The media order: the winner's crosses at the next pass.
  const gids = { A: imageOrder(media.A), B: imageOrder(media.B) };
  const order = linkOrderBases(
    gids,
    kept.map((row) => ({ A: row.gidA!, B: row.gidB! })),
    winner,
  );
  if (order.differs) {
    const side = winner;
    const linkSide = await tx.linkSide.findUnique({
      where: { productMappingId_side: { productMappingId: link.id, side } },
    });
    if (linkSide) {
      const base =
        linkSide.base && typeof linkSide.base === "object" && !Array.isArray(linkSide.base)
          ? (linkSide.base as Record<string, unknown>)
          : {};
      await tx.linkSide.update({
        where: { id: linkSide.id },
        data: { base: json({ ...base, mediaOrder: order.base[side] }) },
      });
    }
    overwrites.push({ field: "mediaOrder", A: gids.A, B: gids.B });
  }
  // Each paired variant's image, by the same rule. An image that did not pair counts as
  // none for the bases: the side holding it reads as changed once the pass adds it to the
  // other store, so its variant image crosses there and is never detached here.
  const byGid = (side: Side, gid: string | null) =>
    gid ? (kept.find((row) => gidOf(row, side) === gid)?.id ?? null) : null;
  const variantRows = await tx.variantMapping.findMany({
    where: { productMappingId: link.id, state: "ACTIVE" },
  });
  for (const row of variantRows) {
    const sides = variantSides(row, input.pair);
    const values = {
      A: byGid("A", input.variants.A.find((v) => v.id === sides.A.variantGid)?.media ?? null),
      B: byGid("B", input.variants.B.find((v) => v.id === sides.B.variantGid)?.media ?? null),
    };
    const differ = values.A !== values.B;
    const loserValue = values[loser] as string | null;
    await setVariantBase(tx, row.id, loser, loserValue);
    await setVariantBase(tx, row.id, winner, loserValue);
    if (differ) overwrites.push({ field: "variantImage", A: values.A, B: values.B });
  }
  for (const item of overwrites)
    await tx.syncConflict.create({
      data: {
        workspaceId: input.workspaceId,
        code: "AUTO_OVERWRITE",
        status: "RESOLVED",
        resolvedAt: now,
        resolution: "OWNER_LINK",
        resourceId: link.id,
        field: item.field,
        sourceValue: json(item.A),
        targetValue: json(item.B),
        details: json({ link: link.id, winner, landed: null, mediaLink: item.mediaLink ?? null }) as Prisma.InputJsonObject,
      },
    });
  return { images: kept.length, overwritten: overwrites.length };
}
