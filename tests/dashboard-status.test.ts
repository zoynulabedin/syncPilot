import { describe, expect, it } from "vitest";
import {
  dayStart,
  guardActions,
  lastManualLine,
  rowWords,
  statusLine,
  type StatusInput,
} from "../app/domain/dashboard";

/**
 * The dashboard's status line (WPAS-v2 section 9): rows are checked top to bottom, and
 * the first that matches decides. And what each stop offers (section 11).
 */
const A = "status-a.myshopify.com";
const B = "status-b.myshopify.com";
const all = { SYNC: true, INVENTORY: true, AUTOMATIC: true, DELETE: false };
const pair = (overrides: Partial<StatusInput> = {}): StatusInput => ({
  status: "ON",
  pausedFrom: null,
  pauseReason: null,
  pausedAt: null,
  manualUntil: null,
  stockStop: null,
  stockStopSide: null,
  needsRebaseline: false,
  holds: {},
  switches: all,
  workerFresh: true,
  unreachable: [],
  deletesApproved: false,
  windowOpen: false,
  shops: { A, B },
  copy: null,
  ...overrides,
});
const line = (overrides: Partial<StatusInput> = {}) =>
  statusLine(pair(overrides));

describe("the status line", () => {
  it.each<[string, Partial<StatusInput>, string, string]>([
    ["off", { status: "OFF", workerFresh: false }, "OFF", "Off"],
    [
      "a stale worker, before everything but Off",
      { workerFresh: false, stockStop: "MANY_SMALL_EDITS" },
      "WORKER_STOPPED",
      "Not syncing: the worker has stopped",
    ],
    ["watching", { status: "OBSERVING" }, "WATCHING", "Watching only"],
    [
      "a stock stop, naming the store whose edits set it",
      {
        stockStop: "MANY_SMALL_EDITS",
        stockStopSide: "B",
        switches: { ...all, SYNC: false },
      },
      "STOPPED",
      `Stopped: many stock edits in ${B} within 10 minutes. Stock waits for your choice below; products keep syncing`,
    ],
    [
      "writes off on the server",
      { switches: { ...all, INVENTORY: false } },
      "WRITES_OFF",
      "Writes are off on the server",
    ],
    [
      "a store not answering",
      {
        unreachable: [{ shop: B, lastOkAt: "2026-11-26T08:02:00.000Z" }],
        holds: { "PRICES:A": { held: true } },
      },
      "WAITING_FOR_STORE",
      `Waiting for ${B}, last read 14:02`,
    ],
    [
      "a kind held",
      {
        holds: {
          "PRICES:A": { held: true },
          "CHANGED_FIELDS:B": { held: false },
        },
      },
      "HOLD_OPEN",
      `On, except prices from ${A}: held, see below`,
    ],
    [
      "a delete stop",
      { holds: { "PRODUCT_DELETES:A": { held: true, count: 64 } } },
      "HOLD_OPEN",
      `Stopped: 64 products were deleted in ${A} within an hour. Nothing was deleted in ${B}`,
    ],
    ["on", {}, "ON", "On, syncing both ways, deletes off"],
    [
      "on with deletes approved and switched on",
      { switches: { ...all, DELETE: true }, deletesApproved: true },
      "ON",
      "On, syncing both ways",
    ],
    [
      "deletes switched on but one direction unapproved",
      { switches: { ...all, DELETE: true } },
      "ON",
      "On, syncing both ways, deletes off",
    ],
    [
      "a manual window with Automatic off",
      { switches: { ...all, AUTOMATIC: false }, windowOpen: true },
      "MANUAL_RUNNING",
      "Manual sync running",
    ],
    [
      "a manual window while paused by the owner",
      {
        status: "PAUSED",
        pauseReason: "OWNER",
        pausedFrom: "ON",
        windowOpen: true,
      },
      "MANUAL_RUNNING",
      "Manual sync running, automatic stays paused",
    ],
    [
      "Automatic off with no window",
      { switches: { ...all, AUTOMATIC: false } },
      "MANUAL_ONLY",
      "Manual only: Automatic is off on the server",
    ],
    [
      "paused by the owner",
      { status: "PAUSED", pauseReason: "OWNER", pausedFrom: "ON" },
      "PAUSED",
      "Paused by you",
    ],
    [
      "paused from watching, which never has a window",
      {
        status: "PAUSED",
        pauseReason: "OWNER",
        pausedFrom: "OBSERVING",
        windowOpen: true,
      },
      "PAUSED",
      "Paused by you",
    ],
    [
      "paused after a restore",
      { status: "PAUSED", pauseReason: "RESTORE", pausedFrom: "ON" },
      "PAUSED",
      "Paused after a database restore: when you resume, choose which store's stock numbers stand",
    ],
  ])("%s", (_, input, row, words) => {
    expect(line(input)).toMatchObject({ row, line: words });
  });

  it("shows a running first copy's own line in place of a running row, and not over a stop", () => {
    const copy = {
      running: true,
      line: "Copying: 412 of 1,300 products, about 25 minutes left",
    };
    expect(line({ copy })).toMatchObject({ row: "COPYING", line: copy.line });
    expect(
      line({ copy, switches: { ...all, AUTOMATIC: false }, windowOpen: true }),
    ).toMatchObject({ row: "COPYING" });
    expect(line({ copy, stockStop: "MANY_SMALL_EDITS" }).row).toBe("STOPPED");
    expect(line({ copy: { ...copy, running: false } }).row).toBe("ON");
  });

  it("names the last manual sync's result", () => {
    expect(lastManualLine(null)).toBeNull();
    expect(lastManualLine({ startedAt: "2026-11-26T08:00:00.000Z" })).toBe(
      "Last manual sync: running",
    );
    expect(
      lastManualLine({
        startedAt: "2026-11-26T08:00:00.000Z",
        closedAt: "2026-11-26T08:10:00.000Z",
        finishedAt: "2026-11-26T08:10:00.000Z",
        changed: 12,
        failed: 1,
      }),
    ).toBe("Last manual sync: finished at 14:10, 12 changed, 1 failed");
    expect(
      lastManualLine({
        startedAt: "2026-11-26T08:00:00.000Z",
        closedAt: "2026-11-26T14:00:00.000Z",
        finishedAt: null,
        waiting: 7,
      }),
    ).toBe("Last manual sync: not finished, 7 waiting");
  });

  it("counts today from midnight in Bangladesh", () => {
    expect(dayStart(new Date("2026-11-26T17:59:00.000Z")).toISOString()).toBe(
      "2026-11-25T18:00:00.000Z",
    );
    expect(dayStart(new Date("2026-11-26T18:00:00.000Z")).toISOString()).toBe(
      "2026-11-26T18:00:00.000Z",
    );
  });
});

describe("each stop's choices", () => {
  const offered = (kind: string) =>
    guardActions(kind, "A").map((action) => action.intent);

  it("offers section 11's choices by kind; Leave it stopped is doing nothing", () => {
    expect(offered("NEW_PRODUCTS")).toEqual([
      "guard-let-through",
      "guard-ignore",
    ]);
    for (const kind of [
      "CHANGED_FIELDS",
      "STATUS_AWAY",
      "AUTO_OVERWRITES",
      "PRICES",
      "SUSPICIOUS_PRICES",
      "IMAGE_REMOVALS",
    ])
      expect(offered(kind)).toEqual(["guard-let-through", "guard-undo"]);
    expect(offered("WIPED")).toEqual(["guard-let-through"]);
    expect(offered("SHOP_MISMATCH")).toEqual(["guard-let-through"]);
    // Removals are let through, never undone (package 5).
    expect(offered("VARIANT_REMOVALS")).toEqual(["guard-let-through"]);
    // Package 7's deletes: its own Let these through, and Restore.
    expect(offered("PRODUCT_DELETES")).toEqual(["guard-let-through", "guard-restore"]);
  });

  it("carries the kind and the side to the service", () => {
    expect(guardActions("NEW_PRODUCTS", "B")[0].fields).toEqual({
      kind: "NEW_PRODUCTS",
      side: "B",
    });
  });

  it("names every code of section 9's table, and any other code in words", () => {
    expect(rowWords("BLOCKED_NEGATIVE")).toBe("Write refused");
    expect(rowWords("HELD_BASELINE")).toBe(
      "The stores show different numbers for a newly linked item",
    );
    expect(rowWords("SOMETHING_NEW")).toBe("Something new");
  });
});
