/**
 * The product merge rules (WPAS-v2 5.1 and 5.4), pure. Each side keeps its own base in
 * its own form, so "changed" is always this side's live value against this side's base,
 * never store against store. Tags share one base. Variants, structure and images join
 * here in packages 5 and 6.
 */
import { otherSide, type Side } from "./sides";

/** The single-value product fields a pass syncs, in the order they are written. */
export const PRODUCT_FIELD_NAMES = [
  "title",
  "handle",
  "status",
  "descriptionHtml",
  "vendor",
  "productType",
  "seoTitle",
  "seoDescription",
  "categoryId",
] as const;
export type ProductField = (typeof PRODUCT_FIELD_NAMES)[number];
export type ProductFields = Record<ProductField, string | null>;

/** A product as SyncPilotProductCore or SyncPilotProductFields returns it. */
export type ProductNode = {
  id: string;
  title?: string | null;
  handle?: string | null;
  status?: string | null;
  descriptionHtml?: string | null;
  vendor?: string | null;
  productType?: string | null;
  tags?: string[] | null;
  updatedAt?: string | null;
  seo?: { title?: string | null; description?: string | null } | null;
  category?: { id?: string | null } | null;
};

/** The synced fields of a product, in its own store's form. */
export function productFieldsOf(node: ProductNode): ProductFields {
  return {
    title: node.title ?? null,
    handle: node.handle ?? null,
    status: node.status ?? null,
    descriptionHtml: node.descriptionHtml ?? null,
    vendor: node.vendor ?? null,
    productType: node.productType ?? null,
    seoTitle: node.seo?.title ?? null,
    seoDescription: node.seo?.description ?? null,
    categoryId: node.category?.id ?? null,
  };
}

/** SEO title and description: null equals empty (5.4 Base). */
const EMPTY_IS_NULL: ReadonlySet<ProductField> = new Set([
  "seoTitle",
  "seoDescription",
]);
export function sameValue(
  field: ProductField,
  a: string | null | undefined,
  b: string | null | undefined,
) {
  if (EMPTY_IS_NULL.has(field)) return (a || null) === (b || null);
  return (a ?? null) === (b ?? null);
}

/** Equal once runs of whitespace are one space and the ends trimmed. */
export function sameIgnoringWhitespace(
  a: string | null | undefined,
  b: string | null | undefined,
) {
  const squash = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/g, " ").trim();
  return squash(a) === squash(b);
}

export type Overwrite = {
  winner: Side;
  /** Equal Product.updatedAt: the origin side won. */
  tie: boolean;
  clock: "APPROXIMATE";
  times: Record<Side, string | null>;
  /** The winner was pinned when this decision's write was held, not read from the times. */
  pinned?: boolean;
};
export type FieldDecision =
  | { kind: "none" }
  /** Both sides made the same edit: the bases move, nothing is written or logged. */
  | { kind: "same-edit" }
  | {
      kind: "write";
      from: Side;
      to: Side;
      value: string | null;
      overwrite?: Overwrite;
    };

/**
 * The decision for one single-value field (5.4 Decision). Newest wins by
 * Product.updatedAt as read in this pass, a best effort logged as APPROXIMATE; equal
 * times go to the pair's origin side. A winner pinned when an earlier pass left this
 * decision unwritten stands instead: the app's own writes to the losing store since then
 * moved its updatedAt, and must never count as that store's change.
 */
export function decideField(input: {
  field: ProductField;
  base: Record<Side, string | null | undefined>;
  live: Record<Side, string | null>;
  updatedAt: Record<Side, string | null>;
  originSide: Side;
  pinned?: Side | null;
}): FieldDecision {
  const { field, base, live } = input;
  const changedA = !sameValue(field, live.A, base.A);
  const changedB = !sameValue(field, live.B, base.B);
  if (!changedA && !changedB) return { kind: "none" };
  if (changedA !== changedB) {
    const from: Side = changedA ? "A" : "B";
    return { kind: "write", from, to: otherSide(from), value: live[from] };
  }
  if (sameValue(field, live.A, live.B)) return { kind: "same-edit" };
  const winner = input.pinned
    ? { side: input.pinned, tie: false }
    : newest(input.updatedAt, input.originSide);
  return {
    kind: "write",
    from: winner.side,
    to: otherSide(winner.side),
    value: live[winner.side],
    overwrite: {
      winner: winner.side,
      tie: winner.tie,
      clock: "APPROXIMATE",
      times: input.updatedAt,
      ...(input.pinned ? { pinned: true } : {}),
    },
  };
}

/**
 * The ProductUpdateInput for these fields: only what changed, handle with a redirect.
 * SEO goes as one object, so both of its sub-fields are always sent, the unchanged one
 * with the target's own value as read in this pass: SEOInput may replace both.
 */
export function productUpdateInput(
  gid: string,
  fields: Partial<ProductFields>,
  current: Pick<ProductFields, "seoTitle" | "seoDescription">,
) {
  const input: Record<string, unknown> = { id: gid };
  for (const [name, value] of Object.entries(fields)) {
    const field = name as ProductField;
    if (field === "seoTitle" || field === "seoDescription") continue;
    if (field === "categoryId") input.category = value;
    else if (field === "handle") {
      input.handle = value;
      input.redirectNewHandle = true;
    } else input[field] = value;
  }
  if (fields.seoTitle !== undefined || fields.seoDescription !== undefined)
    input.seo = {
      title:
        (fields.seoTitle !== undefined ? fields.seoTitle : current.seoTitle) ??
        "",
      description:
        (fields.seoDescription !== undefined
          ? fields.seoDescription
          : current.seoDescription) ?? "",
    };
  return input;
}

/** The side whose Shopify updatedAt is later; equal or unreadable times go to the origin. */
export function newest(
  times: Record<Side, string | null>,
  originSide: Side,
): { side: Side; tie: boolean } {
  const a = times.A ? Date.parse(times.A) : NaN;
  const b = times.B ? Date.parse(times.B) : NaN;
  if (Number.isNaN(a) || Number.isNaN(b) || a === b)
    return { side: originSide, tie: true };
  return { side: a > b ? "A" : "B", tie: false };
}

export type TagMerge = {
  /** The shared base after this pass, if every write lands. */
  merged: string[];
  add: Record<Side, string[]>;
  remove: Record<Side, string[]>;
  /** Tags both sides changed the same way: the base moves with no write. */
  agreed: { tag: string; present: boolean }[];
};

/**
 * Tags (5.4): each tag is its own field with one base shared by both sides. merged =
 * base + added on either side - removed on either side. Nothing is overwritten, so
 * nothing is logged.
 */
export function mergeTags(
  base: readonly string[],
  live: Record<Side, readonly string[]>,
): TagMerge {
  const inBase = new Set(base);
  const inSide = { A: new Set(live.A), B: new Set(live.B) };
  const all = [...new Set([...base, ...live.A, ...live.B])].sort();
  const result: TagMerge = {
    merged: [],
    add: { A: [], B: [] },
    remove: { A: [], B: [] },
    agreed: [],
  };
  for (const tag of all) {
    const b = inBase.has(tag),
      a = inSide.A.has(tag),
      bb = inSide.B.has(tag);
    let present = b;
    if (a !== b && bb !== b) {
      present = a;
      result.agreed.push({ tag, present });
    } else if (a !== b || bb !== b) {
      const from: Side = a !== b ? "A" : "B";
      const to = otherSide(from);
      present = inSide[from].has(tag);
      (present ? result.add : result.remove)[to].push(tag);
    }
    if (present) result.merged.push(tag);
  }
  return result;
}

/**
 * The manual link's bases (5.1): equal values are the base on both sides. For a field
 * that differs, the losing side's base is its own value and the winning side's base is
 * the losing side's value, so the next pass sees a change on the winner's side only and
 * writes the winner's value. Tags take one shared base the same way: the loser's tags.
 */
export function linkBases(
  live: Record<Side, ProductFields>,
  tags: Record<Side, readonly string[]>,
  winner: Side,
) {
  const loser = otherSide(winner);
  const base: Record<Side, ProductFields> = {
    A: { ...live.A },
    B: { ...live.B },
  };
  const overwrites: { field: string; A: unknown; B: unknown }[] = [];
  for (const field of PRODUCT_FIELD_NAMES) {
    if (sameValue(field, live.A[field], live.B[field])) continue;
    base[winner][field] = live[loser][field];
    overwrites.push({ field, A: live.A[field], B: live.B[field] });
  }
  const sorted = (list: readonly string[]) => [...new Set(list)].sort();
  const sameTags =
    JSON.stringify(sorted(tags.A)) === JSON.stringify(sorted(tags.B));
  if (!sameTags)
    overwrites.push({ field: "tags", A: sorted(tags.A), B: sorted(tags.B) });
  return { base, tagBase: sorted(tags[loser]), overwrites };
}

/** A sent field value from one WriteIntent, for the loop stop. */
export type SentValue = {
  round: string;
  at: Date;
  field: string;
  value: unknown;
};
export const LOOP_WINDOW_MS = 10 * 60_000;
export const LOOP_ROUNDS = 30;
export const LOOP_FLIPS = 3;

/**
 * The loop stop (5.4): over 30 write rounds in 10 minutes, or one field flipping value
 * 3 times. A flip is a return to a value already sent in the window, so a busy person
 * typing new values never trips it, and two writers fighting over one field do.
 */
export function loopSuspected(sent: readonly SentValue[]) {
  const rounds = new Set(sent.map((item) => item.round));
  if (rounds.size > LOOP_ROUNDS) return true;
  const byField = new Map<string, SentValue[]>();
  for (const item of [...sent].sort((x, y) => x.at.getTime() - y.at.getTime()))
    byField.set(item.field, [...(byField.get(item.field) ?? []), item]);
  for (const values of byField.values()) {
    let flips = 0;
    const seen: string[] = [];
    let previous: string | undefined;
    for (const { value } of values) {
      const key = JSON.stringify(value ?? null);
      if (previous !== undefined && key !== previous && seen.includes(key))
        flips++;
      if (!seen.includes(key)) seen.push(key);
      previous = key;
    }
    if (flips >= LOOP_FLIPS) return true;
  }
  return false;
}
