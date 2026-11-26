/**
 * The stock lane's pure core (WPAS-v2 section 4): read classification, Observe with
 * its size rules, the write's plan and RECORD, RESOLVE past the key window, and the
 * seed. The services hold the transactions; every rule is decided here.
 */
import { SyncError } from "./sync";
import { blockedStatus, classifyCode, type ApplyAnswer } from "./stock-codes";

/** What one SyncPilotStockRead node says about one item at one location. */
export type StockRead =
  | { kind: "GONE" }
  | { kind: "UNTRACKED" }
  | { kind: "NOT_STOCKED" }
  | { kind: "LOCATION_INACTIVE" }
  | {
      kind: "VALUE";
      available: number;
      committed: number;
      /** The available quantity's updatedAt, else the level's. */
      updatedAt: Date | null;
    };
export type StockReadKind = StockRead["kind"];

type Quantity = { name?: unknown; quantity?: unknown; updatedAt?: unknown };
type Level = {
  id?: unknown;
  isActive?: unknown;
  updatedAt?: unknown;
  location?: { id?: unknown; isActive?: unknown } | null;
  quantities?: Quantity[] | null;
};
type Node = {
  id?: unknown;
  tracked?: unknown;
  updatedAt?: unknown;
  inventoryLevel?: Level | null;
} | null;

const malformed = () =>
  new SyncError(
    "PARTIAL_GRAPHQL_ERROR",
    "Shopify returned an inventory level this app cannot read.",
    true,
  );
const time = (value: unknown) => {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Node null: GONE. tracked false: UNTRACKED. Level null or inactive: NOT_STOCKED.
 * Location inactive: LOCATION_INACTIVE. Otherwise the numbers. A non-value is never a
 * zero. A node this cannot read throws, because the read must then change nothing.
 */
export function classifyRead(node: unknown): StockRead {
  if (node === null) return { kind: "GONE" };
  if (!node || typeof node !== "object") throw malformed();
  const item = node as NonNullable<Node>;
  if (typeof item.tracked !== "boolean") throw malformed();
  if (!item.tracked) return { kind: "UNTRACKED" };
  const level = item.inventoryLevel;
  if (level === null || level === undefined) return { kind: "NOT_STOCKED" };
  if (typeof level.isActive !== "boolean") throw malformed();
  if (!level.isActive) return { kind: "NOT_STOCKED" };
  if (typeof level.location?.isActive !== "boolean") throw malformed();
  if (!level.location.isActive) return { kind: "LOCATION_INACTIVE" };
  if (!Array.isArray(level.quantities)) throw malformed();
  const quantity = (name: string) =>
    level.quantities!.find((entry) => entry?.name === name);
  const available = quantity("available"),
    committed = quantity("committed");
  if (
    !available ||
    !committed ||
    !Number.isSafeInteger(available.quantity) ||
    !Number.isSafeInteger(committed.quantity)
  )
    throw malformed();
  return {
    kind: "VALUE",
    available: available.quantity as number,
    committed: committed.quantity as number,
    updatedAt: time(available.updatedAt) ?? time(level.updatedAt),
  };
}

/** At most this many items per SyncPilotStockRead call. */
export const STOCK_READ_BATCH = 100;

// ---- The ledger (package 2): constants, Observe, size rules, Write, RECORD, RESOLVE, Seed ----

const SECOND = 1000,
  MINUTE = 60 * SECOND,
  HOUR = 60 * MINUTE;

/** Section 4.1, first guesses. A pair's `limits` JSON may override any of them. */
export const DEFAULT_STOCK_LIMITS = {
  debounceMs: 250,
  settleMs: 2 * SECOND,
  rereadMs: 5 * SECOND,
  ownWriteLookBackMs: 5 * MINUTE,
  staleTries: 3,
  leaseMs: 120 * SECOND,
  keyWindowMs: 23 * HOUR,
  proofMarginMs: 60 * SECOND,
  retryBaseMs: SECOND,
  retryCapMs: 5 * MINUTE,
  adjustFailedResendMs: 150 * SECOND,
  largeAbs: 20,
  largeFraction: 0.5,
  largeWaitMs: 60 * SECOND,
  bothSidesWindowMs: 15 * MINUTE,
  rateWindowMs: 10 * MINUTE,
  keyEditLimit: 60,
  recoveryWindowMs: 10 * MINUTE,
  wouldWriteRetryMs: 60 * SECOND,
  seedRetryMs: 5 * MINUTE,
  seedActivateWaitMs: 60 * SECOND,
  ownerWindowMs: 10 * MINUTE,
  syncNowCapMs: 6 * HOUR,
  stuckDashboardMs: 15 * MINUTE,
  stuckLookMs: HOUR,
  /** The floors and fractions of the decrease limit, increase limit and pair stop. */
  decreaseFloor: 5,
  decreaseFraction: 0.05,
  decreaseCap: 25,
  decreaseCapFraction: 0.2,
  increaseFloor: 200,
  increaseFraction: 0.2,
  pairStopFloor: 200,
  pairStopFraction: 0.2,
};
export type StockLimits = typeof DEFAULT_STOCK_LIMITS;

/** The pair's stored limits over the defaults; anything not a finite number is ignored. */
export function stockLimits(stored: unknown): StockLimits {
  const limits = { ...DEFAULT_STOCK_LIMITS };
  if (stored && typeof stored === "object" && !Array.isArray(stored))
    for (const [name, value] of Object.entries(stored))
      if (
        Object.prototype.hasOwnProperty.call(limits, name) &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0
      )
        (limits as Record<string, number>)[name] = value;
  return limits;
}

/** Decrease limit `max(5, 5% n, min(25, 20% n))`; `n` is the ACTIVE keys in the pair. */
export const decreaseLimit = (n: number, limits = DEFAULT_STOCK_LIMITS) =>
  Math.max(
    limits.decreaseFloor,
    limits.decreaseFraction * n,
    Math.min(limits.decreaseCap, limits.decreaseCapFraction * n),
  );
/** Increase limit `max(200, 20% n)`. */
export const increaseLimit = (n: number, limits = DEFAULT_STOCK_LIMITS) =>
  Math.max(limits.increaseFloor, limits.increaseFraction * n);
/** Pair stop `max(200, 20% n)` edit-labelled keys from one side per window. */
export const pairStopLimit = (n: number, limits = DEFAULT_STOCK_LIMITS) =>
  Math.max(limits.pairStopFloor, limits.pairStopFraction * n);

/** Retry 1 s doubling to 5 min. */
export const retryDelay = (tries: number, limits = DEFAULT_STOCK_LIMITS) =>
  Math.min(
    limits.retryCapMs,
    limits.retryBaseMs * 2 ** Math.max(0, Math.min(30, tries)),
  );

export type TargetMode = "MIRROR" | "CLAMP";
/** `target = agreed` in MIRROR, `max(0, agreed)` in CLAMP. */
export function targetOf(agreed: number | null, mode: string) {
  if (agreed === null) return null;
  return mode === "CLAMP" ? Math.max(0, agreed) : agreed;
}

/** A side that reads as one of these is never treated as a number. */
export const NON_VALUE_STATUSES: ReadonlySet<string> = new Set([
  "GONE",
  "UNTRACKED",
  "NOT_STOCKED",
  "LOCATION_INACTIVE",
]);
const HELD_STATUSES: ReadonlySet<string> = new Set([
  "HELD_LARGE",
  "HELD_RUNAWAY",
  "HELD_BASELINE",
  "LEDGER_INCONSISTENT",
]);
/** Held and blocked sides are neither read nor written, and do not wake the key. */
export const isHeldOrBlocked = (status: string) =>
  HELD_STATUSES.has(status) || status.startsWith("BLOCKED_");
export const isNonValue = (status: string) => NON_VALUE_STATUSES.has(status);

/** The fields of a StockKeySide the ledger reads and writes. */
export type SideState = {
  side: string;
  seen: number | null;
  seenCommitted: number;
  lastRead: number | null;
  status: string;
  needsAnchor: boolean;
  needRead: boolean;
  forceAccept: boolean;
  epoch: number;
  openOpId: string | null;
  signalSeq: bigint;
  readSeq: bigint;
  lastSignal: string | null;
  signalUpdatedAt: Date | null;
  readAt: Date | null;
  readNotBefore: Date | null;
  writeNotBefore: Date | null;
  refusedRun: number;
  staleTries: number;
  lookedAt: number | null;
  largeSince: Date | null;
  largeDelta: number | null;
  lastLargeAt: Date | null;
  lastLargeDelta: number | null;
  heldDelta: number | null;
  putBack: boolean;
  lastEditAt: Date | null;
  editWindowStart: Date | null;
  editCount: number;
  lastWriteFrom: number | null;
  lastWriteAt: Date | null;
  lastWriteCreatedAt: Date | null;
  bothOutUntil: Date | null;
};
/** The ledger fields a side's transaction writes back. */
export const SIDE_LEDGER_FIELDS = [
  "seen",
  "seenCommitted",
  "lastRead",
  "status",
  "needsAnchor",
  "needRead",
  "forceAccept",
  "epoch",
  "openOpId",
  "signalSeq",
  "readSeq",
  "lastSignal",
  "signalUpdatedAt",
  "readAt",
  "readNotBefore",
  "writeNotBefore",
  "refusedRun",
  "staleTries",
  "lookedAt",
  "largeSince",
  "largeDelta",
  "lastLargeAt",
  "lastLargeDelta",
  "heldDelta",
  "putBack",
  "lastEditAt",
  "editWindowStart",
  "editCount",
  "lastWriteFrom",
  "lastWriteAt",
  "lastWriteCreatedAt",
  "bothOutUntil",
] as const satisfies readonly (keyof SideState)[];

export type KeyState = {
  agreed: number | null;
  oversold: boolean;
  wakeAt: Date | null;
  rebaselineFrom: string | null;
};

export type StockEventDraft = {
  kind: string;
  side?: string | null;
  storeBefore?: number | null;
  storeAfter?: number | null;
  delta?: number | null;
  agreedAfter?: number | null;
  source?: string | null;
  opId?: string | null;
  note?: string | null;
};

export const isDirty = (side: Pick<SideState, "signalSeq" | "readSeq">) =>
  side.signalSeq > side.readSeq;
const later = (a: Date | null, b: Date) => (a && a > b ? a : b);
const earlier = (a: Date | null, b: Date) => (a && a < b ? a : b);
const plus = (at: Date, ms: number) => new Date(at.getTime() + ms);
const wholeSeconds = (at: Date) => Math.floor(at.getTime() / 1000);

/** Raises a side's signal in memory, as signalSides does in SQL. */
export function signal(side: SideState, source: string) {
  side.signalSeq += 1n;
  side.lastSignal = source;
}

/** What the pair-wide size rules need, counted for this side's store just before. */
export type SizeContext = {
  limits: StockLimits;
  /** ACTIVE keys in the pair. */
  n: number;
  inRecovery: boolean;
  /** Keys on this side with an edit-labelled change in the rate window. */
  editKeys: number;
  /** Keys on this side with a large move in each direction (sizeVerdict's count). */
  largeUp: number;
  largeDown: number;
};

export type Verdict = "ACCEPT" | "DELAY" | "HOLD" | "STOP";

/**
 * The size rules (4.2), on a copy of side S, with O read for the both-sides check.
 * Mutates `s`: largeSince, largeDelta, lastLargeAt, lastLargeDelta, readNotBefore and
 * forceAccept, exactly as the rules say.
 */
export function sizeVerdict(
  s: SideState,
  o: SideState,
  d: number,
  isOrder: boolean,
  now: Date,
  ctx: SizeContext,
): Verdict {
  const { limits } = ctx;
  if (s.forceAccept) {
    s.forceAccept = false;
    s.largeSince = null;
    s.largeDelta = null;
    return "ACCEPT";
  }
  if (!ctx.inRecovery && ctx.editKeys >= pairStopLimit(ctx.n, limits))
    return "STOP";
  const large =
    Math.abs(d) >=
    Math.max(limits.largeAbs, limits.largeFraction * Math.abs(s.seen ?? 0));
  if (!large || isOrder) {
    s.largeSince = null;
    s.largeDelta = null;
    return "ACCEPT";
  }
  if (!s.largeSince) {
    s.largeSince = now;
    s.largeDelta = d;
    s.readNotBefore = later(s.readNotBefore, plus(now, limits.largeWaitMs));
    return "DELAY";
  }
  s.largeDelta = d;
  if (now.getTime() - s.largeSince.getTime() < limits.largeWaitMs) {
    s.readNotBefore = later(
      s.readNotBefore,
      plus(s.largeSince, limits.largeWaitMs),
    );
    return "DELAY";
  }
  const od =
    o.largeDelta ??
    (o.lastLargeAt &&
    now.getTime() - o.lastLargeAt.getTime() < limits.bothSidesWindowMs
      ? o.lastLargeDelta
      : null);
  if (od !== null && od !== undefined && Math.sign(od) === Math.sign(d))
    return "HOLD";
  const count = d > 0 ? ctx.largeUp : ctx.largeDown;
  const limit =
    d > 0 ? increaseLimit(ctx.n, limits) : decreaseLimit(ctx.n, limits);
  if (count >= limit) return "HOLD";
  s.largeSince = null;
  s.largeDelta = null;
  s.lastLargeAt = now;
  s.lastLargeDelta = d;
  return "ACCEPT";
}

export type ObserveInput = {
  key: KeyState;
  side: SideState;
  other: SideState;
  read: StockRead;
  /** `signalSeq` and `epoch` captured before the read. */
  capturedSeq: bigint;
  capturedEpoch: number;
  now: Date;
  /** OBSERVING: holds and stops are logged, not applied, and the read goes on. */
  observing: boolean;
  size: SizeContext;
  /** The code of this side's last op, when that op ended REFUSED. */
  refusedCode?: string | null;
  /** Test-only sabotage: skip the epoch and open-op check of step 1. */
  skipFence?: boolean;
};
export type ObserveOutcome =
  | "DISCARDED"
  | "NON_VALUE"
  | "STALE"
  | "PASSED"
  | "ANCHORED"
  | "UNCHANGED"
  | "SECOND_LOOK"
  | "REJECTED"
  | "HELD"
  | "DELAYED"
  | "STOPPED"
  | "ACCEPTED"
  | "BLOCKED";
export type ObserveResult = {
  outcome: ObserveOutcome;
  side: SideState;
  other: SideState;
  key: KeyState;
  events: StockEventDraft[];
  /** A Needs a look row to open: STOCK_HELD. */
  held?: { code: "STOCK_HELD"; status: string; heldDelta: number };
  /** STOCK_BOTH_INVALID: this side's number and the old agreed. */
  bothInvalid?: { value: number; oldAgreed: number | null };
  /** The pair stop: MANY_SMALL_EDITS on this side. */
  stop?: boolean;
  /** GONE also tells the product layer. */
  gone?: boolean;
};

const copy = (side: SideState): SideState => ({ ...side });

/**
 * Observe, steps 1 to 9 (4.2), on copies. Re-baseline keys stop after step 3 with
 * PASSED, and the caller takes both sides' numbers in one transaction.
 */
export function applyRead(input: ObserveInput): ObserveResult {
  const { now, read, observing, size } = input;
  const limits = size.limits;
  const s = copy(input.side),
    o = copy(input.other),
    key = { ...input.key };
  const events: StockEventDraft[] = [];
  const result = (
    outcome: ObserveOutcome,
    extra: Partial<ObserveResult> = {},
  ): ObserveResult => ({ outcome, side: s, other: o, key, events, ...extra });
  const q = input.capturedSeq;

  // 1. A read taken under an older epoch, or while a write is open, says nothing.
  if (
    !input.skipFence &&
    (s.epoch !== input.capturedEpoch || s.openOpId !== null)
  )
    return result("DISCARDED");

  // 2. A non-value is never a zero.
  s.readAt = now;
  if (read.kind !== "VALUE") {
    s.status = read.kind;
    s.needsAnchor = true;
    s.readSeq = q;
    // Nothing waits for a read any more: the anchor takes the next number as it is.
    s.needRead = false;
    s.largeSince = null;
    s.largeDelta = null;
    events.push({ kind: "SKIPPED", side: s.side, note: read.kind });
    return result("NON_VALUE", { gone: read.kind === "GONE" });
  }
  const v = read.available,
    c = read.committed,
    t = read.updatedAt;

  // 3. Stale check, in whole seconds, at most three tries.
  s.lastRead = v;
  const olderThan = (at: Date | null) =>
    !!t && !!at && wholeSeconds(t) < wholeSeconds(at);
  // A read older than this side's own last write shows the store before that write
  // landed, so a number other than `seen` there is the write not yet visible, never a
  // change after it. Counted, it undoes the write in the ledger and writes the other
  // store for nothing, whose own reads then do the same: under read lag longer than
  // the three tries and the second look (about 20 s) the stores swap writes and end
  // apart. So within the own-write look-back such a read waits for a newer one,
  // whatever the tries. The look-back bounds the wait, and the stale check turned off
  // (staleTries 0) turns this off too.
  if (
    limits.staleTries > 0 &&
    olderThan(s.lastWriteCreatedAt) &&
    v !== s.seen &&
    !!s.lastWriteAt &&
    now.getTime() - s.lastWriteAt.getTime() <= limits.ownWriteLookBackMs
  ) {
    s.needRead = true;
    s.readNotBefore = later(s.readNotBefore, plus(now, limits.rereadMs));
    return result("STALE");
  }
  if (olderThan(s.lastWriteCreatedAt) || olderThan(s.signalUpdatedAt)) {
    if (s.staleTries < limits.staleTries) {
      s.staleTries += 1;
      s.needRead = true;
      s.readNotBefore = later(s.readNotBefore, plus(now, limits.rereadMs));
      return result("STALE");
    }
    s.staleTries = 0;
    s.lastWriteCreatedAt = null;
    s.signalUpdatedAt = null;
  } else {
    s.staleTries = 0;
    s.signalUpdatedAt = null;
  }
  if (key.rebaselineFrom) return result("PASSED");

  // 4. Anchor: the side comes back, or a Reject puts it back.
  if (s.needsAnchor) {
    const oldAgreed = key.agreed;
    if (s.seen !== null && key.agreed !== null) {
      const dv = v - (s.seen + (s.heldDelta ?? 0));
      if (dv !== 0 && c - s.seenCommitted === -dv) {
        key.agreed += dv;
        events.push({
          kind: "OBSERVED_ORDER",
          side: s.side,
          storeBefore: s.seen,
          storeAfter: v,
          delta: dv,
          agreedAfter: key.agreed,
          source: s.lastSignal,
          note: "Counted at the anchor",
        });
      }
    }
    let bothInvalid: ObserveResult["bothInvalid"];
    if (
      isNonValue(o.status) ||
      (o.bothOutUntil !== null && o.bothOutUntil > now)
    ) {
      const before = key.agreed;
      if (key.agreed === null || v < key.agreed) key.agreed = v;
      events.push({
        kind: "BOTH_INVALID",
        side: s.side,
        storeAfter: v,
        agreedAfter: key.agreed,
        note: `Agreed was ${before ?? "unset"}; the lower number stands`,
      });
      s.bothOutUntil = plus(now, limits.bothSidesWindowMs);
      if (v !== oldAgreed) bothInvalid = { value: v, oldAgreed };
    }
    s.seen = v;
    s.seenCommitted = c;
    s.heldDelta = null;
    s.putBack = false;
    s.needsAnchor = false;
    s.needRead = false;
    s.forceAccept = false;
    s.status = "OK";
    s.readSeq = q;
    events.push({
      kind: "ANCHOR",
      side: s.side,
      storeAfter: v,
      agreedAfter: key.agreed,
      source: s.lastSignal,
    });
    markOversold(key, events);
    return result("ANCHORED", { bothInvalid });
  }

  // 5. Nothing moved.
  const seen = s.seen ?? v;
  const d = v - seen;
  if (d === 0) {
    // Shopify refused the item or location, yet the store shows the same number at an
    // active level: blocked with Retry, never a loop of writes.
    const invalidTarget =
      s.needRead &&
      !!input.refusedCode &&
      classifyCode(input.refusedCode).kind === "INVALID_TARGET";
    s.seenCommitted = c;
    s.readSeq = q;
    if (s.needRead)
      s.writeNotBefore = plus(
        now,
        Math.min(2 * SECOND, SECOND * 2 ** Math.min(10, s.refusedRun)),
      );
    s.needRead = false;
    s.lookedAt = null;
    s.forceAccept = false;
    s.putBack = false;
    s.largeSince = null;
    s.largeDelta = null;
    if (invalidTarget) {
      s.status = blockedStatus(input.refusedCode!);
      events.push({
        kind: "FAILED",
        side: s.side,
        storeAfter: v,
        note: `${input.refusedCode}, while the store shows an active level: blocked until Retry`,
      });
      return result("BLOCKED");
    }
    return result("UNCHANGED");
  }

  // 6. Second look at a number this side showed just before the app's own write.
  if (
    v === s.lastWriteFrom &&
    s.lastWriteAt &&
    now.getTime() - s.lastWriteAt.getTime() <= limits.ownWriteLookBackMs &&
    s.lookedAt !== v
  ) {
    s.lookedAt = v;
    s.needRead = true;
    s.readNotBefore = later(s.readNotBefore, plus(now, limits.rereadMs));
    return result("SECOND_LOOK");
  }
  s.lookedAt = null;

  const isOrder = c - s.seenCommitted === -d;
  const editPart = d + (c - s.seenCommitted);
  const wouldHold: string[] = [];

  // 7. Put back first, then the key edit limit.
  if (s.putBack) {
    if (!isOrder) {
      s.heldDelta = editPart;
      s.needsAnchor = true;
      s.readSeq = q;
      signal(s, s.lastSignal ?? "OWNER");
      events.push({
        kind: "REJECTED",
        side: s.side,
        storeBefore: seen,
        storeAfter: v,
        delta: editPart,
        agreedAfter: key.agreed,
        note: "Put back",
      });
      return result("REJECTED");
    }
    s.putBack = false;
  }
  const windowOpen =
    !!s.editWindowStart &&
    now.getTime() - s.editWindowStart.getTime() < limits.rateWindowMs;
  if (!isOrder && windowOpen && s.editCount >= limits.keyEditLimit) {
    if (!observing) {
      s.status = "HELD_RUNAWAY";
      s.heldDelta = editPart;
      s.readSeq = q;
      events.push({
        kind: "HELD",
        side: s.side,
        storeBefore: seen,
        storeAfter: v,
        delta: d,
        agreedAfter: key.agreed,
        note: "Key edit limit",
      });
      return result("HELD", {
        held: { code: "STOCK_HELD", status: s.status, heldDelta: editPart },
      });
    }
    wouldHold.push("would hold: key edit limit");
  }

  // 8. Size rules.
  const verdict = sizeVerdict(s, o, d, isOrder, now, size);
  if (verdict === "DELAY") {
    s.needRead = true;
    return result("DELAYED");
  }
  if (verdict === "HOLD") {
    if (!observing) {
      s.status = "HELD_LARGE";
      s.heldDelta = editPart;
      s.readSeq = q;
      events.push({
        kind: "HELD",
        side: s.side,
        storeBefore: seen,
        storeAfter: v,
        delta: d,
        agreedAfter: key.agreed,
        note: "Large change",
      });
      return result("HELD", {
        held: { code: "STOCK_HELD", status: s.status, heldDelta: editPart },
      });
    }
    wouldHold.push("would hold: large change");
  }
  if (verdict === "STOP") {
    if (!observing) return result("STOPPED", { stop: true });
    wouldHold.push("would stop: many small edits");
  }
  for (const note of wouldHold)
    events.push({
      kind: "HELD",
      side: s.side,
      storeBefore: seen,
      storeAfter: v,
      delta: d,
      agreedAfter: key.agreed,
      note,
    });

  // 9. Accept.
  const prev = s.seenCommitted;
  const source = s.lastSignal;
  s.seenCommitted = c;
  key.agreed = (key.agreed ?? seen) + d;
  s.seen = v;
  s.readSeq = q;
  s.needRead = false;
  const edit = c - prev !== -d;
  if (edit) {
    // An edit accepted inside a recovery window never counts toward the pair stop.
    if (!size.inRecovery) s.lastEditAt = now;
    if (
      !s.editWindowStart ||
      now.getTime() - s.editWindowStart.getTime() >= limits.rateWindowMs
    ) {
      s.editWindowStart = now;
      s.editCount = 1;
    } else s.editCount += 1;
  }
  s.readNotBefore = later(s.readNotBefore, plus(now, limits.settleMs));
  signal(s, "VERIFY");
  signal(o, "VERIFY");
  key.wakeAt = earlier(key.wakeAt, plus(now, limits.settleMs));
  events.push({
    kind: edit ? "OBSERVED_EDIT" : "OBSERVED_ORDER",
    side: s.side,
    storeBefore: seen,
    storeAfter: v,
    delta: d,
    agreedAfter: key.agreed,
    source,
  });
  markOversold(key, events);
  return result("ACCEPTED");
}

function markOversold(key: KeyState, events: StockEventDraft[]) {
  if (key.agreed === null) return;
  if (key.agreed < 0 && !key.oversold) {
    key.oversold = true;
    events.push({ kind: "OVERSOLD", agreedAfter: key.agreed });
  } else if (key.agreed >= 0) key.oversold = false;
}

/** Re-baseline (4.2): both sides passed steps 1 to 3 in one pass. */
export function applyRebaseline(
  key: KeyState,
  sides: Record<"A" | "B", { side: SideState; read: StockRead; q: bigint }>,
  winner: "A" | "B",
) {
  const a = copy(sides.A.side),
    b = copy(sides.B.side);
  const next = { ...key };
  for (const [state, entry] of [
    [a, sides.A],
    [b, sides.B],
  ] as const) {
    if (entry.read.kind !== "VALUE") return null;
    state.seen = entry.read.available;
    state.seenCommitted = entry.read.committed;
    state.needsAnchor = false;
    state.heldDelta = null;
    state.putBack = false;
    state.needRead = false;
    state.largeSince = null;
    state.largeDelta = null;
    state.status = "OK";
    state.readSeq = entry.q;
  }
  const from = sides[winner].read;
  if (from.kind !== "VALUE") return null;
  next.agreed = from.available;
  next.rebaselineFrom = null;
  const events: StockEventDraft[] = [
    {
      kind: "REBASELINE",
      side: winner,
      storeAfter: from.available,
      agreedAfter: next.agreed,
    },
  ];
  markOversold(next, events);
  return { key: next, A: a, B: b, events };
}

/** Why a side may not be written now; null when it may. */
export function writeBlocker(
  key: KeyState & { targetMode: string },
  s: SideState,
  o: SideState,
  now: Date,
  backoff: boolean,
): string | null {
  const target = targetOf(key.agreed, key.targetMode);
  if (target === null || s.seen === null) return "NO_NUMBER";
  if (s.status !== "OK") return "STATUS";
  if (s.needsAnchor) return "ANCHOR";
  if (s.openOpId) return "OPEN_OP";
  if (backoff) return "BACKOFF";
  if (s.needRead) return "NEED_READ";
  if (s.writeNotBefore && now < s.writeNotBefore) return "NOT_YET";
  if (s.seen === target) return "SETTLED";
  if (isDirty(s) && (!s.readNotBefore || now >= s.readNotBefore))
    return "READ_FIRST";
  if (key.rebaselineFrom) return "REBASELINE";
  if (target < 0 && isDirty(o) && !o.openOpId && o.status === "OK")
    return "UNREAD_OTHER";
  return null;
}

/** The variables of one write, kept as text and resent byte for byte. */
export function stockRequestJson(op: {
  id: string;
  delta: number;
  fromQty: number;
  itemGid: string;
  locationGid: string;
  idempotencyKey?: string;
}) {
  return JSON.stringify({
    input: {
      name: "available",
      reason: "correction",
      referenceDocumentUri: `gid://syncpilot/StockOp/${op.id}`,
      changes: [
        {
          delta: op.delta,
          changeFromQuantity: op.fromQty,
          inventoryItemId: op.itemGid,
          locationId: op.locationGid,
        },
      ],
    },
    idempotencyKey: op.idempotencyKey ?? op.id,
  });
}

export type OpState = {
  id: string;
  status: string;
  fromQty: number;
  toQty: number;
  firstSentAt: Date;
  nextAttemptAt: Date | null;
  attempts: number;
  failedAnswers: number;
  concurrentSince: Date | null;
  lastErrorCode: string | null;
};
export type RecordResult = {
  op: Partial<OpState> & {
    groupGid?: string;
    groupCreatedAt?: Date | null;
    resolvedAt?: Date | null;
  };
  /** Null when the op stays open and the side is untouched. */
  side: SideState | null;
  /** Set the pair to CLAMP. */
  clamp?: boolean;
  /** What the answer says about the store's reachability. */
  shop: "OK" | "FAIL" | "AUTH" | "NONE";
  events: StockEventDraft[];
  /** Wake the key now. */
  wakeNow?: boolean;
};

/** Clears the open op from its side after the op ends. */
function close(side: SideState) {
  side.openOpId = null;
  side.epoch += 1;
}

/**
 * RECORD (4.2): what one answer does to the op and its side. `previousFailed` says the
 * side's previous op ended REFUSED after ADJUST_QUANTITIES_FAILED, so a second such op
 * blocks the side instead of starting a third.
 */
export function applyWriteResult(
  op: OpState,
  sideState: SideState,
  answer: ApplyAnswer,
  now: Date,
  options: { previousFailed: boolean; limits?: StockLimits },
): RecordResult {
  const limits = options.limits ?? DEFAULT_STOCK_LIMITS;
  const side = copy(sideState);
  const backoff = (tries: number) => plus(now, retryDelay(tries, limits));
  const stillSent = (
    patch: RecordResult["op"],
    shop: RecordResult["shop"],
  ): RecordResult => ({ op: patch, side: null, shop, events: [] });
  const refused = (code: string, extra: Partial<RecordResult> = {}) => {
    close(side);
    side.needRead = true;
    side.refusedRun += 1;
    side.readNotBefore = null;
    signal(side, "VERIFY");
    return {
      op: { status: "REFUSED", lastErrorCode: code, resolvedAt: now },
      side,
      shop: "OK" as const,
      events: [
        {
          kind: "REFUSED",
          side: side.side,
          storeBefore: op.fromQty,
          storeAfter: op.toQty,
          delta: op.toQty - op.fromQty,
          opId: op.id,
          note: code,
        },
      ],
      wakeNow: true,
      ...extra,
    };
  };
  const adjustFailedEnd = (code: string): RecordResult => {
    if (!options.previousFailed) return refused(code);
    close(side);
    side.status = blockedStatus("ADJUST_QUANTITIES_FAILED");
    return {
      op: { status: "REFUSED", lastErrorCode: code, resolvedAt: now },
      side,
      shop: "OK",
      events: [
        {
          kind: "FAILED",
          side: side.side,
          storeBefore: op.fromQty,
          storeAfter: op.toQty,
          opId: op.id,
          note: "ADJUST_QUANTITIES_FAILED twice in a row: blocked until Retry",
        },
      ],
    };
  };
  switch (answer.kind) {
    case "APPLIED": {
      side.seen = op.toQty;
      close(side);
      side.readNotBefore = later(
        side.readNotBefore,
        plus(now, limits.settleMs),
      );
      side.refusedRun = 0;
      side.writeNotBefore = null;
      side.lastWriteFrom = op.fromQty;
      side.lastWriteAt = now;
      side.lastWriteCreatedAt = answer.groupCreatedAt;
      signal(side, "VERIFY");
      return {
        op: {
          status: "APPLIED",
          groupGid: answer.groupGid,
          groupCreatedAt: answer.groupCreatedAt,
          resolvedAt: now,
          lastErrorCode: null,
        },
        side,
        shop: "OK",
        events: [
          {
            kind: "APPLIED",
            side: side.side,
            storeBefore: op.fromQty,
            storeAfter: op.toQty,
            delta: op.toQty - op.fromQty,
            opId: op.id,
          },
        ],
        wakeNow: true,
      };
    }
    case "REFUSED":
      if (
        answer.code === "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED" &&
        op.failedAnswers > 0
      )
        return adjustFailedEnd(answer.code);
      return refused(answer.code);
    case "CONCURRENT":
      return stillSent(
        {
          concurrentSince: op.concurrentSince ?? now,
          lastErrorCode: answer.code,
          nextAttemptAt: backoff(op.attempts),
        },
        "OK",
      );
    case "THROTTLED":
      return stillSent(
        {
          lastErrorCode: answer.code,
          nextAttemptAt: plus(
            now,
            Math.max(SECOND, answer.retryAfterMs ?? SECOND),
          ),
        },
        "NONE",
      );
    case "UNAVAILABLE":
      return stillSent(
        { lastErrorCode: answer.code, nextAttemptAt: backoff(op.attempts) },
        "NONE",
      );
    case "ADJUST_FAILED": {
      const answers = op.failedAnswers + 1;
      if (answers >= 3) {
        const ended = adjustFailedEnd(answer.code);
        return { ...ended, op: { ...ended.op, failedAnswers: answers } };
      }
      return stillSent(
        {
          failedAnswers: answers,
          lastErrorCode: answer.code,
          nextAttemptAt: plus(now, limits.adjustFailedResendMs),
        },
        "OK",
      );
    }
    case "TRANSPORT":
      return stillSent(
        { lastErrorCode: answer.code, nextAttemptAt: backoff(op.attempts) },
        "FAIL",
      );
    case "AUTH":
      return stillSent(
        { lastErrorCode: answer.code, nextAttemptAt: backoff(op.attempts) },
        "AUTH",
      );
    case "GATE_CLOSED":
      // Nothing was sent; the same key is tried again once a would-write would be.
      return stillSent(
        {
          lastErrorCode: answer.code,
          nextAttemptAt: plus(now, limits.wouldWriteRetryMs),
        },
        "NONE",
      );
    case "INVALID_TARGET":
      // As a refusal: the read then classifies the side, or blocks it (Observe 5).
      return refused(answer.code);
    case "NEGATIVE": {
      close(side);
      signal(side, "VERIFY");
      return {
        op: { status: "REFUSED", lastErrorCode: answer.code, resolvedAt: now },
        side,
        clamp: true,
        shop: "OK",
        events: [
          {
            kind: "REFUSED",
            side: side.side,
            storeBefore: op.fromQty,
            storeAfter: op.toQty,
            opId: op.id,
            note: "Shopify refused a number below zero; the pair now uses CLAMP",
          },
        ],
        wakeNow: true,
      };
    }
    case "FAILED": {
      close(side);
      side.status = blockedStatus(answer.code);
      return {
        op: { status: "FAILED", lastErrorCode: answer.code, resolvedAt: now },
        side,
        shop: "OK",
        events: [
          {
            kind: "FAILED",
            side: side.side,
            storeBefore: op.fromQty,
            storeAfter: op.toQty,
            opId: op.id,
            note: answer.code,
          },
        ],
      };
    }
  }
}

/**
 * RESOLVE past the key window (4.3): a read decides, never a guess. `t` is the read's
 * time; with none there is no proof, so the op is ambiguous.
 */
export function resolveExpired(
  op: Pick<OpState, "toQty" | "firstSentAt">,
  read: StockRead,
  limits = DEFAULT_STOCK_LIMITS,
): "ASSUMED_NOT_APPLIED" | "ASSUMED_APPLIED" | "AMBIGUOUS" | "NON_VALUE" {
  if (read.kind !== "VALUE") return "NON_VALUE";
  const t = read.updatedAt;
  if (!t) return "AMBIGUOUS";
  const sent = op.firstSentAt.getTime();
  if (t.getTime() < sent - limits.proofMarginMs) return "ASSUMED_NOT_APPLIED";
  if (read.available === op.toQty && t.getTime() <= sent + limits.proofMarginMs)
    return "ASSUMED_APPLIED";
  return "AMBIGUOUS";
}

export type SeedDecision =
  | { kind: "BLOCKED" }
  | { kind: "ACTIVATE"; sides: ("A" | "B")[] }
  | { kind: "WAIT" }
  | {
      kind: "SEED";
      agreed: number | null;
      seen: Record<"A" | "B", number>;
      committed: Record<"A" | "B", number>;
      /** Both sides HELD_BASELINE: the numbers differ and no side won. */
      heldBaseline: boolean;
      /** Y's number differs from seedKnownOther: a real change, counted. */
      signalSide: "A" | "B" | null;
    };

/**
 * The seed (4.4), from both live reads. X is `seedSide`; `seedKnownOther` says what Y
 * held when the key opened. There is no silent default: a stale or zero number on one
 * side must not wipe the other.
 */
export function seedKey(
  key: { seedSide: string | null; seedKnownOther: number | null },
  reads: Record<"A" | "B", StockRead>,
  canActivate: boolean,
): SeedDecision {
  const x = key.seedSide === "A" || key.seedSide === "B" ? key.seedSide : null;
  const needsLevel = (side: "A" | "B") => reads[side].kind === "NOT_STOCKED";
  const toActivate: ("A" | "B")[] = [];
  if (x) {
    const y = x === "A" ? "B" : "A";
    if (reads[x].kind !== "VALUE") return { kind: "BLOCKED" };
    if (needsLevel(y)) toActivate.push(y);
    else if (reads[y].kind !== "VALUE") return { kind: "BLOCKED" };
  } else
    for (const side of ["A", "B"] as const) {
      if (needsLevel(side)) toActivate.push(side);
      else if (reads[side].kind !== "VALUE") return { kind: "BLOCKED" };
    }
  if (toActivate.length)
    return canActivate
      ? { kind: "ACTIVATE", sides: toActivate }
      : { kind: "WAIT" };
  const a = reads.A as Extract<StockRead, { kind: "VALUE" }>,
    b = reads.B as Extract<StockRead, { kind: "VALUE" }>;
  const v = { A: a.available, B: b.available };
  const committed = { A: a.committed, B: b.committed };
  if (key.seedKnownOther !== null && x) {
    const y = x === "A" ? "B" : "A";
    return {
      kind: "SEED",
      agreed: v[x],
      seen: { [x]: v[x], [y]: key.seedKnownOther } as Record<"A" | "B", number>,
      committed,
      heldBaseline: false,
      signalSide: v[y] !== key.seedKnownOther ? y : null,
    };
  }
  if (v.A === v.B)
    return {
      kind: "SEED",
      agreed: v.A,
      seen: v,
      committed,
      heldBaseline: false,
      signalSide: null,
    };
  if (x) {
    const y = x === "A" ? "B" : "A";
    if (v[y] === 0)
      return {
        kind: "SEED",
        agreed: v[x],
        seen: v,
        committed,
        heldBaseline: false,
        signalSide: null,
      };
  }
  return {
    kind: "SEED",
    agreed: null,
    seen: v,
    committed,
    heldBaseline: true,
    signalSide: null,
  };
}

/**
 * Finish (4.2): when the key next needs the lane, or null. Held and blocked sides do
 * not wake it; a side in shop backoff wakes no earlier than the backoff ends.
 */
export function nextWake(
  key: KeyState & { targetMode: string },
  sides: {
    state: SideState;
    other: SideState;
    backoffUntil: Date | null;
    op: { status: string; nextAttemptAt: Date | null } | null;
  }[],
  now: Date,
  /**
   * After a pass that did nothing for this key: what was already due waits until
   * then, so a key that keeps waking with nothing to do cannot shut others out.
   */
  idleUntil: Date | null = null,
): Date | null {
  let wake: Date | null = null;
  const due = idleUntil && idleUntil > now ? idleUntil : now;
  const consider = (at: Date | null, backoffUntil: Date | null) => {
    let when = at && at > now ? at : now;
    if (backoffUntil && backoffUntil > when) when = backoffUntil;
    // Only what is due now with nothing to wait for waits for idleUntil.
    else if (when <= now) when = due;
    if (!wake || when < wake) wake = when;
  };
  for (const { state, other, backoffUntil, op } of sides) {
    if (state.openOpId) {
      if (op?.status === "SENT") consider(op.nextAttemptAt, backoffUntil);
      continue;
    }
    if (isHeldOrBlocked(state.status)) continue;
    if (isDirty(state)) {
      consider(state.readNotBefore, backoffUntil);
      continue;
    }
    // A clean side's needRead waits for a signal, and its write waits with it.
    if (state.needRead) continue;
    const target = targetOf(key.agreed, key.targetMode);
    if (
      state.status === "OK" &&
      !state.needsAnchor &&
      target !== null &&
      state.seen !== null &&
      state.seen !== target &&
      !key.rebaselineFrom
    ) {
      // A write that waits only for the other store's unread change wakes with it.
      if (target < 0 && isDirty(other)) continue;
      consider(state.writeNotBefore, backoffUntil);
    }
  }
  return wake;
}
