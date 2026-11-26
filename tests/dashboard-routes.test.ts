import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dashboard,
  links,
  overview,
  overwritten,
  partner,
  shop,
  stock,
} from "./dashboard-fixtures";

/**
 * The dashboard, Needs a look, Synced products, Stock levels and Help (WPAS-v2 section
 * 9): each owner choice reaches its service with exactly the form's values, a refusal
 * shows its own words, and each page shows what its reader gave it. The services are
 * mocked here; the readers and the new choices run on PostgreSQL in
 * tests/integration/dashboard-needs-a-look.
 */
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getOverview: vi.fn(),
  getWorkspace: vi.fn(),
  resolveConflict: vi.fn(),
  retryJob: vi.fn(),
  deleteMapping: vi.fn(),
  databaseNow: vi.fn(),
  getDashboard: vi.fn(),
  getNeedsALook: vi.fn(),
  getOverwritten: vi.fn(),
  getResolved: vi.fn(),
  getLinks: vi.fn(),
  getStockLevels: vi.fn(),
  pausePair: vi.fn(),
  resumePair: vi.fn(),
  syncNow: vi.fn(),
  turnOffPair: vi.fn(),
  acceptStock: vi.fn(),
  rejectStock: vi.fn(),
  setBothStock: vi.fn(),
  leaveBothInvalid: vi.fn(),
  answerStockWrite: vi.fn(),
  rebaselineStockKey: vi.fn(),
  retryStock: vi.fn(),
  checkStockNow: vi.fn(),
  switchPairToClamp: vi.fn(),
  clearStockStop: vi.fn(),
  letGuardThrough: vi.fn(),
  undoGuardHold: vi.fn(),
  resumeProduct: vi.fn(),
  syncThisProduct: vi.fn(),
  resolveCopyHold: vi.fn(),
  retryFailed: vi.fn(),
  letNewProductsThrough: vi.fn(),
  ignoreNewProducts: vi.fn(),
  tryFieldAgain: vi.fn(),
  skipRejectedField: vi.fn(),
  deleteNow: vi.fn(),
  keepProduct: vi.fn(),
  deleteVariantNow: vi.fn(),
  keepVariant: vi.fn(),
  letDeletesThrough: vi.fn(),
  restoreHeldDeletes: vi.fn(),
  approveDeleteDirection: vi.fn(),
  withdrawDeleteDirection: vi.fn(),
  useStoreStructure: vi.fn(),
  pairMediaByPosition: vi.fn(),
  skipMedia: vi.fn(),
  retryMedia: vi.fn(),
}));
vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: mocks.auth },
}));
vi.mock("../app/services/control-plane.server", () => ({
  getOverview: mocks.getOverview,
  getWorkspace: mocks.getWorkspace,
  resolveConflict: mocks.resolveConflict,
  retryJob: mocks.retryJob,
  deleteMapping: mocks.deleteMapping,
}));
vi.mock("../app/services/database-clock.server", () => ({
  databaseNow: mocks.databaseNow,
}));
vi.mock("../app/services/dashboard.server", () => ({
  getDashboard: mocks.getDashboard,
  getNeedsALook: mocks.getNeedsALook,
  getOverwritten: mocks.getOverwritten,
  getResolved: mocks.getResolved,
  getLinks: mocks.getLinks,
  getStockLevels: mocks.getStockLevels,
}));
vi.mock("../app/services/pair-controls.server", () => ({
  pausePair: mocks.pausePair,
  resumePair: mocks.resumePair,
  syncNow: mocks.syncNow,
  turnOffPair: mocks.turnOffPair,
}));
vi.mock("../app/services/stock-actions.server", () => ({
  acceptStock: mocks.acceptStock,
  rejectStock: mocks.rejectStock,
  setBothStock: mocks.setBothStock,
  leaveBothInvalid: mocks.leaveBothInvalid,
  answerStockWrite: mocks.answerStockWrite,
  rebaselineStockKey: mocks.rebaselineStockKey,
  retryStock: mocks.retryStock,
  checkStockNow: mocks.checkStockNow,
  switchPairToClamp: mocks.switchPairToClamp,
  clearStockStop: mocks.clearStockStop,
}));
vi.mock("../app/services/product-actions.server", () => ({
  letGuardThrough: mocks.letGuardThrough,
  undoGuardHold: mocks.undoGuardHold,
  resumeProduct: mocks.resumeProduct,
  syncThisProduct: mocks.syncThisProduct,
}));
vi.mock("../app/services/switch-on.server", () => ({
  resolveCopyHold: mocks.resolveCopyHold,
  retryFailed: mocks.retryFailed,
}));
vi.mock("../app/services/delete-flow.server", () => ({
  deleteNow: mocks.deleteNow,
  keepProduct: mocks.keepProduct,
  deleteVariantNow: mocks.deleteVariantNow,
  keepVariant: mocks.keepVariant,
  letDeletesThrough: mocks.letDeletesThrough,
  restoreHeldDeletes: mocks.restoreHeldDeletes,
  approveDeleteDirection: mocks.approveDeleteDirection,
  withdrawDeleteDirection: mocks.withdrawDeleteDirection,
}));
vi.mock("../app/services/variant-pass.server", () => ({
  useStoreStructure: mocks.useStoreStructure,
}));
vi.mock("../app/services/media-actions.server", () => ({
  pairMediaByPosition: mocks.pairMediaByPosition,
  skipMedia: mocks.skipMedia,
  retryMedia: mocks.retryMedia,
}));
vi.mock("../app/services/needs-a-look-actions.server", () => ({
  letNewProductsThrough: mocks.letNewProductsThrough,
  ignoreNewProducts: mocks.ignoreNewProducts,
  tryFieldAgain: mocks.tryFieldAgain,
  skipRejectedField: mocks.skipRejectedField,
}));
import { DomainError } from "../app/domain/guards";
import type { Actor } from "../app/services/authorization.server";
import Overview, {
  action as dashboardAction,
  loader as dashboardLoader,
} from "../app/routes/app._index";
import NeedsALook, {
  action as lookAction,
  loader as lookLoader,
} from "../app/routes/app.conflicts";
import SyncedProducts, { loader as linksLoader } from "../app/routes/app.links";
import StockLevels, { loader as stockLoader } from "../app/routes/app.stock";
import Help from "../app/routes/app.help";

const owner: Actor = { shop, userId: "101", role: "OWNER" };
const signIn = (actor: Actor) =>
  mocks.auth.mockResolvedValue({
    session: {
      shop: actor.shop,
      onlineAccessInfo: {
        associated_user: {
          id: Number(actor.userId),
          account_owner: actor.role === "OWNER",
        },
      },
    },
  });
const base = "https://sync.example.invalid";
const args = (path: string) => ({
  url: new URL(`${base}${path}`),
  pattern: path,
  params: {},
  context: {},
});
const get = (path: string): LoaderFunctionArgs => ({
  ...args(path),
  request: new Request(`${base}${path}`),
});
const post = (
  fields: [string, string][],
  path = "/app",
): ActionFunctionArgs => ({
  ...args(path),
  request: new Request(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  }),
});
function render(Component: ComponentType, path: string, data: unknown) {
  const Stub = createRoutesStub([
    { id: "page", path: path.split("?")[0], Component, loader: () => data },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [`${path}${path.includes("?") ? "&" : "?"}shop=${shop}`],
      hydrationData: { loaderData: { page: data } },
    }),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.databaseNow.mockResolvedValue(new Date());
});

describe("the dashboard's loader", () => {
  it("reads the dashboard for a paired store and nothing more for an unpaired one", async () => {
    signIn(owner);
    mocks.getOverview.mockResolvedValue({
      ...overview(),
      dashboard: undefined,
      heartbeats: [],
    });
    mocks.getDashboard.mockResolvedValue(dashboard());
    await expect(dashboardLoader(get("/app"))).resolves.toMatchObject({
      dashboard: { status: { row: "ON" } },
      copy: { retryFailed: true },
    });
    expect(mocks.getDashboard).toHaveBeenCalledWith(owner);
    mocks.getOverview.mockResolvedValue({
      ...overview(),
      workspace: null,
      heartbeats: [],
    });
    await expect(dashboardLoader(get("/app"))).resolves.toMatchObject({
      dashboard: null,
    });
    expect(mocks.getDashboard).toHaveBeenCalledTimes(1);
  });
});

describe("every owner choice reaches its service with the form's values", () => {
  const cases: [string, [string, string][], keyof typeof mocks, unknown][] = [
    ["pause", [], "pausePair", undefined],
    ["resume", [], "resumePair", {}],
    ["resume", [["stockNumbers", "B"]], "resumePair", { stockNumbers: "B" }],
    ["sync-now", [], "syncNow", undefined],
    ["turn-off", [], "turnOffPair", undefined],
    ["retry-failed", [], "retryFailed", undefined],
    [
      "stock-accept",
      [
        ["keyId", "k1"],
        ["side", "A"],
      ],
      "acceptStock",
      { keyId: "k1", side: "A" },
    ],
    [
      "stock-reject",
      [
        ["keyId", "k1"],
        ["side", "B"],
      ],
      "rejectStock",
      { keyId: "k1", side: "B" },
    ],
    [
      "stock-accept-all",
      [
        ["item", "k1:A"],
        ["item", "k2:B"],
      ],
      "acceptStock",
      {
        items: [
          { keyId: "k1", side: "A" },
          { keyId: "k2", side: "B" },
        ],
      },
    ],
    [
      "stock-reject-all",
      [["item", "k1:A"]],
      "rejectStock",
      { items: [{ keyId: "k1", side: "A" }] },
    ],
    [
      "stock-set-both",
      [
        ["keyId", "k1"],
        ["quantity", "50"],
      ],
      "setBothStock",
      { keyId: "k1", quantity: 50 },
    ],
    [
      "stock-leave",
      [["conflictId", "c1"]],
      "leaveBothInvalid",
      { conflictId: "c1" },
    ],
    [
      "stock-landed",
      [
        ["keyId", "k1"],
        ["side", "B"],
      ],
      "answerStockWrite",
      { keyId: "k1", side: "B", landed: true },
    ],
    [
      "stock-not-landed",
      [
        ["keyId", "k1"],
        ["side", "B"],
      ],
      "answerStockWrite",
      { keyId: "k1", side: "B", landed: false },
    ],
    [
      "stock-rebaseline",
      [
        ["keyId", "k1"],
        ["winner", "A"],
      ],
      "rebaselineStockKey",
      { keyId: "k1", winner: "A" },
    ],
    [
      "stock-retry",
      [
        ["keyId", "k1"],
        ["side", "A"],
      ],
      "retryStock",
      { keyId: "k1", side: "A" },
    ],
    ["stock-retry", [["keyId", "k1"]], "retryStock", { keyId: "k1" }],
    ["stock-check", [["keyId", "k1"]], "checkStockNow", { keyId: "k1" }],
    ["stock-clamp", [["opId", "op1"]], "switchPairToClamp", { opId: "op1" }],
    ["stock-stop-real", [], "clearStockStop", { choice: "REAL" }],
    ["stock-stop-put-back", [], "clearStockStop", { choice: "PUT_BACK" }],
    [
      "guard-let-through",
      [
        ["kind", "CHANGED_FIELDS"],
        ["side", "B"],
      ],
      "letGuardThrough",
      { kind: "CHANGED_FIELDS", side: "B" },
    ],
    [
      "guard-let-through",
      [
        ["kind", "NEW_PRODUCTS"],
        ["side", "B"],
      ],
      "letNewProductsThrough",
      { side: "B" },
    ],
    [
      "guard-undo",
      [
        ["kind", "PRICES"],
        ["side", "A"],
      ],
      "undoGuardHold",
      { kind: "PRICES", side: "A" },
    ],
    [
      "guard-ignore",
      [
        ["kind", "NEW_PRODUCTS"],
        ["side", "A"],
      ],
      "ignoreNewProducts",
      { side: "A" },
    ],
    ["product-resume", [["linkId", "l1"]], "resumeProduct", { linkId: "l1" }],
    ["product-sync", [["linkId", "l1"]], "syncThisProduct", { linkId: "l1" }],
    [
      "product-stop",
      [["linkId", "l1"]],
      "deleteMapping",
      { kind: "PRODUCT", id: "l1" },
    ],
    [
      "copy-hold",
      [
        ["conflictId", "c1"],
        ["action", "COPY_ANYWAY"],
      ],
      "resolveCopyHold",
      { conflictId: "c1", action: "COPY_ANYWAY" },
    ],
    [
      "field-try-again",
      [["conflictId", "c1"]],
      "tryFieldAgain",
      { conflictId: "c1" },
    ],
    [
      "field-skip",
      [["conflictId", "c1"]],
      "skipRejectedField",
      { conflictId: "c1" },
    ],
    [
      "conflict-keep",
      [["id", "c1"]],
      "resolveConflict",
      { id: "c1", resolution: "KEEP_TARGET" },
    ],
    [
      "conflict-retry",
      [["id", "c1"]],
      "resolveConflict",
      { id: "c1", resolution: "RETRY" },
    ],
    ["job-retry", [["id", "job-1"]], "retryJob", "job-1"],
    // Packages 5, 6 and 7, wired to the dashboard.
    [
      "guard-let-through",
      [
        ["kind", "PRODUCT_DELETES"],
        ["side", "B"],
      ],
      "letDeletesThrough",
      { side: "B" },
    ],
    [
      "guard-restore",
      [
        ["kind", "PRODUCT_DELETES"],
        ["side", "A"],
      ],
      "restoreHeldDeletes",
      { side: "A" },
    ],
    [
      "guard-let-through",
      [
        ["kind", "VARIANT_REMOVALS"],
        ["side", "A"],
      ],
      "letGuardThrough",
      { kind: "VARIANT_REMOVALS", side: "A" },
    ],
    [
      "guard-undo",
      [
        ["kind", "IMAGE_REMOVALS"],
        ["side", "B"],
      ],
      "undoGuardHold",
      { kind: "IMAGE_REMOVALS", side: "B" },
    ],
    ["delete-now", [["linkId", "l9"]], "deleteNow", { linkId: "l9" }],
    ["keep-it", [["linkId", "l9"]], "keepProduct", { linkId: "l9" }],
    ["variant-delete-now", [["rowId", "v1"]], "deleteVariantNow", { rowId: "v1" }],
    ["variant-keep", [["rowId", "v1"]], "keepVariant", { rowId: "v1" }],
    [
      "delete-approve",
      [["direction", "A_TO_B"]],
      "approveDeleteDirection",
      { direction: "A_TO_B" },
    ],
    [
      "delete-withdraw",
      [["direction", "B_TO_A"]],
      "withdrawDeleteDirection",
      { direction: "B_TO_A" },
    ],
    [
      "structure-use",
      [
        ["linkId", "l2"],
        ["use", "B"],
      ],
      "useStoreStructure",
      { linkId: "l2", use: "B" },
    ],
    ["media-pair", [["conflictId", "c7"]], "pairMediaByPosition", { conflictId: "c7" }],
    ["media-skip", [["conflictId", "c7"]], "skipMedia", { conflictId: "c7" }],
    ["media-retry", [["conflictId", "c8"]], "retryMedia", { conflictId: "c8" }],
  ];
  const results: Partial<Record<keyof typeof mocks, unknown>> = {
    resumePair: { rebaselined: 0 },
    turnOffPair: { links: 3, keys: 4 },
    retryFailed: { retried: 2 },
    acceptStock: { decided: 2 },
    rejectStock: { decided: 1 },
    setBothStock: { agreed: 50 },
    letGuardThrough: { links: 4 },
    undoGuardHold: { links: 2 },
    letNewProductsThrough: { copies: 1, products: 2 },
    ignoreNewProducts: { links: 1, products: 2 },
    letDeletesThrough: { links: 7 },
    restoreHeldDeletes: { restored: 64 },
  };

  it.each(cases)("%s", async (intent, fields, service, input) => {
    signIn(owner);
    const mock = mocks[service];
    mock.mockResolvedValue(results[service] ?? {});
    for (const route of [dashboardAction, lookAction]) {
      mock.mockClear();
      const result = await route(post([["intent", intent], ...fields]));
      expect(result).toMatchObject({ success: expect.any(String) });
      expect(mock).toHaveBeenCalledTimes(1);
      if (input === undefined) expect(mock).toHaveBeenCalledWith(owner);
      else expect(mock).toHaveBeenCalledWith(owner, input);
    }
  });

  it("refuses Ignore on another kind, Restore on another kind, and an unknown choice, calling nothing", async () => {
    signIn(owner);
    const ignore = (await dashboardAction(
      post([
        ["intent", "guard-ignore"],
        ["kind", "PRICES"],
        ["side", "A"],
      ]),
    )) as { data: { error: string }; init: { status: number } };
    expect(ignore.data.error).toBe("Ignore applies only to new products.");
    expect(ignore.init.status).toBe(409);
    const restore = (await dashboardAction(
      post([
        ["intent", "guard-restore"],
        ["kind", "PRICES"],
        ["side", "A"],
      ]),
    )) as { data: { error: string } };
    expect(restore.data.error).toBe("Restore applies only to product deletes.");
    await expect(
      dashboardAction(post([["intent", "approve-plan"]])),
    ).resolves.toEqual({
      error: "Choose a valid action.",
    });
    for (const mock of Object.values(mocks))
      if (mock !== mocks.auth && mock !== mocks.databaseNow)
        expect(mock).not.toHaveBeenCalled();
  });

  it("shows a service's refusal in its own words and status, and staff are refused by the service", async () => {
    signIn({ shop, userId: "909", role: "VIEWER" });
    mocks.pausePair.mockRejectedValue(
      new DomainError(
        "OWNER_REQUIRED",
        "A verified store owner must approve this operation.",
        403,
      ),
    );
    const refused = (await dashboardAction(post([["intent", "pause"]]))) as {
      data: { error: string };
      init: { status: number };
    };
    expect(refused.init.status).toBe(403);
    expect(refused.data.error).toBe(
      "A verified store owner must approve this operation.",
    );
    expect(mocks.pausePair).toHaveBeenCalledWith({
      shop,
      userId: "909",
      role: "VIEWER",
    });
  });

  it("refuses a post from another site before any service", async () => {
    signIn(owner);
    const request = new Request(`${base}/app`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://elsewhere.example",
      },
      body: "intent=turn-off",
    });
    await expect(
      dashboardAction({ ...args("/app"), request }),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.turnOffPair).not.toHaveBeenCalled();
  });
});

describe("the dashboard page", () => {
  it("shows the status line, the copy's result with Retry failed, Needs a look with its choices, today, health and the switches read-only", () => {
    const html = render(Overview, "/app", overview());
    expect(html).toContain('data-status-row="ON"');
    expect(html).toContain("On, syncing both ways, deletes off");
    expect(html).toContain("First copy finished: 1,250 of 1,300 copied");
    expect(html).toContain('value="retry-failed"');
    expect(html).toContain("Last manual sync: finished at 14:10");
    expect(html).toContain('value="pause"');
    expect(html).toContain('value="sync-now"');
    expect(html).not.toContain('value="turn-off"');
    expect(html).not.toContain('value="resume"');
    // Needs a look: words, choices, the bulk choice, the link by hand and a later
    // package's row with its message and no choice.
    expect(html).toContain("Large change held");
    expect(html).toContain('value="stock-accept"');
    expect(html).toContain('name="quantity"');
    expect(html).toContain('value="40"');
    expect(html).toContain("Accept all 2");
    expect(html).toContain('name="item" value="k1:A"');
    expect(html).toContain("Leave it stopped");
    expect(html).toContain(`href="/app/mappings?shop=${shop}"`);
    expect(html).toContain("A row a later package adds");
    expect(html).toContain(
      `href="https://${partner}/admin/products/1/variants/2"`,
    );
    expect(html).toContain('rel="noreferrer"');
    // Today, by direction; health; the switches, read-only.
    expect(html).toContain(`${shop} → ${partner}`);
    expect(html).toContain("Waiting to delete");
    expect(html).toContain("Old mug");
    expect(html).toContain("Not read since");
    expect(html).toContain(
      "Set on the server: Writes on, Stock writes on, Automatic off, Deletes off. SyncPilot cannot change them.",
    );
    expect(html).toContain("Shopify did not answer");
    expect(html).toContain('value="job-retry"');
    expect(html).toContain(
      "Deletes in dash-a.myshopify.com reach dash-b.myshopify.com: not approved",
    );
    // Every form posts to this store's address.
    for (const [action] of html.matchAll(/action="[^"]*"/g))
      expect(action).toContain(`shop=${shop}`);
    expect(html).not.toContain("Conflicts &amp; approvals");
    // Package 7: Keep it on a waiting delete, and each delete direction's Approve.
    expect(html).toContain('value="keep-it"');
    expect(html).toContain('name="linkId" value="l9"');
    expect(html).toContain('value="delete-approve"');
    expect(html).toContain(`Approve: deletes in ${shop} reach ${partner}`);
    expect(html).not.toContain('value="delete-withdraw"');
  });

  it("offers Resume and Turn off while paused, with the stock choice when the numbers need one", () => {
    const paused = (automation: Record<string, unknown>) =>
      render(
        Overview,
        "/app",
        overview({
          dashboard: dashboard({
            automation: {
              ...dashboard().automation,
              status: "PAUSED",
              ...automation,
            },
            status: { line: "Paused by you", tone: "info", row: "PAUSED" },
          }),
        }),
      );
    const owner = paused({ pauseReason: "OWNER", pausedFrom: "ON" });
    expect(owner).toContain('value="resume"');
    expect(owner).toContain('value="turn-off"');
    expect(owner).toContain('value="sync-now"');
    expect(owner).not.toContain('value="pause"');
    expect(owner).toContain("change stock in one store only");
    expect(owner).toContain("To remove copies, Turn off first");
    const again = paused({
      pauseReason: "UNINSTALL",
      pausedFrom: "ON",
      needsRebaseline: true,
    });
    expect(again).toContain('value="COUNT_BOTH"');
    expect(again).toContain(`Use ${shop}&#x27;s numbers`);
    expect(again).not.toContain('value="sync-now"');
    const restored = paused({
      pauseReason: "RESTORE",
      pausedFrom: "ON",
      needsRebaseline: true,
    });
    expect(restored).not.toContain('value="COUNT_BOTH"');
    expect(restored).toContain('value="A"');
  });

  it("lists the stock writes Turn off waits for, with only the answers 4.3 allows", () => {
    const html = render(
      Overview,
      "/app",
      overview({
        dashboard: dashboard({
          automation: {
            ...dashboard().automation,
            status: "PAUSED",
            pauseReason: "OWNER",
            pausedFrom: "ON",
          },
          needsALook: { rows: [], total: 0, truncated: false },
          openWrites: [
            {
              id: "op1",
              keyId: "k1",
              side: "B",
              label: "Blue mug",
              shop: partner,
              fromQty: 10,
              toQty: 7,
              status: "SENT",
              firstSentAt: "2026-11-26T08:00:00.000Z",
              landed: false,
              notLanded: false,
            },
            {
              id: "op2",
              keyId: "k2",
              side: "A",
              label: "Red mug",
              shop,
              fromQty: 5,
              toQty: 4,
              status: "AMBIGUOUS",
              firstSentAt: "2026-11-26T08:00:00.000Z",
              landed: true,
              notLanded: true,
            },
          ],
        }),
      }),
    );
    expect(html).toContain("Stock writes Turn off waits for");
    expect(html).toContain("Still running");
    expect(html.match(/value="stock-landed"/g)).toHaveLength(1);
    expect(html.match(/value="stock-not-landed"/g)).toHaveLength(1);
  });

  it("gives staff the page read-only, every choice disabled", () => {
    const html = render(
      Overview,
      "/app",
      overview({ dashboard: dashboard({ canManage: false }) }),
    );
    expect(html).toContain("You have read-only access");
    const buttons = [...html.matchAll(/<button[^>]*>/g)].map(([tag]) => tag);
    expect(buttons.length).toBeGreaterThan(5);
    for (const button of buttons) expect(button).toContain("disabled");
  });

  it("before pairing, says how to start and links to pairing", () => {
    const html = render(
      Overview,
      "/app",
      overview({ workspace: null, dashboard: null }),
    );
    expect(html).toContain(
      "Install SyncPilot in both stores and complete pairing.",
    );
    expect(html).toContain(`href="/app/stores?shop=${shop}"`);
    expect(html).not.toContain("data-status-row");
  });
});

describe("the Needs a look page", () => {
  it("loads the tab asked for, and nothing for an unpaired store", async () => {
    signIn(owner);
    mocks.getWorkspace.mockResolvedValue({ workspaceId: null });
    await expect(lookLoader(get("/app/conflicts"))).resolves.toEqual({
      paired: false,
      tab: "open",
    });
    mocks.getWorkspace.mockResolvedValue({ workspaceId: "w1" });
    mocks.getNeedsALook.mockResolvedValue({ rows: [], total: 0 });
    mocks.getOverwritten.mockResolvedValue(overwritten);
    await expect(lookLoader(get("/app/conflicts"))).resolves.toMatchObject({
      tab: "open",
      open: { total: 0 },
    });
    await expect(
      lookLoader(get("/app/conflicts?tab=overwritten&page=2")),
    ).resolves.toMatchObject({ tab: "overwritten" });
    const params = mocks.getOverwritten.mock.calls[0][1] as URLSearchParams;
    expect(params.get("page")).toBe("2");
    await expect(
      lookLoader(get("/app/conflicts?tab=nonsense")),
    ).resolves.toMatchObject({
      tab: "open",
    });
  });

  it("shows every row with its choices, and the tabs keep the store", () => {
    const html = render(NeedsALook, "/app/conflicts", {
      paired: true,
      tab: "open",
      open: {
        canManage: true,
        pair: { A: shop, B: partner },
        rows: dashboard().needsALook.rows,
        total: 6,
        truncated: false,
      },
    });
    expect(html).toContain("6 items");
    expect(html).toContain('value="guard-let-through"');
    expect(html).toContain('value="guard-ignore"');
    expect(html).toContain('value="copy-hold"');
    expect(html).toContain('data-code="PRODUCT_DELETE_WAITING"');
    expect(html).toContain(
      `href="/app/conflicts?tab=overwritten&amp;shop=${shop}"`,
    );
    expect(html).toContain('aria-current="page"');
    expect(html).not.toContain("Plans awaiting review");
    expect(html).not.toContain("Conflicts &amp; approvals");
  });

  it("shows overwritten values: field, both values and times, winner and whether it landed", () => {
    const html = render(NeedsALook, "/app/conflicts?tab=overwritten", {
      paired: true,
      tab: "overwritten",
      overwritten,
    });
    expect(html).toContain("Overwritten values");
    expect(html).toContain("Navy mug");
    expect(html).toContain("Blue mug");
    expect(html).toContain("best effort");
    expect(html).toContain(`<td class="sp-gid">${shop}</td>`);
    expect(html).toContain("<td>Yes</td>");
    expect(html).toContain("10:00");
  });
});

describe("Synced products and Stock levels", () => {
  it("lists links in every state with values side by side, Sync this product and Stop syncing", async () => {
    signIn(owner);
    mocks.getWorkspace.mockResolvedValue({ workspaceId: "w1" });
    mocks.getLinks.mockResolvedValue(links);
    await expect(
      linksLoader(get("/app/links?state=ACTIVE")),
    ).resolves.toMatchObject({
      paired: true,
      rows: expect.any(Array),
    });
    const html = render(SyncedProducts, "/app/links", {
      paired: true,
      ...links,
    });
    expect(html).toContain("Values side by side");
    expect(html).toContain("Acme Ltd");
    expect(html.match(/value="product-sync"/g)).toHaveLength(1);
    expect(html.match(/value="product-stop"/g)).toHaveLength(1);
    expect(html).toContain("turned off");
  });

  it("never shows 0 for an untracked item, shows drift, and offers Check now", async () => {
    signIn(owner);
    mocks.getWorkspace.mockResolvedValue({ workspaceId: "w1" });
    mocks.getStockLevels.mockResolvedValue(stock);
    await expect(stockLoader(get("/app/stock"))).resolves.toMatchObject({
      paired: true,
    });
    const html = render(StockLevels, "/app/stock", { paired: true, ...stock });
    expect(html).toContain("not tracked");
    expect(html).not.toMatch(/<strong>0<\/strong>/);
    expect(html).toContain("drift 2");
    expect(html).toContain('value="stock-check"');
    expect(html).toContain(`href="/app/stock?key=k1&amp;shop=${shop}"`);
  });
});

describe("Help", () => {
  it("describes the two-way flow and states every limit of section 15", () => {
    const html = render(Help, "/app/help", null);
    expect(html).toContain("Each installation reaches only its own store");
    expect(html).toContain(
      "Asynchronous copies do not guarantee zero overselling at independent checkouts.",
    );
    for (const limit of [
      "Overselling the last unit cannot be prevented.",
      "Equal does not mean right.",
      "Every change is believed.",
      "A hand edit is a change, not an absolute number.",
      "A busy item drifts during a burst.",
      "An edit made during a product write can be lost.",
      "is a best effort.",
      "Option changes wait for a click.",
      "Some edits never cross on their own.",
      "A delete cannot be undone.",
      "Stuck or unresolvable writes need a person, or time.",
      "A database restore double-counts unless the runbook is followed.",
      "Inventory reports differ between stores.",
      "Tracking turned off and on is approximate.",
      "Nobody is told outside the dashboard.",
      "A second store with its own products blocks Start.",
      "Nothing here has run on a real store yet.",
    ])
      expect(html).toContain(limit);
    expect(html).toContain("change stock in one store only");
    expect(html).toContain("To remove copies, Turn off first.");
    expect(html).toContain("There is no");
    expect(html).not.toContain("/app/stock-pools");
    expect(html).not.toContain("safety buffer)");
    expect(html).not.toMatch(
      /One source store owns available stock|standing consent/,
    );
  });
});
