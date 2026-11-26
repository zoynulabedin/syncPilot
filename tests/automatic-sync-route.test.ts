import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The switch-on page, rebuilt in place (WPAS-v2 section 9): its loader and actions map
 * the form to the switch-on services, and the page shows the two statements, the
 * pre-selected publications, the optional approval of deletes that reach the copy store
 * and Watch only while OFF. The services are tested on real PostgreSQL in
 * tests/integration/first-copy and tests/integration/deletes/copies.test.ts.
 */
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getSwitchOn: vi.fn(),
  requestSwitchOnPreview: vi.fn(),
  mapProposedLocations: vi.fn(),
  watchOnly: vi.fn(),
  startPair: vi.fn(),
}));
vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("../app/shopify.server", () => ({
  authenticate: { admin: mocks.auth },
}));
vi.mock("../app/services/switch-on.server", () => ({
  getSwitchOn: mocks.getSwitchOn,
  requestSwitchOnPreview: mocks.requestSwitchOnPreview,
  mapProposedLocations: mocks.mapProposedLocations,
  watchOnly: mocks.watchOnly,
  startPair: mocks.startPair,
}));
import { DomainError } from "../app/domain/guards";
import type { Actor } from "../app/services/authorization.server";
import AutomaticSync, {
  action,
  loader,
} from "../app/routes/app.automatic-sync";

const shop = "switch-a.myshopify.com";
const partner = "switch-b.myshopify.com";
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
const url = "https://sync.example.invalid/app/automatic-sync";
const route = {
  url: new URL(url),
  pattern: "/app/automatic-sync",
  params: {},
  context: {},
};
const get = (): LoaderFunctionArgs => ({ ...route, request: new Request(url) });
const post = (fields: [string, string][]): ActionFunctionArgs => ({
  ...route,
  request: new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  }),
});

const figures = {
  kind: "SWITCH_ON",
  trialTag: null,
  origin: "A",
  originChoice: false,
  refusal: null,
  stores: {
    A: { shop, productsCount: { count: 2, precision: "EXACT" }, unheld: 2 },
    B: { shop: partner, productsCount: { count: 0, precision: "EXACT" }, unheld: 0 },
  },
  copy: { products: 2, goLive: 1, notOnSale: 1, variants: 3, keys: 3, trialExcluded: 0, reused: 0 },
  exclusions: { GIFT_CARD: 1 },
  excludedSamples: [],
  linkedOptions: 0,
  otherMedia: 0,
  blankSkus: 0,
  repeatedSkus: [],
  locations: { mapped: [], unmapped: { A: [], B: [] }, proposal: null },
  publications: {
    A: [
      { id: "pub-a-online", title: "Online Store", selected: true, disabled: false, reason: null, counterpart: "pub-b-online" },
      { id: "pub-a-pos", title: null, selected: false, disabled: true, reason: "It has no sales channel catalog.", counterpart: null },
    ],
    B: [
      { id: "pub-b-online", title: "Online Store", selected: true, disabled: false, reason: null, counterpart: "pub-a-online" },
    ],
  },
  manualLinks: [{ linkId: "link-9", fields: ["title"], keysDiffer: 1, toZero: 0 }],
  slowSweep: true,
  minutes: 1,
};
const page = (overrides: Record<string, unknown> = {}) => ({
  paired: true,
  observedNow: Date.now(),
  pair: { A: shop, B: partner },
  canManage: true,
  status: "OFF",
  trialTag: null,
  originSide: null,
  mapped: 1,
  preview: {
    id: "preview-1",
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    figures,
  },
  preparing: false,
  copy: null,
  switches: { SYNC: true, INVENTORY: true, AUTOMATIC: false, DELETE: false },
  deleteOffers: {
    A: {
      direction: "A_TO_B",
      statement: `Deleting a product in ${shop} (the origin) deletes it in ${partner}.`,
      approvedBy: null,
      approvedAt: null,
    },
    B: {
      direction: "B_TO_A",
      statement: `Deleting a product in ${partner} (the origin) deletes it in ${shop}.`,
      approvedBy: null,
      approvedAt: null,
    },
  },
  ...overrides,
});
function render(data: Record<string, unknown>) {
  const Stub = createRoutesStub([
    { path: "/app/automatic-sync", Component: AutomaticSync, loader: () => data },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: ["/app/automatic-sync"],
      hydrationData: { loaderData: { "0": data } },
    }),
  );
}

beforeEach(() => vi.resetAllMocks());

describe("the switch-on page's loader and actions", () => {
  it("loads the switch-on state for the signed-in actor", async () => {
    signIn(owner);
    mocks.getSwitchOn.mockResolvedValue({ paired: false, observedNow: 1 });
    await expect(loader(get())).resolves.toMatchObject({ paired: false });
    expect(mocks.getSwitchOn).toHaveBeenCalledWith(owner);
  });

  it("maps the Start form to the exact Start input: statements, publications, winners", async () => {
    signIn(owner);
    mocks.startPair.mockResolvedValue({ second: false });
    await action(
      post([
        ["intent", "start"],
        ["previewId", "preview-1"],
        ["noOtherWriter", "on"],
        ["publicationA", "pub-a-online"],
        ["publicationB", "pub-b-online"],
        ["winner:link-9", "B"],
        ["targetMode", "CLAMP"],
      ]),
    );
    expect(mocks.startPair).toHaveBeenCalledWith(owner, {
      previewId: "preview-1",
      noOtherWriter: true,
      oversell: false,
      approveDeletes: false,
      publications: { A: ["pub-a-online"], B: ["pub-b-online"] },
      winners: { "link-9": "B" },
      targetMode: "CLAMP",
    });
  });

  it("sends the optional delete approval only when ticked, and says it was given", async () => {
    signIn(owner);
    mocks.startPair.mockResolvedValue({ second: false, deleteApproval: "A_TO_B" });
    const result = await action(
      post([
        ["intent", "start"],
        ["previewId", "preview-1"],
        ["noOtherWriter", "on"],
        ["oversell", "on"],
        ["approveDeletes", "on"],
      ]),
    );
    expect(mocks.startPair).toHaveBeenCalledWith(
      owner,
      expect.objectContaining({ approveDeletes: true }),
    );
    expect(result).toEqual({
      success:
        "Started: the first copy is running. The dashboard shows its progress. Deletes that reach the copy store are approved.",
    });
  });

  it("sends the trial tag with the preview, and Watch only and the one-click map to their services", async () => {
    signIn(owner);
    await action(post([["intent", "preview"], ["trialTag", "trial"]]));
    expect(mocks.requestSwitchOnPreview).toHaveBeenCalledWith(owner, {
      trialTag: "trial",
    });
    await action(post([["intent", "watch"]]));
    expect(mocks.watchOnly).toHaveBeenCalledWith(owner);
    await action(post([["intent", "map-locations"]]));
    expect(mocks.mapProposedLocations).toHaveBeenCalledWith(owner);
  });

  it("rejects an unknown intent without calling a service, and shows a refusal's words", async () => {
    signIn(owner);
    await expect(action(post([["intent", "grant"]]))).resolves.toEqual({
      error: "Choose a valid action.",
    });
    for (const service of [mocks.startPair, mocks.watchOnly, mocks.requestSwitchOnPreview])
      expect(service).not.toHaveBeenCalled();
    mocks.startPair.mockRejectedValue(
      new DomainError("STATEMENTS_REQUIRED", "Tick both statements before starting.", 409),
    );
    const refused = (await action(post([["intent", "start"], ["previewId", "p"]]))) as {
      data: unknown;
    };
    expect(refused.data).toEqual({ error: "Tick both statements before starting." });
  });
});

describe("the switch-on page", () => {
  it("asks for both statements as required ticks, pre-selects publications by name and disables one with no counterpart", () => {
    const html = render(page());
    expect(html).toMatch(/name="noOtherWriter" required/);
    expect(html).toMatch(/name="oversell" required/);
    expect(html).toContain("Nothing else changes stock or products in either store");
    expect(html).toContain("both orders can go through");
    expect(html).toMatch(/checked="" value="pub-a-online"/);
    expect(html).toMatch(/disabled="" value="pub-a-pos"/);
    expect(html).toContain("It has no sales channel catalog.");
    expect(html).toContain('name="winner:link-9"');
    expect(html).toContain("longer than 30");
    expect(html).toContain("1 GIFT_CARD");
  });

  it("offers the one delete direction that reaches the copy store, with its statement, and only as an option", () => {
    const html = render(page());
    expect(html).toContain(
      `Deleting a product in ${shop} (the origin) deletes it in ${partner}.`,
    );
    expect(html).not.toContain(
      `Deleting a product in ${partner} (the origin) deletes it in ${shop}.`,
    );
    expect(html).toContain("It does not check for open orders");
    expect(html).toMatch(/type="checkbox" name="approveDeletes"\/>/);
    expect(html).not.toMatch(/name="approveDeletes" required/);
    const approved = page();
    approved.deleteOffers.A.approvedBy = `${shop}:101` as never;
    expect(render(approved)).toContain("Already approved.");
    expect(render(approved)).not.toContain('name="approveDeletes"');
    // Neither store has products: the statement follows the origin the owner picks.
    const choice = render(
      page({
        preview: {
          ...page().preview,
          figures: { ...figures, origin: null, originChoice: true },
        },
      }),
    );
    expect(choice).toContain(`deletes it in ${partner}.`);
    expect(choice).toContain(`deletes it in ${shop}.`);
  });

  it("offers Watch only only while the pair is off", () => {
    expect(render(page())).toContain('value="watch"');
    expect(render(page({ status: "OBSERVING" }))).not.toContain('value="watch"');
    expect(render(page({ status: "ON" }))).toContain("Start the whole catalog");
  });

  it("offers no Start while the other store has products no link holds", () => {
    const html = render(
      page({
        preview: {
          ...page().preview,
          figures: { ...figures, refusal: "Store B has 3 products." },
        },
      }),
    );
    expect(html).toContain("Store B has 3 products.");
    expect(html).not.toContain('value="start"');
  });
});
