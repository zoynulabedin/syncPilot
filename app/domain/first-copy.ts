/**
 * The first copy and new products (WPAS-v2 5.1 marker and SKU guard, 5.2, 5.3), pure:
 * what a product's live read becomes as a create, which kinds are never copied, what
 * the SKU guard decides, how a copy's variants and images pair with its original, the
 * publications and locations the switch-on page proposes, and the scopes it needs.
 */
import type { Side } from "./sides";
import {
  liveVariantOf,
  sentFieldsOf,
  type VariantBase,
  type VariantNode as FullVariantNode,
} from "./variant-merge";

/** Products over this many variants are excluded until tested (A10, section 8). */
export const MAX_COPY_VARIANTS = 250;
/** A create is asynchronous above these, both first guesses for T15 (5.2 f). */
export const ASYNC_VARIANTS = 100;
export const ASYNC_IMAGES = 20;
/** The app's page size for barcodes; Shopify allows 20 (5.4 Base). */
export const BARCODE_PAGE = 5;

/** Section 8's scope line. A write scope also grants the read of the same resource. */
export const REQUIRED_SCOPES = [
  "read_products",
  "write_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
  "write_files",
  "read_publications",
  "write_publications",
] as const;
export function missingScopes(granted: readonly string[]) {
  const have = new Set(granted);
  return REQUIRED_SCOPES.filter(
    (scope) =>
      !have.has(scope) &&
      !(scope.startsWith("read_") && have.has(`write_${scope.slice(5)}`)),
  );
}

// ---- Live reads, as SyncPilotProductCore, SyncPilotProductVariants and SyncPilotProductMedia return them ----

export type CoreNode = {
  id: string;
  title: string;
  handle: string;
  status: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  createdAt?: string | null;
  updatedAt?: string | null;
  isGiftCard?: boolean | null;
  combinedListingRole?: string | null;
  hasVariantsThatRequiresComponents?: boolean | null;
  requiresSellingPlan?: boolean | null;
  variantsCount?: { count: number; precision?: string } | null;
  seo?: { title?: string | null; description?: string | null } | null;
  category?: { id?: string | null } | null;
  options?: {
    id?: string;
    name: string;
    position: number;
    linkedMetafield?: { namespace: string; key: string } | null;
    optionValues: { id?: string; name: string; hasVariants?: boolean }[];
  }[];
  marker?: { value: string } | null;
};
export type VariantNode = {
  id: string;
  title?: string;
  sku: string | null;
  barcodes?: {
    nodes: { value: string; type?: string | null }[];
    pageInfo?: { hasNextPage: boolean };
  } | null;
  price: string;
  compareAtPrice: string | null;
  taxable: boolean;
  inventoryPolicy: string;
  position: number;
  updatedAt?: string | null;
  requiresComponents?: boolean | null;
  selectedOptions: { name: string; value: string }[];
  media?: { nodes: { id: string }[] } | null;
  inventoryItem: {
    id: string;
    tracked: boolean;
    requiresShipping?: boolean | null;
    unitCost?: { amount: string } | null;
    countryCodeOfOrigin?: string | null;
    harmonizedSystemCode?: string | null;
    measurement?: { weight?: { value: number; unit: string } | null } | null;
  } | null;
};
export type MediaNode = {
  id: string;
  alt?: string | null;
  mediaContentType: string;
  status?: string | null;
  createdAt?: string | null;
  image?: { url: string; width?: number | null; height?: number | null } | null;
  originalSource?: { fileSize?: number | null } | null;
  mediaErrors?: { code: string; message?: string }[] | null;
};
export type OriginRead = {
  core: CoreNode;
  variants: VariantNode[];
  media: MediaNode[];
};

/** Kinds the copy never sends, with the reason the preview and the link show (5.2 step 3). */
export type ExcludedKind =
  | "GIFT_CARD"
  | "BUNDLE"
  | "COMBINED_LISTING"
  | "SELLING_PLAN_ONLY"
  | "OVER_250_VARIANTS";
export function excludedKind(product: {
  isGiftCard?: boolean | null;
  combinedListingRole?: string | null;
  hasVariantsThatRequiresComponents?: boolean | null;
  requiresSellingPlan?: boolean | null;
  variantsCount?: { count: number } | null;
}): ExcludedKind | null {
  if (product.isGiftCard) return "GIFT_CARD";
  if (product.hasVariantsThatRequiresComponents) return "BUNDLE";
  // A parent or a child of a combined listing: neither is copied until T17 says how.
  if (product.combinedListingRole) return "COMBINED_LISTING";
  if (product.requiresSellingPlan) return "SELLING_PLAN_ONLY";
  if ((product.variantsCount?.count ?? 0) > MAX_COPY_VARIANTS)
    return "OVER_250_VARIANTS";
  return null;
}

/** The token each copied image's filename carries, so its copy is found by it (5.2 f). */
export const fileToken = (linkKey: string, position: number) =>
  `spm-${linkKey.slice(0, 8)}-${position}`;
/** The extension of a URL's path, the query string left out; empty when it has none. */
export function urlExtension(url: string) {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split("?")[0].split("#")[0];
  }
  const last = path.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
}
/** The position a copied image's URL names through its filename token, if any. */
export function tokenPosition(url: string | null | undefined, linkKey: string) {
  if (!url) return null;
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split("?")[0];
  }
  const file = path.split("/").pop() ?? "";
  const match = new RegExp(`^spm-${linkKey.slice(0, 8)}-(\\d+)(?:[._]|$)`).exec(
    file,
  );
  return match ? Number(match[1]) : null;
}

const imageOf = (node: MediaNode) =>
  node.mediaContentType === "IMAGE" && node.image?.url ? node.image : null;
/** Option values in order, names included: the identity a copy's variant shares with its original. */
export const optionKey = (options: { name: string; value: string }[]) =>
  JSON.stringify(options.map(({ name, value }) => [name, value]));
const blank = (sku: string | null | undefined) => !sku || !sku.trim();

/** What a create sent, kept in its COPY intent: the origin's base, and how the copy pairs. */
export type CopyRecord = {
  fields: {
    title: string;
    handle: string;
    status: string;
    descriptionHtml: string;
    vendor: string;
    productType: string;
    seoTitle: string | null;
    seoDescription: string | null;
    categoryId: string | null;
  };
  tags: string[];
  /** The origin's image GIDs in position order: the origin's mediaOrder base. */
  mediaOrder: string[];
  variants: {
    originId: string;
    originItem: string | null;
    key: string;
    tracked: boolean;
    sku: string | null;
    barcodes: { value: string; type?: string }[] | null;
    /** The origin's image this variant shows, by GID. */
    mediaId: string | null;
    /**
     * The values sent, in package 5's form (5.4 Base): the origin's base, and the copy's
     * for every field the create's response does not select.
     */
    base?: VariantBase;
  }[];
  images: {
    originId: string;
    position: number;
    alt: string | null;
    width: number | null;
    height: number | null;
    fileSize: number | null;
  }[];
  /** Fields left out of the create, with why. */
  warnings: string[];
};

export type CreateRequest = {
  input: Record<string, unknown>;
  identifier: { customId: { key: "sync_id"; value: string } };
  synchronous: boolean;
  variantsFirst: number;
  mediaFirst: number;
  record: CopyRecord;
};

/**
 * The productSet create for one product, in LiteralProductSetCreate's shape (5.2 f):
 * the marker in the app-reserved namespace, equal to the custom ID; no
 * inventoryQuantities; tracked explicit; images READY only, each with its filename
 * token; a variant's file the same object as its files entry; cost, country of origin
 * and HS code copied once. `sendHandle` false is Copy with a new handle, or a handle a
 * linked product holds.
 */
/** A variant's sent values and option values, as package 5 keeps a side's base. */
export function sentBaseOf(variant: VariantNode): VariantBase {
  const live = liveVariantOf(variant as unknown as FullVariantNode);
  return { ...sentFieldsOf(live), options: live.options };
}

export function buildCreate(
  read: OriginRead,
  linkKey: string,
  options: { sendHandle?: boolean; markerType?: string } = {},
): CreateRequest {
  const { core } = read;
  const warnings: string[] = [];
  const files: Record<string, unknown>[] = [];
  const fileOf = new Map<string, Record<string, unknown>>();
  const images: CopyRecord["images"] = [];
  const mediaOrder: string[] = [];
  for (const node of read.media) {
    const image = imageOf(node);
    if (node.mediaContentType === "IMAGE") mediaOrder.push(node.id);
    // MediaImage.image is null until READY: the first pass after READY treats it as new.
    if (!image) continue;
    const position = files.length + 1;
    const extension = urlExtension(image.url);
    const file = {
      originalSource: image.url,
      contentType: "IMAGE",
      alt: node.alt ?? "",
      filename: `${fileToken(linkKey, position)}${extension ? `.${extension}` : ""}`,
      duplicateResolutionMode: "APPEND_UUID",
    };
    files.push(file);
    fileOf.set(node.id, file);
    images.push({
      originId: node.id,
      position,
      alt: node.alt ?? null,
      width: image.width ?? null,
      height: image.height ?? null,
      fileSize: node.originalSource?.fileSize ?? null,
    });
  }
  const variants = [...read.variants].sort((a, b) => a.position - b.position);
  const sentVariants = variants.map((variant) => {
    const item = variant.inventoryItem;
    const barcodes = variant.barcodes?.nodes ?? [];
    const tooMany = !!variant.barcodes?.pageInfo?.hasNextPage;
    if (tooMany)
      warnings.push(
        `Variant ${variant.id} has over ${BARCODE_PAGE} barcodes; none were copied.`,
      );
    const mediaId = variant.media?.nodes?.[0]?.id ?? null;
    const file = mediaId ? fileOf.get(mediaId) : undefined;
    const inventoryItem: Record<string, unknown> = {
      tracked: !!item?.tracked,
    };
    if (item?.requiresShipping !== undefined && item?.requiresShipping !== null)
      inventoryItem.requiresShipping = item.requiresShipping;
    if (item?.unitCost?.amount) inventoryItem.cost = item.unitCost.amount;
    if (item?.countryCodeOfOrigin)
      inventoryItem.countryCodeOfOrigin = item.countryCodeOfOrigin;
    if (item?.harmonizedSystemCode)
      inventoryItem.harmonizedSystemCode = item.harmonizedSystemCode;
    if (item?.measurement?.weight)
      inventoryItem.measurement = {
        weight: {
          unit: item.measurement.weight.unit,
          value: item.measurement.weight.value,
        },
      };
    const sent: Record<string, unknown> = {
      optionValues: variant.selectedOptions.map(({ name, value }) => ({
        optionName: name,
        name: value,
      })),
      position: variant.position,
      price: variant.price,
      taxable: variant.taxable,
      inventoryPolicy: variant.inventoryPolicy,
      inventoryItem,
    };
    if (!blank(variant.sku)) sent.sku = variant.sku;
    if (!tooMany && barcodes.length)
      sent.barcodes = barcodes.map((barcode) =>
        barcode.type
          ? { value: barcode.value, type: barcode.type }
          : { value: barcode.value },
      );
    if (variant.compareAtPrice !== null && variant.compareAtPrice !== undefined)
      sent.compareAtPrice = variant.compareAtPrice;
    if (file) sent.file = file;
    return {
      sent,
      record: {
        originId: variant.id,
        originItem: item?.id ?? null,
        key: optionKey(variant.selectedOptions),
        tracked: !!item?.tracked,
        sku: blank(variant.sku) ? null : variant.sku,
        barcodes:
          tooMany || !barcodes.length
            ? null
            : barcodes.map((barcode) =>
                barcode.type
                  ? { value: barcode.value, type: barcode.type }
                  : { value: barcode.value },
              ),
        mediaId: file ? mediaId : null,
        base: sentBaseOf(variant),
      },
    };
  });
  const linked = (core.options ?? []).filter((option) => option.linkedMetafield);
  if (linked.length)
    warnings.push(
      `Options linked to metafields were copied as plain options: ${linked.map((o) => o.name).join(", ")}.`,
    );
  const sendHandle = options.sendHandle ?? true;
  const input: Record<string, unknown> = {
    title: core.title,
    descriptionHtml: core.descriptionHtml,
    vendor: core.vendor,
    productType: core.productType,
    tags: [...core.tags],
    status: core.status,
    ...(sendHandle ? { handle: core.handle } : {}),
    seo: {
      title: core.seo?.title ?? "",
      description: core.seo?.description ?? "",
    },
    ...(core.category?.id ? { category: core.category.id } : {}),
    metafields: [
      {
        namespace: "$app",
        key: "sync_id",
        type: options.markerType ?? "id",
        value: linkKey,
      },
    ],
    productOptions: [...(core.options ?? [])]
      .sort((a, b) => a.position - b.position)
      .map((option) => ({
        name: option.name,
        position: option.position,
        // Values with no variants are ignored, as the structure compare ignores them.
        values: option.optionValues
          .filter((value) => value.hasVariants !== false)
          .map((value) => ({ name: value.name })),
      })),
    ...(files.length ? { files } : {}),
    variants: sentVariants.map((variant) => variant.sent),
  };
  return {
    input,
    identifier: { customId: { key: "sync_id", value: linkKey } },
    synchronous: !(
      variants.length > ASYNC_VARIANTS || files.length > ASYNC_IMAGES
    ),
    variantsFirst: Math.max(1, variants.length),
    mediaFirst: Math.max(1, files.length),
    record: {
      // The origin's own values, its base: a copy sent with no handle keeps the
      // origin's handle here, so the next pass sees nothing changed on the origin.
      fields: {
        title: core.title,
        handle: core.handle,
        status: core.status,
        descriptionHtml: core.descriptionHtml,
        vendor: core.vendor,
        productType: core.productType,
        seoTitle: core.seo?.title ?? null,
        seoDescription: core.seo?.description ?? null,
        categoryId: core.category?.id ?? null,
      },
      tags: [...new Set(core.tags)].sort(),
      mediaOrder,
      variants: sentVariants.map((variant) => variant.record),
      images,
      warnings,
    },
  };
}

/** The non-blank SKUs of a product's variants, each once. */
export const skusOf = (variants: { sku: string | null }[]) => [
  ...new Set(
    variants
      .map((variant) => variant.sku)
      .filter((sku): sku is string => !blank(sku)),
  ),
];

/** A copy's variants pair with the sent ones by option values (5.2 g). */
export function pairByOptions<
  T extends { selectedOptions: { name: string; value: string }[] },
>(sent: CopyRecord["variants"], copy: T[]) {
  const counts = new Map<string, number>();
  for (const variant of copy)
    counts.set(
      optionKey(variant.selectedOptions),
      (counts.get(optionKey(variant.selectedOptions)) ?? 0) + 1,
    );
  const pairs: { origin: CopyRecord["variants"][number]; copy: T }[] = [];
  for (const origin of sent) {
    const match = copy.filter(
      (variant) => optionKey(variant.selectedOptions) === origin.key,
    );
    if (match.length === 1 && counts.get(origin.key) === 1)
      pairs.push({ origin, copy: match[0] });
  }
  return pairs;
}

export type CopyImage = {
  id: string;
  url: string | null;
  width: number | null;
  height: number | null;
  position: number;
};
/**
 * A copy's images pair with the sent ones by the filename token in `image.url`, falling
 * back to position plus width and height (5.2 g). Anything else is a mismatch, which
 * holds MEDIA_PAIRING.
 */
export function pairImages<T extends CopyImage>(
  sent: CopyRecord["images"],
  copy: T[],
  linkKey: string,
) {
  const pairs: { origin: CopyRecord["images"][number]; copy: T }[] = [];
  const mismatched: T[] = [];
  const left = new Map(sent.map((image) => [image.position, image]));
  for (const image of copy) {
    const token = tokenPosition(image.url, linkKey);
    const byToken = token !== null ? left.get(token) : undefined;
    const byPosition = left.get(image.position);
    const origin =
      byToken ??
      (token === null &&
      byPosition &&
      byPosition.width === image.width &&
      byPosition.height === image.height
        ? byPosition
        : undefined);
    if (!origin) {
      mismatched.push(image);
      continue;
    }
    left.delete(origin.position);
    pairs.push({ origin, copy: image });
  }
  return { pairs, mismatched };
}

// ---- The SKU guard (5.1) ----

export type SkuFinding =
  /** An unlinked product in the other store carries the SKU. */
  | { kind: "OTHER_UNLINKED"; sku: string; gid: string }
  /** The SKU is on a twin whose link is in DELETE_WAIT or DELETING. */
  | { kind: "TWIN_DELETING"; sku: string; linkId: string }
  /** A product in the same store carries it; its link started on this store or the other. */
  | { kind: "SAME_STORE"; sku: string; gid: string; started: "THIS" | "OTHER" }
  /** A SkuClaim by a link copying from this store or the other. */
  | { kind: "CLAIM"; sku: string; linkId: string; from: "THIS" | "OTHER" };
export type SkuVerdict =
  | { action: "COPY" }
  | { action: "COPY_WARN"; sku: string }
  | { action: "DEFER"; sku: string }
  | { action: "HOLD"; code: "SKU_AMBIGUOUS" | "DUPLICATE_SKU_CROSS"; sku: string };

/** The table of 5.1: a deleting twin defers, a holding finding holds, a Duplicate warns. */
export function skuVerdict(findings: readonly SkuFinding[]): SkuVerdict {
  const deleting = findings.find((f) => f.kind === "TWIN_DELETING");
  if (deleting) return { action: "DEFER", sku: deleting.sku };
  const ambiguous = findings.find(
    (f) =>
      f.kind === "OTHER_UNLINKED" || (f.kind === "CLAIM" && f.from === "OTHER"),
  );
  if (ambiguous)
    return { action: "HOLD", code: "SKU_AMBIGUOUS", sku: ambiguous.sku };
  const cross = findings.find(
    (f) => f.kind === "SAME_STORE" && f.started === "OTHER",
  );
  if (cross)
    return { action: "HOLD", code: "DUPLICATE_SKU_CROSS", sku: cross.sku };
  const duplicate = findings.find(
    (f) =>
      (f.kind === "SAME_STORE" && f.started === "THIS") ||
      (f.kind === "CLAIM" && f.from === "THIS"),
  );
  if (duplicate) return { action: "COPY_WARN", sku: duplicate.sku };
  return { action: "COPY" };
}
/** Exact, case-sensitive; a blank SKU never matches. */
export const sameSku = (a: string | null | undefined, b: string | null | undefined) =>
  !blank(a) && !blank(b) && a === b;
/** The productVariants search for these SKUs; it can be fuzzy, so results are compared in code. */
export const skuQuery = (skus: readonly string[]) =>
  skus.map((sku) => `sku:"${sku.replace(/["\\]/g, "\\$&")}"`).join(" OR ");

// ---- Switch-on proposals (5.2 step 3) ----

export type LivePublication = { id: string; title: string | null };
export type PublicationChoice = {
  id: string;
  title: string | null;
  /** Pre-selected: its title is unique in its store and names one publication in the other. */
  selected: boolean;
  disabled: boolean;
  reason: string | null;
  counterpart: string | null;
};
export function choosePublications(
  live: Record<Side, LivePublication[]>,
): Record<Side, PublicationChoice[]> {
  const titles = (side: Side) => {
    const count = new Map<string, LivePublication[]>();
    for (const publication of live[side])
      if (publication.title)
        count.set(publication.title, [
          ...(count.get(publication.title) ?? []),
          publication,
        ]);
    return count;
  };
  const byTitle = { A: titles("A"), B: titles("B") };
  const choose = (side: Side): PublicationChoice[] => {
    const other: Side = side === "A" ? "B" : "A";
    return live[side].map((publication) => {
      if (!publication.title)
        return {
          ...publication,
          selected: false,
          disabled: true,
          reason: "It has no sales channel catalog.",
          counterpart: null,
        };
      const own = byTitle[side].get(publication.title) ?? [];
      const there = byTitle[other].get(publication.title) ?? [];
      if (own.length !== 1 || there.length !== 1)
        return {
          ...publication,
          selected: false,
          disabled: true,
          reason:
            there.length === 0
              ? "The other store has no sales channel with this name."
              : "Its name is not unique, so its counterpart cannot be told.",
          counterpart: null,
        };
      return {
        ...publication,
        selected: true,
        disabled: false,
        reason: null,
        counterpart: there[0].id,
      };
    });
  };
  return { A: choose("A"), B: choose("B") };
}

export type LiveLocation = {
  id: string;
  name: string;
  isActive: boolean;
  fulfillsOnlineOrders?: boolean | null;
  isFulfillmentService?: boolean | null;
};
/**
 * The one-click map (5.2 step 3): only when nothing is mapped and each store has exactly
 * one active location that fulfils online orders and is not a fulfillment service,
 * which updates its own stock and so would be an outside writer.
 */
export function proposeLocations(
  live: Record<Side, LiveLocation[]>,
  mapped: number,
): Record<Side, LiveLocation> | null {
  if (mapped > 0) return null;
  const online = (side: Side) =>
    live[side].filter(
      (location) =>
        location.isActive &&
        location.fulfillsOnlineOrders === true &&
        location.isFulfillmentService !== true,
    );
  const A = online("A"),
    B = online("B");
  return A.length === 1 && B.length === 1 ? { A: A[0], B: B[0] } : null;
}

/** Above about 20,000 keys a full stock sweep can take longer than 30 minutes (4.6). */
export const SLOW_SWEEP_KEYS = 20_000;
/** Modelled, never measured: about 0.5 to 1 product a second, plus activation and first numbers. */
export const estimateMinutes = (products: number, trackedVariants: number) =>
  Math.ceil((products * 1.5 + trackedVariants * 0.15) / 60);

/** The copy's status line on the dashboard (section 9). */
export function copyStatusLine(run: {
  status: string;
  total: number;
  copied: number;
  failed: number;
  excluded: number;
  startedAtMs: number;
  nowMs: number;
}) {
  const format = (n: number) => n.toLocaleString("en-US");
  if (run.status === "RUNNING") {
    const rate =
      run.copied > 0
        ? (run.nowMs - run.startedAtMs) / run.copied
        : 1500;
    // `total` counts the products to copy; excluded ones are counted apart.
    const left = Math.max(0, run.total - run.copied - run.failed);
    const minutes = Math.max(1, Math.ceil((left * rate) / 60_000));
    return `Copying: ${format(run.copied)} of ${format(run.total)} products, about ${minutes} minutes left`;
  }
  return `First copy finished: ${format(run.copied)} of ${format(run.total)} copied, ${format(run.failed)} failed, ${format(run.excluded)} excluded`;
}
