import { describe, expect, it } from "vitest";
import {
  compareStructure,
  decideVariantField,
  decideVariants,
  linkVariantBases,
  liveVariantOf,
  normalizeMoney,
  sameVariantValue,
  suspiciousPrice,
  variantCreateInput,
  variantUpdateInput,
  type LiveVariant,
  type ProductOption,
  type VariantNode,
} from "../app/domain/variant-merge";
import { requiredGates } from "../app/domain/write-gates";
import {
  STRUCTURE_REWRITE_MUTATION,
  VARIANTS_CREATE_MUTATION,
  VARIANTS_DELETE_MUTATION,
  VARIANTS_UPDATE_MUTATION,
} from "../app/domain/product-operations";

let n = 0;
function variant(
  fields: Partial<VariantNode> & { size?: string; tracked?: boolean } = {},
): LiveVariant {
  const { size, tracked, ...rest } = fields;
  const id = `gid://shopify/ProductVariant/${++n}`;
  return liveVariantOf({
    id,
    sku: `SKU-${n}`,
    price: "10.00",
    compareAtPrice: null,
    taxable: true,
    inventoryPolicy: "DENY",
    updatedAt: "2026-11-20T10:00:00Z",
    selectedOptions: [{ name: "Size", value: size ?? "M" }],
    barcodes: { nodes: [], pageInfo: { hasNextPage: false } },
    inventoryItem: {
      id: `gid://shopify/InventoryItem/${n}`,
      tracked: tracked ?? true,
      requiresShipping: true,
      measurement: { weight: { value: 100, unit: "GRAMS" } },
    },
    ...rest,
  });
}
const sizes = (values: string[]): ProductOption[] => [
  {
    name: "Size",
    position: 1,
    optionValues: values.map((name) => ({ name, hasVariants: true })),
  },
];

describe("variant field forms", () => {
  it("prices compare as money, barcodes as a set, weight across units", () => {
    expect(normalizeMoney("10.50")).toBe("10.5");
    expect(normalizeMoney("010.00")).toBe("10");
    expect(normalizeMoney("")).toBeNull();
    expect(sameVariantValue("price", "10", "10.00")).toBe(true);
    expect(sameVariantValue("price", "10.01", "10.00")).toBe(false);
    expect(sameVariantValue("compareAtPrice", null, "")).toBe(true);
    expect(
      sameVariantValue(
        "barcodes",
        [
          { value: "1", type: "EAN" },
          { value: "2", type: null },
        ],
        [
          { value: "2", type: null },
          { value: "1", type: "EAN" },
        ],
      ),
    ).toBe(true);
    expect(
      sameVariantValue("barcodes", [{ value: "1", type: "EAN" }], [{ value: "1", type: "UPC" }]),
    ).toBe(false);
    expect(
      sameVariantValue("weight", { value: 1, unit: "KILOGRAMS" }, { value: 1000, unit: "GRAMS" }),
    ).toBe(true);
    expect(sameVariantValue("sku", "", null)).toBe(true);
  });

  it("over 5 barcodes on a variant: barcodes are not synced for it", () => {
    const many = variant({
      barcodes: {
        nodes: [1, 2, 3, 4, 5].map((v) => ({ value: String(v), type: null })),
        pageInfo: { hasNextPage: true },
      },
    });
    expect(many.barcodesOverflow).toBe(true);
    expect(variantCreateInput(many)).not.toHaveProperty("barcodes");
  });

  it("an update sends only the changed fields, sku, tracking, shipping and weight through inventoryItem", () => {
    expect(
      variantUpdateInput("gid://shopify/ProductVariant/1", {
        price: "12.00",
        sku: "NEW",
        tracked: true,
        barcodes: [{ value: "0123", type: "EAN" }, { value: "9", type: null }],
        weight: { value: 2, unit: "KILOGRAMS" },
      }),
    ).toEqual({
      id: "gid://shopify/ProductVariant/1",
      price: "12.00",
      barcodes: [{ value: "0123", type: "EAN" }, { value: "9" }],
      inventoryItem: {
        sku: "NEW",
        tracked: true,
        measurement: { weight: { value: 2, unit: "KILOGRAMS" } },
      },
    });
  });

  it("a create names every option value, sends tracking explicitly and no quantities", () => {
    const input = variantCreateInput(variant({ size: "XL", tracked: false }));
    expect(input).toMatchObject({
      optionValues: [{ optionName: "Size", name: "XL" }],
      price: "10.00",
      inventoryItem: { tracked: false, requiresShipping: true },
    });
    expect(input).not.toHaveProperty("inventoryQuantities");
    expect(JSON.stringify(input)).not.toContain("inventoryQuantities");
  });
});

describe("the variant field decision", () => {
  const pair = (a: Partial<VariantNode>, b: Partial<VariantNode>) => ({
    A: variant(a),
    B: variant(b),
  });
  it("one side changed: that side's value crosses", () => {
    const live = pair({ price: "12.00" }, { price: "10.00" });
    expect(
      decideVariantField({
        field: "price",
        base: { A: { price: "10.00" }, B: { price: "10.00" } },
        live,
        originSide: "A",
      }),
    ).toMatchObject({ kind: "write", from: "A", to: "B", value: "12.00" });
  });
  it("both changed: newest by ProductVariant.updatedAt wins, logged APPROXIMATE; a tie goes to the origin", () => {
    const live = pair(
      { price: "12.00", updatedAt: "2026-11-20T10:00:05Z" },
      { price: "13.00", updatedAt: "2026-11-20T10:00:09Z" },
    );
    const base = { A: { price: "10.00" }, B: { price: "10.00" } };
    expect(
      decideVariantField({ field: "price", base, live, originSide: "A" }),
    ).toMatchObject({
      kind: "write",
      from: "B",
      overwrite: { winner: "B", tie: false, clock: "APPROXIMATE" },
    });
    const tie = pair(
      { price: "12.00", updatedAt: "2026-11-20T10:00:05Z" },
      { price: "13.00", updatedAt: "2026-11-20T10:00:05Z" },
    );
    expect(
      decideVariantField({ field: "price", base, live: tie, originSide: "A" }),
    ).toMatchObject({ from: "A", overwrite: { tie: true } });
  });
  it("both made the same edit, in different forms: the bases move, nothing is written", () => {
    const live = pair({ price: "12.00" }, { price: "12" });
    expect(
      decideVariantField({
        field: "price",
        base: { A: { price: "10.00" }, B: { price: "10.00" } },
        live,
        originSide: "A",
      }),
    ).toEqual({ kind: "same-edit" });
  });
  it("a field with no base counts as changed on both sides, and newest wins", () => {
    const live = pair(
      { sku: "A-1", updatedAt: "2026-11-20T10:00:01Z" },
      { sku: "B-1", updatedAt: "2026-11-20T10:00:02Z" },
    );
    expect(
      decideVariantField({
        field: "sku",
        base: { A: null, B: null },
        live,
        originSide: "A",
      }),
    ).toMatchObject({ kind: "write", from: "B", value: "B-1" });
  });
  it("a suspicious price: to zero, down half or more, up 200% or more; not with a compare-at price set in the same edit", () => {
    expect(suspiciousPrice("10.00", "0.00", false)).toBe(true);
    expect(suspiciousPrice("10.00", "5.00", false)).toBe(true);
    expect(suspiciousPrice("10.00", "5.01", false)).toBe(false);
    expect(suspiciousPrice("10.00", "30.00", false)).toBe(true);
    expect(suspiciousPrice("10.00", "29.99", false)).toBe(false);
    expect(suspiciousPrice("10.00", "4.00", true)).toBe(false);
  });
});

describe("the manual link's variant bases", () => {
  it("equal fields are both bases; a differing price makes the winner's side look changed, logged once", () => {
    const live = {
      A: variant({ price: "12.00", sku: "S" }),
      B: variant({ price: "10.00", sku: "S" }),
    };
    const { base, overwrites } = linkVariantBases(live, "A");
    expect(base.B.price).toBe("10.00");
    expect(base.A.price).toBe("10.00");
    expect(base.A.sku).toBe("S");
    expect(overwrites).toEqual([{ field: "price", A: "12.00", B: "10.00" }]);
    expect(
      decideVariantField({ field: "price", base, live, originSide: "B" }),
    ).toMatchObject({ kind: "write", from: "A", to: "B", value: "12.00" });
  });
});

describe("the variant step's plan", () => {
  const row = (
    id: string,
    a: LiveVariant | string,
    b: LiveVariant | string,
    state = "ACTIVE",
    base?: { sku?: string | null; size?: string },
  ) => ({
    id,
    state,
    gid: { A: typeof a === "string" ? a : a.id, B: typeof b === "string" ? b : b.id },
    base: {
      A: base ? { sku: base.sku ?? null, options: [{ name: "Size", value: base.size ?? "M" }] } : null,
      B: base ? { sku: base.sku ?? null, options: [{ name: "Size", value: base.size ?? "M" }] } : null,
    },
  });
  it("a variant a person re-creates is found by SKU, or by option values when the SKU is blank, and a held row is rebound too", () => {
    const a1 = variant({ size: "M", sku: "HAT-M" });
    const b1New = variant({ size: "M", sku: "HAT-M" });
    const a2 = variant({ size: "L", sku: null });
    const b2New = variant({ size: "L", sku: null });
    const plan = decideVariants(
      [
        row("r1", a1, "gid://gone/1", "ACTIVE", { sku: "HAT-M" }),
        row("r2", a2, "gid://gone/2", "DELETE_HELD", { sku: null, size: "L" }),
      ],
      { A: [a1, a2], B: [b1New, b2New] },
    );
    expect(plan.rebinds).toEqual([
      { rowId: "r1", side: "B", variant: b1New },
      { rowId: "r2", side: "B", variant: b2New },
    ]);
    expect(plan.present.map((p) => p.rowId)).toEqual(["r1"]);
    expect(plan.creates).toEqual([]);
    expect(plan.missing).toEqual([]);
  });
  it("unlinked on both with the same values pair; unlinked on one side is created; missing on one side is removed; missing on both is gone", () => {
    const a = variant({ size: "S" }),
      b = variant({ size: "S" });
    const xl = variant({ size: "XL" });
    const kept = variant({ size: "M" });
    const keptB = variant({ size: "M" });
    const plan = decideVariants(
      [
        row("present", kept, keptB),
        row("gone", "gid://a/x", "gid://b/x"),
        row("held", "gid://a/h", "gid://b/h", "DELETE_HELD"),
      ],
      { A: [a, xl, kept], B: [b, keptB] },
    );
    expect(plan.pairs).toEqual([{ A: a, B: b }]);
    expect(plan.creates).toEqual([{ from: "A", variant: xl }]);
    expect(plan.present.map((p) => p.rowId)).toEqual(["present"]);
    expect(plan.gone).toEqual(["gone", "held"]);
    expect(plan.missing).toEqual([]);
  });
  it("a row's variant gone from one side only: removal, with the survivor", () => {
    const survivor = variant({ size: "L" });
    const plan = decideVariants([row("r", "gid://a/L", survivor)], {
      A: [],
      B: [survivor],
    });
    expect(plan.missing).toEqual([{ rowId: "r", side: "A", survivor }]);
  });
  it("a DELETE_HELD row is skipped but for its rebind and the gone step", () => {
    const survivor = variant({ size: "L" });
    const plan = decideVariants(
      [row("held", "gid://a/L", survivor, "DELETE_HELD", { sku: "NONE-X", size: "L" })],
      { A: [], B: [survivor] },
    );
    expect(plan).toMatchObject({ missing: [], present: [], gone: [], rebinds: [] });
  });
});

describe("the structure compare", () => {
  const side = (values: string[], variants: LiveVariant[], name = "Size") => ({
    options: [
      {
        name,
        position: 1,
        optionValues: values.map((value) => ({ name: value, hasVariants: true })),
      },
    ],
    variants,
  });
  it("a variant added with a new value is no difference", () => {
    const m = { A: variant({ size: "M" }), B: variant({ size: "M" }) };
    const xl = variant({ size: "XL" });
    expect(
      compareStructure(
        { A: side(["M", "XL"], [m.A, xl]), B: side(["M"], [m.B]) },
        [{ A: m.A.id, B: m.B.id }],
      ).same,
    ).toBe(true);
  });
  it("a renamed value, a new option and a reordered value hold", () => {
    const a = variant({ size: "Medium" }),
      b = variant({ size: "M" });
    expect(
      compareStructure({ A: side(["Medium"], [a]), B: side(["M"], [b]) }, [
        { A: a.id, B: b.id },
      ]).same,
    ).toBe(false);
    const withColor = variant({
      selectedOptions: [
        { name: "Size", value: "M" },
        { name: "Color", value: "Red" },
      ],
    });
    const plain = variant({ size: "M" });
    expect(
      compareStructure(
        {
          A: {
            options: [
              ...sizes(["M"]),
              { name: "Color", position: 2, optionValues: [{ name: "Red", hasVariants: true }] },
            ],
            variants: [withColor],
          },
          B: { options: sizes(["M"]), variants: [plain] },
        },
        [{ A: withColor.id, B: plain.id }],
      ).reasons,
    ).toContain("OPTION_NAMES");
    const [s, m] = [variant({ size: "S" }), variant({ size: "M" })];
    const [s2, m2] = [variant({ size: "S" }), variant({ size: "M" })];
    expect(
      compareStructure(
        { A: side(["M", "S"], [s, m]), B: side(["S", "M"], [s2, m2]) },
        [
          { A: s.id, B: s2.id },
          { A: m.id, B: m2.id },
        ],
      ).reasons,
    ).toEqual(["VALUES:Size"]);
  });
  it("an option reorder holds", () => {
    const options = (first: string, second: string): ProductOption[] => [
      { name: first, position: 1, optionValues: [{ name: "x", hasVariants: true }] },
      { name: second, position: 2, optionValues: [{ name: "y", hasVariants: true }] },
    ];
    const a = variant({ selectedOptions: [{ name: "Size", value: "x" }, { name: "Color", value: "y" }] });
    const b = variant({ selectedOptions: [{ name: "Color", value: "y" }, { name: "Size", value: "x" }] });
    expect(
      compareStructure(
        {
          A: { options: options("Size", "Color"), variants: [a] },
          B: { options: options("Color", "Size"), variants: [b] },
        },
        [{ A: a.id, B: b.id }],
      ).reasons,
    ).toEqual(["OPTION_NAMES", "VARIANT_VALUES"]);
  });

  it("a held removal of a value's last variant is no difference: held rows are left out", () => {
    const m = { A: variant({ size: "M" }), B: variant({ size: "M" }) };
    const heldB = variant({ size: "L" });
    expect(
      compareStructure(
        {
          A: {
            options: [
              {
                name: "Size",
                position: 1,
                optionValues: [
                  { name: "M", hasVariants: true },
                  { name: "L", hasVariants: false },
                ],
              },
            ],
            variants: [m.A],
          },
          B: side(["M", "L"], [m.B, heldB]),
        },
        [{ A: m.A.id, B: m.B.id }],
      ).same,
    ).toBe(true);
  });
});

describe("the variant operations' gates", () => {
  it("a removal and a rewrite need the delete switch; tracking needs INVENTORY", () => {
    expect(requiredGates(VARIANTS_DELETE_MUTATION, {}, { trigger: "owner" })).toMatchObject({
      gates: expect.arrayContaining(["SYNC", "DELETE"]),
    });
    expect(
      requiredGates(STRUCTURE_REWRITE_MUTATION, { input: {} }, { trigger: "owner" }),
    ).toMatchObject({ gates: expect.arrayContaining(["SYNC", "DELETE"]) });
    const create = requiredGates(VARIANTS_CREATE_MUTATION, {}, { trigger: "owner" });
    expect("gates" in create && create.gates).not.toContain("DELETE");
    const tracked = requiredGates(
      VARIANTS_UPDATE_MUTATION,
      { variants: [{ id: "x", inventoryItem: { tracked: true } }] },
      { trigger: "owner" },
    );
    expect("gates" in tracked && tracked.gates).toContain("INVENTORY");
    const price = requiredGates(
      VARIANTS_UPDATE_MUTATION,
      { variants: [{ id: "x", price: "1.00" }] },
      { trigger: "owner" },
    );
    expect("gates" in price && price.gates).not.toContain("INVENTORY");
  });
});
