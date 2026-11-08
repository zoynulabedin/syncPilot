import { createElement, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("../app/shopify.server", () => ({ authenticate: { admin: vi.fn() } }));
import Overview from "../app/routes/app._index";
import Help from "../app/routes/app.help";
import Stores from "../app/routes/app.stores";

const shop = "wording-store.myshopify.com";
/** A page as the browser gets it, with what its loader would have given it. */
function page(Component: ComponentType, path: string, loaderData: unknown) {
  const Stub = createRoutesStub([
    { id: "page", path, Component, loader: () => loaderData },
  ]);
  return renderToString(
    createElement(Stub, {
      initialEntries: [`${path}?shop=${shop}`],
      hydrationData: { loaderData: { page: loaderData } },
    }),
  );
}
const unpaired = {
  current: {
    shopDomain: shop,
    status: "CONNECTED",
    workspaceId: null,
    lastSeenAt: null,
    verifiedAt: null,
    lastError: null,
  },
  connections: [],
  pairings: [],
  workspace: null,
  canManage: true,
  canVerify: true,
};
const pages = () => [
  page(Stores as ComponentType, "/app/stores", unpaired),
  page(Help as ComponentType, "/app/help", null),
  page(Overview as ComponentType, "/app", {
    shop,
    workspace: null,
    stores: [],
    counts: {
      products: 0,
      variants: 0,
      mappings: 0,
      jobs: 0,
      failedJobs: 0,
      conflicts: 0,
    },
    recentJobs: [],
    recentAudit: [],
    workerHealthy: true,
    writesEnabled: false,
  }),
];

describe("what pairing asks each owner to confirm", () => {
  it("no longer says both stores share one app or one Plus organization", () => {
    for (const html of pages())
      expect(html).not.toMatch(
        /same app|this custom app|Plus organization|eligible (?:development )?stores/i,
      );
  });

  it("says each store has its own installation, and both owners authorize the connection", () => {
    const [stores, help, overview] = pages();
    expect(stores).toContain("each with its own");
    expect(stores).toContain(
      "SyncPilot installation, and both owners authorize",
    );
    expect(stores).toContain(
      "confirm this store may share its catalog and stock with the other store",
    );
    expect(help).toContain("Each installation reaches only its own store");
    expect(overview).toContain(
      "Install SyncPilot in both stores and complete pairing.",
    );
  });
});
