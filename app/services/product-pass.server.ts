import { createHash } from "node:crypto";
import {
  Prisma,
  type LinkSide,
  type PairAutomation,
  type ProductMapping,
  type StorePair,
  type SyncJob,
  type WriteIntent,
} from "@prisma/client";
import prisma from "../db.server";
import {
  bucketStart,
  guardWindows,
  holdKey,
  readHolds,
  type GuardKind,
} from "../domain/guard-limits";
import { jobTrigger, type JobTrigger } from "../domain/job-operations";
import {
  PRODUCT_FIELDS_MUTATION,
  TAGS_ADD_MUTATION,
  TAGS_REMOVE_MUTATION,
} from "../domain/product-operations";
import {
  LOOP_ROUNDS,
  LOOP_WINDOW_MS,
  PRODUCT_FIELD_NAMES,
  decideField,
  loopSuspected,
  mergeTags,
  productFieldsOf,
  productUpdateInput,
  sameIgnoringWhitespace,
  sameValue,
  type ProductField,
  type ProductFields,
  type ProductNode,
  type SentValue,
} from "../domain/product-merge";
import { jobMode } from "../domain/run-mode";
import { otherSide, productSides, shopOfSide, type Side } from "../domain/sides";
import { SyncError } from "../domain/sync";
import { writeGates } from "../domain/write-gates";
import { databaseNow } from "./database-clock.server";
import { deleteSeen, rearmDeletes } from "./delete-flow.server";
import {
  imageStep,
  runPassMediaFollowup,
  type PassHandle,
} from "./image-pass.server";
import {
  holdSide,
  lockAutomation,
  reserveGuard,
  sideStopped,
  type Reservation,
} from "./product-guard.server";
import {
  ShopMismatch,
  productGone,
  readProductCore,
  type LiveProduct,
} from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import {
  STOPPED,
  jobHandlers,
  stopBeforeWrite,
} from "./sync-engine.server";
import { variantSession } from "./variant-pass.server";

type Tx = Prisma.TransactionClient;
const SIDES = ["A", "B"] as const;

/**
 * PRODUCT_PASS (WPAS-v2 5.4): one link's product fields and tags. A pass acts only on
 * an ACTIVE link with LinkSide rows. It resolves its open intents, reads the dirty
 * sides, and stops at once when nothing differs from the base (the echo of its own
 * write); otherwise it reads the other side, decides each field, reserves guard units
 * and writes, each mutation inside the three steps of "Every mutation". No transaction
 * stays open across a Shopify call. Variants (package 5) and images (package 6) join
 * here later; creates and deletes never happen in a pass: a gone product enters the
 * delete flow (package 7), whose own job decides at the due time.
 */

/** A read older than this side's own last write is not believed, up to 3 tries 5 s apart. */
export const STALE_TRIES = 3;
export const STALE_RETRY_MS = 5_000;

/** Test-only switches for section 13's "Sabotage must fail". Never set outside tests. */
export const passSabotage = {
  sendBeforeIntent: false,
  baseFromReadBack: false,
  overwriteLogAfterWrite: false,
};
/** Test-only crash points between the effects of a mutation. */
export const passHooks: {
  effect?: (
    point:
      | "before-intent"
      | "intent-committed"
      | "mutation-returned"
      | "bases-committed",
  ) => void | Promise<void>;
} = {};

export type GuardChoice = {
  action: "UNDO" | "LET_THROUGH";
  kind: GuardKind;
  side: Side;
};
type PassPayload = {
  full?: boolean;
  staleTries?: number;
  choice?: GuardChoice;
};
function payloadOf(job: SyncJob): PassPayload {
  const value = job.payload;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const choice = raw.choice as GuardChoice | undefined;
  return {
    full: raw.full === true,
    staleTries: typeof raw.staleTries === "number" ? raw.staleTries : 0,
    choice:
      choice &&
      (choice.action === "UNDO" || choice.action === "LET_THROUGH") &&
      (choice.side === "A" || choice.side === "B")
        ? choice
        : undefined,
  };
}

/** The fields a guard kind covers, for Undo. Tags are part of changed fields. */
const KIND_FIELDS: Partial<Record<GuardKind, readonly ProductField[]>> = {
  CHANGED_FIELDS: PRODUCT_FIELD_NAMES,
  STATUS_AWAY: ["status"],
  AUTO_OVERWRITES: PRODUCT_FIELD_NAMES,
};

type Base = Partial<ProductFields> & Record<string, unknown>;
const baseOf = (side: LinkSide): Base =>
  side.base && typeof side.base === "object" && !Array.isArray(side.base)
    ? ({ ...(side.base as Record<string, unknown>) } as Base)
    : {};
/**
 * A side's `rejected` map: values Shopify refused (5.4 Rejected values) or that are never
 * sent, by field or `tag:<tag>`, and decisions a guard hold left unwritten, by
 * `pin:<field>` or `pin:tag:<tag>`. Each holds the hashes of both values when it was
 * made, the other side's as the source and this side's as the target, and stands only
 * while neither value changes. A pin's winner is the other side.
 */
type RejectedEntry = {
  sourceHash: string;
  targetHash: string;
  message?: string;
  kind?: string;
  at: string;
};
type Rejected = Record<string, RejectedEntry>;
const PIN = "pin:";
/** Never sent until contract test T8 settles how productUpdate clears a category. */
const CATEGORY_REMOVAL =
  "Removing a category is not synced yet. Clear it by hand in this store, or set a category in either store.";
const rejectedOf = (side: LinkSide): Rejected =>
  side.rejected &&
  typeof side.rejected === "object" &&
  !Array.isArray(side.rejected)
    ? ({ ...(side.rejected as Record<string, unknown>) } as Rejected)
    : {};
const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex")
    .slice(0, 16);
const tagListOf = (value: Prisma.JsonValue | null) =>
  Array.isArray(value)
    ? value.filter((tag): tag is string => typeof tag === "string")
    : [];
const wholeSeconds = (value: Date | string) =>
  Math.floor(new Date(value).getTime() / 1000);
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;

type Context = {
  job: SyncJob;
  workerId: string;
  trigger: JobTrigger;
  payload: PassPayload;
  link: ProductMapping;
  pair: StorePair;
  automation: PairAutomation;
  gids: Record<Side, string>;
  rows: Record<Side, LinkSide>;
  dirty: Partial<
    Record<Side, { id: string; version: bigint; processedVersion: bigint }>
  >;
  versionTag: string;
};

/** Another job moved the base, or the link left ACTIVE, since this pass read: stop and requeue. */
class Fenced extends Error {}

async function loadContext(
  job: SyncJob,
  workerId: string,
): Promise<Context | null> {
  if (!job.linkId) return null;
  const link = await prisma.productMapping.findFirst({
    where: { id: job.linkId, workspaceId: job.workspaceId },
  });
  if (!link || !link.sourceProductGid || !link.targetProductGid) return null;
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
  if (!pair) return null;
  const automation = await prisma.pairAutomation.findUnique({
    where: { storePairId: pair.id },
  });
  if (!automation || automation.workspaceId !== job.workspaceId) return null;
  const sides = productSides(link, pair);
  const gids = { A: sides.A.productGid!, B: sides.B.productGid! };
  const rows = await prisma.linkSide.findMany({
    where: { productMappingId: link.id },
  });
  const A = rows.find((row) => row.side === "A");
  const B = rows.find((row) => row.side === "B");
  if (!A || !B) return null;
  const dirtyRows = await prisma.dirtyResource.findMany({
    where: {
      kind: "PRODUCT",
      OR: SIDES.map((side) => ({
        shopDomain: shopOfSide(pair, side),
        gid: gids[side],
      })),
    },
  });
  const dirty: Context["dirty"] = {};
  for (const side of SIDES) {
    const row = dirtyRows.find(
      (item) =>
        item.shopDomain === shopOfSide(pair, side) && item.gid === gids[side],
    );
    if (row)
      dirty[side] = {
        id: row.id,
        version: row.version,
        processedVersion: row.processedVersion,
      };
  }
  return {
    job,
    workerId,
    trigger: jobTrigger(job.payload),
    payload: payloadOf(job),
    link,
    pair,
    automation,
    gids,
    rows: { A, B },
    dirty,
    versionTag: `${dirty.A?.version ?? 0}.${dirty.B?.version ?? 0}`,
  };
}

/** The job waits and runs again, with one more attempt allowed. */
async function reschedule(
  ctx: Pick<Context, "job" | "workerId">,
  delayMs: number,
  code: string,
  patch: Record<string, unknown> = {},
) {
  const { job, workerId } = ctx;
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const payload = {
      ...(job.payload && typeof job.payload === "object" && !Array.isArray(job.payload)
        ? (job.payload as Record<string, unknown>)
        : {}),
      ...patch,
    };
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
      data: {
        status: "PENDING",
        availableAt: new Date(now.getTime() + delayMs),
        maxAttempts: { increment: 1 },
        leaseOwner: null,
        leaseUntil: null,
        lastError: code,
        payload: json(payload),
      },
    });
    if (fenced.count)
      await tx.syncAttempt.updateMany({
        where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
        data: { status: "RESCHEDULED", errorCode: code, completedAt: now },
      });
  });
  return STOPPED;
}

/** The job ends here, with what it found on its attempt row, where Activity reads it. */
async function endWith(
  ctx: Pick<Context, "job" | "workerId">,
  code: string,
  details: Record<string, unknown>,
) {
  const { job, workerId } = ctx;
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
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
        where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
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

/**
 * Every fenced transaction updates both LinkSide rows where `baseVersion` still equals
 * the value this pass holds, and increments it. Zero rows means another job moved the
 * base; the link must also still be ACTIVE.
 */
async function fence(
  tx: Tx,
  ctx: Context,
  versions: Record<Side, number>,
  data: Partial<Record<Side, Prisma.LinkSideUpdateManyMutationInput>> = {},
) {
  for (const side of SIDES) {
    const { count } = await tx.linkSide.updateMany({
      where: { id: ctx.rows[side].id, baseVersion: versions[side] },
      data: { ...(data[side] ?? {}), baseVersion: { increment: 1 } },
    });
    if (count !== 1) throw new Fenced();
  }
  const link = await tx.productMapping.findUnique({
    where: { id: ctx.link.id },
    select: { state: true },
  });
  if (link?.state !== "ACTIVE") throw new Fenced();
  versions.A += 1;
  versions.B += 1;
}

/** The pair's owner who turned it on is still an active owner, as assertApprover checks. */
async function ownerActive(tx: Tx, automation: PairAutomation, pair: StorePair) {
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

/** What this pass has learned and must save in its next fenced transaction. */
type Pending = {
  base: Record<Side, Base>;
  tags: Map<string, boolean>;
  rejectedClear: Record<Side, Set<string>>;
  closes: { id: string; status: "APPLIED" | "NOT_APPLIED" }[];
  marks: { intentId: string; field: string; landed: boolean | "unknown" }[];
  /** Pins set, or removed (null), by key in a side's `rejected` map. */
  pins: Record<Side, Map<string, RejectedEntry | null>>;
  /** Values never sent, recorded as refused: written to `to`, from the other side. */
  rejectAdd: { to: Side; field: string; values: Values; message: string }[];
};
type Values = Record<Side, unknown>;
const emptyPending = (): Pending => ({
  base: { A: {}, B: {} },
  tags: new Map(),
  rejectedClear: { A: new Set(), B: new Set() },
  closes: [],
  marks: [],
  pins: { A: new Map(), B: new Map() },
  rejectAdd: [],
});
const entryFor = (values: Values, to: Side, now: Date): RejectedEntry => ({
  sourceHash: hash(values[otherSide(to)]),
  targetHash: hash(values[to]),
  at: now.toISOString(),
});

type State = {
  ctx: Context;
  versions: Record<Side, number>;
  base: Record<Side, Base>;
  tagBase: string[];
  rejected: Record<Side, Rejected>;
  reads: Partial<Record<Side, LiveProduct | null>>;
  pending: Pending;
  /** Kinds refused this pass, as kind:side, and units already reserved. */
  refused: Set<string>;
  reserved: Set<string>;
  /** Something waits for a person or a stopped side: the dirty rows stay unprocessed. */
  leftWaiting: boolean;
  lastWrite: Partial<Record<Side, Date>>;
  staleAccepted: Side[];
  renew: () => Promise<void>;
  /** CHANGED_FIELDS keys this link already counts for in the guard's window. */
  counted: Set<string>;
  /** Undo found what its hold left unwritten, still standing, and rebased it. */
  undoApplied: boolean;
  /** Mutations not sent for lack of writing mode, all recorded at the end (WOULD_WRITE). */
  wouldWrite: Record<string, unknown>[];
  wouldReason?: string;
};

/** Applies what the pass learned, inside a fenced transaction. */
async function savePending(tx: Tx, state: State, now: Date) {
  const { pending, ctx } = state;
  const data: Partial<Record<Side, Prisma.LinkSideUpdateManyMutationInput>> =
    {};
  const observing = ctx.automation.status === "OBSERVING";
  for (const side of SIDES) {
    const moves = pending.base[side];
    const clears = pending.rejectedClear[side];
    const pins = pending.pins[side];
    const adds = pending.rejectAdd.filter((item) => item.to === side);
    if (
      !Object.keys(moves).length &&
      !clears.size &&
      !pins.size &&
      !adds.length
    )
      continue;
    if (observing) continue;
    state.base[side] = { ...state.base[side], ...moves };
    for (const field of clears) delete state.rejected[side][field];
    for (const [key, pin] of pins)
      if (pin) state.rejected[side][key] = pin;
      else delete state.rejected[side][key];
    for (const item of adds)
      state.rejected[side][item.field] = {
        ...entryFor(item.values, side, now),
        message: item.message,
      };
    data[side] = {
      base: json(state.base[side]),
      rejected: json(state.rejected[side]),
    };
  }
  await fence(tx, ctx, state.versions, data);
  if (pending.tags.size && ctx.automation.status !== "OBSERVING") {
    const tags = new Set(state.tagBase);
    for (const [tag, present] of pending.tags)
      if (present) tags.add(tag);
      else tags.delete(tag);
    state.tagBase = [...tags].sort();
    await tx.productMapping.update({
      where: { id: ctx.link.id },
      data: { tagBase: state.tagBase },
    });
  }
  for (const close of pending.closes)
    await tx.writeIntent.updateMany({
      where: { id: close.id, status: "PENDING" },
      data: { status: close.status, resolvedAt: now },
    });
  await markOverwrites(tx, ctx, pending.marks);
  for (const side of SIDES)
    for (const field of pending.rejectedClear[side])
      await tx.syncConflict.updateMany({
        where: {
          workspaceId: ctx.link.workspaceId,
          code: "FIELD_REJECTED",
          status: "OPEN",
          resourceId: ctx.link.id,
          field,
          details: { path: ["side"], equals: side },
        },
        data: { status: "RESOLVED", resolvedAt: now, resolution: "AUTO" },
      });
  // A value never sent shows in Needs a look as a field that could not be written.
  if (!observing)
    for (const { to, field, values, message } of pending.rejectAdd)
      await tx.syncConflict.create({
        data: {
          workspaceId: ctx.link.workspaceId,
          jobId: ctx.job.id,
          code: "FIELD_REJECTED",
          resourceId: ctx.link.id,
          field,
          sourceValue: json(values.A),
          targetValue: json(values.B),
          details: json({ side: to, link: ctx.link.id, message }),
        },
      });
  state.pending = emptyPending();
}

/** Sets `landed` on the overwrite rows an intent logged. */
async function markOverwrites(
  tx: Tx,
  ctx: Context,
  marks: Pending["marks"],
) {
  for (const mark of marks) {
    const rows = await tx.syncConflict.findMany({
      where: {
        workspaceId: ctx.link.workspaceId,
        code: "AUTO_OVERWRITE",
        field: mark.field,
        details: { path: ["intentId"], equals: mark.intentId },
      },
    });
    for (const row of rows)
      await tx.syncConflict.update({
        where: { id: row.id },
        data: {
          details: {
            ...(row.details as Record<string, unknown>),
            landed: mark.landed,
          } as Prisma.InputJsonObject,
        },
      });
  }
}

type IntentSent = {
  fields?: Partial<ProductFields>;
  tagsAdd?: string[];
  tagsRemove?: string[];
};
type IntentPrevious = {
  fields?: Partial<ProductFields>;
  other?: Partial<ProductFields>;
};
const sentOf = (intent: WriteIntent) => (intent.sent ?? {}) as IntentSent;
const previousOf = (intent: WriteIntent) =>
  (intent.previousBase ?? {}) as IntentPrevious;

/**
 * An intent whose outcome is unknown, resolved by this pass's read of its side (5.4
 * Uncertain outcome). Per field: live equals sent, ignoring whitespace: landed, both
 * bases move. Live equals the previous base: not applied. Neither: a person's change or
 * a normaliser, nobody can tell, so the bases stay and the value is carried. The intent
 * is then closed and never resolved again.
 */
function resolveIntent(state: State, intent: WriteIntent) {
  const side = intent.side as Side;
  const live = state.reads[side];
  if (!live) return;
  const other = otherSide(side);
  const sent = sentOf(intent);
  const previous = previousOf(intent);
  let landed = false;
  for (const [name, value] of Object.entries(sent.fields ?? {})) {
    const field = name as ProductField;
    const now = live.fields[field];
    let outcome: boolean | "unknown";
    if (sameIgnoringWhitespace(now, value ?? null)) {
      outcome = true;
      landed = true;
      state.pending.base[side][field] = now;
      state.pending.base[other][field] =
        previous.other?.[field] !== undefined ? previous.other[field] : value;
    } else if (sameValue(field, now, previous.fields?.[field] ?? null))
      outcome = false;
    else outcome = "unknown";
    state.pending.marks.push({ intentId: intent.id, field, landed: outcome });
  }
  for (const tag of sent.tagsAdd ?? [])
    if (live.tags.includes(tag)) {
      landed = true;
      state.pending.tags.set(tag, true);
    }
  for (const tag of sent.tagsRemove ?? [])
    if (!live.tags.includes(tag)) {
      landed = true;
      state.pending.tags.set(tag, false);
    }
  state.pending.closes.push({
    id: intent.id,
    status: landed ? "APPLIED" : "NOT_APPLIED",
  });
}

/** The base a side compares with, after what this pass has already learned. */
const currentBase = (state: State, side: Side): Base => ({
  ...state.base[side],
  ...state.pending.base[side],
});
const currentTagBase = (state: State) => {
  const tags = new Set(state.tagBase);
  for (const [tag, present] of state.pending.tags)
    if (present) tags.add(tag);
    else tags.delete(tag);
  return [...tags].sort();
};

/**
 * This side still holds the value a refused or never-sent write recorded, as its source
 * or as its target: no change to carry, so its echo reads nothing more. Should the other
 * side's value have moved, that side's own dirty row brings the pass that decides again.
 */
function standsRejected(state: State, side: Side, key: string, value: unknown) {
  const own = state.rejected[side][key],
    other = state.rejected[otherSide(side)][key];
  return own?.targetHash === hash(value) || other?.sourceHash === hash(value);
}

function differsFromBase(state: State, side: Side) {
  const live = state.reads[side];
  if (!live) return false;
  const base = currentBase(state, side);
  if (
    PRODUCT_FIELD_NAMES.some(
      (field) =>
        !sameValue(field, live.fields[field], base[field] ?? null) &&
        !standsRejected(state, side, field, live.fields[field]),
    )
  )
    return true;
  const tags = new Set(currentTagBase(state));
  const own = new Set(live.tags);
  return [...new Set([...tags, ...own])].some(
    (tag) =>
      own.has(tag) !== tags.has(tag) &&
      !standsRejected(state, side, `tag:${tag}`, own.has(tag)),
  );
}

type Outcome = "ok" | typeof STOPPED;

/**
 * Reads these sides live, each with its own store's token. A store that answers for
 * another stops everything from that side; a read older than the side's own last write
 * is retried; a missing product is confirmed by `nodes` and goes to DELETE_HELD.
 */
async function readSides(
  state: State,
  sides: Side[],
): Promise<Outcome | "gone"> {
  const { ctx } = state;
  for (const side of sides) {
    let live: LiveProduct | null;
    try {
      live = await readProductCore(
        shopOfSide(ctx.pair, side),
        ctx.gids[side],
      );
    } catch (error) {
      if (error instanceof ShopMismatch) return stopSide(state, side, error);
      throw error;
    }
    state.reads[side] = live;
    if (!live) continue;
    const lastWrite = ctx.rows[side].lastWriteUpdatedAt;
    if (
      lastWrite &&
      live.updatedAt &&
      wholeSeconds(live.updatedAt) < wholeSeconds(lastWrite)
    ) {
      const tries = ctx.payload.staleTries ?? 0;
      if (tries < STALE_TRIES)
        return reschedule(ctx, STALE_RETRY_MS, "STALE_READ", {
          staleTries: tries + 1,
        });
      // The relation of the two times is undocumented: never retry forever. The read
      // is accepted and logged, as Observe 3 does (5.4).
      state.staleAccepted.push(side);
      await prisma.auditEvent.create({
        data: {
          actor: "system:pass",
          shopDomain: shopOfSide(ctx.pair, side),
          workspaceId: ctx.link.workspaceId,
          action: "STALE_READ_ACCEPTED",
          resourceType: "ProductMapping",
          resourceId: ctx.link.id,
          details: {
            side,
            readUpdatedAt: live.updatedAt,
            lastWriteUpdatedAt: lastWrite.toISOString(),
            tries,
          },
        },
      });
    }
  }
  for (const side of sides)
    if (state.reads[side] === null) {
      const result = await gone(state, side);
      return result === "ok" ? "gone" : result;
    }
  return "ok";
}

async function stopSide(state: State, side: Side, error: ShopMismatch) {
  const { ctx } = state;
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
  return endWith(ctx, "SHOP_MISMATCH", { side, answeredFor: error.answeredFor });
}

/**
 * A product missing on one side (5.5 stage 1): proven gone by `nodes` with that store's
 * own token, the link enters the delete flow (delete-flow.server.ts), which waits out the
 * grace and decides at the due time. In OBSERVING it only logs WOULD_DELETE.
 */
async function gone(state: State, side: Side): Promise<Outcome> {
  const { ctx } = state;
  const holds = readHolds(ctx.automation.holds);
  if (sideStopped(holds, side))
    return endWith(ctx, "SIDE_STOPPED", { side });
  let proven: boolean;
  try {
    proven = await productGone(shopOfSide(ctx.pair, side), ctx.gids[side]);
  } catch (error) {
    if (error instanceof ShopMismatch) return stopSide(state, side, error);
    throw error;
  }
  if (!proven) {
    const tries = ctx.payload.staleTries ?? 0;
    if (tries < STALE_TRIES)
      return reschedule(ctx, STALE_RETRY_MS, "READ_LAG", {
        staleTries: tries + 1,
      });
    return endWith(ctx, "READ_LAG", { side });
  }
  if (ctx.automation.status === "OBSERVING")
    return endWith(ctx, "WOULD_DELETE", {
      side,
      gid: ctx.gids[side],
      version: ctx.versionTag,
    });
  try {
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      await fence(tx, ctx, state.versions);
      // ---- Package 7: the delete flow takes the gone product here (5.5 stage 1). ----
      await deleteSeen(
        tx,
        {
          automationId: ctx.automation.id,
          pair: ctx.pair,
          link: ctx.link,
          side,
          bases: { A: currentBase(state, "A"), B: currentBase(state, "B") },
          tagBase: currentTagBase(state),
          trigger: ctx.trigger,
          actor: "system:pass",
        },
        now,
      );
      // ---- End of package 7's hunk. ----
      await markProcessed(tx, ctx);
    });
  } catch (error) {
    if (error instanceof Fenced) return reschedule(ctx, 1000, "FENCED");
    throw error;
  }
  return "ok";
}

async function markProcessed(tx: Tx, ctx: Context) {
  for (const side of SIDES) {
    const row = ctx.dirty[side];
    if (!row) continue;
    await tx.$executeRaw`UPDATE "DirtyResource"
      SET "processedVersion" = GREATEST("processedVersion", ${row.version})
      WHERE id = ${row.id}`;
  }
}

type Planned = {
  to: Side;
  from: Side;
  fields: Partial<ProductFields>;
  overwrites: {
    field: ProductField;
    winner: Side;
    tie: boolean;
    times: Record<Side, string | null>;
    pinned?: boolean;
  }[];
  tagsAdd: string[];
  tagsRemove: string[];
};

/**
 * Whether a refused value still stands: neither side's value has changed since. It
 * stands in either direction, so the app's own writes to one store, which move its
 * updatedAt, cannot turn the same two values into a write the other way.
 */
function stillRejected(state: State, field: string, values: Values) {
  let stands = false;
  for (const to of SIDES) {
    const entry = state.rejected[to][field];
    if (!entry) continue;
    if (
      entry.sourceHash === hash(values[otherSide(to)]) &&
      entry.targetHash === hash(values[to])
    )
      stands = true;
    else state.pending.rejectedClear[to].add(field);
  }
  return stands;
}

/** This side's pin for a field or `tag:<tag>`, with what this pass changed applied. */
function pinOf(state: State, to: Side, key: string) {
  const pending = state.pending.pins[to].get(PIN + key);
  return pending === null ? undefined : (pending ?? state.rejected[to][PIN + key]);
}
const pinStands = (state: State, to: Side, key: string, values: Values) => {
  const pin = pinOf(state, to, key);
  return (
    !!pin &&
    pin.sourceHash === hash(values[otherSide(to)]) &&
    pin.targetHash === hash(values[to])
  );
};
/** The winner a guard hold pinned, while both values stand; a pin whose values moved goes. */
function pinnedWinner(state: State, key: string, values: Values) {
  let winner: Side | null = null;
  for (const to of SIDES) {
    if (!pinOf(state, to, key)) continue;
    if (pinStands(state, to, key, values)) winner = otherSide(to);
    else state.pending.pins[to].set(PIN + key, null);
  }
  return winner;
}
const tagValues = (live: Record<Side, LiveProduct>, tag: string): Values => ({
  A: live.A.tags.includes(tag),
  B: live.B.tags.includes(tag),
});
const pinnedTags = (state: State, side: Side) =>
  Object.keys(state.rejected[side])
    .filter((key) => key.startsWith(`${PIN}tag:`))
    .map((key) => key.slice(`${PIN}tag:`.length));

/** The decisions for every field and tag (5.4 Decision and the tag row). */
function plan(state: State) {
  const { ctx } = state;
  const live = { A: state.reads.A!, B: state.reads.B! };
  const holds = readHolds(ctx.automation.holds);
  const origin: Side = ctx.automation.originSide === "B" ? "B" : "A";
  const planned: Record<Side, Planned> = {
    A: { to: "A", from: "B", fields: {}, overwrites: [], tagsAdd: [], tagsRemove: [] },
    B: { to: "B", from: "A", fields: {}, overwrites: [], tagsAdd: [], tagsRemove: [] },
  };
  const choice = ctx.payload.choice;
  // Undo (section 11): the held side loses, as the manual link takes its bases (5.1),
  // for exactly what its hold left unwritten (the pins on the other side), and only
  // while both values still stand: an edit made after the click is a change of its own.
  // The pin goes in the same fenced transaction as the bases, so it applies once.
  if (choice?.action === "UNDO") {
    const held = choice.side,
      winner = otherSide(held);
    for (const field of KIND_FIELDS[choice.kind] ?? []) {
      const values = { A: live.A.fields[field], B: live.B.fields[field] };
      if (!pinStands(state, winner, field, values)) continue;
      state.pending.base[held][field] = live[held].fields[field];
      state.pending.base[winner][field] = live[held].fields[field];
      state.pending.pins[winner].set(PIN + field, null);
      state.undoApplied = true;
    }
    if (choice.kind === "CHANGED_FIELDS")
      for (const tag of pinnedTags(state, winner)) {
        const values = tagValues(live, tag);
        if (!pinStands(state, winner, `tag:${tag}`, values)) continue;
        state.pending.tags.set(tag, live[held].tags.includes(tag));
        state.pending.pins[winner].set(`${PIN}tag:${tag}`, null);
        state.undoApplied = true;
      }
  }
  for (const side of SIDES)
    for (const tag of pinnedTags(state, side))
      pinnedWinner(state, `tag:${tag}`, tagValues(live, tag));
  for (const field of PRODUCT_FIELD_NAMES) {
    const base = { A: currentBase(state, "A"), B: currentBase(state, "B") };
    const values = { A: live.A.fields[field], B: live.B.fields[field] };
    const decision = decideField({
      field,
      base: { A: base.A[field] ?? null, B: base.B[field] ?? null },
      live: values,
      updatedAt: { A: live.A.updatedAt, B: live.B.updatedAt },
      originSide: origin,
      pinned: pinnedWinner(state, field, values),
    });
    if (decision.kind === "same-edit") {
      state.pending.base.A[field] = live.A.fields[field];
      state.pending.base.B[field] = live.B.fields[field];
      continue;
    }
    if (decision.kind !== "write") continue;
    if (sideStopped(holds, decision.from)) {
      state.leftWaiting = true;
      continue;
    }
    if (stillRejected(state, field, values)) continue;
    // Removing a category is not documented for productUpdate: never sent until T8
    // settles it, and recorded as a value that could not be written, so it is not
    // decided again and shows in Needs a look.
    if (field === "categoryId" && decision.value === null) {
      state.pending.rejectAdd.push({
        to: decision.to,
        field,
        values,
        message: CATEGORY_REMOVAL,
      });
      continue;
    }
    const target = planned[decision.to];
    target.fields[field] = decision.value;
    if (decision.overwrite)
      target.overwrites.push({
        field,
        winner: decision.overwrite.winner,
        tie: decision.overwrite.tie,
        times: decision.overwrite.times,
        ...(decision.overwrite.pinned ? { pinned: true } : {}),
      });
  }
  const tags = mergeTags(currentTagBase(state), {
    A: live.A.tags,
    B: live.B.tags,
  });
  for (const { tag, present } of tags.agreed) state.pending.tags.set(tag, present);
  for (const to of SIDES) {
    const from = otherSide(to);
    if (
      (tags.add[to].length || tags.remove[to].length) &&
      sideStopped(holds, from)
    ) {
      state.leftWaiting = true;
      continue;
    }
    const keep = (tag: string) =>
      !stillRejected(state, `tag:${tag}`, tagValues(live, tag));
    planned[to].tagsAdd = tags.add[to].filter(keep);
    planned[to].tagsRemove = tags.remove[to].filter(keep);
  }
  return planned;
}

type Mutation = (
  | { kind: "fields"; fields: Partial<ProductFields>; overwrites: Planned["overwrites"] }
  | { kind: "tagsAdd"; tags: string[] }
  | { kind: "tagsRemove"; tags: string[] }
) & {
  /** A part of a refused multi-field write: the intent it was split from (5.4). */
  from?: string;
};

/** The guard units a mutation needs (section 11), by the side whose change it carries. */
function reservationsFor(state: State, to: Side, mutation: Mutation) {
  // A part of a split write: the write it was split from reserved its units once.
  if (mutation.from) return [];
  const from = otherSide(to);
  const list: Reservation[] = [];
  const changed = holdKey("CHANGED_FIELDS", from);
  // Products with changed fields: a link counts once per window, however often it is
  // edited, and a link counted already still waits while the kind is held.
  if (!state.reserved.has(changed))
    list.push({
      kind: "CHANGED_FIELDS",
      side: from,
      units: state.counted.has(changed) ? 0 : 1,
    });
  if (mutation.kind === "fields") {
    const status = mutation.fields.status;
    if (
      status !== undefined &&
      status !== "ACTIVE" &&
      state.reads[to]?.fields.status === "ACTIVE"
    )
      list.push({ kind: "STATUS_AWAY", side: from, units: 1 });
    if (mutation.overwrites.length)
      list.push({
        kind: "AUTO_OVERWRITES",
        side: from,
        units: mutation.overwrites.length,
      });
  }
  const choice = state.ctx.payload.choice;
  // Undo writes the held kind back into the held store as the owner chose: it reserves
  // nothing for that. A change from the held store still counts, as does any write
  // of a pass whose Undo found nothing it held still standing.
  return list.filter(
    (item) =>
      !(
        choice?.action === "UNDO" &&
        state.undoApplied &&
        item.kind === choice.kind &&
        item.side === otherSide(choice.side)
      ),
  );
}

/** What remains of a mutation once refused kinds are dropped. */
function withoutRefused(state: State, to: Side, mutation: Mutation): Mutation | null {
  const from = otherSide(to);
  if (state.refused.has(holdKey("CHANGED_FIELDS", from))) return null;
  if (mutation.kind !== "fields") return mutation;
  const fields = { ...mutation.fields };
  let overwrites = mutation.overwrites;
  if (state.refused.has(holdKey("STATUS_AWAY", from)) && fields.status !== undefined && fields.status !== "ACTIVE")
    delete fields.status;
  if (state.refused.has(holdKey("AUTO_OVERWRITES", from))) {
    for (const item of overwrites) delete fields[item.field];
    overwrites = [];
  }
  overwrites = overwrites.filter((item) => fields[item.field] !== undefined);
  return Object.keys(fields).length ? { ...mutation, fields, overwrites } : null;
}

/** The fields or tags of a mutation that a guard refusal dropped, as `rejected` keys. */
function droppedKeys(mutation: Mutation, kept: Mutation | null) {
  if (mutation.kind === "fields")
    return Object.keys(mutation.fields).filter(
      (field) => !(kept?.kind === "fields" && field in kept.fields),
    );
  return kept ? [] : mutation.tags.map((tag) => `tag:${tag}`);
}

type Step1 =
  | { go: true; intent: WriteIntent; mutation: Mutation }
  | {
      go: false;
      reason: "WOULD_WRITE" | "OWNER_INACTIVE" | "LOOP" | "HELD" | "LEASE_LOST";
    };

/**
 * Every mutation, step 1 (5.4): one short transaction re-checks the job's lease, the
 * fence, the link, writing mode for the job's trigger (which covers pause and
 * OBSERVING), the switches, the owner who turned the pair on, the loop stop and the
 * guard; then inserts the intent and, with it, the overwrite rows, so a lost response
 * cannot lose the log.
 */
async function stepOne(
  state: State,
  to: Side,
  mutation: Mutation,
): Promise<Step1> {
  const { ctx } = state;
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const automation = await lockAutomation(tx, ctx.automation.id);
    ctx.automation = automation;
    // A worker whose lease lapsed, or was taken over, changes and sends nothing.
    const lease = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "SyncJob"
      WHERE id = ${ctx.job.id} AND status = 'RUNNING' AND "leaseOwner" = ${ctx.workerId}
        AND "leaseUntil" > ${now}::timestamp
      FOR UPDATE`;
    if (!lease.length) return { go: false, reason: "LEASE_LOST" } as const;
    const mode = jobMode(automation, writeGates(), {
      trigger: ctx.trigger,
      writes: true,
    });
    if (!mode.writing) return { go: false, reason: "WOULD_WRITE" } as const;
    if (!(await ownerActive(tx, automation, ctx.pair)))
      return { go: false, reason: "OWNER_INACTIVE" } as const;
    await savePending(tx, state, now);
    // The loop stop counts this link's intents of the last 10 minutes, since any resume.
    const resumed = await tx.syncConflict.findFirst({
      where: {
        workspaceId: ctx.link.workspaceId,
        code: "LOOP_SUSPECTED",
        resourceId: ctx.link.id,
        resolvedAt: { not: null },
      },
      orderBy: { resolvedAt: "desc" },
    });
    const since = new Date(
      Math.max(
        now.getTime() - LOOP_WINDOW_MS,
        resumed?.resolvedAt?.getTime() ?? 0,
      ),
    );
    const recent = await tx.writeIntent.findMany({
      where: { productMappingId: ctx.link.id, startedAt: { gte: since } },
    });
    const sentValues = (intent: {
      id: string;
      jobId: string | null;
      startedAt: Date;
      sent: IntentSent;
    }): SentValue[] =>
      Object.entries(intent.sent.fields ?? {}).map(([field, value]) => ({
        round: intent.jobId ?? intent.id,
        at: intent.startedAt,
        field,
        value,
      }));
    const upcoming =
      mutation.kind === "fields"
        ? { fields: mutation.fields }
        : { [mutation.kind]: mutation.tags };
    const history = [
      ...recent.flatMap((intent) =>
        sentValues({ ...intent, sent: sentOf(intent) }),
      ),
      ...sentValues({
        id: "next",
        jobId: ctx.job.id,
        startedAt: now,
        sent: upcoming,
      }),
    ];
    const rounds = new Set([
      ...recent.map((intent) => intent.jobId ?? intent.id),
      ctx.job.id,
    ]);
    if (
      loopSuspected(history) ||
      loopSuspected(
        [...rounds].map((round) => ({ round, at: now, field: "", value: round })),
      )
    ) {
      await tx.productMapping.update({
        where: { id: ctx.link.id },
        data: { state: "HELD", holdReason: "LOOP_SUSPECTED" },
      });
      await tx.syncConflict.create({
        data: {
          workspaceId: ctx.link.workspaceId,
          jobId: ctx.job.id,
          code: "LOOP_SUSPECTED",
          resourceId: ctx.link.id,
          details: { link: ctx.link.id, rounds: rounds.size },
        },
      });
      return { go: false, reason: "LOOP" } as const;
    }
    const from = otherSide(to);
    const changed = holdKey("CHANGED_FIELDS", from);
    if (!state.reserved.has(changed) && !state.counted.has(changed)) {
      // An intent of this link into this store inside the window: it is counted already.
      const [window] = guardWindows("CHANGED_FIELDS", { links: 0 });
      const counted = await tx.writeIntent.count({
        where: {
          productMappingId: ctx.link.id,
          side: to,
          kind: "FIELDS",
          startedAt: {
            gte: bucketStart(new Date(now.getTime() - window.windowMs)),
          },
        },
      });
      if (counted) state.counted.add(changed);
    }
    const refused = await reserveGuard(
      tx,
      {
        automation,
        pair: ctx.pair,
        reservations: reservationsFor(state, to, mutation),
        linkId: ctx.link.id,
      },
      now,
    );
    for (const key of refused) state.refused.add(key);
    state.reserved.add(changed);
    const kept = withoutRefused(state, to, mutation);
    if (refused.size) state.leftWaiting = true;
    const live = { A: state.reads.A!, B: state.reads.B! };
    // What the hold leaves unwritten is pinned with both values: the app's own writes
    // to this store meanwhile cannot turn the decision around, and Undo finds exactly
    // what was held.
    const held = droppedKeys(mutation, kept);
    for (const key of held) {
      const tag = key.startsWith("tag:") ? key.slice(4) : null;
      const values = tag
        ? tagValues(live, tag)
        : {
            A: live.A.fields[key as ProductField],
            B: live.B.fields[key as ProductField],
          };
      state.pending.pins[to].set(PIN + key, {
        ...entryFor(values, to, now),
        kind: [...state.refused]
          .filter((item) => item.endsWith(`:${from}`))
          .join(","),
      });
    }
    if (held.length) await savePending(tx, state, now);
    if (!kept) return { go: false, reason: "HELD" } as const;
    const base = currentBase(state, to);
    const sent: IntentSent =
      kept.kind === "fields"
        ? { fields: kept.fields }
        : { [kept.kind]: kept.tags };
    const previous: IntentPrevious =
      kept.kind === "fields"
        ? {
            fields: Object.fromEntries(
              Object.keys(kept.fields).map((field) => [
                field,
                base[field as ProductField] ?? null,
              ]),
            ),
            other: Object.fromEntries(
              Object.keys(kept.fields).map((field) => [
                field,
                live[from].fields[field as ProductField],
              ]),
            ),
          }
        : {};
    const intent = await tx.writeIntent.create({
      data: {
        productMappingId: ctx.link.id,
        side: to,
        shopDomain: shopOfSide(ctx.pair, to),
        kind: "FIELDS",
        sent: json(sent),
        previousBase: json(previous),
        jobId: ctx.job.id,
      },
    });
    if (kept.kind === "fields" && !passSabotage.overwriteLogAfterWrite) {
      // A part of a split write takes over the rows its refused write logged.
      const adopted = kept.from
        ? await adoptOverwrites(tx, ctx, kept.from, intent.id, kept.overwrites)
        : new Set<string>();
      await logOverwrites(
        tx,
        state,
        intent.id,
        kept.overwrites.filter((item) => !adopted.has(item.field)),
        now,
        null,
      );
    }
    return { go: true, intent, mutation: kept } as const;
  });
}

/** Moves a refused write's AUTO_OVERWRITE rows to the part that carries each field. */
async function adoptOverwrites(
  tx: Tx,
  ctx: Context,
  from: string,
  intentId: string,
  overwrites: Planned["overwrites"],
) {
  const adopted = new Set<string>();
  for (const item of overwrites) {
    const rows = await tx.syncConflict.findMany({
      where: {
        workspaceId: ctx.link.workspaceId,
        code: "AUTO_OVERWRITE",
        resourceId: ctx.link.id,
        field: item.field,
        details: { path: ["intentId"], equals: from },
      },
    });
    for (const row of rows) {
      await tx.syncConflict.update({
        where: { id: row.id },
        data: {
          details: {
            ...(row.details as Record<string, unknown>),
            intentId,
            landed: null,
          } as Prisma.InputJsonObject,
        },
      });
      adopted.add(item.field);
    }
  }
  return adopted;
}

/** AUTO_OVERWRITE rows: RESOLVED at insert, both values, both times, the winner. */
async function logOverwrites(
  tx: Tx,
  state: State,
  intentId: string,
  overwrites: Planned["overwrites"],
  now: Date,
  landed: boolean | null,
) {
  const { ctx } = state;
  const live = { A: state.reads.A!, B: state.reads.B! };
  for (const item of overwrites)
    await tx.syncConflict.create({
      data: {
        workspaceId: ctx.link.workspaceId,
        jobId: ctx.job.id,
        code: "AUTO_OVERWRITE",
        status: "RESOLVED",
        resolvedAt: now,
        resolution: "AUTO_NEWEST",
        resourceId: ctx.link.id,
        field: item.field,
        sourceValue: json(live.A.fields[item.field]),
        targetValue: json(live.B.fields[item.field]),
        details: json({
          baseA: currentBase(state, "A")[item.field] ?? null,
          baseB: currentBase(state, "B")[item.field] ?? null,
          timeA: item.times.A,
          timeB: item.times.B,
          clock: "APPROXIMATE",
          winner: item.winner,
          tie: item.tie,
          ...(item.pinned ? { pinned: true } : {}),
          link: ctx.link.id,
          variant: null,
          intentId,
          landed,
        }),
      },
    });
}

type Sent =
  | { ok: true; node: ProductNode & { tags?: string[] | null } }
  | { ok: false; message: string };

/** Every mutation, step 2: the call, no transaction open. */
async function send(state: State, to: Side, mutation: Mutation): Promise<Sent> {
  const { ctx } = state;
  const shop = shopOfSide(ctx.pair, to);
  const options = { trigger: ctx.trigger.trigger };
  type Answer = {
    product?: (ProductNode & { tags?: string[] | null }) | null;
    node?: (ProductNode & { tags?: string[] | null }) | null;
    userErrors?: { field?: string[] | null; message: string }[];
  };
  let answer: Answer | undefined;
  if (mutation.kind === "fields") {
    const body = await shopifyRequest<{ productUpdate: Answer }>(
      shop,
      PRODUCT_FIELDS_MUTATION,
      {
        product: productUpdateInput(
          ctx.gids[to],
          mutation.fields,
          state.reads[to]!.fields,
        ),
      },
      options,
    );
    answer = body.productUpdate;
  } else {
    const body = await shopifyRequest<Record<string, Answer>>(
      shop,
      mutation.kind === "tagsAdd" ? TAGS_ADD_MUTATION : TAGS_REMOVE_MUTATION,
      { id: ctx.gids[to], tags: mutation.tags },
      options,
    );
    answer = body[mutation.kind];
  }
  const errors = answer?.userErrors ?? [];
  if (errors.length)
    return { ok: false, message: errors.map((e) => e.message).join("; ") };
  const node = answer?.product ?? answer?.node;
  if (!node || node.id !== ctx.gids[to])
    throw new SyncError(
      "UNKNOWN_OUTCOME",
      "Shopify's answer did not name the product written.",
      true,
      false,
    );
  return { ok: true, node };
}

/**
 * Every mutation, step 3 (5.4): the written side's base is the response's value where
 * the response selects the field, the other side's base its own value as read in this
 * pass; the intent is APPLIED and its overwrite rows landed. A response that differs
 * from what was sent logs READ_BACK_DIFFERS and is not an error. No read-back.
 */
async function stepThree(
  state: State,
  to: Side,
  mutation: Mutation,
  intent: WriteIntent,
  node: ProductNode & { tags?: string[] | null },
) {
  const { ctx } = state;
  const from = otherSide(to);
  const live = { A: state.reads.A!, B: state.reads.B! };
  let written = productFieldsOf(node);
  if (passSabotage.baseFromReadBack && mutation.kind === "fields") {
    const reread = await readProductCore(shopOfSide(ctx.pair, to), ctx.gids[to]);
    if (reread) written = reread.fields;
  }
  // A decision carried out needs its pin no more.
  const landed =
    mutation.kind === "fields"
      ? Object.keys(mutation.fields)
      : mutation.tags.map((tag) => `tag:${tag}`);
  for (const key of landed)
    for (const side of SIDES)
      if (pinOf(state, side, key)) state.pending.pins[side].set(PIN + key, null);
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    if (mutation.kind === "fields") {
      for (const [name, value] of Object.entries(mutation.fields)) {
        const field = name as ProductField;
        state.pending.base[to][field] = written[field];
        state.pending.base[from][field] = live[from].fields[field];
        if (!sameValue(field, written[field], value ?? null))
          await tx.syncConflict.create({
            data: {
              workspaceId: ctx.link.workspaceId,
              jobId: ctx.job.id,
              code: "READ_BACK_DIFFERS",
              status: "RESOLVED",
              resolvedAt: now,
              resourceId: ctx.link.id,
              field,
              details: json({ side: to, sent: value, stored: written[field] }),
            },
          });
      }
    } else
      for (const tag of mutation.tags)
        state.pending.tags.set(tag, mutation.kind === "tagsAdd");
    await savePending(tx, state, now);
    const updatedAt = node.updatedAt ? new Date(node.updatedAt) : null;
    if (updatedAt) {
      await tx.linkSide.update({
        where: { id: ctx.rows[to].id },
        data: { lastWriteUpdatedAt: updatedAt },
      });
      state.lastWrite[to] = updatedAt;
    }
    await tx.writeIntent.update({
      where: { id: intent.id },
      data: { status: "APPLIED", resolvedAt: now },
    });
    if (mutation.kind === "fields") {
      if (passSabotage.overwriteLogAfterWrite)
        await logOverwrites(tx, state, intent.id, mutation.overwrites, now, true);
      else
        await markOverwrites(
          tx,
          ctx,
          mutation.overwrites.map((item) => ({
            intentId: intent.id,
            field: item.field,
            landed: true,
          })),
        );
    }
    await tx.auditEvent.create({
      data: {
        actor: "system:pass",
        shopDomain: shopOfSide(ctx.pair, to),
        workspaceId: ctx.link.workspaceId,
        action: "SYNC_RESOURCE_APPLIED",
        resourceType: "ProductMapping",
        resourceId: ctx.link.id,
        details: json(
          mutation.kind === "fields"
            ? {
                side: to,
                fields: Object.fromEntries(
                  Object.entries(mutation.fields).map(([field, after]) => [
                    field,
                    { before: live[to].fields[field as ProductField], after },
                  ]),
                ),
              }
            : { side: to, [mutation.kind]: mutation.tags },
        ),
      },
    });
  });
}

/**
 * A refused write (5.4 Rejected values). A product the refusal turns out to be gone
 * from goes to DELETE_HELD. Otherwise a multi-field write is split into single fields
 * once; a single bad field keeps its base, is recorded in `LinkSide.rejected` and opens
 * FIELD_REJECTED, and is skipped until either side's value changes.
 */
async function refused(
  state: State,
  to: Side,
  mutation: Mutation,
  intent: WriteIntent,
  message: string,
  split: boolean,
): Promise<Outcome> {
  const { ctx } = state;
  let isGone: boolean;
  try {
    isGone = await productGone(shopOfSide(ctx.pair, to), ctx.gids[to]);
  } catch (error) {
    if (error instanceof ShopMismatch) return stopSide(state, to, error);
    throw error;
  }
  // Each part carries the refused intent: it takes over that intent's overwrite rows and
  // reserves no guard unit again.
  const parts: Mutation[] =
    mutation.kind === "fields"
      ? Object.keys(mutation.fields).map((name) => ({
          kind: "fields",
          fields: { [name]: mutation.fields[name as ProductField] },
          overwrites: mutation.overwrites.filter((item) => item.field === name),
          from: intent.id,
        }))
      : mutation.tags.map((tag) => ({
          kind: mutation.kind,
          tags: [tag],
          from: intent.id,
        }));
  const single = parts.length === 1;
  const live = { A: state.reads.A!, B: state.reads.B! };
  const from = otherSide(to);
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.writeIntent.update({
      where: { id: intent.id },
      data: { status: "NOT_APPLIED", resolvedAt: now },
    });
    if (mutation.kind === "fields")
      await markOverwrites(
        tx,
        ctx,
        mutation.overwrites.map((item) => ({
          intentId: intent.id,
          field: item.field,
          landed: false,
        })),
      );
    if (isGone || !(single || split)) return;
    const name =
      mutation.kind === "fields"
        ? Object.keys(mutation.fields)[0]
        : `tag:${mutation.tags[0]}`;
    const values =
      mutation.kind === "fields"
        ? {
            A: live.A.fields[name as ProductField],
            B: live.B.fields[name as ProductField],
          }
        : {
            A: live.A.tags.includes(mutation.tags[0]),
            B: live.B.tags.includes(mutation.tags[0]),
          };
    state.rejected[to][name] = {
      sourceHash: hash(values[from]),
      targetHash: hash(values[to]),
      message: message.slice(0, 500),
      at: now.toISOString(),
    };
    await fence(tx, ctx, state.versions, {
      [to]: { rejected: json(state.rejected[to]) },
    });
    await tx.syncConflict.create({
      data: {
        workspaceId: ctx.link.workspaceId,
        jobId: ctx.job.id,
        code: "FIELD_REJECTED",
        resourceId: ctx.link.id,
        field: name,
        sourceValue: json(values.A),
        targetValue: json(values.B),
        details: json({ side: to, link: ctx.link.id, message }),
      },
    });
  });
  if (isGone) return gone(state, to);
  if (single || split) return "ok";
  for (const part of parts) {
    // Up to 9 parts of up to 25 s each, against a 120 s lease: renewed before each.
    await state.renew();
    const result = await mutate(state, to, part, true);
    if (result !== "ok") return result;
  }
  return "ok";
}

/** One mutation through the three steps of Every mutation. */
async function mutate(
  state: State,
  to: Side,
  mutation: Mutation,
  split = false,
): Promise<Outcome> {
  const { ctx } = state;
  /** The outcome is unknown: the intent stays PENDING and the next pass resolves it. RETRY, never HELD. */
  const sendOrRetry = async (work: Mutation) => {
    try {
      return await send(state, to, work);
    } catch (error) {
      if (error instanceof SyncError && error.uncertain)
        throw new SyncError(error.code, error.message, true, false);
      throw error;
    }
  };
  // Without writing mode, every mutation the pass would send is recorded, none is sent,
  // and the pass stops before its last transaction (runPass).
  const would = () =>
    state.wouldWrite.push({
      side: to,
      ...(mutation.kind === "fields"
        ? { fields: mutation.fields }
        : { [mutation.kind]: mutation.tags }),
    });
  if (state.wouldWrite.length) {
    would();
    return "ok";
  }
  const early = passSabotage.sendBeforeIntent
    ? await sendOrRetry(mutation)
    : undefined;
  await passHooks.effect?.("before-intent");
  const one = await stepOne(state, to, mutation);
  if (!one.go) {
    if (one.reason === "WOULD_WRITE" || one.reason === "OWNER_INACTIVE") {
      state.wouldReason = one.reason;
      would();
      return "ok";
    }
    // The job is no longer this worker's: whoever holds it runs the pass again.
    if (one.reason === "LEASE_LOST") return STOPPED;
    if (one.reason === "LOOP") return endWith(ctx, "LOOP_SUSPECTED", {});
    return "ok";
  }
  await passHooks.effect?.("intent-committed");
  const answer = early ?? (await sendOrRetry(one.mutation));
  await passHooks.effect?.("mutation-returned");
  if (!answer.ok)
    return refused(state, to, one.mutation, one.intent, answer.message, split);
  await stepThree(state, to, one.mutation, one.intent, answer.node);
  await passHooks.effect?.("bases-committed");
  return "ok";
}

/** The pass's last fenced transaction: what it learned, its reads, and its dirty rows. */
async function finish(state: State) {
  const { ctx } = state;
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await savePending(tx, state, now);
    for (const side of SIDES) {
      const read = state.reads[side];
      if (!read?.updatedAt) continue;
      const seen = new Date(read.updatedAt);
      const wrote = state.lastWrite[side];
      await tx.linkSide.update({
        where: { id: ctx.rows[side].id },
        data: {
          // Only from a read: a write's updatedAt can cover a person's concurrent edit
          // to other fields, which the changed sweep must still find.
          lastReadUpdatedAt: seen,
          // A stale read accepted after its tries: the two times must not cause
          // the same retries on every later pass.
          ...(state.staleAccepted.includes(side) && !wrote
            ? { lastWriteUpdatedAt: null }
            : {}),
        },
      });
    }
    if (!state.leftWaiting) await markProcessed(tx, ctx);
  });
}

// ---- Package 6: what the image step (image-pass.server.ts) uses of this pass ----

/**
 * The loop stop for writes outside stepOne (5.4 Loop stop): the round count, and one image
 * value flipping 3 times, as for fields. `sent` is the image write about to go.
 */
async function roundsExceeded(
  tx: Tx,
  ctx: Context,
  now: Date,
  sent?: Record<string, unknown>,
) {
  const resumed = await tx.syncConflict.findFirst({
    where: {
      workspaceId: ctx.link.workspaceId,
      code: "LOOP_SUSPECTED",
      resourceId: ctx.link.id,
      resolvedAt: { not: null },
    },
    orderBy: { resolvedAt: "desc" },
  });
  const since = new Date(
    Math.max(now.getTime() - LOOP_WINDOW_MS, resumed?.resolvedAt?.getTime() ?? 0),
  );
  const recent = await tx.writeIntent.findMany({
    where: { productMappingId: ctx.link.id, startedAt: { gte: since } },
    select: { id: true, jobId: true, kind: true, sent: true, startedAt: true },
  });
  const rounds = new Set([...recent.map((i) => i.jobId ?? i.id), ctx.job.id]);
  // An image write's value: field `op:rowId` (or `op:variantRow`), value its value,
  // target order or media.
  const imageValue = (
    round: string,
    at: Date,
    raw: unknown,
  ): SentValue[] => {
    const image = (raw ?? {}) as Record<string, unknown>;
    const value =
      image.value !== undefined ? image.value : image.target !== undefined ? image.target : image.media;
    if (typeof image.op !== "string" || value === undefined) return [];
    const of = image.rowId ?? image.variantRow;
    return [{ round, at, field: of ? `${image.op}:${String(of)}` : image.op, value }];
  };
  const flips = [
    ...recent
      .filter((intent) => intent.kind === "MEDIA")
      .flatMap((intent) => imageValue(intent.jobId ?? intent.id, intent.startedAt, intent.sent)),
    ...(sent ? imageValue(ctx.job.id, now, sent) : []),
  ];
  if (rounds.size <= LOOP_ROUNDS && !loopSuspected(flips)) return false;
  await tx.productMapping.update({
    where: { id: ctx.link.id },
    data: { state: "HELD", holdReason: "LOOP_SUSPECTED" },
  });
  await tx.syncConflict.create({
    data: {
      workspaceId: ctx.link.workspaceId,
      jobId: ctx.job.id,
      code: "LOOP_SUSPECTED",
      resourceId: ctx.link.id,
      details: { link: ctx.link.id, rounds: rounds.size },
    },
  });
  return true;
}

/**
 * The image step's view of this pass: its bases and fence, Every mutation step 1's
 * checks (lease, writing mode, owner, loop), its guard reservations, its rejected
 * values and its would-write record, so an image write is fenced, gated and logged
 * exactly as a field write is.
 */
function passHandle(state: State): PassHandle {
  const { ctx } = state;
  return {
    job: ctx.job,
    trigger: ctx.trigger,
    link: ctx.link,
    pair: ctx.pair,
    gids: ctx.gids,
    linkSides: { ...ctx.rows },
    automation: () => ctx.automation,
    payload: () =>
      ctx.job.payload &&
      typeof ctx.job.payload === "object" &&
      !Array.isArray(ctx.job.payload)
        ? (ctx.job.payload as Record<string, unknown>)
        : {},
    updatedAt: (side) => state.reads[side]?.updatedAt ?? null,
    base: (side) => currentBase(state, side),
    stage: (side, key, value) => {
      state.pending.base[side][key] = value;
    },
    writeStep: (work, sent) =>
      prisma.$transaction(async (tx) => {
        const now = await databaseNow(tx);
        const automation = await lockAutomation(tx, ctx.automation.id);
        ctx.automation = automation;
        const lease = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "SyncJob"
          WHERE id = ${ctx.job.id} AND status = 'RUNNING' AND "leaseOwner" = ${ctx.workerId}
            AND "leaseUntil" > ${now}::timestamp
          FOR UPDATE`;
        if (!lease.length) return { go: false, reason: "LEASE_LOST" } as const;
        const mode = jobMode(automation, writeGates(), {
          trigger: ctx.trigger,
          writes: true,
        });
        if (!mode.writing) return { go: false, reason: "WOULD_WRITE" } as const;
        if (!(await ownerActive(tx, automation, ctx.pair)))
          return { go: false, reason: "OWNER_INACTIVE" } as const;
        await savePending(tx, state, now);
        if (await roundsExceeded(tx, ctx, now, sent))
          return { go: false, reason: "LOOP" } as const;
        return { go: true, value: await work(tx, now) } as const;
      }),
    fenced: (work) =>
      prisma.$transaction(async (tx) => {
        const now = await databaseNow(tx);
        await savePending(tx, state, now);
        return work(tx, now);
      }),
    guard: async (tx, to, extra, now, counts) => {
      const from = otherSide(to);
      const changed = holdKey("CHANGED_FIELDS", from);
      const list: Reservation[] = [];
      if (!state.reserved.has(changed)) {
        if (!state.counted.has(changed)) {
          const [window] = guardWindows("CHANGED_FIELDS", { links: 0 });
          const counted = await tx.writeIntent.count({
            where: {
              productMappingId: ctx.link.id,
              side: to,
              kind: { in: ["FIELDS", "MEDIA"] },
              startedAt: {
                gte: bucketStart(new Date(now.getTime() - window.windowMs)),
              },
            },
          });
          if (counted) state.counted.add(changed);
        }
        list.push({
          kind: "CHANGED_FIELDS",
          side: from,
          units: state.counted.has(changed) ? 0 : 1,
        });
      }
      list.push(...extra);
      const refused = await reserveGuard(
        tx,
        {
          automation: ctx.automation,
          pair: ctx.pair,
          reservations: list,
          linkId: ctx.link.id,
          counts,
        },
        now,
      );
      for (const key of refused) state.refused.add(key);
      state.reserved.add(changed);
      if (refused.size) state.leftWaiting = true;
      return [changed, ...extra.map((item) => holdKey(item.kind, item.side))].some(
        (key) => state.refused.has(key),
      );
    },
    wrote: async (tx, side, at) => {
      if (!at) return;
      const updatedAt = new Date(at);
      await tx.linkSide.update({
        where: { id: ctx.rows[side].id },
        data: { lastWriteUpdatedAt: updatedAt },
      });
      state.lastWrite[side] = updatedAt;
    },
    would: (entry, reason) => {
      state.wouldWrite.push(entry);
      if (reason) state.wouldReason = reason;
    },
    wouldPending: () => state.wouldWrite.length > 0,
    leaveWaiting: () => {
      state.leftWaiting = true;
    },
    sideStopped: (side) => sideStopped(readHolds(ctx.automation.holds), side),
    stillRejected: (key, values) => stillRejected(state, key, values),
    reject: (to, key, values, message) => {
      state.pending.rejectAdd.push({ to, field: key, values, message });
    },
    reschedule: (delayMs, code, patch) => reschedule(ctx, delayMs, code, patch),
    endWith: (code, details) => endWith(ctx, code, details),
    observing: () => ctx.automation.status === "OBSERVING",
  };
}

async function runPass(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  const ctx = await loadContext(job, workerId);
  // A pass acts only on an ACTIVE link with LinkSide rows; anything else ends it.
  if (!ctx || ctx.link.state !== "ACTIVE") {
    // Package 7: except that a waiting or deleting link with no live delete job gets one.
    if (job.linkId) await rearmDeletes(await databaseNow(), job.linkId);
    return;
  }
  const state: State = {
    ctx,
    versions: { A: ctx.rows.A.baseVersion, B: ctx.rows.B.baseVersion },
    base: { A: baseOf(ctx.rows.A), B: baseOf(ctx.rows.B) },
    tagBase: tagListOf(ctx.link.tagBase).sort(),
    rejected: { A: rejectedOf(ctx.rows.A), B: rejectedOf(ctx.rows.B) },
    reads: {},
    pending: emptyPending(),
    refused: new Set(),
    reserved: new Set(),
    leftWaiting: false,
    lastWrite: {},
    staleAccepted: [],
    renew,
    counted: new Set(),
    undoApplied: false,
    wouldWrite: [],
  };
  try {
    const intents = await prisma.writeIntent.findMany({
      where: { productMappingId: ctx.link.id, status: "PENDING", kind: "FIELDS" },
      orderBy: { startedAt: "asc" },
    });
    const dirtySide = (side: Side) =>
      !!ctx.dirty[side] &&
      ctx.dirty[side]!.version > ctx.dirty[side]!.processedVersion;
    let first = SIDES.filter(
      (side) =>
        ctx.payload.full ||
        ctx.payload.choice ||
        dirtySide(side) ||
        intents.some((intent) => intent.side === side),
    ) as Side[];
    if (!first.length) first = [...SIDES];
    const firstRead = await readSides(state, first);
    if (firstRead === "gone") return;
    if (firstRead !== "ok") return STOPPED;
    await renew();
    for (const intent of intents) resolveIntent(state, intent);
    // ---- Variants (package 5, variant-pass.server.ts) and images (package 6,
    // image-pass.server.ts), each read with the dirty sides ----
    const variants = variantSession(state);
    const images = imageStep(passHandle(state));
    await images.read(first);
    // The echo path: nothing differs from the base, so nothing is read or written more.
    if (
      !first.some((side) => differsFromBase(state, side)) &&
      !(await variants.differs(first)) &&
      !images.differs(first)
    ) {
      await finish(state);
      return;
    }
    const rest = SIDES.filter((side) => !first.includes(side));
    if (rest.length) {
      const result = await readSides(state, [...rest]);
      if (result === "gone") return;
      if (result !== "ok") return STOPPED;
      await images.read(rest);
      await renew();
    }
    if (!state.reads.A || !state.reads.B) return;
    const planned = plan(state);
    // ---- 5.4 write order: new variants and variant fields (package 5), then new
    // images (package 6), before the product's own fields ----
    const added = await variants.before();
    if (added !== "ok") return added === STOPPED ? STOPPED : undefined;
    if ((await images.adds()) === STOPPED) return STOPPED;
    for (const to of SIDES) {
      const work = planned[to];
      const mutations: Mutation[] = [];
      if (Object.keys(work.fields).length)
        mutations.push({
          kind: "fields",
          fields: work.fields,
          overwrites: work.overwrites,
        });
      if (work.tagsAdd.length)
        mutations.push({ kind: "tagsAdd", tags: work.tagsAdd });
      if (work.tagsRemove.length)
        mutations.push({ kind: "tagsRemove", tags: work.tagsRemove });
      for (const mutation of mutations) {
        const result = await mutate(state, to, mutation);
        if (result === STOPPED) return STOPPED;
        await renew();
        const link = await prisma.productMapping.findUnique({
          where: { id: ctx.link.id },
          select: { state: true },
        });
        if (link?.state !== "ACTIVE") return;
      }
    }
    // ---- Package 6: alt text, removal, image order, variant images (5.4 write order) ----
    if ((await images.rest()) === STOPPED) return STOPPED;
    // ---- Variants (package 5): removals last, then the structure compare ----
    const removed = await variants.after();
    if (removed !== "ok") return removed === STOPPED ? STOPPED : undefined;
    if (state.wouldWrite.length) {
      await stopBeforeWrite(
        ctx.job,
        ctx.workerId,
        json({
          reason: state.wouldReason,
          mutations: state.wouldWrite,
        }) as Prisma.InputJsonObject,
        ctx.versionTag,
      );
      return STOPPED;
    }
    await finish(state);
  } catch (error) {
    if (error instanceof Fenced) return reschedule(ctx, 1000, "FENCED");
    throw error;
  }
}

jobHandlers.PRODUCT_PASS = runPass;
// Package 6: MEDIA_FOLLOWUP for images a pass added (package 4 adds copies' polls).
jobHandlers.MEDIA_FOLLOWUP = runPassMediaFollowup;

export { runPass };

/** The pass's own steps, for the variant step (package 5) to run its mutations under. */
export const passInternals = {
  fence,
  Fenced,
  ownerActive,
  reschedule,
  endWith,
};
