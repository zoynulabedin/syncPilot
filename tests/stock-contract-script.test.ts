import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContractRefused,
  runContract,
  type ContractDeps,
} from "../scripts/devstore-contract";
import { FakeShopify } from "./integration/two-store/fake-shopify";

/** The contract script against a fake store: it must refuse before any write. */
const deps = (
  plan: { partnerDevelopment: boolean },
  domain = "dev.myshopify.com",
) => {
  const request = vi.fn(async (_shop: string, document: string) => {
    if (document.includes("query SyncPilotPreflight"))
      return { shop: { myshopifyDomain: domain, plan } };
    throw new Error(`unexpected ${document.slice(0, 60)}`);
  });
  const value: ContractDeps = {
    request,
    deliveries: async () => [],
    ask: null,
    wait: async () => undefined,
    now: () => new Date("2026-11-26T10:00:00Z"),
    log: () => undefined,
  };
  return { value, request };
};

describe("scripts/devstore-contract.ts", () => {
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
  });

  it("refuses a shop that is not a partner development store, with only the preflight read sent", async () => {
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    const { value, request } = deps({ partnerDevelopment: false });
    await expect(
      runContract({ shop: "dev.myshopify.com" }, value),
    ).rejects.toBeInstanceOf(ContractRefused);
    expect(request).toHaveBeenCalledTimes(1);
    expect(String(request.mock.calls[0][1])).toContain(
      "plan { partnerDevelopment",
    );
  });

  it("refuses when another store answers for the name", async () => {
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    const { value, request } = deps(
      { partnerDevelopment: true },
      "other.myshopify.com",
    );
    await expect(
      runContract({ shop: "dev.myshopify.com" }, value),
    ).rejects.toThrow("not dev.myshopify.com");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("runs the automated stock cases on a fake development store and skips the ones that need a person", async () => {
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    process.env.AUTOMATIC_SYNC_ENABLED = "false";
    process.env.PRODUCT_DELETE_ENABLED = "true";
    const store = new FakeShopify();
    const shop = "dev.myshopify.com",
      location = "gid://shopify/Location/7";
    store.store(shop).locations.set(location, { active: true });
    let product = 0;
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
        if (document.includes("query SyncPilotLocations"))
          return { locations: { nodes: [{ id: location, isActive: true }] } };
        if (document.includes("mutation SyncPilotProductSet")) {
          const id = `gid://shopify/Product/${++product}`;
          const variants = (["DENY", "CONTINUE"] as const).map(
            (policy, index) => {
              const item = `gid://shopify/InventoryItem/${product}${index}`;
              store.store(shop).items.set(item, { tracked: true, product: id });
              return {
                id: `gid://shopify/ProductVariant/${product}${index}`,
                inventoryPolicy: policy,
                inventoryItem: { id: item, tracked: true },
              };
            },
          );
          expect(JSON.stringify(variables)).not.toContain(
            "inventoryQuantities",
          );
          return {
            productSet: {
              product: { id, variants: { nodes: variants } },
              userErrors: [],
            },
          };
        }
        if (document.includes("mutation SyncPilotVariantsUpdate")) {
          const [variant] = variables.variants as {
            inventoryItem: { tracked: boolean };
          }[];
          const item = `gid://shopify/InventoryItem/${product}0`;
          store.store(shop).items.get(item)!.tracked =
            variant.inventoryItem.tracked;
          return { productVariantsBulkUpdate: { userErrors: [] } };
        }
        if (document.includes("mutation SyncPilotProductDelete")) {
          deleted = true;
          return {
            productDelete: {
              deletedProductId:
                variables.input && (variables.input as { id: string }).id,
            },
          };
        }
        // T14 (package 7): nodes after its delete. T14 and T7R share the media read: one
        // image with no URL, which T7R checks the rewrite leaves in place.
        if (document.includes("query SyncPilotProductExists"))
          return {
            shop: { myshopifyDomain: shop },
            nodes: [deleted ? null : { id: "x" }],
          };
        // T7R: the rewrite keeps the variants it names by id and replaces the rest.
        if (document.includes("query SyncPilotProductVariants")) {
          variantList ??= ["Deny", "Continue"].map((value, index) => ({
            id: `gid://shopify/ProductVariant/${product}${index}`,
            selectedOptions: [{ name: "Policy", value }],
            inventoryItem: { id: `gid://shopify/InventoryItem/${product}${index}` },
          }));
          return {
            product: { id: variables.id, variants: { nodes: variantList } },
          };
        }
        if (document.includes("query SyncPilotProductMedia"))
          return {
            product: { id: variables.id, media: { nodes: [{ id: "gid://shopify/MediaImage/1" }] } },
          };
        if (document.includes("mutation SyncPilotStructureRewrite")) {
          expect(variables.input).not.toHaveProperty("files");
          const input = variables.input as {
            variants: { id?: string; optionValues: { optionName: string; name: string }[] }[];
          };
          variantList = input.variants.map((variant, index) => ({
            id: variant.id ?? `gid://shopify/ProductVariant/new${index}`,
            selectedOptions: variant.optionValues.map((o) => ({ name: o.optionName, value: o.name })),
            inventoryItem: {
              id:
                variantList!.find((v) => v.id === variant.id)?.inventoryItem.id ??
                `gid://shopify/InventoryItem/new${index}`,
            },
          }));
          return {
            productSet: { product: { variants: { nodes: variantList } }, userErrors: [] },
          };
        }
        // T8 and T13 on the test product's fields: a store that keeps what it is sent.
        if (document.includes("query SyncPilotProductCore"))
          return { product: structuredClone(fields) };
        if (document.includes("mutation SyncPilotProductFields")) {
          const input = variables.product as Record<string, unknown>;
          if (input.seo) fields.seo = { ...fields.seo, ...(input.seo as object) };
          fields.updatedAt = new Date(++tick * 1000).toISOString();
          return {
            productUpdate: { product: structuredClone(fields), userErrors: [] },
          };
        }
        if (document.includes("mutation SyncPilotTagsAdd"))
          return {
            tagsAdd: { node: structuredClone(fields), userErrors: [] },
          };
        return store.request(s, document, variables, options);
      },
    );
    let tick = 0;
    let deleted = false;
    let variantList:
      | {
          id: string;
          selectedOptions: { name: string; value: string }[];
          inventoryItem: { id: string };
        }[]
      | undefined;
    const fields = {
      id: "gid://shopify/Product/1",
      tags: [] as string[],
      updatedAt: new Date(0).toISOString(),
      seo: { title: null as string | null, description: null as string | null },
    };
    const { value } = deps({ partnerDevelopment: true });
    const report = await runContract({ shop }, { ...value, request });
    // Section 14's order, the product cases among the stock ones.
    expect(report.results.map((r) => r.case)).toEqual([
      "T1",
      "T2",
      "T3",
      "T4",
      "T5",
      "T7R",
      "T8",
      "T9",
      "T11",
      "T12",
      "T13",
      "T16",
      "T18",
      // Package 7's T14 runs last, as the test product's delete.
      "T14",
    ]);
    const byCase = Object.fromEntries(report.results.map((r) => [r.case, r]));
    expect(byCase.T1.status).toBe("PASS");
    // T7's rewrite part: the matched variants kept their ids, items and stock.
    expect(byCase.T7R).toMatchObject({
      status: "PASS",
      details: { variantAdded: true, variantRemoved: true, idsAndItemsKept: true },
    });
    for (const name of ["T3", "T11", "T18"])
      expect(byCase[name].status).toBe("SKIPPED");
    for (const name of ["T2", "T4", "T5", "T8", "T12", "T13", "T14", "T16"])
      expect(byCase[name].status).toBe("RECORDED");
    expect(byCase.T14.details).toMatchObject({
      deleted: true,
      gone: true,
      openOrder: false,
      images: [],
    });
    expect(report.productDeleted).toBe(true);
    // Every write it sent was an owner's, never one that needs Automatic.
    for (const call of request.mock.calls)
      if (
        String(call[1]).trimStart().startsWith("mutation") ||
        String(call[1]).includes("mutation ")
      )
        expect((call[3] as { trigger?: string }).trigger).toBe("owner");
  });

  it("stops after T1 when a same-key resend does not answer the cached success", async () => {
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
              const item = `gid://shopify/InventoryItem/9${index}`;
              store
                .store(shop)
                .items.set(item, { tracked: true, product: null });
              return {
                id: `gid://shopify/ProductVariant/9${index}`,
                inventoryPolicy: policy,
                inventoryItem: { id: item, tracked: true },
              };
            },
          );
          return {
            productSet: {
              product: {
                id: "gid://shopify/Product/9",
                variants: { nodes: variants },
              },
              userErrors: [],
            },
          };
        }
        return store.request(s, document, variables, options);
      },
    );
    const { value } = deps({ partnerDevelopment: true });
    const report = await runContract(
      { shop, locationId: location },
      { ...value, request },
    );
    expect(report.results.map((r) => [r.case, r.status])).toEqual([
      ["T1", "FAIL"],
    ]);
    expect(report.productDeleted).toBe(false);
  });

  it("refuses a development store while the run's write switches are off, or Automatic is on", async () => {
    const { value, request } = deps({ partnerDevelopment: true });
    process.env.SYNC_WRITE_ENABLED = "false";
    await expect(
      runContract({ shop: "dev.myshopify.com" }, value),
    ).rejects.toThrow("SYNC_WRITE_ENABLED=true");
    process.env.SYNC_WRITE_ENABLED = "true";
    process.env.INVENTORY_WRITE_ENABLED = "true";
    process.env.AUTOMATIC_SYNC_ENABLED = "true";
    await expect(
      runContract({ shop: "dev.myshopify.com" }, value),
    ).rejects.toThrow("AUTOMATIC_SYNC_ENABLED");
    expect(
      request.mock.calls.every((call) =>
        String(call[1]).includes("SyncPilotPreflight"),
      ),
    ).toBe(true);
  });
});
