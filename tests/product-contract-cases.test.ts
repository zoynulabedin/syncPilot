import { describe, expect, it } from "vitest";
import {
  caseT13,
  caseT8,
  type Request,
} from "../scripts/lib/contract-products";

/** One product on a store that trims HTML and lower-cases tags: what T8 is there to find out. */
function store() {
  const product = {
    id: "gid://shopify/Product/1",
    title: "Test",
    handle: "test",
    descriptionHtml: "",
    tags: [] as string[],
    updatedAt: "2026-11-20T10:00:00Z",
    seo: { title: null as string | null, description: null as string | null },
    category: { id: "gid://shopify/TaxonomyCategory/aa" } as { id: string } | null,
  };
  let tick = 0;
  const request: Request = async <T>(
    document: string,
    variables: Record<string, unknown>,
  ) => {
    if (document.includes("SyncPilotProductCore"))
      return { product: { ...product } } as T;
    product.updatedAt = `2026-11-20T10:00:${String(++tick).padStart(2, "0")}Z`;
    if (document.includes("SyncPilotTagsAdd")) {
      for (const tag of variables.tags as string[])
        if (!product.tags.some((t) => t.toLowerCase() === tag.toLowerCase()))
          product.tags.push(tag.toLowerCase());
      return { tagsAdd: { node: { ...product }, userErrors: [] } } as T;
    }
    const input = variables.product as Record<string, unknown>;
    if (typeof input.descriptionHtml === "string")
      product.descriptionHtml = input.descriptionHtml.trim();
    if (typeof input.handle === "string") product.handle = input.handle;
    if (input.seo) Object.assign(product.seo, input.seo);
    if ("category" in input) product.category = null;
    return { productUpdate: { product: { ...product }, userErrors: [] } } as T;
  };
  return { product, request };
}

describe("contract cases for product fields", () => {
  it("T8 reports, per field, what was sent, what the response showed and what was stored", async () => {
    const { request } = store();
    const trips = await caseT8(request, "gid://shopify/Product/1");
    expect(trips.map((trip) => trip.field)).toEqual([
      "descriptionHtml",
      "handle",
      "seoTitle",
      "seoTitle cleared",
      "seoDescription",
      "category cleared",
      "tags (two that differ only in case)",
    ]);
    const html = trips[0];
    expect(html.sent).not.toBe(html.stored);
    expect(html.responseIsStored).toBe(true);
    expect(trips[6].stored).toHaveLength(1);
  });

  it("T13 reports whether an SEO edit moved updatedAt and how many deliveries it sent", async () => {
    const { request } = store();
    const report = await caseT13(
      request,
      "gid://shopify/Product/1",
      async () => 1,
      0,
      async () => undefined,
    );
    expect(report).toEqual([
      {
        edit: "seo.description",
        movedUpdatedAt: true,
        deliveries: 1,
        errors: [],
      },
    ]);
  });
});
