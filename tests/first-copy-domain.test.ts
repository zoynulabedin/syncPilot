import { describe, expect, it } from "vitest";
import { PRODUCT_SET_CREATE_LITERAL } from "../app/domain/first-copy-operations";
import {
  buildCreate,
  choosePublications,
  copyStatusLine,
  excludedKind,
  fileToken,
  missingScopes,
  pairImages,
  proposeLocations,
  skuQuery,
  skuVerdict,
  tokenPosition,
  urlExtension,
  type OriginRead,
} from "../app/domain/first-copy";

const KEY = "9f6c1a0e-1111-4222-8333-444455556666";
function origin(overrides: Partial<OriginRead> = {}): OriginRead {
  return {
    core: {
      id: "gid://shopify/Product/1",
      title: "Winter hat",
      handle: "winter-hat",
      status: "ACTIVE",
      descriptionHtml: "<p>x</p>",
      vendor: "Acme",
      productType: "Hats",
      tags: ["b", "a"],
      seo: { title: "t", description: "d" },
      category: { id: "gid://shopify/TaxonomyCategory/aa-1" },
      options: [
        {
          name: "Color",
          position: 1,
          optionValues: [
            { name: "Grey", hasVariants: true },
            { name: "Old", hasVariants: false },
          ],
        },
      ],
    },
    variants: [
      {
        id: "gid://shopify/ProductVariant/1",
        sku: "SKU-1",
        barcodes: { nodes: [{ value: "0123456789012", type: "EAN" }], pageInfo: { hasNextPage: false } },
        price: "11.99",
        compareAtPrice: "20.00",
        taxable: true,
        inventoryPolicy: "DENY",
        position: 1,
        selectedOptions: [{ name: "Color", value: "Grey" }],
        media: { nodes: [{ id: "gid://shopify/MediaImage/1" }] },
        inventoryItem: {
          id: "gid://shopify/InventoryItem/1",
          tracked: true,
          requiresShipping: true,
          unitCost: { amount: "4.50" },
          countryCodeOfOrigin: "CA",
          harmonizedSystemCode: "650500",
          measurement: { weight: { value: 10, unit: "GRAMS" } },
        },
      },
    ],
    media: [
      {
        id: "gid://shopify/MediaImage/1",
        alt: "a",
        mediaContentType: "IMAGE",
        status: "READY",
        image: { url: "https://cdn.shopify.com/s/files/1/x.JPG?v=17", width: 10, height: 20 },
        originalSource: { fileSize: 99 },
      },
      // Not READY: MediaImage.image is null, so it is left out.
      { id: "gid://shopify/MediaImage/2", alt: "b", mediaContentType: "IMAGE", status: "PROCESSING", image: null },
      { id: "gid://shopify/Video/3", mediaContentType: "VIDEO" },
    ],
    ...overrides,
  };
}
const keysOf = (value: unknown) =>
  Object.keys(value as Record<string, unknown>).sort();
const appearsIn = (literal: string, keys: string[]) =>
  keys.every((key) => new RegExp(`\\b${key}:`).test(literal));

describe("the create (5.2 f), in LiteralProductSetCreate's shape", () => {
  it("sends the marker equal to the custom ID, no quantities, tracked explicit, and a variant's file as the same object as its files entry", () => {
    const request = buildCreate(origin(), KEY);
    const { input } = request;
    expect(request.identifier).toEqual({ customId: { key: "sync_id", value: KEY } });
    expect(input.metafields).toEqual([
      { namespace: "$app", key: "sync_id", type: "id", value: KEY },
    ]);
    expect(JSON.stringify(input)).not.toContain("inventoryQuantities");
    // Every key the create sends is one the validated literal shows.
    expect(appearsIn(PRODUCT_SET_CREATE_LITERAL, keysOf(input))).toBe(true);
    const files = input.files as Record<string, unknown>[];
    expect(files).toHaveLength(1);
    expect(appearsIn(PRODUCT_SET_CREATE_LITERAL, keysOf(files[0]))).toBe(true);
    expect(files[0]).toMatchObject({
      originalSource: "https://cdn.shopify.com/s/files/1/x.JPG?v=17",
      contentType: "IMAGE",
      filename: "spm-9f6c1a0e-1.jpg",
      duplicateResolutionMode: "APPEND_UUID",
    });
    const [variant] = input.variants as Record<string, unknown>[];
    expect(appearsIn(PRODUCT_SET_CREATE_LITERAL, keysOf(variant))).toBe(true);
    expect(variant.file).toBe(files[0]);
    expect(variant.inventoryItem).toEqual({
      tracked: true,
      requiresShipping: true,
      cost: "4.50",
      countryCodeOfOrigin: "CA",
      harmonizedSystemCode: "650500",
      measurement: { weight: { unit: "GRAMS", value: 10 } },
    });
    expect(appearsIn(PRODUCT_SET_CREATE_LITERAL, keysOf(variant.inventoryItem))).toBe(true);
    // Values with no variants are not options of the copy.
    expect(input.productOptions).toEqual([
      { name: "Color", position: 1, values: [{ name: "Grey" }] },
    ]);
    expect(request.record.mediaOrder).toEqual([
      "gid://shopify/MediaImage/1",
      "gid://shopify/MediaImage/2",
    ]);
  });

  it("sends tracked false explicitly, no handle under Copy with a new handle, and no barcodes past the page", () => {
    const read = origin();
    read.variants[0].inventoryItem!.tracked = false;
    read.variants[0].barcodes = { nodes: [{ value: "1" }], pageInfo: { hasNextPage: true } };
    const { input, record } = buildCreate(read, KEY, { sendHandle: false });
    const [variant] = input.variants as Record<string, Record<string, unknown>>[];
    expect(variant.inventoryItem.tracked).toBe(false);
    expect(variant.barcodes).toBeUndefined();
    expect(record.warnings[0]).toContain("over 5 barcodes");
    expect(input).not.toHaveProperty("handle");
    // The origin's base keeps its own handle, so its next pass sees no change.
    expect(record.fields.handle).toBe("winter-hat");
  });

  it("is asynchronous above 100 variants or 20 images, with page sizes set to the real counts", () => {
    const read = origin();
    const many = Array.from({ length: 101 }, (_, i) => ({
      ...read.variants[0],
      id: `gid://shopify/ProductVariant/${i}`,
      position: i + 1,
      selectedOptions: [{ name: "Color", value: `C${i}` }],
    }));
    const big = buildCreate({ ...read, variants: many }, KEY);
    expect(big).toMatchObject({ synchronous: false, variantsFirst: 101, mediaFirst: 1 });
    expect(buildCreate(read, KEY).synchronous).toBe(true);
  });

  it("takes the extension from the URL's path without its query, and reads a copy's position from its token", () => {
    expect(urlExtension("https://cdn.shopify.com/a/b/photo.final.PNG?v=1&x=.jpg")).toBe("png");
    expect(urlExtension("https://cdn.shopify.com/a/b/photo")).toBe("");
    expect(fileToken(KEY, 3)).toBe("spm-9f6c1a0e-3");
    expect(tokenPosition("https://cdn.shopify.com/files/spm-9f6c1a0e-3_ab12.jpg?v=2", KEY)).toBe(3);
    expect(tokenPosition("https://cdn.shopify.com/files/spm-00000000-3.jpg", KEY)).toBeNull();
  });
});

describe("what the copy never sends (5.2 step 3)", () => {
  it("excludes gift cards, bundles, combined listings, selling-plan-only products and over 250 variants", () => {
    expect(excludedKind({ isGiftCard: true })).toBe("GIFT_CARD");
    expect(excludedKind({ hasVariantsThatRequiresComponents: true })).toBe("BUNDLE");
    expect(excludedKind({ combinedListingRole: "PARENT" })).toBe("COMBINED_LISTING");
    expect(excludedKind({ requiresSellingPlan: true })).toBe("SELLING_PLAN_ONLY");
    expect(excludedKind({ variantsCount: { count: 251 } })).toBe("OVER_250_VARIANTS");
    expect(excludedKind({ variantsCount: { count: 250 } })).toBeNull();
  });
});

describe("the SKU guard's table (5.1)", () => {
  it("copies on nothing, holds an unlinked product in the other store or a claim from it, holds a Duplicate made from the other store, warns on one made here, and defers on a deleting twin", () => {
    expect(skuVerdict([])).toEqual({ action: "COPY" });
    expect(
      skuVerdict([{ kind: "OTHER_UNLINKED", sku: "S", gid: "g" }]),
    ).toEqual({ action: "HOLD", code: "SKU_AMBIGUOUS", sku: "S" });
    expect(
      skuVerdict([{ kind: "CLAIM", sku: "S", linkId: "l", from: "OTHER" }]),
    ).toMatchObject({ code: "SKU_AMBIGUOUS" });
    expect(
      skuVerdict([{ kind: "CLAIM", sku: "S", linkId: "l", from: "THIS" }]),
    ).toEqual({ action: "COPY_WARN", sku: "S" });
    expect(
      skuVerdict([{ kind: "SAME_STORE", sku: "S", gid: "g", started: "THIS" }]),
    ).toEqual({ action: "COPY_WARN", sku: "S" });
    expect(
      skuVerdict([{ kind: "SAME_STORE", sku: "S", gid: "g", started: "OTHER" }]),
    ).toMatchObject({ action: "HOLD", code: "DUPLICATE_SKU_CROSS" });
    expect(
      skuVerdict([
        { kind: "OTHER_UNLINKED", sku: "S", gid: "g" },
        { kind: "TWIN_DELETING", sku: "T", linkId: "l" },
      ]),
    ).toEqual({ action: "DEFER", sku: "T" });
    expect(skuQuery(['A"1', "B"])).toBe('sku:"A\\"1" OR sku:"B"');
  });
});

describe("switch-on proposals (5.2 step 3)", () => {
  it("pre-selects a publication whose title is unique in its store and names one in the other; one with no catalog or no counterpart is disabled", () => {
    const choice = choosePublications({
      A: [
        { id: "a1", title: "Online Store" },
        { id: "a2", title: null },
        { id: "a3", title: "Shop" },
        { id: "a4", title: "Shop" },
      ],
      B: [
        { id: "b1", title: "Online Store" },
        { id: "b2", title: "Point of Sale" },
      ],
    });
    expect(choice.A.map((p) => [p.id, p.selected, p.disabled])).toEqual([
      ["a1", true, false],
      ["a2", false, true],
      ["a3", false, true],
      ["a4", false, true],
    ]);
    expect(choice.A[0].counterpart).toBe("b1");
    expect(choice.B[1]).toMatchObject({ selected: false, disabled: true });
  });

  it("proposes the one-click map only when nothing is mapped and each store has exactly one online-order location that is not a fulfillment service", () => {
    const at = (id: string, extra = {}) => ({
      id,
      name: id,
      isActive: true,
      fulfillsOnlineOrders: true,
      isFulfillmentService: false,
      ...extra,
    });
    expect(proposeLocations({ A: [at("a")], B: [at("b")] }, 0)).toMatchObject({
      A: { id: "a" },
      B: { id: "b" },
    });
    expect(proposeLocations({ A: [at("a")], B: [at("b")] }, 1)).toBeNull();
    expect(proposeLocations({ A: [at("a"), at("a2")], B: [at("b")] }, 0)).toBeNull();
    expect(
      proposeLocations(
        { A: [at("a")], B: [at("b", { isFulfillmentService: true })] },
        0,
      ),
    ).toBeNull();
    expect(
      proposeLocations(
        { A: [at("a"), at("x", { fulfillsOnlineOrders: false })], B: [at("b")] },
        0,
      ),
    ).not.toBeNull();
  });

  it("asks for section 8's scopes, a write scope granting its read", () => {
    expect(
      missingScopes([
        "write_products",
        "write_inventory",
        "read_locations",
        "write_files",
        "write_publications",
      ]),
    ).toEqual([]);
    expect(missingScopes(["read_products", "write_inventory"])).toEqual([
      "write_products",
      "read_locations",
      "write_files",
      "read_publications",
      "write_publications",
    ]);
  });
});

describe("pairing a copy's images (5.2 g)", () => {
  it("pairs by filename token, falls back to position with width and height, and reports a mismatch", () => {
    const sent = [
      { originId: "o1", position: 1, alt: null, width: 10, height: 20, fileSize: 1 },
      { originId: "o2", position: 2, alt: null, width: 30, height: 40, fileSize: 1 },
    ];
    const { pairs, mismatched } = pairImages(
      sent,
      [
        { id: "c2", url: `https://cdn/x/spm-9f6c1a0e-2_aa.jpg`, width: 1, height: 1, position: 1 },
        { id: "c1", url: "https://cdn/x/other.jpg", width: 10, height: 20, position: 1 },
        { id: "c9", url: "https://cdn/x/other.jpg", width: 5, height: 5, position: 3 },
      ],
      KEY,
    );
    expect(pairs.map((p) => [p.origin.originId, p.copy.id])).toEqual([
      ["o2", "c2"],
      ["o1", "c1"],
    ]);
    expect(mismatched.map((m) => m.id)).toEqual(["c9"]);
  });
});

describe("the copy's status line (section 9)", () => {
  it("counts while running and summarises at the end", () => {
    expect(
      copyStatusLine({
        status: "RUNNING",
        total: 1300,
        copied: 412,
        failed: 0,
        excluded: 12,
        startedAtMs: 0,
        nowMs: 412 * 1500,
      }),
    ).toBe("Copying: 412 of 1,300 products, about 23 minutes left");
    expect(
      copyStatusLine({
        status: "COMPLETED",
        total: 1300,
        copied: 1250,
        failed: 50,
        excluded: 12,
        startedAtMs: 0,
        nowMs: 1,
      }),
    ).toBe("First copy finished: 1,250 of 1,300 copied, 50 failed, 12 excluded");
  });
});
