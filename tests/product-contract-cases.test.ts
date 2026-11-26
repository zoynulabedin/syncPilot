import { describe, expect, it } from "vitest";
import {
  caseT13,
  caseT8,
  type Request,
} from "../scripts/lib/contract-products";

/**
 * One product on a store that trims HTML, lower-cases tags and replaces both SEO
 * sub-fields with whatever SEOInput carries: what T8 is there to find out.
 */
function store() {
  const product = {
    id: "gid://shopify/Product/1",
    title: "Test",
    handle: "test",
    descriptionHtml: "",
    tags: [] as string[],
    updatedAt: "2026-11-20T10:00:00Z",
    seo: { title: null as string | null, description: null as string | null },
    category: null as { id: string } | null,
  };
  let tick = 0;
  const request: Request = async <T>(
    document: string,
    variables: Record<string, unknown>,
  ) => {
    if (document.includes("SyncPilotProductCore"))
      return { product: structuredClone(product) } as T;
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
    if (input.seo) {
      const seo = input.seo as { title?: string; description?: string };
      product.seo = {
        title: seo.title || null,
        description: seo.description || null,
      };
    }
    if ("category" in input)
      product.category =
        typeof input.category === "string" ? { id: input.category } : null;
    return {
      productUpdate: { product: structuredClone(product), userErrors: [] },
    } as T;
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
      "seoDescription",
      "seoTitle",
      "seoTitle cleared",
      "seoTitle alone",
      "category set",
      "category cleared",
      "tags (two that differ only in case)",
    ]);
    const html = trips[0];
    expect(html.sent).not.toBe(html.stored);
    expect(html.responseIsStored).toBe(true);
    expect(trips[8].stored).toHaveLength(1);
  });

  it("T8 checks that the SEO sub-field a pass leaves alone survives, and shows what one sent alone does", async () => {
    const { request } = store();
    const trips = await caseT8(request, "gid://shopify/Product/1");
    const byField = Object.fromEntries(trips.map((trip) => [trip.field, trip]));
    // The pass's own input carries both sub-fields, so the other one is kept.
    for (const field of ["seoDescription", "seoTitle", "seoTitle cleared"])
      expect(byField[field].untouched).toMatchObject({
        survived: true,
        required: true,
      });
    expect(byField.seoTitle.sent).toEqual({
      title: expect.stringContaining("T8"),
      description: expect.stringContaining("T8"),
    });
    // On this store a sub-field sent alone clears the other: T8 records it, no pass relies on it.
    expect(byField["seoTitle alone"].untouched).toMatchObject({
      field: "seoDescription",
      survived: false,
      required: false,
    });
    // A category set just before, then cleared.
    expect(byField["category set"].stored).toBe(
      "gid://shopify/TaxonomyCategory/aa",
    );
    expect(byField["category cleared"]).toMatchObject({
      sent: null,
      stored: null,
    });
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
