import { afterEach, describe, expect, it } from "vitest";
import { runContract, type ContractDeps } from "../scripts/devstore-contract";
import { CatalogFake } from "./integration/first-copy/fake-catalog";

/**
 * Package 4's contract cases (scripts/lib/contract-copies.ts) on a fake development
 * store: built against fakes, never run against Shopify here. They report what the store
 * did; T7 alone passes or fails, on the marker, the lookup by pair id, a resend that
 * keeps every GID and number, and a second product refused the same pair id.
 */
function devStore() {
  const store = new CatalogFake();
  store.echo = false;
  const shop = "copy-dev.myshopify.com";
  store.shop(shop);
  const location = store.location(shop);
  const costs = new Map<string, number>();
  const request = async (
    s: string,
    document: string,
    variables: Record<string, unknown> = {},
    options = {},
  ) => {
    const answer = await store.request(s, document, variables, options);
    const name = /\b(?:query|mutation)\s+(\w+)/.exec(document)?.[1] ?? "";
    costs.set(name, (costs.get(name) ?? 0) + 1);
    return answer;
  };
  const deps: ContractDeps = {
    request,
    deliveries: async () => [{ topic: "PRODUCTS_CREATE", resourceId: null, signedUpdatedAt: null, receivedAt: new Date() }],
    ask: null,
    wait: async () => undefined,
    now: () => new Date(store.now()),
    log: () => undefined,
    cost: (operation) => costs.get(operation) ?? null,
  };
  return { store, shop, location, deps };
}

describe("the copy contract cases (T2 creates and updates, T6, T7, T10, T15, T17)", () => {
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
  });

  it("run as their own group after the stock cases, with owner writes, and report what the store did", async () => {
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    process.env.AUTOMATIC_SYNC_ENABLED = "false";
    process.env.PRODUCT_DELETE_ENABLED = "false";
    const { store, shop, location, deps } = devStore();
    const report = await runContract(
      { shop, locationId: location, cases: ["T1"], copyCases: ["all"] },
      deps,
    );
    const byCase = Object.fromEntries(report.copyResults.map((r) => [r.case, r]));
    expect(report.copyResults.map((r) => r.case)).toEqual(["T2", "T6", "T7", "T10", "T15", "T17"]);
    expect(byCase.T2).toMatchObject({ status: "RECORDED", details: { create: { PRODUCTS_CREATE: 1 } } });
    // T6: a create with no quantities leaves no level at the location until activated.
    expect(byCase.T6.details).toMatchObject({
      levelsAfterCreate: { [location]: null },
      afterActivateAtMapped: { active: true, available: 0 },
    });
    // T7: the marker is written and found, a resend keeps every GID and the number, and a
    // second product may not carry the same pair id.
    expect(byCase.T7).toMatchObject({
      status: "PASS",
      details: {
        resendKeptIds: true,
        available: { beforeSale: 0, afterSale: -1, afterResend: -1 },
        secondCreate: { created: false },
        adminDuplicateCopiesMarker: "skipped",
      },
    });
    expect(byCase.T10.details).toMatchObject({ statusWhenOmitted: "ACTIVE", publishedTo: [] });
    expect(byCase.T15.details).toMatchObject({
      requestedQueryCost: { SyncPilotPreviewProducts: 1, SyncPilotProductCore: expect.any(Number) },
    });
    expect(byCase.T17.status).toBe("SKIPPED");
    // Every create was a copy's shape: no quantities, and every write an owner's.
    for (const call of store.creates())
      expect(JSON.stringify(call.variables)).not.toContain("inventoryQuantities");
    for (const call of store.catalogCalls)
      if (["SyncPilotProductSet", "SyncPilotProductFields"].includes(call.operation))
        expect(call.options.trigger).toBe("owner");
    // Deletes are off, so every product it made is listed for a person to delete.
    expect(report.copyProducts.length).toBeGreaterThanOrEqual(6);
  });

  it("refuses a copy case it does not know before any write", async () => {
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    const { shop, deps } = devStore();
    await expect(
      runContract({ shop, copyCases: ["T99"] }, deps),
    ).rejects.toThrow("Unknown copy cases: T99");
  });
});
