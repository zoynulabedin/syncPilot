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
import { holdKey, readHolds, type GuardKind } from "../domain/guard-limits";
import { jobTrigger, type JobTrigger } from "../domain/job-operations";
import {
  PRODUCT_FIELDS_MUTATION,
  TAGS_ADD_MUTATION,
  TAGS_REMOVE_MUTATION,
} from "../domain/product-operations";
import {
  LOOP_WINDOW_MS,
  PRODUCT_FIELD_NAMES,
  decideField,
  loopSuspected,
  mergeTags,
  productFieldsOf,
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

type Tx = Prisma.TransactionClient;
const SIDES = ["A", "B"] as const;

/**
 * PRODUCT_PASS (WPAS-v2 5.4): one link's product fields and tags. A pass acts only on
 * an ACTIVE link with LinkSide rows. It resolves its open intents, reads the dirty
 * sides, and stops at once when nothing differs from the base (the echo of its own
 * write); otherwise it reads the other side, decides each field, reserves guard units
 * and writes, each mutation inside the three steps of "Every mutation". No transaction
 * stays open across a Shopify call. Variants (package 5) and images (package 6) join
 * here later; creates and deletes never happen in a pass: a gone product goes to
 * DELETE_HELD until package 7.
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
  effect?: (point: "intent-committed" | "mutation-returned" | "bases-committed") =>
    | void
    | Promise<void>;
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
type Rejected = Record<
  string,
  { sourceHash: string; targetHash: string; message: string; at: string }
>;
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
};
const emptyPending = (): Pending => ({
  base: { A: {}, B: {} },
  tags: new Map(),
  rejectedClear: { A: new Set(), B: new Set() },
  closes: [],
  marks: [],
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
};

/** Applies what the pass learned, inside a fenced transaction. */
async function savePending(tx: Tx, state: State, now: Date) {
  const { pending, ctx } = state;
  const data: Partial<Record<Side, Prisma.LinkSideUpdateManyMutationInput>> =
    {};
  for (const side of SIDES) {
    const moves = pending.base[side];
    const clears = pending.rejectedClear[side];
    if (!Object.keys(moves).length && !clears.size) continue;
    if (ctx.automation.status === "OBSERVING") continue;
    state.base[side] = { ...state.base[side], ...moves };
    for (const field of clears) delete state.rejected[side][field];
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

function differsFromBase(state: State, side: Side) {
  const live = state.reads[side];
  if (!live) return false;
  const base = currentBase(state, side);
  if (
    PRODUCT_FIELD_NAMES.some(
      (field) => !sameValue(field, live.fields[field], base[field] ?? null),
    )
  )
    return true;
  const tags = currentTagBase(state);
  return (
    JSON.stringify([...new Set(live.tags)].sort()) !== JSON.stringify(tags)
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
      // The relation of the two times is undocumented: never retry forever.
      state.staleAccepted.push(side);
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
 * A product missing on one side (5.5 stage 1, cut short until package 7): proven gone
 * by `nodes` with that store's own token, the link goes to DELETE_HELD. Nothing is
 * deleted in the other store. In OBSERVING it only logs WOULD_DELETE.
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
  const switches = writeGates();
  const approval =
    side === "A" ? ctx.automation.deleteAtoB : ctx.automation.deleteBtoA;
  try {
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      await fence(tx, ctx, state.versions);
      await tx.productMapping.update({
        where: { id: ctx.link.id },
        data: {
          state: "DELETE_HELD",
          deletedSide: side,
          deleteGatesOpenAtSeen: switches.DELETE && !!approval,
        },
      });
      await markProcessed(tx, ctx);
      await tx.auditEvent.create({
        data: {
          actor: "system:pass",
          shopDomain: shopOfSide(ctx.pair, side),
          workspaceId: ctx.link.workspaceId,
          action: "PRODUCT_DELETE_HELD",
          resourceType: "ProductMapping",
          resourceId: ctx.link.id,
          details: { side, gid: ctx.gids[side], seenAt: now.toISOString() },
        },
      });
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
  }[];
  tagsAdd: string[];
  tagsRemove: string[];
};

/** Whether a refused value still stands: neither side's value has changed since. */
function stillRejected(
  state: State,
  to: Side,
  field: string,
  values: Record<Side, unknown>,
) {
  const entry = state.rejected[to][field];
  if (!entry) return false;
  const from = otherSide(to);
  if (
    entry.sourceHash === hash(values[from]) &&
    entry.targetHash === hash(values[to])
  )
    return true;
  state.pending.rejectedClear[to].add(field);
  return false;
}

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
  // Undo (section 11): the held side loses, as the manual link takes its bases (5.1).
  if (choice?.action === "UNDO") {
    const held = choice.side,
      winner = otherSide(held);
    for (const field of KIND_FIELDS[choice.kind] ?? [])
      if (!sameValue(field, live.A.fields[field], live.B.fields[field])) {
        state.pending.base[held][field] = live[held].fields[field];
        state.pending.base[winner][field] = live[held].fields[field];
      }
    if (choice.kind === "CHANGED_FIELDS")
      for (const tag of new Set([...currentTagBase(state), ...live[held].tags]))
        state.pending.tags.set(tag, live[held].tags.includes(tag));
  }
  for (const field of PRODUCT_FIELD_NAMES) {
    const base = { A: currentBase(state, "A"), B: currentBase(state, "B") };
    const decision = decideField({
      field,
      base: { A: base.A[field] ?? null, B: base.B[field] ?? null },
      live: { A: live.A.fields[field], B: live.B.fields[field] },
      updatedAt: { A: live.A.updatedAt, B: live.B.updatedAt },
      originSide: origin,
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
    if (
      stillRejected(state, decision.to, field, {
        A: live.A.fields[field],
        B: live.B.fields[field],
      })
    )
      continue;
    // Removing a category is not documented for productUpdate: never sent, left different.
    if (field === "categoryId" && decision.value === null) continue;
    const target = planned[decision.to];
    target.fields[field] = decision.value;
    if (decision.overwrite)
      target.overwrites.push({
        field,
        winner: decision.overwrite.winner,
        tie: decision.overwrite.tie,
        times: decision.overwrite.times,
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
      !stillRejected(state, to, `tag:${tag}`, {
        [from]: live[from].tags.includes(tag),
        [to]: live[to].tags.includes(tag),
      } as Record<Side, unknown>);
    planned[to].tagsAdd = tags.add[to].filter(keep);
    planned[to].tagsRemove = tags.remove[to].filter(keep);
  }
  return planned;
}

type Mutation =
  | { kind: "fields"; fields: Partial<ProductFields>; overwrites: Planned["overwrites"] }
  | { kind: "tagsAdd"; tags: string[] }
  | { kind: "tagsRemove"; tags: string[] };

/** The guard units a mutation needs (section 11), by the side whose change it carries. */
function reservationsFor(state: State, to: Side, mutation: Mutation) {
  const from = otherSide(to);
  const list: Reservation[] = [];
  if (!state.reserved.has(holdKey("CHANGED_FIELDS", from)))
    list.push({ kind: "CHANGED_FIELDS", side: from, units: 1 });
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
  // Undo writes the held kind back as the owner chose: it reserves nothing for it.
  return list.filter(
    (item) => !(choice?.action === "UNDO" && item.kind === choice.kind),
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
  return Object.keys(fields).length ? { kind: "fields", fields, overwrites } : null;
}

type Step1 =
  | { go: true; intent: WriteIntent; mutation: Mutation }
  | { go: false; reason: "WOULD_WRITE" | "OWNER_INACTIVE" | "LOOP" | "HELD" };

/**
 * Every mutation, step 1 (5.4): one short transaction re-checks the fence, the link,
 * writing mode for the job's trigger (which covers pause and OBSERVING), the switches,
 * the owner who turned the pair on, the loop stop and the guard; then inserts the intent
 * and, with it, the overwrite rows, so a lost response cannot lose the log.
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
    state.reserved.add(holdKey("CHANGED_FIELDS", otherSide(to)));
    const kept = withoutRefused(state, to, mutation);
    if (refused.size) state.leftWaiting = true;
    if (!kept) return { go: false, reason: "HELD" } as const;
    const from = otherSide(to);
    const live = { A: state.reads.A!, B: state.reads.B! };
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
    if (kept.kind === "fields" && !passSabotage.overwriteLogAfterWrite)
      await logOverwrites(tx, state, intent.id, kept.overwrites, now, null);
    return { go: true, intent, mutation: kept } as const;
  });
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
          link: ctx.link.id,
          variant: null,
          intentId,
          landed,
        }),
      },
    });
}

/** The ProductUpdateInput for these fields: only what changed, handle with a redirect. */
function productInput(gid: string, fields: Partial<ProductFields>) {
  const input: Record<string, unknown> = { id: gid };
  for (const [name, value] of Object.entries(fields)) {
    const field = name as ProductField;
    if (field === "seoTitle" || field === "seoDescription") {
      const seo = (input.seo ?? {}) as Record<string, unknown>;
      seo[field === "seoTitle" ? "title" : "description"] = value ?? "";
      input.seo = seo;
    } else if (field === "categoryId") input.category = value;
    else if (field === "handle") {
      input.handle = value;
      input.redirectNewHandle = true;
    } else input[field] = value;
  }
  return input;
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
      { product: productInput(ctx.gids[to], mutation.fields) },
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
  const parts: Mutation[] =
    mutation.kind === "fields"
      ? Object.keys(mutation.fields).map((name) => ({
          kind: "fields",
          fields: { [name]: mutation.fields[name as ProductField] },
          overwrites: mutation.overwrites.filter((item) => item.field === name),
        }))
      : mutation.tags.map((tag) => ({ kind: mutation.kind, tags: [tag] }));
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
  const early = passSabotage.sendBeforeIntent
    ? await sendOrRetry(mutation)
    : undefined;
  const one = await stepOne(state, to, mutation);
  if (!one.go) {
    if (one.reason === "WOULD_WRITE" || one.reason === "OWNER_INACTIVE") {
      await stopBeforeWrite(
        ctx.job,
        ctx.workerId,
        json({
          side: to,
          reason: one.reason,
          ...(mutation.kind === "fields"
            ? { fields: mutation.fields }
            : { [mutation.kind]: mutation.tags }),
        }) as Prisma.InputJsonObject,
        ctx.versionTag,
      );
      return STOPPED;
    }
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
          lastReadUpdatedAt: wrote && wrote > seen ? wrote : seen,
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

async function runPass(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
): Promise<void | typeof STOPPED> {
  const ctx = await loadContext(job, workerId);
  // A pass acts only on an ACTIVE link with LinkSide rows; anything else ends it.
  if (!ctx || ctx.link.state !== "ACTIVE") return;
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
    // The echo path: nothing differs from the base, so nothing is read or written more.
    if (!first.some((side) => differsFromBase(state, side))) {
      await finish(state);
      return;
    }
    const rest = SIDES.filter((side) => !first.includes(side));
    if (rest.length) {
      const result = await readSides(state, [...rest]);
      if (result === "gone") return;
      if (result !== "ok") return STOPPED;
      await renew();
    }
    if (!state.reads.A || !state.reads.B) return;
    const planned = plan(state);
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
    await finish(state);
  } catch (error) {
    if (error instanceof Fenced) return reschedule(ctx, 1000, "FENCED");
    throw error;
  }
}

jobHandlers.PRODUCT_PASS = runPass;

export { runPass };
