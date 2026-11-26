import { describe, expect, it } from "vitest";
import { productDeliveryHashes } from "../app/domain/catalog-hash";
import {
  inventoryItemGidFrom,
  inventoryLevelFrom,
  parseExactJson,
  productGidFrom,
  signedUpdatedAt,
} from "../app/domain/webhook-body";

const variant = (id: number, quantity: number, extra = {}) => ({
  id,
  product_id: 1,
  title: "M",
  price: "19.00",
  compare_at_price: null,
  sku: `SKU-${id}`,
  barcode: null,
  taxable: true,
  inventory_policy: "deny",
  position: 1,
  option1: "M",
  option2: null,
  option3: null,
  image_id: null,
  inventory_quantity: quantity,
  old_inventory_quantity: quantity + 1,
  updated_at: "2026-11-20T10:00:00-05:00",
  ...extra,
});
const body = (overrides: Record<string, unknown> = {}) => ({
  id: 7880321196,
  title: "Example T-Shirt",
  body_html: "<p>Soft</p>",
  vendor: "Acme",
  product_type: "Shirts",
  handle: "example-t-shirt",
  status: "active",
  tags: "summer, cotton",
  updated_at: "2026-11-20T10:00:00-05:00",
  options: [{ id: 1, name: "Size", values: ["M", "L"] }],
  images: [{ id: 10, alt: "Front", position: 1, updated_at: "x" }],
  variants: [variant(2, 5), variant(3, 7)],
  ...overrides,
});

describe("delivery hashes", () => {
  it("leave out updated_at, old_inventory_quantity and order", () => {
    const one = productDeliveryHashes(body());
    const two = productDeliveryHashes(
      body({
        updated_at: "2026-11-21T00:00:00Z",
        tags: "cotton,summer",
        variants: [
          variant(3, 7, { updated_at: "later", old_inventory_quantity: 90 }),
          variant(2, 5),
        ],
      }),
    );
    expect(one.catalogHash).toMatch(/^[a-f0-9]{32}$/);
    expect(two).toEqual(one);
  });

  it("tell a sale, which moves only the stock hash, from an edit", () => {
    const before = productDeliveryHashes(body());
    const sale = productDeliveryHashes(
      body({ variants: [variant(2, 4), variant(3, 7)] }),
    );
    expect(sale.catalogHash).toBe(before.catalogHash);
    expect(sale.stockHash).not.toBe(before.stockHash);
    for (const edit of [
      { title: "New title" },
      { body_html: "<p>Softer</p>" },
      { tags: "summer" },
      { status: "draft" },
      { images: [{ id: 10, alt: "Back" }] },
      { variants: [variant(2, 5, { price: "18.00" }), variant(3, 7)] },
      { variants: [variant(2, 5, { sku: "OTHER" }), variant(3, 7)] },
    ]) {
      const changed = productDeliveryHashes(body(edit));
      expect(changed.catalogHash, JSON.stringify(edit)).not.toBe(
        before.catalogHash,
      );
    }
  });

  it("give none for a body that cannot show a sale", () => {
    const none = { catalogHash: null, stockHash: null };
    expect(productDeliveryHashes({ id: 1 })).toEqual(none);
    expect(productDeliveryHashes("not an object")).toEqual(none);
    expect(
      productDeliveryHashes(body({ variants: [{ title: "no id" }] })),
    ).toEqual(none);
    // Shopify sends the first 100 variants only.
    expect(
      productDeliveryHashes(
        body({
          variants: Array.from({ length: 100 }, (_, i) => variant(i + 1, 1)),
        }),
      ),
    ).toEqual(none);
  });
});

describe("identities from a signed body", () => {
  it("take the documented inventory_levels/update sample's ids exactly, above 2^53", () => {
    const sample = parseExactJson(
      `{"inventory_item_id":271878346596884015,"location_id":24826418,"available":10,"updated_at":"2021-12-31T19:00:00-05:00","admin_graphql_api_id":"gid://shopify/InventoryLevel/24826418?inventory_item_id=271878346596884015"}`,
    );
    expect(inventoryLevelFrom(sample)).toEqual({
      itemGid: "gid://shopify/InventoryItem/271878346596884015",
      locationGid: "gid://shopify/Location/24826418",
    });
    expect(signedUpdatedAt(sample)).toEqual(new Date("2022-01-01T00:00:00Z"));
    // Without its GID, the item comes from the exact digits kept by the parse.
    expect(
      inventoryLevelFrom(
        parseExactJson(
          `{"inventory_item_id":271878346596884015,"location_id":24826418}`,
        ),
      ),
    ).toEqual({
      itemGid: "gid://shopify/InventoryItem/271878346596884015",
      locationGid: "gid://shopify/Location/24826418",
    });
    // JSON.parse alone would round it.
    expect(
      inventoryLevelFrom({
        inventory_item_id: Number("271878346596884015"),
        location_id: 1,
      }).itemGid,
    ).toBeUndefined();
  });

  it("keep a product delete's id exactly, though its body is only {id}", () => {
    expect(productGidFrom(parseExactJson(`{"id":788032119674292922}`))).toBe(
      "gid://shopify/Product/788032119674292922",
    );
    expect(
      productGidFrom({
        id: 1,
        admin_graphql_api_id: "gid://shopify/Product/788032119674292922",
      }),
    ).toBe("gid://shopify/Product/788032119674292922");
    expect(productGidFrom({ id: 100 })).toBe("gid://shopify/Product/100");
    expect(productGidFrom({})).toBeUndefined();
    expect(
      inventoryItemGidFrom({
        id: 1,
        admin_graphql_api_id: "gid://shopify/InventoryItem/271878346596884015",
      }),
    ).toBe("gid://shopify/InventoryItem/271878346596884015");
  });

  it("leave exact numbers as numbers and reject a time that is not RFC 3339", () => {
    expect(parseExactJson(`{"a":12,"b":1.5,"c":[9007199254740993]}`)).toEqual({
      a: 12,
      b: 1.5,
      c: ["9007199254740993"],
    });
    expect(signedUpdatedAt({ updated_at: "yesterday" })).toBeUndefined();
    expect(signedUpdatedAt({})).toBeUndefined();
  });
});
