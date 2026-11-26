import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STOCK_LIMITS,
  applyRead,
  applyRebaseline,
  applyWriteResult,
  nextWake,
  type ObserveInput,
  type OpState,
  type SideState,
  type StockRead,
} from "../app/domain/stock-sync";
import { runContract, type ContractDeps } from "../scripts/devstore-contract";
import { FakeShopify } from "./integration/two-store/fake-shopify";

/** Regression tests for the package 2 review findings, in the pure stock core. */
const NOW = new Date("2026-11-26T10:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
const side = (overrides: Partial<SideState> = {}): SideState => ({
  side: "B",
  seen: 30,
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
const value = (available: number, committed = 0): StockRead => ({
  kind: "VALUE",
  available,
  committed,
  updatedAt: NOW,
});
const key0 = {
  agreed: 30,
  oversold: false,
  wakeAt: null,
  rebaselineFrom: null,
};
const observe = (overrides: Partial<ObserveInput> = {}) =>
  applyRead({
    key: key0,
    side: side(),
    other: side({ side: "A", signalSeq: 0n }),
    read: value(30),
    capturedSeq: 1n,
    capturedEpoch: 0,
    now: NOW,
    observing: false,
    size: {
      limits: DEFAULT_STOCK_LIMITS,
      n: 30,
      inRecovery: false,
      editKeys: 0,
      largeUp: 0,
      largeDown: 0,
    },
    ...overrides,
  });

describe("needRead and the large wait end with a read that settles the side (findings 1, 13)", () => {
  it("a non-value read clears needRead, largeSince and largeDelta", () => {
    const waiting = side({
      needRead: true,
      largeSince: at(-70_000),
      largeDelta: -30,
      readNotBefore: at(-10_000),
    });
    const result = observe({ side: waiting, read: { kind: "GONE" } });
    expect(result.outcome).toBe("NON_VALUE");
    expect(result.side).toMatchObject({
      status: "GONE",
      needsAnchor: true,
      readSeq: 1n,
      needRead: false,
      largeSince: null,
      largeDelta: null,
    });
  });

  it("a re-baseline clears needRead and the large wait on both sides", () => {
    const held = side({
      status: "HELD_LARGE",
      seen: 100,
      needRead: true,
      largeSince: at(-70_000),
      largeDelta: -60,
    });
    const result = applyRebaseline(
      { ...key0, agreed: 100, rebaselineFrom: "A" },
      {
        A: { side: side({ side: "A", seen: 100 }), read: value(100), q: 2n },
        B: { side: held, read: value(40), q: 3n },
      },
      "A",
    );
    expect(result?.B).toMatchObject({
      status: "OK",
      seen: 40,
      needRead: false,
      largeSince: null,
      largeDelta: null,
    });
  });

  it("a clean side with needRead wakes nothing, read or write", () => {
    const key = { ...key0, agreed: 100, targetMode: "MIRROR" };
    const settled = side({ side: "A", seen: 100, signalSeq: 1n, readSeq: 1n });
    const wake = (state: SideState) =>
      nextWake(
        key,
        [{ state, other: settled, backoffUntil: null, op: null }],
        NOW,
      );
    expect(
      wake(
        side({ status: "GONE", needRead: true, signalSeq: 1n, readSeq: 1n }),
      ),
    ).toBeNull();
    expect(
      wake(side({ seen: 40, needRead: true, signalSeq: 1n, readSeq: 1n })),
    ).toBeNull();
    // A dirty side still wakes for its read.
    expect(wake(side({ needRead: true, readNotBefore: at(5000) }))).toEqual(
      at(5000),
    );
  });

  it("after a pass that did nothing, what was due waits until the given time; later times stay", () => {
    const key = { ...key0, agreed: 100, targetMode: "MIRROR" };
    const settled = side({ side: "A", seen: 100, signalSeq: 1n, readSeq: 1n });
    const due = side({ seen: 100 });
    const later = side({ seen: 100, readNotBefore: at(5000) });
    const entry = (state: SideState) => ({
      state,
      other: settled,
      backoffUntil: null,
      op: null,
    });
    expect(nextWake(key, [entry(due)], NOW, at(60_000))).toEqual(at(60_000));
    expect(nextWake(key, [entry(later)], NOW, at(60_000))).toEqual(at(5000));
    expect(nextWake(key, [entry(due)], NOW)).toEqual(NOW);
    // A side that waits for its store's backoff keeps the backoff's end.
    expect(
      nextWake(
        key,
        [{ ...entry(due), backoffUntil: at(2000) }],
        NOW,
        at(60_000),
      ),
    ).toEqual(at(2000));
  });
});

describe("RECORD and Observe for writes that cannot go now (findings 4, 5)", () => {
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
  const open = side({ seen: 100, openOpId: "op", epoch: 3 });
  const record = (answer: Parameters<typeof applyWriteResult>[2]) =>
    applyWriteResult(op, open, answer, NOW, { previousFailed: false });

  it("a closed switch keeps the op open and tries the same key again no sooner than a would-write retry", () => {
    const result = record({ kind: "GATE_CLOSED", code: "INVENTORY_DISABLED" });
    expect(result.side).toBeNull();
    expect(result.op.nextAttemptAt).toEqual(
      at(DEFAULT_STOCK_LIMITS.wouldWriteRetryMs),
    );
  });

  it("an invalid item or location is a refusal: a read is owed, and the run counts", () => {
    const result = record({ kind: "INVALID_TARGET", code: "INVALID_LOCATION" });
    expect(result.op.status).toBe("REFUSED");
    expect(result.side).toMatchObject({
      openOpId: null,
      status: "OK",
      needRead: true,
      refusedRun: 1,
      signalSeq: 2n,
    });
  });

  it("a read that shows the same number after such a refusal blocks the side; after a stale refusal it does not", () => {
    const owed = side({ seen: 100, needRead: true, refusedRun: 1 });
    const blocked = observe({
      key: { ...key0, agreed: 90 },
      side: owed,
      read: value(100),
      refusedCode: "INVALID_LOCATION",
    });
    expect(blocked.outcome).toBe("BLOCKED");
    expect(blocked.side).toMatchObject({
      status: "BLOCKED_INVALID_LOCATION",
      needRead: false,
      readSeq: 1n,
    });
    expect(blocked.events.map((e) => e.kind)).toEqual(["FAILED"]);
    const stale = observe({
      key: { ...key0, agreed: 90 },
      side: owed,
      read: value(100),
      refusedCode: "CHANGE_FROM_QUANTITY_STALE",
    });
    expect(stale.outcome).toBe("UNCHANGED");
    expect(stale.side.status).toBe("OK");
  });
});

describe("the pair stop after a recovery window (finding 10)", () => {
  it("an edit accepted inside the window does not set lastEditAt, and still counts for the key edit limit", () => {
    const inside = observe({
      read: value(29),
      size: {
        limits: DEFAULT_STOCK_LIMITS,
        n: 30,
        inRecovery: true,
        editKeys: 0,
        largeUp: 0,
        largeDown: 0,
      },
    });
    expect(inside.outcome).toBe("ACCEPTED");
    expect(inside.side).toMatchObject({ lastEditAt: null, editCount: 1 });
    const outside = observe({ read: value(29) });
    expect(outside.side.lastEditAt).toEqual(NOW);
  });
});

describe("scripts/devstore-contract.ts --cases (finding 15)", () => {
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
  });

  it("runs T1 first whatever --cases names, and stops when it fails", async () => {
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    process.env.AUTOMATIC_SYNC_ENABLED = "false";
    const store = new FakeShopify();
    store.assumptions.replayStale = true;
    const shop = "dev.myshopify.com",
      location = "gid://shopify/Location/7";
    store.store(shop).locations.set(location, { active: true });
    const request = vi.fn(
      async (
        s: string,
        document: string,
        variables: Record<string, unknown> = {},
        options = {},
      ) => {
        if (document.includes("query SyncPilotPreflight"))
          return {
            shop: { myshopifyDomain: shop, plan: { partnerDevelopment: true } },
          };
        if (document.includes("mutation SyncPilotProductSet")) {
          const variants = (["DENY", "CONTINUE"] as const).map(
            (policy, index) => {
              const item = `gid://shopify/InventoryItem/8${index}`;
              store
                .store(shop)
                .items.set(item, { tracked: true, product: null });
              return {
                id: `gid://shopify/ProductVariant/8${index}`,
                inventoryPolicy: policy,
                inventoryItem: { id: item, tracked: true },
              };
            },
          );
          return {
            productSet: {
              product: {
                id: "gid://shopify/Product/8",
                variants: { nodes: variants },
              },
              userErrors: [],
            },
          };
        }
        return store.request(s, document, variables, options);
      },
    );
    const deps: ContractDeps = {
      request,
      deliveries: async () => [],
      ask: null,
      wait: async () => undefined,
      now: () => new Date("2026-11-26T10:00:00Z"),
      log: () => undefined,
    };
    const report = await runContract(
      { shop, locationId: location, cases: ["T4", "T5"] },
      deps,
    );
    expect(report.results.map((r) => [r.case, r.status])).toEqual([
      ["T1", "FAIL"],
    ]);
  });
});
