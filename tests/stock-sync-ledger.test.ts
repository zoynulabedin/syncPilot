import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_STOCK_LIMITS,
  applyRead,
  applyRebaseline,
  applyWriteResult,
  decreaseLimit,
  increaseLimit,
  nextWake,
  resolveExpired,
  seedKey,
  sizeVerdict,
  stockLimits,
  stockRequestJson,
  targetOf,
  writeBlocker,
  type ObserveInput,
  type OpState,
  type SideState,
  type SizeContext,
  type StockRead,
} from "../app/domain/stock-sync";
import {
  classifyApplyData,
  classifyApplyError,
  classifyCode,
} from "../app/domain/stock-codes";
import { SyncError } from "../app/domain/sync";
import * as operations from "../app/domain/sync-operations";

const NOW = new Date("2026-11-26T10:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
const side = (overrides: Partial<SideState> = {}): SideState => ({
  side: "A",
  seen: 100,
  seenCommitted: 0,
  lastRead: null,
  status: "OK",
  needsAnchor: false,
  needRead: false,
  forceAccept: false,
  epoch: 0,
  openOpId: null,
  signalSeq: 1n,
  readSeq: 0n,
  lastSignal: "WEBHOOK",
  signalUpdatedAt: null,
  readAt: null,
  readNotBefore: null,
  writeNotBefore: null,
  refusedRun: 0,
  staleTries: 0,
  lookedAt: null,
  largeSince: null,
  largeDelta: null,
  lastLargeAt: null,
  lastLargeDelta: null,
  heldDelta: null,
  putBack: false,
  lastEditAt: null,
  editWindowStart: null,
  editCount: 0,
  lastWriteFrom: null,
  lastWriteAt: null,
  lastWriteCreatedAt: null,
  bothOutUntil: null,
  ...overrides,
});
const value = (
  available: number,
  committed = 0,
  updatedAt: Date | null = NOW,
): StockRead => ({ kind: "VALUE", available, committed, updatedAt });
const size = (overrides: Partial<SizeContext> = {}): SizeContext => ({
  limits: DEFAULT_STOCK_LIMITS,
  n: 200,
  inRecovery: false,
  editKeys: 0,
  largeUp: 0,
  largeDown: 0,
  ...overrides,
});
const key0 = {
  agreed: 100,
  oversold: false,
  wakeAt: null,
  rebaselineFrom: null,
};
const observe = (overrides: Partial<ObserveInput> = {}) =>
  applyRead({
    key: key0,
    side: side(),
    other: side({ side: "B", signalSeq: 0n }),
    read: value(90, 10),
    capturedSeq: 1n,
    capturedEpoch: 0,
    now: NOW,
    observing: false,
    size: size(),
    ...overrides,
  });

describe("Observe (4.2)", () => {
  it("discards a read taken under an older epoch or while a write is open", () => {
    expect(observe({ capturedEpoch: 1 }).outcome).toBe("DISCARDED");
    expect(observe({ side: side({ openOpId: "op" }) }).outcome).toBe(
      "DISCARDED",
    );
  });

  it("never treats a non-value as zero: it marks the side for an anchor", () => {
    const result = observe({ read: { kind: "UNTRACKED" } });
    expect(result.outcome).toBe("NON_VALUE");
    expect(result.side).toMatchObject({
      status: "UNTRACKED",
      needsAnchor: true,
      readSeq: 1n,
      seen: 100,
    });
    expect(result.key.agreed).toBe(100);
    expect(observe({ read: { kind: "GONE" } }).gone).toBe(true);
  });

  it("retries a read older than the signal three times, then believes it", () => {
    const first = observe({
      side: side({ signalUpdatedAt: at(5000) }),
      read: value(90, 10, NOW),
    });
    expect(first.outcome).toBe("STALE");
    expect(first.side).toMatchObject({
      staleTries: 1,
      needRead: true,
      readSeq: 0n,
    });
    expect(first.side.readNotBefore).toEqual(at(5000));
    const last = observe({
      side: side({ signalUpdatedAt: at(5000), staleTries: 3 }),
      read: value(90, 10, NOW),
    });
    expect(last.outcome).toBe("ACCEPTED");
    expect(last.side).toMatchObject({ staleTries: 0, signalUpdatedAt: null });
  });

  it("never counts a read older than its own write that shows another number, within the look-back, whatever the tries", () => {
    // B wrote 100 to 95 30 s ago; reads lagging 90 s still show 100 from before it.
    const wrote = {
      seen: 95,
      lastWriteFrom: 100,
      lastWriteAt: at(-30_000),
      lastWriteCreatedAt: at(-30_000),
    };
    const key = { ...key0, agreed: 95 };
    const lagging = observe({
      key,
      // The three tries and the second look are spent: this read used to be counted.
      side: side({ ...wrote, staleTries: 3, lookedAt: 100 }),
      read: value(100, 0, at(-120_000)),
    });
    expect(lagging.outcome).toBe("STALE");
    expect(lagging.key.agreed).toBe(95);
    expect(lagging.events).toEqual([]);
    expect(lagging.side).toMatchObject({
      seen: 95,
      needRead: true,
      readSeq: 0n,
      lastWriteCreatedAt: at(-30_000),
    });
    expect(lagging.side.readNotBefore).toEqual(at(5000));
    // A read that has caught up with the write is believed.
    expect(
      observe({ key, side: side(wrote), read: value(95, 0, at(-30_000)) })
        .outcome,
    ).toBe("UNCHANGED");
    // A read older than the write that shows `seen` keeps the three tries.
    expect(
      observe({
        key,
        side: side({ ...wrote, staleTries: 3 }),
        read: value(95, 0, at(-120_000)),
      }).outcome,
    ).toBe("UNCHANGED");
    // Past the look-back the three tries decide again, so the wait has an end.
    expect(
      observe({
        key,
        side: side({
          ...wrote,
          lastWriteAt: at(-6 * 60_000),
          lastWriteCreatedAt: at(-6 * 60_000),
          staleTries: 3,
        }),
        read: value(100, 0, at(-7 * 60_000)),
      }).outcome,
    ).toBe("ACCEPTED");
    // With the stale check off (T12), this is off too.
    expect(
      observe({
        key,
        side: side(wrote),
        read: value(100, 0, at(-120_000)),
        size: size({ limits: { ...DEFAULT_STOCK_LIMITS, staleTries: 0 } }),
      }).outcome,
    ).toBe("SECOND_LOOK");
  });

  it("counts an order since a side came back at its anchor, then takes the store's number", () => {
    const result = observe({
      side: side({ needsAnchor: true, status: "UNTRACKED" }),
      read: value(97, 3),
    });
    expect(result.outcome).toBe("ANCHORED");
    expect(result.key.agreed).toBe(97);
    expect(result.side).toMatchObject({
      seen: 97,
      seenCommitted: 3,
      status: "OK",
      needsAnchor: false,
    });
    const edit = observe({
      side: side({ needsAnchor: true, status: "UNTRACKED" }),
      read: value(50, 0),
    });
    expect(edit.key.agreed).toBe(100);
  });

  it("measures an anchor after Reject from the held number, so orders since the hold count", () => {
    const result = observe({
      side: side({ needsAnchor: true, seen: 100, heldDelta: -60 }),
      read: value(38, 2),
    });
    expect(result.key.agreed).toBe(98);
    expect(result.side.heldDelta).toBeNull();
  });

  it("takes the lower number when both sides were unreadable, and reports each number", () => {
    const result = observe({
      side: side({ needsAnchor: true, status: "UNTRACKED" }),
      other: side({ side: "B", status: "UNTRACKED" }),
      read: value(50),
    });
    expect(result.key.agreed).toBe(50);
    expect(result.bothInvalid).toEqual({ value: 50, oldAgreed: 100 });
    expect(result.side.bothOutUntil).toEqual(at(15 * 60_000));
    const back = observe({
      side: side({ side: "B", needsAnchor: true, status: "UNTRACKED" }),
      other: side({ bothOutUntil: at(60_000) }),
      key: { ...key0, agreed: 50 },
      read: value(100),
    });
    expect(back.key.agreed).toBe(50);
    expect(back.bothInvalid).toEqual({ value: 100, oldAgreed: 50 });
  });

  it("on no change clears the large wait and Accept, keeping the both-sides memory", () => {
    const result = observe({
      read: value(100),
      side: side({
        forceAccept: true,
        largeSince: NOW,
        largeDelta: -50,
        lastLargeAt: NOW,
        lastLargeDelta: -50,
        putBack: true,
      }),
    });
    expect(result.outcome).toBe("UNCHANGED");
    expect(result.side).toMatchObject({
      forceAccept: false,
      largeSince: null,
      largeDelta: null,
      putBack: false,
      lastLargeDelta: -50,
    });
  });

  it("waits at most 2 s before writing after a refusal whose read shows nothing new", () => {
    expect(
      observe({ read: value(100), side: side({ needRead: true }) }).side
        .writeNotBefore,
    ).toEqual(at(1000));
    expect(
      observe({
        read: value(100),
        side: side({ needRead: true, refusedRun: 3 }),
      }).side.writeNotBefore,
    ).toEqual(at(2000));
  });

  it("looks twice at the number a store showed just before the app's own write", () => {
    const recent = { lastWriteFrom: 110, lastWriteAt: at(-1000) };
    expect(observe({ read: value(110), side: side(recent) }).outcome).toBe(
      "SECOND_LOOK",
    );
    expect(
      observe({ read: value(110), side: side({ ...recent, lookedAt: 110 }) })
        .outcome,
    ).toBe("ACCEPTED");
  });

  it("puts back a change that is not an order, and lets an order through", () => {
    const edit = observe({ side: side({ putBack: true }), read: value(80) });
    expect(edit.outcome).toBe("REJECTED");
    expect(edit.side).toMatchObject({
      heldDelta: -20,
      needsAnchor: true,
      signalSeq: 2n,
    });
    const order = observe({
      side: side({ putBack: true }),
      read: value(98, 2),
    });
    expect(order.outcome).toBe("ACCEPTED");
    expect(order.side.putBack).toBe(false);
  });

  it("holds a key past 60 edits in 10 minutes", () => {
    const result = observe({
      side: side({ editWindowStart: at(-60_000), editCount: 60 }),
      read: value(99),
    });
    expect(result.outcome).toBe("HELD");
    expect(result.side.status).toBe("HELD_RUNAWAY");
    expect(result.held).toMatchObject({ code: "STOCK_HELD", heldDelta: -1 });
  });

  it("accepts a sale: agreed moves by d, and both stores get a verifying read", () => {
    const result = observe();
    expect(result.outcome).toBe("ACCEPTED");
    expect(result.key.agreed).toBe(90);
    expect(result.side).toMatchObject({
      seen: 90,
      seenCommitted: 10,
      readSeq: 1n,
      lastSignal: "VERIFY",
      signalSeq: 2n,
      lastEditAt: null,
    });
    expect(result.other).toMatchObject({ signalSeq: 1n, lastSignal: "VERIFY" });
    expect(result.key.wakeAt).toEqual(at(2000));
    expect(result.events[0]).toMatchObject({
      kind: "OBSERVED_ORDER",
      delta: -10,
      agreedAfter: 90,
      source: "WEBHOOK",
    });
  });

  it("labels a change that committed does not explain as an edit, and counts it", () => {
    const result = observe({ read: value(95) });
    expect(result.events[0].kind).toBe("OBSERVED_EDIT");
    expect(result.side).toMatchObject({
      lastEditAt: NOW,
      editWindowStart: NOW,
      editCount: 1,
    });
  });

  it("marks oversold below zero", () => {
    const below = observe({
      key: { ...key0, agreed: 0 },
      side: side({ seen: 0 }),
      read: value(-1, 1),
    });
    expect(below.key).toMatchObject({ agreed: -1, oversold: true });
    expect(below.events.map((e) => e.kind)).toContain("OVERSOLD");
  });

  it("in OBSERVING logs a would-be hold or stop and goes on, so the shadow ledger follows", () => {
    const held = observe({
      observing: true,
      side: side({ editWindowStart: at(-60_000), editCount: 60 }),
      read: value(99),
    });
    expect(held.outcome).toBe("ACCEPTED");
    expect(held.events.find((e) => e.kind === "HELD")?.note).toContain(
      "would hold",
    );
    const stop = observe({
      observing: true,
      size: size({ editKeys: 300 }),
      read: value(99),
    });
    expect(stop.outcome).toBe("ACCEPTED");
    expect(stop.events.find((e) => e.kind === "HELD")?.note).toContain(
      "would stop",
    );
  });

  it("stops after step 3 on a key that waits for a re-baseline", () => {
    expect(observe({ key: { ...key0, rebaselineFrom: "A" } }).outcome).toBe(
      "PASSED",
    );
  });
});

describe("sizeVerdict", () => {
  const verdict = (
    s: SideState,
    d: number,
    ctx: Partial<SizeContext> = {},
    o = side({ side: "B" }),
    order = false,
  ) => sizeVerdict(s, o, d, order, NOW, size(ctx));

  it("lets a small change and any order through at once", () => {
    expect(verdict(side(), -5)).toBe("ACCEPT");
    expect(verdict(side(), -60, {}, side({ side: "B" }), true)).toBe("ACCEPT");
  });

  it("waits 60 s on a large edit, then accepts it", () => {
    const s = side();
    expect(verdict(s, -50)).toBe("DELAY");
    expect(s).toMatchObject({
      largeSince: NOW,
      largeDelta: -50,
      readNotBefore: at(60_000),
    });
    const after = side({ largeSince: at(-61_000), largeDelta: -50 });
    expect(verdict(after, -50, { largeDown: 1 })).toBe("ACCEPT");
    expect(after).toMatchObject({
      largeSince: null,
      largeDelta: null,
      lastLargeAt: NOW,
      lastLargeDelta: -50,
    });
  });

  it("holds a large move the same way on both sides, equal or not", () => {
    const waited = () => side({ largeSince: at(-61_000) });
    expect(
      verdict(waited(), -50, {}, side({ side: "B", largeDelta: -30 })),
    ).toBe("HOLD");
    expect(
      verdict(
        waited(),
        -50,
        {},
        side({ side: "B", lastLargeAt: at(-60_000), lastLargeDelta: -10 }),
      ),
    ).toBe("HOLD");
    expect(
      verdict(waited(), 50, {}, side({ side: "B", largeDelta: -30 })),
    ).toBe("ACCEPT");
  });

  it("holds when many keys make large moves in one direction, by the limits of 4.1", () => {
    expect(decreaseLimit(200)).toBe(25);
    expect(decreaseLimit(30)).toBe(6);
    expect(decreaseLimit(1)).toBe(5);
    expect(increaseLimit(200)).toBe(200);
    expect(
      verdict(side({ largeSince: at(-61_000) }), -50, { largeDown: 25 }),
    ).toBe("HOLD");
    expect(
      verdict(side({ largeSince: at(-61_000) }), 50, { largeUp: 40 }),
    ).toBe("ACCEPT");
  });

  it("stops the pair on many small edits outside recovery, and Accept goes through", () => {
    expect(verdict(side(), -1, { editKeys: 200 })).toBe("STOP");
    expect(verdict(side(), -1, { editKeys: 200, inRecovery: true })).toBe(
      "ACCEPT",
    );
    expect(verdict(side({ forceAccept: true }), -60, { editKeys: 500 })).toBe(
      "ACCEPT",
    );
  });
});

describe("Write (4.2)", () => {
  const key = { ...key0, agreed: 90, targetMode: "MIRROR" };
  const clean = side({ seen: 100, signalSeq: 1n, readSeq: 1n });
  const quiet = side({ side: "B", signalSeq: 0n });
  it("writes a clean side that differs from the target", () => {
    expect(writeBlocker(key, clean, quiet, NOW, false)).toBeNull();
  });
  it("refuses held, anchored, open, backed-off, unread, early and settled sides", () => {
    expect(
      writeBlocker(key, { ...clean, status: "HELD_LARGE" }, quiet, NOW, false),
    ).toBe("STATUS");
    expect(
      writeBlocker(key, { ...clean, needsAnchor: true }, quiet, NOW, false),
    ).toBe("ANCHOR");
    expect(
      writeBlocker(key, { ...clean, openOpId: "op" }, quiet, NOW, false),
    ).toBe("OPEN_OP");
    expect(writeBlocker(key, clean, quiet, NOW, true)).toBe("BACKOFF");
    expect(
      writeBlocker(key, { ...clean, signalSeq: 2n }, quiet, NOW, false),
    ).toBe("READ_FIRST");
    expect(writeBlocker(key, { ...clean, seen: 90 }, quiet, NOW, false)).toBe(
      "SETTLED",
    );
    expect(
      writeBlocker(key, { ...clean, writeNotBefore: at(1) }, quiet, NOW, false),
    ).toBe("NOT_YET");
  });
  it("never takes a store below zero while the other has an unread change", () => {
    const below = { ...key, agreed: -2 };
    const unread = side({ side: "B", signalSeq: 1n, readSeq: 0n });
    expect(writeBlocker(below, clean, unread, NOW, false)).toBe("UNREAD_OTHER");
    expect(targetOf(-2, "CLAMP")).toBe(0);
    expect(
      writeBlocker(
        { ...below, targetMode: "CLAMP" },
        clean,
        unread,
        NOW,
        false,
      ),
    ).toBeNull();
  });
  it("stores the exact variables as text: one change, the op id as key and reference", () => {
    expect(
      stockRequestJson({
        id: "op-1",
        delta: -10,
        fromQty: 100,
        itemGid: "gid://shopify/InventoryItem/1",
        locationGid: "gid://shopify/Location/2",
      }),
    ).toBe(
      '{"input":{"name":"available","reason":"correction","referenceDocumentUri":"gid://syncpilot/StockOp/op-1","changes":[{"delta":-10,"changeFromQuantity":100,"inventoryItemId":"gid://shopify/InventoryItem/1","locationId":"gid://shopify/Location/2"}]},"idempotencyKey":"op-1"}',
    );
  });
});

describe("RECORD (4.2)", () => {
  const op: OpState = {
    id: "op",
    status: "SENT",
    fromQty: 100,
    toQty: 90,
    firstSentAt: NOW,
    nextAttemptAt: null,
    attempts: 1,
    failedAnswers: 0,
    concurrentSince: null,
    lastErrorCode: null,
  };
  const open = side({ side: "B", openOpId: "op", epoch: 3 });
  const record = (
    answer: Parameters<typeof applyWriteResult>[2],
    previousFailed = false,
    state = op,
  ) => applyWriteResult(state, open, answer, NOW, { previousFailed });

  it("moves seen, not agreed, when the group comes back, cached or not", () => {
    const result = record({
      kind: "APPLIED",
      groupGid: "g",
      groupCreatedAt: NOW,
    });
    expect(result.op.status).toBe("APPLIED");
    expect(result.side).toMatchObject({
      seen: 90,
      openOpId: null,
      epoch: 4,
      refusedRun: 0,
      lastWriteFrom: 100,
      lastWriteCreatedAt: NOW,
      lastSignal: "VERIFY",
    });
  });
  it("refuses on a stale number and keeps the amount owed", () => {
    const result = record({
      kind: "REFUSED",
      code: "CHANGE_FROM_QUANTITY_STALE",
    });
    expect(result.op.status).toBe("REFUSED");
    expect(result.side).toMatchObject({
      seen: 100,
      needRead: true,
      refusedRun: 1,
      readNotBefore: null,
      openOpId: null,
    });
    expect(result.wakeNow).toBe(true);
  });
  it("keeps the op open with the same key on every answer that says nothing final", () => {
    for (const answer of [
      { kind: "CONCURRENT", code: "IDEMPOTENCY_CONCURRENT_REQUEST" },
      { kind: "THROTTLED", code: "THROTTLED", retryAfterMs: 4000 },
      { kind: "UNAVAILABLE", code: "SERVICE_UNAVAILABLE" },
      { kind: "TRANSPORT", code: "UNKNOWN_OUTCOME" },
      { kind: "AUTH", code: "AUTH_FAILURE" },
      { kind: "GATE_CLOSED", code: "WRITES_DISABLED" },
    ] as const) {
      const result = record(answer);
      expect(result.side).toBeNull();
      expect(result.op.status).toBeUndefined();
    }
    expect(
      record({ kind: "CONCURRENT", code: "IDEMPOTENCY_CONCURRENT_REQUEST" }).op
        .concurrentSince,
    ).toEqual(NOW);
    expect(
      record({ kind: "THROTTLED", code: "THROTTLED", retryAfterMs: 4000 }).op
        .nextAttemptAt,
    ).toEqual(at(4000));
    expect(record({ kind: "THROTTLED", code: "THROTTLED" }).shop).toBe("NONE");
    expect(record({ kind: "TRANSPORT", code: "UNKNOWN_OUTCOME" }).shop).toBe(
      "FAIL",
    );
  });
  it("resends ADJUST_QUANTITIES_FAILED at 2.5 and 5 minutes, then refuses, and blocks on the second such op", () => {
    const first = record({
      kind: "ADJUST_FAILED",
      code: "ADJUST_QUANTITIES_FAILED",
    });
    expect(first.op).toMatchObject({
      failedAnswers: 1,
      nextAttemptAt: at(150_000),
    });
    expect(first.side).toBeNull();
    const third = record(
      { kind: "ADJUST_FAILED", code: "ADJUST_QUANTITIES_FAILED" },
      false,
      { ...op, failedAnswers: 2 },
    );
    expect(third.op.status).toBe("REFUSED");
    const after = record(
      { kind: "REFUSED", code: "IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED" },
      false,
      { ...op, failedAnswers: 1 },
    );
    expect(after.op.status).toBe("REFUSED");
    const blocked = record(
      { kind: "ADJUST_FAILED", code: "ADJUST_QUANTITIES_FAILED" },
      true,
      { ...op, failedAnswers: 2 },
    );
    expect(blocked.side?.status).toBe("BLOCKED_ADJUST_QUANTITIES_FAILED");
  });
  it("refuses an invalid item or location and lets the next read classify the side", () => {
    const result = record({ kind: "INVALID_TARGET", code: "INVALID_LOCATION" });
    expect(result.op.status).toBe("REFUSED");
    expect(result.side).toMatchObject({ openOpId: null, status: "OK" });
  });
  it("switches the pair to CLAMP on a refused negative", () => {
    expect(
      record({ kind: "NEGATIVE", code: "INVALID_QUANTITY_NEGATIVE" }).clamp,
    ).toBe(true);
  });
  it("fails and blocks on any other code, never a loop", () => {
    const result = record({ kind: "FAILED", code: "INVALID_QUANTITY_TOO_LOW" });
    expect(result.op.status).toBe("FAILED");
    expect(result.side?.status).toBe("BLOCKED_INVALID_QUANTITY_TOO_LOW");
  });
});

describe("stock-codes", () => {
  it("reads a group, the first user error, and a payload that says nothing", () => {
    expect(
      classifyApplyData({
        inventoryAdjustQuantities: {
          inventoryAdjustmentGroup: { id: "g", createdAt: NOW.toISOString() },
          userErrors: [],
        },
      }),
    ).toEqual({ kind: "APPLIED", groupGid: "g", groupCreatedAt: NOW });
    expect(
      classifyApplyData({
        inventoryAdjustQuantities: {
          inventoryAdjustmentGroup: null,
          userErrors: [{ code: "CHANGE_FROM_QUANTITY_STALE" }],
        },
      }).kind,
    ).toBe("REFUSED");
    expect(
      classifyApplyData({
        inventoryAdjustQuantities: {
          inventoryAdjustmentGroup: null,
          userErrors: [],
        },
      }).kind,
    ).toBe("TRANSPORT");
  });
  it("maps every code of the RECORD table, and an unlisted one to FAILED", () => {
    expect(classifyCode("IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED").kind).toBe(
      "REFUSED",
    );
    expect(classifyCode("IDEMPOTENCY_CONCURRENT_REQUEST").kind).toBe(
      "CONCURRENT",
    );
    expect(classifyCode("SERVICE_UNAVAILABLE").kind).toBe("UNAVAILABLE");
    expect(classifyCode("ADJUST_QUANTITIES_FAILED").kind).toBe("ADJUST_FAILED");
    expect(classifyCode("INVALID_INVENTORY_ITEM").kind).toBe("INVALID_TARGET");
    expect(classifyCode("INVALID_QUANTITY_NEGATIVE").kind).toBe("NEGATIVE");
    for (const code of [
      "NON_MUTABLE_INVENTORY_ITEM",
      "INVALID_QUANTITY_TOO_HIGH",
      "INVALID_REASON",
      "IDEMPOTENCY_KEY_PARAMETER_MISMATCH",
      "SOMETHING_NEW",
    ])
      expect(classifyCode(code).kind).toBe("FAILED");
  });
  it("tells a closed switch, a throttle, an auth failure and an uncertain call apart", () => {
    expect(
      classifyApplyError(new SyncError("WRITES_DISABLED", "off")).kind,
    ).toBe("GATE_CLOSED");
    const throttled = new SyncError("THROTTLED", "t", true);
    throttled.retryAfterMs = 2000;
    expect(classifyApplyError(throttled)).toEqual({
      kind: "THROTTLED",
      code: "THROTTLED",
      retryAfterMs: 2000,
    });
    expect(
      classifyApplyError(new SyncError("UNKNOWN_OUTCOME", "lost", false, true))
        .kind,
    ).toBe("TRANSPORT");
    expect(classifyApplyError(new SyncError("AUTH_FAILURE", "401")).kind).toBe(
      "AUTH",
    );
  });
});

describe("RESOLVE past the key window (4.3)", () => {
  const op = { toQty: 90, firstSentAt: NOW };
  it("proves not applied or applied, or asks a person; a non-value anchors", () => {
    expect(resolveExpired(op, value(100, 0, at(-61_000)))).toBe(
      "ASSUMED_NOT_APPLIED",
    );
    expect(resolveExpired(op, value(90, 0, at(30_000)))).toBe(
      "ASSUMED_APPLIED",
    );
    expect(resolveExpired(op, value(85, 0, at(30_000)))).toBe("AMBIGUOUS");
    expect(resolveExpired(op, value(90, 0, at(3_600_000)))).toBe("AMBIGUOUS");
    expect(resolveExpired(op, value(90, 0, null))).toBe("AMBIGUOUS");
    expect(resolveExpired(op, { kind: "GONE" })).toBe("NON_VALUE");
  });
});

describe("Seed (4.4)", () => {
  const known = { seedSide: "A", seedKnownOther: 0 };
  it("writes the other side to the seed side's number, counting Y's change since", () => {
    expect(seedKey(known, { A: value(96), B: value(0) }, true)).toMatchObject({
      kind: "SEED",
      agreed: 96,
      seen: { A: 96, B: 0 },
      signalSide: null,
    });
    expect(seedKey(known, { A: value(96), B: value(3) }, true)).toMatchObject({
      kind: "SEED",
      seen: { B: 0 },
      signalSide: "B",
    });
  });
  it("blocks when X is not a value, and activates a missing level only in writing mode", () => {
    expect(
      seedKey(known, { A: { kind: "NOT_STOCKED" }, B: value(0) }, true).kind,
    ).toBe("BLOCKED");
    expect(
      seedKey(known, { A: value(5), B: { kind: "NOT_STOCKED" } }, true),
    ).toEqual({ kind: "ACTIVATE", sides: ["B"] });
    expect(
      seedKey(known, { A: value(5), B: { kind: "NOT_STOCKED" } }, false).kind,
    ).toBe("WAIT");
    expect(
      seedKey(known, { A: value(5), B: { kind: "UNTRACKED" } }, true).kind,
    ).toBe("BLOCKED");
  });
  it("with no winner: equal numbers stand, differing ones hold both sides for a person", () => {
    const none = { seedSide: null, seedKnownOther: null };
    expect(seedKey(none, { A: value(7), B: value(7) }, true)).toMatchObject({
      agreed: 7,
      heldBaseline: false,
    });
    expect(seedKey(none, { A: value(7), B: value(0) }, true)).toMatchObject({
      agreed: null,
      heldBaseline: true,
    });
    expect(
      seedKey(
        { seedSide: "B", seedKnownOther: null },
        { A: value(0), B: value(7) },
        true,
      ),
    ).toMatchObject({ agreed: 7, heldBaseline: false });
    expect(
      seedKey(
        none,
        { A: { kind: "NOT_STOCKED" }, B: { kind: "NOT_STOCKED" } },
        true,
      ),
    ).toEqual({ kind: "ACTIVATE", sides: ["A", "B"] });
    expect(seedKey(none, { A: { kind: "GONE" }, B: value(1) }, true).kind).toBe(
      "BLOCKED",
    );
  });
});

describe("Re-baseline and Finish", () => {
  it("takes both stores' numbers, and the winner's as agreed", () => {
    const result = applyRebaseline(
      { ...key0, agreed: 50, rebaselineFrom: "B" },
      {
        A: { side: side(), read: value(80, 2), q: 4n },
        B: { side: side({ side: "B" }), read: value(70), q: 5n },
      },
      "B",
    );
    expect(result?.key).toMatchObject({ agreed: 70, rebaselineFrom: null });
    expect(result?.A).toMatchObject({
      seen: 80,
      seenCommitted: 2,
      readSeq: 4n,
    });
  });
  it("wakes for the earliest due thing, never for a held side, never before backoff ends", () => {
    const key = { ...key0, agreed: 90, targetMode: "MIRROR" };
    const settled = side({ seen: 90, signalSeq: 1n, readSeq: 1n });
    const wake = (state: SideState, backoffUntil: Date | null = null) =>
      nextWake(key, [{ state, other: settled, backoffUntil, op: null }], NOW);
    expect(wake(settled)).toBeNull();
    const dirty = side({ readNotBefore: at(2000) });
    expect(wake(dirty)).toEqual(at(2000));
    expect(wake(dirty, at(9000))).toEqual(at(9000));
    expect(wake({ ...dirty, status: "HELD_LARGE" })).toBeNull();
    expect(
      wake(
        side({
          seen: 100,
          signalSeq: 1n,
          readSeq: 1n,
          writeNotBefore: at(60_000),
        }),
      ),
    ).toEqual(at(60_000));
  });
  it("reads a pair's limits over the defaults", () => {
    expect(stockLimits({ largeAbs: 5, bogus: 1, settleMs: "x" }).largeAbs).toBe(
      5,
    );
    expect(stockLimits(null).settleMs).toBe(2000);
  });
});

describe("Appendix A stock documents", () => {
  it("carry @idempotent on both inventory mutations, which the validator accepts missing", () => {
    const source = readFileSync("app/domain/sync-operations.ts", "utf8");
    for (const field of ["inventoryAdjustQuantities", "inventoryActivate"]) {
      const uses = source
        .split("\n")
        .filter((line) => line.includes(`${field}(`));
      expect(uses.length).toBeGreaterThan(0);
      for (const line of uses)
        expect(line).toContain("@idempotent(key: $idempotencyKey)");
    }
    expect(operations.STOCK_APPLY_MUTATION).toContain(
      "mutation SyncPilotStockApply(",
    );
    expect(operations.STOCK_ACTIVATE_MUTATION).toContain(
      "mutation SyncPilotStockActivate(",
    );
    expect(operations.STOCK_HISTORY_LINK_QUERY).toContain(
      "inventoryHistoryUrl",
    );
    expect(operations.CHANGED_PRODUCTS_QUERY).toContain("sortKey: UPDATED_AT");
  });
});
