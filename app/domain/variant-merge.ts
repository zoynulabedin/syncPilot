/**
 * The variant rules (WPAS-v2 5.1 and 5.4 Variants and Structure), pure. A variant row
 * keeps one base per side, each in its own store's form, so "changed" is always this
 * side's live value against this side's base. Newest wins by ProductVariant.updatedAt,
 * logged as APPROXIMATE, with ties to the pair's origin. Options are never synced as
 * changes of their own: the structure compare only finds a difference, and a person
 * resolves it ("Use store A's" or "Use store B's").
 */
import { newest, type Overwrite } from "./product-merge";
import { otherSide, type Side } from "./sides";

/** The variant fields a pass syncs (5.4 Base). `mediaLinkId` is package 6's. */
export const VARIANT_FIELD_NAMES = [
  "sku",
  "barcodes",
  "price",
  "compareAtPrice",
  "taxable",
  "inventoryPolicy",
  "requiresShipping",
  "weight",
  "tracked",
] as const;
export type VariantField = (typeof VARIANT_FIELD_NAMES)[number];
export type Barcode = { value: string; type: string | null };
export type Weight = { value: number; unit: string };
export type VariantFields = {
  sku: string | null;
  barcodes: Barcode[];
  price: string | null;
  compareAtPrice: string | null;
  taxable: boolean | null;
  inventoryPolicy: string | null;
  requiresShipping: boolean | null;
  weight: Weight | null;
  tracked: boolean | null;
};
export type OptionValue = { name: string; value: string };

/** This app's barcode page size; Shopify allows 20 (5.4). */
export const BARCODE_PAGE = 5;

/** A variant as SyncPilotProductVariants, or a variant mutation's response, returns it. */
export type VariantNode = {
  id: string;
  sku?: string | null;
  barcodes?: {
    nodes?: { value: string; type?: string | null }[] | null;
    pageInfo?: { hasNextPage?: boolean | null } | null;
  } | null;
  price?: string | null;
  compareAtPrice?: string | null;
  taxable?: boolean | null;
  inventoryPolicy?: string | null;
  position?: number | null;
  updatedAt?: string | null;
  selectedOptions?: { name: string; value: string }[] | null;
  inventoryItem?: {
    id: string;
    tracked?: boolean | null;
    requiresShipping?: boolean | null;
    unitCost?: { amount?: string | null } | null;
    countryCodeOfOrigin?: string | null;
    harmonizedSystemCode?: string | null;
    measurement?: {
      weight?: { value: number; unit: string } | null;
    } | null;
  } | null;
};

export type LiveVariant = {
  id: string;
  itemId: string | null;
  options: OptionValue[];
  fields: VariantFields;
  updatedAt: string | null;
  position: number | null;
  /** Over 5 barcodes: barcodes are not synced for this variant, and a warning shows. */
  barcodesOverflow: boolean;
  /** Copied once at creation, never synced after (5.4 Base). */
  created: {
    cost: string | null;
    countryCodeOfOrigin: string | null;
    harmonizedSystemCode: string | null;
  };
};

export function liveVariantOf(node: VariantNode): LiveVariant {
  const item = node.inventoryItem;
  const weight = item?.measurement?.weight;
  return {
    id: node.id,
    itemId: item?.id ?? null,
    options: (node.selectedOptions ?? []).map(({ name, value }) => ({
      name,
      value,
    })),
    fields: {
      sku: node.sku ?? null,
      barcodes: (node.barcodes?.nodes ?? []).map((barcode) => ({
        value: barcode.value,
        type: barcode.type ?? null,
      })),
      price: node.price ?? null,
      compareAtPrice: node.compareAtPrice ?? null,
      taxable: node.taxable ?? null,
      inventoryPolicy: node.inventoryPolicy ?? null,
      requiresShipping: item?.requiresShipping ?? null,
      weight:
        weight && typeof weight.value === "number"
          ? { value: weight.value, unit: weight.unit }
          : null,
      tracked: item?.tracked ?? null,
    },
    updatedAt: node.updatedAt ?? null,
    position: node.position ?? null,
    barcodesOverflow: !!node.barcodes?.pageInfo?.hasNextPage,
    created: {
      cost: item?.unitCost?.amount ?? null,
      countryCodeOfOrigin: item?.countryCodeOfOrigin ?? null,
      harmonizedSystemCode: item?.harmonizedSystemCode ?? null,
    },
  };
}

/**
 * The fields a read actually carried: a narrower read (the variant link's) leaves the
 * rest without a base, so they count as changed on both sides and newest wins.
 */
export function fieldsRead(node: VariantNode): VariantField[] {
  const item = node.inventoryItem as Record<string, unknown> | null | undefined;
  return VARIANT_FIELD_NAMES.filter((field) => {
    switch (field) {
      case "barcodes":
        return !!node.barcodes?.pageInfo;
      case "requiresShipping":
        return !!item && "requiresShipping" in item;
      case "weight":
        return !!item && "measurement" in item;
      case "tracked":
        return !!item && "tracked" in item;
      default:
        return field in node;
    }
  });
}

/** Money in one canonical text: "10", "10.0" and "10.00" are one price. */
export function normalizeMoney(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match) return text;
  const whole = (match[2] || "0").replace(/^0+(?=\d)/, "");
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  const sign = match[1] && (whole !== "0" || fraction) ? "-" : "";
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

const GRAMS: Record<string, number> = {
  GRAMS: 1,
  KILOGRAMS: 1000,
  OUNCES: 28.349523125,
  POUNDS: 453.59237,
};
const gramsOf = (weight: Weight) =>
  weight.value * (GRAMS[weight.unit] ?? Number.NaN);

/** Barcodes as a set of value and type: order never matters. */
export const barcodeSet = (list: readonly Barcode[] | null | undefined) =>
  JSON.stringify(
    [...(list ?? [])]
      .map((barcode) => [barcode.value, barcode.type ?? null] as const)
      .sort((x, y) =>
        x[0] === y[0]
          ? String(x[1]).localeCompare(String(y[1]))
          : x[0].localeCompare(y[0]),
      ),
  );

/** Whether two values of one variant field are the same, in whatever form each store keeps. */
export function sameVariantValue(
  field: VariantField,
  a: unknown,
  b: unknown,
): boolean {
  switch (field) {
    case "price":
    case "compareAtPrice":
      return normalizeMoney(a) === normalizeMoney(b);
    case "sku":
      return ((a as string | null) || null) === ((b as string | null) || null);
    case "barcodes":
      return (
        barcodeSet(a as Barcode[] | null) === barcodeSet(b as Barcode[] | null)
      );
    case "weight": {
      const x = a as Weight | null | undefined,
        y = b as Weight | null | undefined;
      if (!x || !y) return !x && !y;
      if (x.unit === y.unit) return Math.abs(x.value - y.value) < 1e-9;
      return Math.abs(gramsOf(x) - gramsOf(y)) < 0.01;
    }
    default:
      return (a ?? null) === (b ?? null);
  }
}

/** A side's base on a variant row: its own values, its option values, as last synced. */
export type VariantBase = Partial<VariantFields> & { options?: OptionValue[] };

export function baseOfVariant(variant: LiveVariant): VariantBase {
  return { ...variant.fields, options: variant.options };
}

/** Fields compared on this pair of variants: barcodes drop out when either has over 5. */
export function comparedFields(
  live: Partial<Record<Side, LiveVariant>>,
): VariantField[] {
  const overflow = live.A?.barcodesOverflow || live.B?.barcodesOverflow;
  return VARIANT_FIELD_NAMES.filter(
    (field) => !(field === "barcodes" && overflow),
  );
}

/** This side differs from its base on any compared field; a missing base always differs. */
export function variantDiffers(
  live: LiveVariant,
  base: VariantBase | null | undefined,
  fields: readonly VariantField[],
  standing: (field: VariantField) => boolean = () => false,
) {
  if (!base) return true;
  return fields.some(
    (field) =>
      !(field in base) ||
      (!sameVariantValue(field, live.fields[field], base[field]) &&
        !standing(field)),
  );
}

export type VariantFieldDecision =
  | { kind: "none" }
  | { kind: "same-edit" }
  | {
      kind: "write";
      from: Side;
      to: Side;
      value: unknown;
      overwrite?: Overwrite;
    };

/**
 * One variant field (5.4 Decision): one side changed, that side's value crosses; both
 * changed to different values, newest by ProductVariant.updatedAt wins and the loser is
 * overwritten and logged. A field with no base counts as changed on that side (a pair
 * the pass just made), so newest wins there too. A winner pinned when an earlier pass
 * left the decision unwritten stands instead of the times.
 */
export function decideVariantField(input: {
  field: VariantField;
  base: Record<Side, VariantBase | null | undefined>;
  live: Record<Side, LiveVariant>;
  originSide: Side;
  pinned?: Side | null;
}): VariantFieldDecision {
  const { field, base, live } = input;
  const changed = (side: Side) => {
    const own = base[side];
    if (!own || !(field in own)) return true;
    return !sameVariantValue(field, live[side].fields[field], own[field]);
  };
  const changedA = changed("A"),
    changedB = changed("B");
  if (!changedA && !changedB) return { kind: "none" };
  if (changedA !== changedB) {
    const from: Side = changedA ? "A" : "B";
    return {
      kind: "write",
      from,
      to: otherSide(from),
      value: live[from].fields[field],
    };
  }
  if (sameVariantValue(field, live.A.fields[field], live.B.fields[field]))
    return { kind: "same-edit" };
  const times = { A: live.A.updatedAt, B: live.B.updatedAt };
  const winner = input.pinned
    ? { side: input.pinned, tie: false }
    : newest(times, input.originSide);
  return {
    kind: "write",
    from: winner.side,
    to: otherSide(winner.side),
    value: live[winner.side].fields[field],
    overwrite: {
      winner: winner.side,
      tie: winner.tie,
      clock: "APPROXIMATE",
      times,
      ...(input.pinned ? { pinned: true } : {}),
    },
  };
}

/**
 * A suspicious price (section 11): to zero, down 50% or more, or up 200% or more. A
 * price whose compare-at price is set in the same edit is not suspicious.
 */
export function suspiciousPrice(
  before: unknown,
  after: unknown,
  compareAtSetInSameEdit: boolean,
) {
  if (compareAtSetInSameEdit) return false;
  const was = Number(normalizeMoney(before));
  const now = Number(normalizeMoney(after));
  if (!Number.isFinite(was) || !Number.isFinite(now)) return false;
  if (now === 0) return was !== 0;
  if (was <= 0) return false;
  return now <= was * 0.5 || now >= was * 3;
}

const itemInput = (fields: Partial<VariantFields>) => {
  const item: Record<string, unknown> = {};
  if (fields.sku !== undefined) item.sku = fields.sku ?? "";
  if (fields.tracked !== undefined) item.tracked = fields.tracked;
  if (fields.requiresShipping !== undefined)
    item.requiresShipping = fields.requiresShipping;
  if (fields.weight)
    item.measurement = {
      weight: { value: fields.weight.value, unit: fields.weight.unit },
    };
  return item;
};
const barcodeInput = (list: readonly Barcode[]) =>
  list.map((barcode) =>
    barcode.type
      ? { value: barcode.value, type: barcode.type }
      : { value: barcode.value },
  );

/**
 * One ProductVariantsBulkInput for these changed fields only: `barcodes` replaces the
 * set, in the source store's order, type sent when present; sku, tracked,
 * requiresShipping and weight go through `inventoryItem`.
 */
export function variantUpdateInput(id: string, fields: Partial<VariantFields>) {
  const input: Record<string, unknown> = { id };
  if (fields.price !== undefined) input.price = fields.price;
  if (fields.compareAtPrice !== undefined)
    input.compareAtPrice = fields.compareAtPrice;
  if (fields.taxable !== undefined) input.taxable = fields.taxable;
  if (fields.inventoryPolicy !== undefined)
    input.inventoryPolicy = fields.inventoryPolicy;
  if (fields.barcodes !== undefined)
    input.barcodes = barcodeInput(fields.barcodes);
  const item = itemInput(fields);
  if (Object.keys(item).length) input.inventoryItem = item;
  return input;
}

/**
 * A new variant in the other store (5.4 Variants step 2): option values by name, every
 * field, tracking explicit, no quantities; cost, country of origin and HS code copied
 * once, as a create does (5.2 f).
 */
export function variantCreateInput(variant: LiveVariant) {
  const { fields, created } = variant;
  const input: Record<string, unknown> = {
    optionValues: variant.options.map((option) => ({
      optionName: option.name,
      name: option.value,
    })),
    price: fields.price ?? "0",
    compareAtPrice: fields.compareAtPrice,
    taxable: fields.taxable ?? true,
    inventoryPolicy: fields.inventoryPolicy ?? "DENY",
  };
  if (!variant.barcodesOverflow && fields.barcodes.length)
    input.barcodes = barcodeInput(fields.barcodes);
  const item: Record<string, unknown> = {
    ...itemInput({
      sku: fields.sku,
      tracked: !!fields.tracked,
      requiresShipping: fields.requiresShipping ?? true,
      weight: fields.weight,
    }),
  };
  if (created.cost !== null) item.cost = created.cost;
  if (created.countryCodeOfOrigin)
    item.countryCodeOfOrigin = created.countryCodeOfOrigin;
  if (created.harmonizedSystemCode)
    item.harmonizedSystemCode = created.harmonizedSystemCode;
  input.inventoryItem = item;
  return input;
}

/** The values a create sent, as that side's base until a response says otherwise. */
export function sentFieldsOf(variant: LiveVariant): VariantFields {
  return {
    ...variant.fields,
    tracked: !!variant.fields.tracked,
    barcodes: variant.barcodesOverflow ? [] : variant.fields.barcodes,
  };
}

/**
 * The manual link's variant bases (5.1): equal values are the base on both sides; for a
 * field that differs, the losing side's base is its own value and the winner's base is
 * the loser's value, so the next pass sees a change on the winner's side only and
 * writes the winner's value.
 */
export function linkVariantBases(
  live: Record<Side, LiveVariant>,
  winner: Side,
  read: readonly VariantField[] = VARIANT_FIELD_NAMES,
) {
  const loser = otherSide(winner);
  const only = (variant: LiveVariant): VariantBase => {
    const base = baseOfVariant(variant) as Record<string, unknown>;
    for (const field of VARIANT_FIELD_NAMES)
      if (!read.includes(field)) delete base[field];
    return base as VariantBase;
  };
  const base: Record<Side, VariantBase> = { A: only(live.A), B: only(live.B) };
  const overwrites: { field: VariantField; A: unknown; B: unknown }[] = [];
  for (const field of comparedFields(live).filter((f) => read.includes(f))) {
    if (sameVariantValue(field, live.A.fields[field], live.B.fields[field]))
      continue;
    (base[winner] as Record<string, unknown>)[field] = live[loser].fields[field];
    overwrites.push({
      field,
      A: live.A.fields[field],
      B: live.B.fields[field],
    });
  }
  return { base, overwrites };
}

/** Option values in order, names included: the identity a pair of variants shares. */
export const optionKey = (options: readonly OptionValue[]) =>
  JSON.stringify(options.map(({ name, value }) => [name, value]));
export const optionNames = (options: readonly OptionValue[]) =>
  JSON.stringify(options.map(({ name }) => name));

export type VariantRow = {
  id: string;
  state: string;
  gid: Record<Side, string>;
  base: Record<Side, VariantBase | null>;
};

export type VariantPlan = {
  /** Step 1: a re-created variant on `side`; the row is rebound to it. */
  rebinds: { rowId: string; side: Side; variant: LiveVariant }[];
  /** Step 2: unlinked on both sides with the same option values. */
  pairs: Record<Side, LiveVariant>[];
  /** Step 2: unlinked on `from` only: created in the other store. */
  creates: { from: Side; variant: LiveVariant }[];
  /** Step 3: on both sides. */
  present: { rowId: string; live: Record<Side, LiveVariant> }[];
  /** Step 4: gone from `side` only; removal wins. */
  missing: { rowId: string; side: Side; survivor: LiveVariant }[];
  /** Step 5: gone from both. */
  gone: string[];
  /** A DELETE_HELD row whose own two variants are live again: the removal was a misread. */
  restored: { rowId: string; live: Record<Side, LiveVariant> }[];
};

const blank = (sku: string | null | undefined) => !sku || !sku.trim();

/**
 * The variant step's plan (5.4 Variants), from the link's live rows (ACTIVE and
 * DELETE_HELD) and both stores' live variants. A DELETE_HELD row takes part only in
 * step 1's rebind and step 5.
 */
export function decideVariants(
  rows: readonly VariantRow[],
  live: Record<Side, readonly LiveVariant[]>,
): VariantPlan {
  const plan: VariantPlan = {
    rebinds: [],
    pairs: [],
    creates: [],
    present: [],
    missing: [],
    gone: [],
    restored: [],
  };
  const byId = {
    A: new Map(live.A.map((variant) => [variant.id, variant])),
    B: new Map(live.B.map((variant) => [variant.id, variant])),
  };
  const linked = {
    A: new Set(rows.map((row) => row.gid.A)),
    B: new Set(rows.map((row) => row.gid.B)),
  };
  const unlinked = {
    A: live.A.filter((variant) => !linked.A.has(variant.id)),
    B: live.B.filter((variant) => !linked.B.has(variant.id)),
  };
  const taken = { A: new Set<string>(), B: new Set<string>() };
  // Step 1: a row's variant missing on S, re-created there by a person.
  for (const row of rows) {
    for (const side of ["A", "B"] as const) {
      const other = otherSide(side);
      const stayed = byId[other].get(row.gid[other]);
      if (byId[side].has(row.gid[side]) || !stayed) continue;
      const sku = row.base[side]?.sku ?? stayed.fields.sku;
      const options = row.base[side]?.options ?? stayed.options;
      const candidates = unlinked[side].filter(
        (variant) => !taken[side].has(variant.id),
      );
      const matches = !blank(sku)
        ? candidates.filter((variant) => variant.fields.sku === sku)
        : candidates.filter(
            (variant) => optionKey(variant.options) === optionKey(options),
          );
      if (matches.length !== 1) continue;
      taken[side].add(matches[0].id);
      plan.rebinds.push({ rowId: row.id, side, variant: matches[0] });
    }
  }
  const rebound = new Map(
    plan.rebinds.map((rebind) => [`${rebind.rowId}:${rebind.side}`, rebind]),
  );
  // Steps 3 to 5, for each row as it stands after any rebind.
  for (const row of rows) {
    const at = (side: Side) =>
      rebound.get(`${row.id}:${side}`)?.variant ?? byId[side].get(row.gid[side]);
    const a = at("A"),
      b = at("B");
    if (!a && !b) plan.gone.push(row.id);
    else if (row.state !== "ACTIVE") {
      // A GID is never reused: both of a held row's own variants live means no removal.
      const own = { A: byId.A.get(row.gid.A), B: byId.B.get(row.gid.B) };
      if (own.A && own.B)
        plan.restored.push({ rowId: row.id, live: { A: own.A, B: own.B } });
    } else if (a && b) plan.present.push({ rowId: row.id, live: { A: a, B: b } });
    else
      plan.missing.push({
        rowId: row.id,
        side: a ? "B" : "A",
        survivor: (a ?? b)!,
      });
  }
  // Step 2: what is left unlinked pairs by option values, or is created.
  const left = {
    A: unlinked.A.filter((variant) => !taken.A.has(variant.id)),
    B: unlinked.B.filter((variant) => !taken.B.has(variant.id)),
  };
  const count = (list: readonly LiveVariant[], key: string) =>
    list.filter((variant) => optionKey(variant.options) === key).length;
  const paired = { A: new Set<string>(), B: new Set<string>() };
  for (const variant of left.A) {
    const key = optionKey(variant.options);
    const matches = left.B.filter((other) => optionKey(other.options) === key);
    // Two variants with one set of values cannot be told apart: neither pairs.
    if (matches.length === 1 && count(left.A, key) === 1) {
      plan.pairs.push({ A: variant, B: matches[0] });
      paired.A.add(variant.id);
      paired.B.add(matches[0].id);
    }
  }
  for (const side of ["A", "B"] as const)
    for (const variant of left[side])
      if (!paired[side].has(variant.id))
        plan.creates.push({ from: side, variant });
  return plan;
}

export type ProductOption = {
  name: string;
  position?: number | null;
  optionValues?: { name: string; hasVariants?: boolean | null }[] | null;
};

export type StructureSide = {
  options: readonly ProductOption[];
  variants: readonly LiveVariant[];
};

/**
 * The structure compare (5.4 Structure), run after the variant step: option names in
 * order; for each option, the values that have variants, in order; and each paired
 * variant's option values. Only variants paired on both sides count, so a held removal
 * of a value's last variant, and a new variant with a new value that the variant step
 * creates, are not differences. Variant order is never compared.
 */
export function compareStructure(
  sides: Record<Side, StructureSide>,
  paired: readonly Record<Side, string>[],
) {
  const reasons: string[] = [];
  const names = (side: Side) =>
    [...sides[side].options]
      .sort((x, y) => (x.position ?? 0) - (y.position ?? 0))
      .map((option) => option);
  const optionsA = names("A"),
    optionsB = names("B");
  if (
    JSON.stringify(optionsA.map((o) => o.name)) !==
    JSON.stringify(optionsB.map((o) => o.name))
  )
    reasons.push("OPTION_NAMES");
  const byId = {
    A: new Map(sides.A.variants.map((variant) => [variant.id, variant])),
    B: new Map(sides.B.variants.map((variant) => [variant.id, variant])),
  };
  const pairs = paired
    .map((pair) => ({ A: byId.A.get(pair.A), B: byId.B.get(pair.B) }))
    .filter(
      (pair): pair is Record<Side, LiveVariant> => !!pair.A && !!pair.B,
    );
  for (const pair of pairs)
    if (optionKey(pair.A.options) !== optionKey(pair.B.options)) {
      reasons.push("VARIANT_VALUES");
      break;
    }
  if (!reasons.includes("OPTION_NAMES")) {
    const used = (side: Side, name: string) =>
      new Set(
        pairs.flatMap((pair) =>
          pair[side].options
            .filter((option) => option.name === name)
            .map((option) => option.value),
        ),
      );
    for (let index = 0; index < optionsA.length; index++) {
      const name = optionsA[index].name;
      const values = (side: Side, option: ProductOption) => {
        const inUse = used(side, name);
        return (option.optionValues ?? [])
          .filter((value) => value.hasVariants !== false)
          .map((value) => value.name)
          .filter((value) => inUse.has(value));
      };
      if (
        JSON.stringify(values("A", optionsA[index])) !==
        JSON.stringify(values("B", optionsB[index]))
      ) {
        reasons.push(`VALUES:${name}`);
        break;
      }
    }
  }
  return { same: reasons.length === 0, reasons };
}

/** The option names a product has, in position order. */
export const productOptionNames = (options: readonly ProductOption[]) =>
  JSON.stringify(
    [...options]
      .sort((x, y) => (x.position ?? 0) - (y.position ?? 0))
      .map((option) => option.name),
  );
