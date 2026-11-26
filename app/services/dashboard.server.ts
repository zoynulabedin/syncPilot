import type {
  PairAutomation,
  ProductMapping,
  StockKey,
  StockKeySide,
  StockOp,
  StorePair,
  SyncConflict,
} from "@prisma/client";
import prisma from "../db.server";
import {
  WORKER_STALE_MS,
  dayStart,
  excludedWords,
  guardActions,
  kindWords,
  lastManualLine,
  LEAVE_IT_STOPPED,
  openHolds,
  rowWords,
  statusLine,
  type RowAction,
} from "../domain/dashboard";
import { readHolds } from "../domain/guard-limits";
import { otherSide, productSides, type Side } from "../domain/sides";
import { stockLimits } from "../domain/stock-sync";
import { writeGates } from "../domain/write-gates";
import { clampPage, parsePage } from "../components/pagination";
import { requireWorkspace, type Actor } from "./authorization.server";
import { databaseNow } from "./database-clock.server";
import { copyStatus } from "./switch-on.server";

/**
 * What the dashboard and Needs a look read (WPAS-v2 section 9). Reads only: every
 * owner choice a row offers names an existing service, which changes the link, key or
 * side and resolves the row in one transaction. Everything is scoped to the signed-in
 * store's workspace and pair; staff see it read-only.
 */

export type NeedsALookRow = {
  id: string;
  /** The row's code or state, as section 9's table names it. */
  code: string;
  words: string;
  subject: string;
  store: string | null;
  detail: string | null;
  at: Date | null;
  actions: RowAction[];
  note?: string;
  link?: { href: string; label: string; external?: boolean };
  /** A held stock change, for Accept all and Reject all. */
  held?: { keyId: string; side: Side };
};

type Ctx = {
  workspaceId: string;
  pair: StorePair;
  automation: PairAutomation | null;
  now: Date;
  shops: Record<Side, string>;
};

const SIDE_FLAGS = [
  "HELD_LARGE",
  "HELD_RUNAWAY",
  "HELD_BASELINE",
  "LEDGER_INCONSISTENT",
];
/** A resend's answers that say Shopify stopped running a write (stock-actions, 4.3). */
const STOPPED_RUNNING = new Set([
  "ADJUST_QUANTITIES_FAILED",
  "SERVICE_UNAVAILABLE",
]);
const tail = (gid: string | null | undefined) =>
  gid ? (gid.split("/").pop() ?? gid) : "unknown";
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) =>
  value === null || value === undefined
    ? "empty"
    : typeof value === "string"
      ? value.length > 80
        ? `${value.slice(0, 80)}…`
        : value
      : JSON.stringify(value).slice(0, 80);
const sideOf = (value: unknown): Side | null =>
  value === "A" || value === "B" ? value : null;

async function context(actor: Actor) {
  const { workspaceId, pair, role, connections } =
    await requireWorkspace(actor);
  const [automation, now] = await Promise.all([
    prisma.pairAutomation.findUnique({ where: { storePairId: pair.id } }),
    databaseNow(),
  ]);
  const ctx: Ctx = {
    workspaceId,
    pair,
    automation:
      automation && automation.workspaceId === workspaceId ? automation : null,
    now,
    shops: { A: pair.sourceShop, B: pair.targetShop },
  };
  return { ctx, canManage: role === "OWNER", connections };
}

// ---- Labels: product titles, and variant and location names for stock keys ----

type LinkCols = Pick<
  ProductMapping,
  | "id"
  | "sourceShopDomain"
  | "sourceProductGid"
  | "targetShopDomain"
  | "targetProductGid"
>;

/** A product's title, from the link's synced base, else the imported snapshot. */
async function titlesOf(ctx: Ctx, links: LinkCols[], gids: string[] = []) {
  const titles = new Map<string, string>();
  const ids = links.map((link) => link.id);
  const sides = ids.length
    ? await prisma.linkSide.findMany({
        where: { productMappingId: { in: ids } },
        select: { productMappingId: true, side: true, base: true },
      })
    : [];
  for (const side of sides.sort((a, b) => a.side.localeCompare(b.side))) {
    const title = asObject(side.base).title;
    if (
      typeof title === "string" &&
      title &&
      !titles.has(side.productMappingId)
    )
      titles.set(side.productMappingId, title);
  }
  const wanted = [
    ...new Set([
      ...gids,
      ...links
        .filter((link) => !titles.has(link.id))
        .flatMap((link) => [link.sourceProductGid, link.targetProductGid])
        .filter((gid): gid is string => !!gid),
    ]),
  ];
  const snapshots = wanted.length
    ? await prisma.productSnapshot.findMany({
        where: {
          shopDomain: { in: [ctx.shops.A, ctx.shops.B] },
          productGid: { in: wanted },
        },
        select: { productGid: true, title: true },
      })
    : [];
  const byGid = new Map(snapshots.map((row) => [row.productGid, row.title]));
  for (const gid of gids)
    titles.set(gid, byGid.get(gid) ?? `Product ${tail(gid)}`);
  for (const link of links)
    if (!titles.has(link.id))
      titles.set(
        link.id,
        byGid.get(link.sourceProductGid ?? "") ??
          byGid.get(link.targetProductGid ?? "") ??
          `Product ${tail(link.sourceProductGid ?? link.targetProductGid)}`,
      );
  return titles;
}

/** "Title · SKU · Location" for each stock key. */
async function keyLabels(ctx: Ctx, keys: StockKey[]) {
  const labels = new Map<string, string>();
  if (!keys.length) return labels;
  const [variants, locations] = await Promise.all([
    prisma.variantMapping.findMany({
      where: { id: { in: [...new Set(keys.map((k) => k.variantMappingId))] } },
    }),
    prisma.locationMapping.findMany({
      where: { id: { in: [...new Set(keys.map((k) => k.locationMappingId))] } },
    }),
  ]);
  const links = await prisma.productMapping.findMany({
    where: {
      id: {
        in: variants
          .map((v) => v.productMappingId)
          .filter((id): id is string => !!id),
      },
    },
  });
  const [titles, skus, names] = await Promise.all([
    titlesOf(ctx, links),
    prisma.variantSnapshot.findMany({
      where: {
        variantGid: {
          in: variants.flatMap((v) => [v.sourceVariantGid, v.targetVariantGid]),
        },
      },
      select: { variantGid: true, sku: true },
    }),
    prisma.locationSnapshot.findMany({
      where: {
        locationGid: {
          in: locations.flatMap((l) => [
            l.sourceLocationGid,
            l.targetLocationGid,
          ]),
        },
      },
      select: { locationGid: true, name: true },
    }),
  ]);
  const sku = new Map(skus.map((row) => [row.variantGid, row.sku]));
  const name = new Map(names.map((row) => [row.locationGid, row.name]));
  const variantOf = new Map(variants.map((v) => [v.id, v]));
  const locationOf = new Map(locations.map((l) => [l.id, l]));
  for (const key of keys) {
    const variant = variantOf.get(key.variantMappingId);
    const location = locationOf.get(key.locationMappingId);
    const title = variant?.productMappingId
      ? titles.get(variant.productMappingId)
      : undefined;
    const code =
      (variant &&
        (sku.get(variant.sourceVariantGid) ||
          sku.get(variant.targetVariantGid))) ||
      `variant ${tail(variant?.sourceVariantGid)}`;
    const place =
      (location &&
        (name.get(location.sourceLocationGid) ||
          name.get(location.targetLocationGid))) ||
      `location ${tail(location?.sourceLocationGid)}`;
    labels.set(key.id, [title ?? "Product", code, place].join(" · "));
  }
  return labels;
}

// ---- Needs a look ----

type KeyWithSides = StockKey & { sides: StockKeySide[] };

function setBoth(keyId: string, quantity: number | null): RowAction {
  return {
    intent: "stock-set-both",
    label: "Set both to",
    fields: { keyId },
    quantity: quantity ?? 0,
  };
}

function heldRow(
  ctx: Ctx,
  key: KeyWithSides,
  side: Side,
  label: string,
  conflict?: SyncConflict,
): NeedsALookRow {
  const row = key.sides.find((s) => s.side === side);
  const other = key.sides.find((s) => s.side !== side);
  const details = asObject(conflict?.details);
  const read =
    typeof details.read === "number" ? details.read : (row?.lastRead ?? null);
  const both =
    !!other &&
    (other.status === "HELD_LARGE" || other.status === "HELD_RUNAWAY");
  const decide: RowAction[] = [
    {
      intent: "stock-accept",
      label: "Accept",
      fields: { keyId: key.id, side },
    },
    {
      intent: "stock-reject",
      label: "Reject: put it back",
      fields: { keyId: key.id, side },
    },
  ];
  const setBothAction = setBoth(key.id, read ?? key.agreed);
  return {
    id: conflict?.id ?? `held:${key.id}:${side}`,
    code: row?.status ?? "STOCK_HELD",
    words: rowWords(row?.status ?? "STOCK_HELD"),
    subject: label,
    store: ctx.shops[side],
    detail: `${ctx.shops[side]} moved by ${row?.heldDelta ?? details.heldDelta ?? "?"}${read !== null ? ` to ${read}` : ""}; both stores agreed on ${key.agreed ?? "?"}.${both ? " Both stores moved: Set both is usually right." : ""}`,
    at: conflict?.createdAt ?? row?.largeSince ?? null,
    // Set both first when both stores moved the same way (section 9).
    actions: both ? [setBothAction, ...decide] : [...decide, setBothAction],
    held: { keyId: key.id, side },
  };
}

function unresolvedRow(
  ctx: Ctx,
  key: KeyWithSides,
  side: Side,
  label: string,
  op: StockOp | undefined,
  conflict?: SyncConflict,
): NeedsALookRow {
  const details = asObject(conflict?.details);
  const limits = stockLimits(ctx.automation?.limits);
  const pastWindow =
    !!op && ctx.now.getTime() - op.firstSentAt.getTime() >= limits.keyWindowMs;
  // Did not land only where 4.3 allows it: an ambiguous op, or a stuck one Shopify
  // stopped running, or one past the key window.
  const notLanded =
    !op ||
    op.status === "AMBIGUOUS" ||
    pastWindow ||
    STOPPED_RUNNING.has(op.lastErrorCode ?? "");
  const history =
    typeof details.historyUrl === "string" &&
    /^https:\/\/[a-z0-9-]+\.myshopify\.com\//i.test(details.historyUrl)
      ? details.historyUrl
      : null;
  const code = conflict?.code ?? "BLOCKED_AMBIGUOUS";
  return {
    id: conflict?.id ?? `unresolved:${key.id}:${side}`,
    code,
    words: rowWords(code),
    subject: label,
    store: ctx.shops[side],
    detail: op
      ? `A write of ${op.fromQty} to ${op.toQty} in ${ctx.shops[side]}, first sent ${op.firstSentAt.toISOString().slice(0, 16).replace("T", " ")} UTC, has no known outcome. Check the store's inventory history, then answer.`
      : `A write to ${ctx.shops[side]} has no known outcome.`,
    at: conflict?.createdAt ?? op?.firstSentAt ?? null,
    actions: [
      {
        intent: "stock-landed",
        label: "Landed",
        fields: { keyId: key.id, side },
      },
      ...(notLanded
        ? [
            {
              intent: "stock-not-landed",
              label: "Did not land",
              fields: { keyId: key.id, side },
            },
          ]
        : []),
      setBoth(key.id, key.agreed),
    ],
    ...(history
      ? { link: { href: history, label: "Inventory history", external: true } }
      : {}),
  };
}

function stockConflictRow(
  ctx: Ctx,
  conflict: SyncConflict,
  key: KeyWithSides | undefined,
  label: string,
  ops: Map<string, StockOp>,
): NeedsALookRow | null {
  const side =
    sideOf(conflict.field) ?? sideOf(asObject(conflict.details).side);
  if (!key) return null;
  if (conflict.code === "STOCK_HELD" && side)
    return heldRow(ctx, key, side, label, conflict);
  if (
    (conflict.code === "STOCK_AMBIGUOUS" || conflict.code === "STOCK_STUCK") &&
    side
  ) {
    const row = key.sides.find((s) => s.side === side);
    const op =
      (row?.openOpId ? ops.get(row.openOpId) : undefined) ??
      ops.get(String(asObject(conflict.details).opId ?? ""));
    return unresolvedRow(ctx, key, side, label, op, conflict);
  }
  if (conflict.code === "STOCK_BOTH_INVALID") {
    const details = asObject(conflict.details);
    const numbers = (["A", "B"] as const)
      .filter((s) => typeof details[s] === "number")
      .map((s) => `${ctx.shops[s]} came back at ${details[s]}`);
    return {
      id: conflict.id,
      code: conflict.code,
      words: rowWords(conflict.code),
      subject: label,
      store: null,
      detail: `${numbers.join(", ")}; ${key.agreed ?? "?"} stands in both.`,
      at: conflict.createdAt,
      actions: [
        setBoth(key.id, key.agreed),
        {
          intent: "stock-leave",
          label: "Leave it",
          fields: { conflictId: conflict.id },
        },
      ],
    };
  }
  return null;
}

function stockSideRow(
  ctx: Ctx,
  key: KeyWithSides,
  side: StockKeySide,
  label: string,
  ops: Map<string, StockOp>,
  clampOps: Map<string, StockOp>,
): NeedsALookRow {
  const s = side.side as Side;
  const other = key.sides.find((row) => row.side !== side.side);
  if (side.status === "HELD_LARGE" || side.status === "HELD_RUNAWAY")
    return heldRow(ctx, key, s, label);
  if (side.status === "BLOCKED_AMBIGUOUS")
    return unresolvedRow(
      ctx,
      key,
      s,
      label,
      side.openOpId ? ops.get(side.openOpId) : undefined,
    );
  const base = {
    id: `side:${side.id}`,
    code: side.status,
    words: rowWords(side.status),
    subject: label,
    store: ctx.shops[s],
    at: side.readAt,
  };
  if (side.status === "HELD_BASELINE") {
    const number = (row?: StockKeySide) => row?.lastRead ?? row?.seen ?? "?";
    return {
      ...base,
      store: null,
      detail: `${ctx.shops[s]} shows ${number(side)}, ${ctx.shops[otherSide(s)]} shows ${number(other)}. Pick the number that stands.`,
      actions: [
        {
          intent: "stock-rebaseline",
          label: `Use ${ctx.shops.A}'s`,
          fields: { keyId: key.id, winner: "A" },
        },
        {
          intent: "stock-rebaseline",
          label: `Use ${ctx.shops.B}'s`,
          fields: { keyId: key.id, winner: "B" },
        },
        setBoth(key.id, key.agreed),
      ],
    };
  }
  if (side.status === "LEDGER_INCONSISTENT")
    return {
      ...base,
      store: null,
      detail:
        "The nightly check found that this item's stock record does not add up. Re-baseline from the store whose number is right.",
      actions: (["A", "B"] as const).map((winner) => ({
        intent: "stock-rebaseline",
        label: `Re-baseline from ${ctx.shops[winner]}`,
        fields: { keyId: key.id, winner },
      })),
    };
  // BLOCKED_<code>: Retry, and on a refused write below zero in MIRROR, CLAMP (4.5).
  const clamp = clampOps.get(`${key.id}:${s}`);
  return {
    ...base,
    detail: `${ctx.shops[s]} refused the write: ${side.status.slice("BLOCKED_".length).replaceAll("_", " ").toLowerCase()}. Fix the cause in Shopify, then retry.`,
    actions: [
      {
        intent: "stock-retry",
        label: "Retry",
        fields: { keyId: key.id, side: s },
      },
      ...(clamp && ctx.automation?.targetMode === "MIRROR"
        ? [
            {
              intent: "stock-clamp",
              label: "Switch this pair to show 0 instead of negatives",
              fields: { opId: clamp.id },
              confirm:
                "Both stores then show 0 when stock is oversold, and SyncPilot keeps the debt. Continue?",
            },
          ]
        : []),
    ],
  };
}

/** Delete now and Keep it on a held delete (5.5 stage 3); Keep it never for a stray. */
function deleteChoices(linkId: string, stray: boolean): RowAction[] {
  return [
    {
      intent: "delete-now",
      label: "Delete now",
      fields: { linkId },
      danger: true,
      confirm:
        "Delete now reads both stores again and deletes the product in the store that still has it, if deletes are on and that direction is approved. Continue?",
    },
    ...(stray ? [] : [{ intent: "keep-it", label: "Keep it", fields: { linkId } }]),
  ];
}
/** Links whose live archive row is a stray's: SyncPilot's own leftover copy (5.3 step 2). */
async function strayLinks(linkIds: string[]) {
  if (!linkIds.length) return new Set<string>();
  const rows = await prisma.productArchive.findMany({
    where: {
      productMappingId: { in: linkIds },
      status: { in: ["WAITING", "SAVED", "HELD"] },
    },
    select: { productMappingId: true, lastCopy: true },
  });
  return new Set(
    rows
      .filter((row) => asObject(row.lastCopy).stray === true)
      .map((row) => row.productMappingId),
  );
}

const copyHold = (
  conflictId: string,
  action: string,
  label: string,
): RowAction => ({
  intent: "copy-hold",
  label,
  fields: { conflictId, action },
});

function productConflictRow(
  ctx: Ctx,
  conflict: SyncConflict,
  subject: string,
  /** The link the row names, when it waits to delete or is held (package 7). */
  deleting?: { id: string; state: string; stray: boolean },
): NeedsALookRow {
  const details = asObject(conflict.details);
  const side = sideOf(details.side);
  const store =
    typeof details.shop === "string"
      ? details.shop
      : side
        ? ctx.shops[side]
        : null;
  const row = (actions: RowAction[], detail: string | null, extra = {}) => ({
    id: conflict.id,
    code: conflict.code,
    words: rowWords(conflict.code),
    subject,
    store,
    detail,
    at: conflict.createdAt,
    actions,
    ...extra,
  });
  switch (conflict.code) {
    case "SKU_AMBIGUOUS":
    case "DUPLICATE_SKU_CROSS":
      return row(
        [copyHold(conflict.id, "COPY_ANYWAY", "Copy anyway")],
        `SKU ${text(details.sku)} is already used${conflict.code === "DUPLICATE_SKU_CROSS" ? " in the other store" : " more than once"}. Copy anyway, or link the two products by hand.`,
        { link: { href: "/app/mappings", label: "Link by hand" } },
      );
    case "HANDLE_TAKEN":
      return row(
        [copyHold(conflict.id, "NEW_HANDLE", "Copy with a new handle")],
        `The handle ${text(details.handle)} is used by another product in the store being copied into.`,
      );
    case "COPY_MAYBE_DELETED":
      return row(
        [
          copyHold(conflict.id, "COPY_AGAIN", "Copy again"),
          copyHold(conflict.id, "LEAVE_IT", "Leave it"),
        ],
        "A delete arrived for the copy while it was being made. Copy again, or leave the product uncopied.",
      );
    case "ORPHAN_MARKER":
      return row(
        [
          copyHold(conflict.id, "TREAT_AS_NEW", "Treat as new"),
          copyHold(conflict.id, "LEAVE_IT", "Leave it"),
        ],
        "This product carries a SyncPilot copy marker, but no live link explains it. Treat it as a new product to copy it, or leave it alone.",
      );
    case "FIELD_REJECTED":
      return row(
        [
          {
            intent: "field-try-again",
            label: "Try again",
            fields: { conflictId: conflict.id },
          },
          {
            intent: "field-skip",
            label: "Skip",
            fields: { conflictId: conflict.id },
          },
        ],
        `${conflict.field ?? "A value"} could not be written${store ? ` to ${store}` : ""}: ${text(details.message)}. ${ctx.shops.A}: ${text(conflict.sourceValue)}; ${ctx.shops.B}: ${text(conflict.targetValue)}. It is skipped until either store changes it.`,
      );
    case "LOOP_SUSPECTED":
      return row(
        [
          {
            intent: "product-resume",
            label: "Resume this product",
            fields: { linkId: conflict.resourceId ?? "" },
          },
        ],
        "Writes kept going back and forth, so this product stopped syncing. Make both stores agree by hand if needed, then resume it.",
      );
    case "MEDIA_PAIRING":
      return row(
        [
          {
            intent: "media-pair",
            label: "Pair by position",
            fields: { conflictId: conflict.id },
          },
          { intent: "media-skip", label: "Skip", fields: { conflictId: conflict.id } },
        ],
        "SyncPilot could not tell which image in one store is which in the other. Pair them in their stores' order, or skip them: they then stay as they are and are not synced.",
      );
    case "MEDIA_FAILED":
      return row(
        [{ intent: "media-retry", label: "Retry", fields: { conflictId: conflict.id } }],
        typeof details.code === "string"
          ? `Shopify said: ${details.code.replaceAll("_", " ").toLowerCase()}.`
          : null,
      );
    case "STRUCTURE_HOLD": {
      // "Use store A's" or "Use store B's" (5.4 Structure): the other store takes the
      // chosen store's options and variants; refused while deletes are off.
      const linkId = conflict.resourceId ?? "";
      return row(
        (["A", "B"] as const).map((use) => ({
          intent: "structure-use",
          label: `Use ${ctx.shops[use]}'s`,
          fields: { linkId, use },
          danger: true,
          confirm: `${ctx.shops[otherSide(use)]} takes ${ctx.shops[use]}'s options and variants; variants only ${ctx.shops[otherSide(use)]} has are removed. Continue?`,
        })),
        "The two products' options differ. Make them match in Shopify, and the hold closes by itself, or use one store's options in both.",
      );
    }
    default:
      if (conflict.policyId)
        return row(
          [
            {
              intent: "conflict-keep",
              label: "Keep destination",
              fields: { id: conflict.id },
            },
            {
              intent: "conflict-retry",
              label: "Request fresh preview",
              fields: { id: conflict.id },
            },
          ],
          `From a reviewed plan: ${text(details.message ?? conflict.field ?? conflict.code)}`,
        );
      // A code this page does not know yet (a later package's): its message, and the
      // delete choices of the link it names when that link is in the delete flow.
      return row(
        deleting?.state === "DELETE_HELD"
          ? deleteChoices(deleting.id, deleting.stray)
          : deleting?.state === "DELETE_WAIT" && !deleting.stray
            ? [{ intent: "keep-it", label: "Keep it", fields: { linkId: deleting.id } }]
            : [],
        typeof details.message === "string"
          ? details.message
          : conflict.field
            ? `Field: ${conflict.field}`
            : null,
      );
  }
}

const STOCK_CODES = new Set([
  "STOCK_HELD",
  "STOCK_AMBIGUOUS",
  "STOCK_STUCK",
  "STOCK_BOTH_INVALID",
]);

async function needsALook(ctx: Ctx, limit: number) {
  const { workspaceId, pair, automation, shops } = ctx;
  const inPair = {
    workspaceId,
    sourceShopDomain: { in: [shops.A, shops.B] },
    targetShopDomain: { in: [shops.A, shops.B] },
  };
  const conflictWhere = {
    workspaceId,
    status: "OPEN",
    code: { not: "AUTO_OVERWRITE" },
  };
  const sideWhere = {
    retiredAt: null,
    stockKey: { storePairId: pair.id, state: { not: "RETIRED" } },
    OR: [
      { status: { in: SIDE_FLAGS } },
      { status: { startsWith: "BLOCKED_" } },
    ],
  };
  const keyWhere = (extra: object) => ({
    storePairId: pair.id,
    state: { not: "RETIRED" },
    ...extra,
  });
  const linkWhere = {
    ...inPair,
    state: { in: ["FAILED", "HELD", "DELETE_HELD"] },
    // A first copy's allowance hold shows once, as its guard row.
    OR: [{ holdReason: null }, { holdReason: { not: "NEW_PRODUCTS" } }],
  };
  const [
    conflicts,
    conflictCount,
    flagged,
    flaggedCount,
    oversold,
    oversoldCount,
    seedBlocked,
    seedBlockedCount,
    links,
    linkCount,
    excluded,
    variantRows,
    variantCount,
  ] = await Promise.all([
    prisma.syncConflict.findMany({
      where: conflictWhere,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    }),
    prisma.syncConflict.count({ where: conflictWhere }),
    prisma.stockKeySide.findMany({
      where: sideWhere,
      orderBy: { id: "asc" },
      take: limit,
    }),
    prisma.stockKeySide.count({ where: sideWhere }),
    prisma.stockKey.findMany({
      where: keyWhere({ oversold: true }),
      include: { sides: true },
      take: limit,
    }),
    prisma.stockKey.count({ where: keyWhere({ oversold: true }) }),
    prisma.stockKey.findMany({
      where: keyWhere({ state: "SEED_BLOCKED" }),
      include: { sides: true },
      take: limit,
    }),
    prisma.stockKey.count({ where: keyWhere({ state: "SEED_BLOCKED" }) }),
    prisma.productMapping.findMany({
      where: linkWhere,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    }),
    prisma.productMapping.count({ where: linkWhere }),
    prisma.productMapping.groupBy({
      by: ["holdReason"],
      where: { ...inPair, state: "EXCLUDED" },
      _count: { _all: true },
    }),
    prisma.variantMapping.findMany({
      where: { ...inPair, state: "DELETE_HELD" },
      take: limit,
    }),
    prisma.variantMapping.count({ where: { ...inPair, state: "DELETE_HELD" } }),
  ]);
  // The keys every stock row needs, with their sides and open writes.
  const keyIds = new Set<string>([
    ...conflicts
      .filter((c) => STOCK_CODES.has(c.code) && c.resourceId)
      .map((c) => c.resourceId!),
    ...flagged.map((s) => s.stockKeyId),
  ]);
  const keys = new Map<string, KeyWithSides>(
    [...oversold, ...seedBlocked].map((key) => [key.id, key]),
  );
  const missing = [...keyIds].filter((id) => !keys.has(id));
  if (missing.length)
    for (const key of await prisma.stockKey.findMany({
      where: { id: { in: missing }, storePairId: pair.id },
      include: { sides: true },
    }))
      keys.set(key.id, key);
  const allKeys = [...keys.values()];
  const opIds = [
    ...allKeys.flatMap((k) => k.sides.map((s) => s.openOpId)),
    ...conflicts.map((c) => String(asObject(c.details).opId ?? "")),
  ].filter((id): id is string => !!id);
  const blockedKeys = flagged
    .filter((s) => s.status.startsWith("BLOCKED_"))
    .map((s) => s.stockKeyId);
  const [openOps, refusedBelowZero, labels] = await Promise.all([
    opIds.length
      ? prisma.stockOp.findMany({ where: { id: { in: opIds }, workspaceId } })
      : [],
    blockedKeys.length
      ? prisma.stockOp.findMany({
          where: {
            workspaceId,
            stockKeyId: { in: blockedKeys },
            status: "FAILED",
            toQty: { lt: 0 },
          },
          orderBy: { firstSentAt: "desc" },
        })
      : [],
    keyLabels(ctx, allKeys),
  ]);
  const ops = new Map(openOps.map((op) => [op.id, op]));
  const clampOps = new Map<string, StockOp>();
  for (const op of refusedBelowZero) {
    const at = `${op.stockKeyId}:${op.side}`;
    if (!clampOps.has(at)) clampOps.set(at, op);
  }
  const label = (keyId: string) => labels.get(keyId) ?? `Stock item ${keyId}`;

  const rows: NeedsALookRow[] = [];
  // The pair's own stops come first.
  if (automation?.stockStop) {
    const side = sideOf(automation.stockStopSide) ?? "A";
    rows.push({
      id: "stock-stop",
      code: "STOCK_STOP",
      words: rowWords("STOCK_STOP"),
      subject: "Stock on this pair",
      store: shops[side],
      detail: `Many stock edits arrived from ${shops[side]} within 10 minutes, so no stock moves until you choose. "These are real" counts them in both stores; "Put them back" puts ${shops[side]} back to the agreed numbers, orders included.`,
      at: null,
      actions: [
        { intent: "stock-stop-real", label: "These are real" },
        {
          intent: "stock-stop-put-back",
          label: "Put them back",
          confirm: `Put ${shops[side]}'s edited numbers back? Orders still count.`,
        },
      ],
    });
  }
  for (const hold of openHolds(readHolds(automation?.holds))) {
    const entries = hold.hold.links ?? [];
    const products = entries.filter((entry) =>
      entry.startsWith("gid://"),
    ).length;
    rows.push({
      id: `hold:${hold.key}`,
      code: "GUARD_HOLD",
      words: `${rowWords("GUARD_HOLD")}: ${kindWords(hold.kind)}`,
      subject:
        hold.kind === "WIPED" || hold.kind === "SHOP_MISMATCH"
          ? `Everything from ${shops[hold.side]}`
          : `${hold.hold.count ?? entries.length} ${kindWords(hold.kind)} from ${shops[hold.side]}`,
      store: shops[hold.side],
      detail: [
        hold.hold.limit !== undefined ? `The limit is ${hold.hold.limit}.` : "",
        hold.kind === "NEW_PRODUCTS"
          ? `${entries.length - products} first-copy products and ${products} new products wait.`
          : entries.length
            ? `${entries.length} products wait.`
            : "",
        hold.kind === "WIPED"
          ? `${shops[hold.side]} reports far fewer products than are linked. Check the store before letting anything through.`
          : hold.kind === "SHOP_MISMATCH"
            ? `${shops[hold.side]} answered as another store. Check the installation before letting anything through.`
            : "",
      ]
        .filter(Boolean)
        .join(" "),
      at: hold.hold.since ? new Date(hold.hold.since) : null,
      actions: guardActions(hold.kind, hold.side),
      note: LEAVE_IT_STOPPED,
    });
  }
  // OPEN rows. A held or unresolved side shows once, with its row.
  const covered = new Set<string>();
  const coveredIds = new Set<string>();
  const productConflicts = conflicts.filter((c) => !STOCK_CODES.has(c.code));
  const linkIdsOfRows = productConflicts
    .map((c) => c.resourceId)
    .filter((id): id is string => !!id && !id.startsWith("gid://"));
  const gidsOfRows = productConflicts
    .flatMap((c) => [c.resourceId, asObject(c.details).gid])
    .filter(
      (id): id is string => typeof id === "string" && id.startsWith("gid://"),
    );
  const rowLinks = linkIdsOfRows.length
    ? await prisma.productMapping.findMany({
        where: { id: { in: linkIdsOfRows }, workspaceId },
      })
    : [];
  const titles = await titlesOf(ctx, [...rowLinks, ...links], gidsOfRows);
  const inDeleteFlow = (link: { state: string }) =>
    link.state === "DELETE_HELD" || link.state === "DELETE_WAIT";
  const strays = await strayLinks(
    [...links, ...rowLinks].filter(inDeleteFlow).map((link) => link.id),
  );
  for (const conflict of conflicts) {
    if (conflict.resourceId) coveredIds.add(conflict.resourceId);
    if (STOCK_CODES.has(conflict.code)) {
      const key = conflict.resourceId
        ? keys.get(conflict.resourceId)
        : undefined;
      const row = stockConflictRow(
        ctx,
        conflict,
        key,
        label(conflict.resourceId ?? ""),
        ops,
      );
      if (row) {
        const side =
          sideOf(conflict.field) ?? sideOf(asObject(conflict.details).side);
        if (side) covered.add(`${conflict.resourceId}:${side}`);
        rows.push(row);
        continue;
      }
    }
    const gid = asObject(conflict.details).gid;
    const subject =
      titles.get(conflict.resourceId ?? "") ??
      (typeof gid === "string" ? titles.get(gid) : undefined) ??
      (conflict.resourceId ? `Item ${tail(conflict.resourceId)}` : "Workspace");
    const named = rowLinks.find(
      (link) => link.id === conflict.resourceId && inDeleteFlow(link),
    );
    rows.push(
      productConflictRow(
        ctx,
        conflict,
        subject,
        named && { id: named.id, state: named.state, stray: strays.has(named.id) },
      ),
    );
  }
  // Stock states with no row of their own. A whole-key state shows once per key.
  const keyRows = new Set<string>();
  for (const side of flagged) {
    const key = keys.get(side.stockKeyId);
    if (!key) continue;
    if (
      ((side.status.startsWith("HELD_") && side.status !== "HELD_BASELINE") ||
        side.status === "BLOCKED_AMBIGUOUS") &&
      covered.has(`${key.id}:${side.side}`)
    )
      continue;
    if (
      side.status === "LEDGER_INCONSISTENT" ||
      side.status === "HELD_BASELINE"
    ) {
      if (keyRows.has(`${key.id}:${side.status}`)) continue;
      keyRows.add(`${key.id}:${side.status}`);
    }
    rows.push(stockSideRow(ctx, key, side, label(key.id), ops, clampOps));
  }
  for (const key of oversold)
    rows.push({
      id: `oversold:${key.id}`,
      code: "OVERSOLD",
      words: rowWords("OVERSOLD"),
      subject: label(key.id),
      store: null,
      detail: `Both stores show ${key.agreed}: more was sold than was in stock. Fill or cancel the extra order in Shopify, then set the counted number.`,
      at: key.updatedAt,
      actions: [setBoth(key.id, Math.max(0, key.agreed ?? 0))],
    });
  for (const key of seedBlocked)
    rows.push({
      id: `seed:${key.id}`,
      code: "SEED_BLOCKED",
      words: rowWords("SEED_BLOCKED"),
      subject: label(key.id),
      store: null,
      detail:
        "This item is not stocked at the mapped location in one store. Stock it there in Shopify, then retry.",
      at: key.updatedAt,
      actions: [
        { intent: "stock-retry", label: "Retry", fields: { keyId: key.id } },
      ],
    });
  // Links.
  for (const link of links) {
    if (coveredIds.has(link.id)) continue;
    const subject =
      titles.get(link.id) ?? `Product ${tail(link.sourceProductGid)}`;
    if (link.state === "FAILED")
      rows.push({
        id: `link:${link.id}`,
        code: "FAILED_LINK",
        words: rowWords("FAILED_LINK"),
        subject,
        store: null,
        detail: link.lastError ? text(link.lastError) : null,
        at: link.copyStartedAt,
        // Retry failed copies every FAILED link of the pair again.
        actions: [{ intent: "retry-failed", label: "Retry failed" }],
      });
    else if (link.state === "DELETE_HELD") {
      const sides = productSides(link, pair);
      const deleted = sideOf(link.deletedSide);
      const stray = strays.has(link.id);
      rows.push({
        id: `link:${link.id}`,
        code: "DELETE_HELD_LINK",
        words: rowWords("DELETE_HELD_LINK"),
        subject,
        store: deleted ? shops[deleted] : null,
        detail: deleted
          ? `Deleted in ${shops[deleted]}; ${shops[otherSide(deleted)]} still has it${sides[otherSide(deleted)].productGid ? "" : " (no copy)"}. Nothing is deleted until deletes are on and that direction is approved.`
          : "A delete waits for the delete switch and its approval.",
        at: link.deleteDueAt,
        actions: deleteChoices(link.id, stray),
      });
    } else
      rows.push({
        id: `link:${link.id}`,
        code: "HELD_LINK",
        words: `${rowWords("HELD_LINK")}: ${(link.holdReason ?? "no reason").replaceAll("_", " ").toLowerCase()}`,
        subject,
        store: null,
        detail: link.lastError ? text(link.lastError) : null,
        at: link.copyStartedAt,
        actions: [],
      });
  }
  for (const row of variantRows)
    rows.push({
      id: `variant:${row.id}`,
      code: "DELETE_HELD_VARIANT",
      words: rowWords("DELETE_HELD_VARIANT"),
      subject:
        titles.get(row.productMappingId ?? "") ??
        `Variant ${tail(row.sourceVariantGid)}`,
      store: null,
      detail:
        "A variant was removed in one store. Nothing is removed in the other until deletes are on and that direction is approved.",
      at: row.createdAt,
      // 5.4 Variants step 4: Delete now removes it in the other store; Keep it creates it
      // again where it was removed.
      actions: [
        {
          intent: "variant-delete-now",
          label: "Delete now",
          fields: { rowId: row.id },
          danger: true,
          confirm:
            "Delete now removes this variant in the store that still has it, if deletes are on and that direction is approved. Continue?",
        },
        { intent: "variant-keep", label: "Keep it", fields: { rowId: row.id } },
      ],
    });
  for (const group of excluded)
    rows.push({
      id: `excluded:${group.holdReason ?? "none"}`,
      code: "EXCLUDED",
      words: rowWords("EXCLUDED"),
      subject: `${group._count._all} products`,
      store: null,
      detail: `Why: ${excludedWords(group.holdReason)}. Information only.`,
      at: null,
      actions: [],
    });
  const total =
    conflictCount +
    flaggedCount +
    oversoldCount +
    seedBlockedCount +
    linkCount +
    variantCount +
    excluded.length +
    (automation?.stockStop ? 1 : 0) +
    openHolds(readHolds(automation?.holds)).length;
  return {
    rows,
    total,
    truncated: [
      conflictCount,
      flaggedCount,
      oversoldCount,
      seedBlockedCount,
      linkCount,
      variantCount,
    ].some((count) => count > limit),
  };
}

// ---- The dashboard ----

const SWITCH_LABELS = {
  SYNC: "Writes",
  INVENTORY: "Stock writes",
  AUTOMATIC: "Automatic",
  DELETE: "Deletes",
} as const;

async function health(
  ctx: Ctx,
  connections: { shopDomain: string; status: string }[],
) {
  const { shops, pair, workspaceId, now } = ctx;
  const [heartbeats, stockHealth, waitingProducts, waitingStock] =
    await Promise.all([
      prisma.workerHeartbeat.findMany({ orderBy: { seenAt: "desc" }, take: 5 }),
      prisma.shopStockHealth.findMany({
        where: { shopDomain: { in: [shops.A, shops.B] } },
      }),
      prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM "DirtyResource"
        WHERE "workspaceId" = ${workspaceId} AND "shopDomain" IN (${shops.A}, ${shops.B})
          AND version > "processedVersion"`.then((r) => r[0]?.count ?? 0),
      prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM "StockKeySide" s JOIN "StockKey" k ON k.id = s."stockKeyId"
        WHERE k."storePairId" = ${pair.id} AND k.state <> 'RETIRED' AND s."retiredAt" IS NULL
          AND (s."signalSeq" > s."readSeq" OR s."openOpId" IS NOT NULL)`.then(
        (r) => r[0]?.count ?? 0,
      ),
    ]);
  const lastInto = async (side: Side) => {
    const [stock, product] = await Promise.all([
      prisma.stockOp.findFirst({
        where: {
          workspaceId,
          shopDomain: shops[side],
          status: { in: ["APPLIED", "ASSUMED_APPLIED"] },
        },
        orderBy: { firstSentAt: "desc" },
        select: { firstSentAt: true, lastSentAt: true },
      }),
      prisma.writeIntent.findFirst({
        where: {
          shopDomain: shops[side],
          status: "APPLIED",
          productMapping: { workspaceId },
        },
        orderBy: { resolvedAt: "desc" },
        select: { resolvedAt: true },
      }),
    ]);
    const times = [stock?.lastSentAt ?? stock?.firstSentAt, product?.resolvedAt]
      .filter((t): t is Date => !!t)
      .sort((a, b) => b.getTime() - a.getTime());
    return times[0] ?? null;
  };
  const into = { A: await lastInto("A"), B: await lastInto("B") };
  const fresh = heartbeats.some(
    (beat) =>
      beat.status === "RUNNING" &&
      now.getTime() - new Date(beat.seenAt).getTime() < WORKER_STALE_MS,
  );
  const sweep = asObject(ctx.automation?.sweepState);
  const at = (value: unknown) => (typeof value === "string" ? value : null);
  const stores = (["A", "B"] as const).map((side) => {
    const shop = shops[side];
    const stock = stockHealth.find((row) => row.shopDomain === shop);
    return {
      side,
      shop,
      connected:
        connections.find((row) => row.shopDomain === shop)?.status ?? "MISSING",
      state: stock?.state ?? "OK",
      lastOkAt: stock?.lastOkAt ?? null,
      /** The last change SyncPilot wrote into this store, from the other. */
      lastWriteAt: into[side],
      sweeps: {
        stock: at(asObject(sweep.rolling)[side]),
        stockChanged: at(asObject(sweep.changed)[side]),
        products: at(asObject(asObject(sweep.products)[side]).fullAt),
      },
    };
  });
  return {
    worker: { fresh, seenAt: heartbeats[0]?.seenAt ?? null },
    waiting: { products: waitingProducts, stock: waitingStock },
    stores,
    nightly: at(sweep.nightly),
  };
}

async function today(ctx: Ctx) {
  const { workspaceId, shops, now } = ctx;
  const since = dayStart(now);
  const into = (kinds: string[]) =>
    prisma.writeIntent.groupBy({
      by: ["side"],
      where: {
        kind: { in: kinds },
        status: "APPLIED",
        resolvedAt: { gte: since },
        productMapping: { workspaceId },
      },
      _count: { _all: true },
    });
  const [
    copied,
    updated,
    deleted,
    stock,
    failedStock,
    overwritten,
    failedJobs,
  ] = await Promise.all([
    into(["COPY"]),
    into(["FIELDS", "VARIANTS", "STRUCTURE", "MEDIA"]),
    into(["DELETE"]),
    prisma.stockOp.groupBy({
      by: ["side"],
      where: {
        workspaceId,
        status: { in: ["APPLIED", "ASSUMED_APPLIED"] },
        firstSentAt: { gte: since },
      },
      _count: { _all: true },
    }),
    prisma.stockOp.groupBy({
      by: ["side"],
      where: {
        workspaceId,
        status: { in: ["FAILED", "REFUSED"] },
        firstSentAt: { gte: since },
      },
      _count: { _all: true },
    }),
    prisma.$queryRaw<{ winner: string | null; count: number }[]>`
        SELECT details->>'winner' AS winner, count(*)::int AS count FROM "SyncConflict"
        WHERE "workspaceId" = ${workspaceId} AND code = 'AUTO_OVERWRITE' AND "createdAt" >= ${since}::timestamp
        GROUP BY 1`,
    prisma.syncJob.count({
      where: {
        workspaceId,
        status: { in: ["FAILED", "DEAD_LETTER"] },
        updatedAt: { gte: since },
        operation: {
          in: [
            "PRODUCT_COPY",
            "PRODUCT_PASS",
            "NEW_PRODUCT",
            "PRODUCT_PUBLISH",
            "PRODUCT_DELETE",
          ],
        },
      },
    }),
  ]);
  // A write into side X travels from the other store; an overwrite's winner is the source.
  const bySide = (
    rows: { side: string; _count: { _all: number } }[],
    side: Side,
  ) => rows.find((row) => row.side === side)?._count._all ?? 0;
  const direction = (into: Side) => ({
    label: `${shops[otherSide(into)]} → ${shops[into]}`,
    copied: bySide(copied, into),
    updated: bySide(updated, into),
    deleted: bySide(deleted, into),
    stock: bySide(stock, into),
    overwritten:
      overwritten.find((row) => row.winner === otherSide(into))?.count ?? 0,
    failed: bySide(failedStock, into),
  });
  return {
    since,
    directions: [direction("B"), direction("A")],
    failedProductJobs: failedJobs,
  };
}

async function waitingToDelete(ctx: Ctx, limit: number) {
  const { shops, workspaceId } = ctx;
  const links = await prisma.productMapping.findMany({
    where: {
      workspaceId,
      sourceShopDomain: { in: [shops.A, shops.B] },
      targetShopDomain: { in: [shops.A, shops.B] },
      state: "DELETE_WAIT",
    },
    orderBy: { deleteDueAt: "asc" },
    take: limit,
  });
  const titles = await titlesOf(ctx, links);
  const strays = await strayLinks(links.map((link) => link.id));
  return links.map((link) => {
    const deleted = sideOf(link.deletedSide);
    return {
      linkId: link.id,
      title: titles.get(link.id) ?? "Product",
      deletedIn: deleted ? shops[deleted] : null,
      deletesIn: deleted ? shops[otherSide(deleted)] : null,
      dueAt: link.deleteDueAt,
      // Keep it restores into the store that deleted it; a stray is no person's delete.
      canKeep: !strays.has(link.id),
    };
  });
}

async function recentErrors(ctx: Ctx, limit: number) {
  const jobs = await prisma.syncJob.findMany({
    where: {
      workspaceId: ctx.workspaceId,
      status: { in: ["FAILED", "DEAD_LETTER"] },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
    select: {
      id: true,
      operation: true,
      status: true,
      lastError: true,
      updatedAt: true,
    },
  });
  return jobs.map((job) => ({
    ...job,
    lastError: job.lastError ? text(job.lastError) : null,
  }));
}

/** Stock writes Turn off waits for, with Landed and Did not land where 4.3 allows them. */
async function openWrites(ctx: Ctx) {
  const ops = await prisma.$queryRaw<
    StockOp[]
  >`SELECT o.* FROM "StockOp" o JOIN "StockKey" k ON k.id = o."stockKeyId"
    WHERE k."storePairId" = ${ctx.pair.id} AND o.status IN ('SENT','AMBIGUOUS')
    ORDER BY o."firstSentAt" LIMIT 50`;
  const limits = stockLimits(ctx.automation?.limits);
  const keys = await prisma.stockKey.findMany({
    where: { id: { in: [...new Set(ops.map((op) => op.stockKeyId))] } },
  });
  const labels = await keyLabels(ctx, keys);
  return ops.map((op) => {
    const pastWindow =
      ctx.now.getTime() - new Date(op.firstSentAt).getTime() >=
      limits.keyWindowMs;
    const stuck = op.status === "SENT" && !!op.concurrentSince;
    const answerable = op.status === "AMBIGUOUS" || stuck || pastWindow;
    return {
      id: op.id,
      keyId: op.stockKeyId,
      side: op.side as Side,
      label: labels.get(op.stockKeyId) ?? "Stock item",
      shop: op.shopDomain,
      fromQty: op.fromQty,
      toQty: op.toQty,
      status: op.status,
      firstSentAt: op.firstSentAt,
      landed: answerable,
      notLanded:
        answerable &&
        (op.status === "AMBIGUOUS" ||
          pastWindow ||
          STOPPED_RUNNING.has(op.lastErrorCode ?? "")),
    };
  });
}

/** Whether an owner window is open, for the "Manual sync running" row. */
async function windowOpen(ctx: Ctx) {
  const { automation, now, pair, workspaceId } = ctx;
  if (!automation) return false;
  if (automation.manualUntil && automation.manualUntil > now) return true;
  const [run, keys, jobs] = await Promise.all([
    automation.status === "ON"
      ? prisma.firstCopyRun.count({ where: { workspaceId, status: "RUNNING" } })
      : 0,
    prisma.stockKey.count({
      where: { storePairId: pair.id, manualUntil: { gt: now } },
    }),
    prisma.syncJob.count({
      where: {
        workspaceId,
        status: { in: ["PENDING", "RETRY", "RUNNING"] },
        payload: { path: ["trigger"], equals: "owner" },
      },
    }),
  ]);
  return run + keys + jobs > 0;
}

/** Everything the dashboard shows for a paired store; null while unpaired. */
export async function getDashboard(
  actor: Actor,
  options: { limit?: number } = {},
) {
  const limit = options.limit ?? 25;
  const { ctx, canManage, connections } = await context(actor);
  const { automation, shops, now } = ctx;
  const switches = writeGates();
  const [copy, look, healthNow, todayNow, waiting, errors, writes, open] =
    await Promise.all([
      copyStatus(ctx.workspaceId),
      needsALook(ctx, limit),
      health(ctx, connections),
      today(ctx),
      waitingToDelete(ctx, limit),
      recentErrors(ctx, 10),
      automation?.status === "PAUSED" ? openWrites(ctx) : Promise.resolve([]),
      windowOpen(ctx),
    ]);
  const status = statusLine({
    status: automation?.status ?? "OFF",
    pausedFrom: automation?.pausedFrom ?? null,
    pauseReason: automation?.pauseReason ?? null,
    pausedAt: automation?.pausedAt ?? null,
    manualUntil: automation?.manualUntil ?? null,
    stockStop: automation?.stockStop ?? null,
    stockStopSide: automation?.stockStopSide ?? null,
    needsRebaseline: automation?.needsRebaseline ?? false,
    holds: readHolds(automation?.holds),
    switches,
    workerFresh: healthNow.worker.fresh,
    unreachable: healthNow.stores
      .filter((store) => store.state !== "OK")
      .map((store) => ({ shop: store.shop, lastOkAt: store.lastOkAt })),
    deletesApproved: !!automation?.deleteAtoB && !!automation?.deleteBtoA,
    windowOpen: open,
    shops,
    copy: copy ? { running: copy.status === "RUNNING", line: copy.line } : null,
  });
  return {
    paired: true as const,
    canManage,
    observedNow: now.getTime(),
    pair: shops,
    automation: automation
      ? {
          status: automation.status,
          pausedFrom: automation.pausedFrom,
          pauseReason: automation.pauseReason,
          needsRebaseline: automation.needsRebaseline,
          stockStop: automation.stockStop,
          targetMode: automation.targetMode,
          originSide: automation.originSide,
          deleteAtoB: !!automation.deleteAtoB,
          deleteBtoA: !!automation.deleteBtoA,
          lastManual: lastManualLine(automation.lastManual),
        }
      : null,
    status,
    switches: (
      Object.keys(SWITCH_LABELS) as (keyof typeof SWITCH_LABELS)[]
    ).map((gate) => ({ label: SWITCH_LABELS[gate], on: switches[gate] })),
    copy,
    needsALook: look,
    health: healthNow,
    today: todayNow,
    waitingToDelete: waiting,
    recentErrors: errors,
    openWrites: writes,
  };
}

/** The Needs a look page: every row, up to 200 of each kind. */
export async function getNeedsALook(actor: Actor) {
  const { ctx, canManage } = await context(actor);
  return { canManage, pair: ctx.shops, ...(await needsALook(ctx, 200)) };
}

const PAGE_SIZE = 50;

/**
 * The Overwritten tab: AUTO_OVERWRITE rows with the field, both values, both times,
 * the winner and whether the write landed. The times are Shopify's `updatedAt`, so the
 * winner is a best effort.
 */
export async function getOverwritten(actor: Actor, params: URLSearchParams) {
  const { ctx, canManage } = await context(actor);
  const where = { workspaceId: ctx.workspaceId, code: "AUTO_OVERWRITE" };
  const total = await prisma.syncConflict.count({ where });
  const page = clampPage(parsePage(params.get("page")), total, PAGE_SIZE);
  const rows = await prisma.syncConflict.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
  });
  const links = await prisma.productMapping.findMany({
    where: {
      workspaceId: ctx.workspaceId,
      id: {
        in: rows
          .map((row) => row.resourceId)
          .filter((id): id is string => !!id),
      },
    },
  });
  const titles = await titlesOf(ctx, links);
  return {
    canManage,
    pair: ctx.shops,
    pages: { page, pageSize: PAGE_SIZE, total },
    rows: rows.map((row) => {
      const details = asObject(row.details);
      const winner = sideOf(details.winner);
      return {
        id: row.id,
        title: titles.get(row.resourceId ?? "") ?? "Product",
        field: row.field ?? "",
        valueA: text(row.sourceValue),
        valueB: text(row.targetValue),
        timeA: typeof details.timeA === "string" ? details.timeA : null,
        timeB: typeof details.timeB === "string" ? details.timeB : null,
        winner: winner ? ctx.shops[winner] : null,
        landed:
          details.landed === true
            ? "Yes"
            : details.landed === false
              ? "No"
              : "Not yet known",
        how: row.resolution === "OWNER_LINK" ? "Linked by hand" : "Newest wins",
        at: row.createdAt,
      };
    }),
  };
}

/** Resolved rows, newest first, with who resolved them and how. */
export async function getResolved(actor: Actor, params: URLSearchParams) {
  const { ctx, canManage } = await context(actor);
  const where = {
    workspaceId: ctx.workspaceId,
    status: "RESOLVED",
    code: { not: "AUTO_OVERWRITE" },
  };
  const total = await prisma.syncConflict.count({ where });
  const page = clampPage(parsePage(params.get("page")), total, PAGE_SIZE);
  const rows = await prisma.syncConflict.findMany({
    where,
    orderBy: [{ resolvedAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
  });
  return {
    canManage,
    pair: ctx.shops,
    pages: { page, pageSize: PAGE_SIZE, total },
    rows: rows.map((row) => ({
      id: row.id,
      words: rowWords(row.code),
      code: row.code,
      resolution: (row.resolution ?? "").replaceAll("_", " ").toLowerCase(),
      resolvedBy: row.resolvedBy,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
    })),
  };
}

const LINK_STATES = [
  "ACTIVE",
  "QUEUED",
  "COPYING",
  "FAILED",
  "HELD",
  "EXCLUDED",
  "DELETE_WAIT",
  "DELETING",
  "DELETE_HELD",
  "DELETED",
  "UNLINKED",
  "ABANDONED",
];
const SHOWN_FIELDS = ["title", "handle", "status", "vendor", "productType"];

/**
 * The pair's product links in every state (section 9, Mappings), with each store's
 * last synced values side by side, for Sync this product and Stop syncing.
 */
export async function getLinks(actor: Actor, params: URLSearchParams) {
  const { ctx, canManage } = await context(actor);
  const { shops, workspaceId } = ctx;
  const state = LINK_STATES.includes(params.get("state") ?? "")
    ? params.get("state")!
    : "";
  const where = {
    workspaceId,
    sourceShopDomain: { in: [shops.A, shops.B] },
    targetShopDomain: { in: [shops.A, shops.B] },
    ...(state ? { state } : {}),
  };
  const [total, byState] = await Promise.all([
    prisma.productMapping.count({ where }),
    prisma.productMapping.groupBy({
      by: ["state"],
      where: { ...where, state: undefined },
      _count: { _all: true },
    }),
  ]);
  const page = clampPage(parsePage(params.get("page")), total, PAGE_SIZE);
  const links = await prisma.productMapping.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: { linkSides: { select: { side: true, base: true } } },
  });
  const titles = await titlesOf(ctx, links);
  return {
    canManage,
    pair: shops,
    state,
    states: LINK_STATES.map((name) => ({
      state: name,
      count: byState.find((row) => row.state === name)?._count._all ?? 0,
    })),
    pages: { page, pageSize: PAGE_SIZE, total },
    rows: links.map((link) => {
      const sides = productSides(link, ctx.pair);
      const base = (side: Side) =>
        asObject(link.linkSides.find((row) => row.side === side)?.base);
      return {
        id: link.id,
        title: titles.get(link.id) ?? "Product",
        state: link.state,
        reason: link.holdReason,
        gidA: sides.A.productGid,
        gidB: sides.B.productGid,
        syncing: link.state === "ACTIVE" && link.linkSides.length >= 2,
        stoppable: !["UNLINKED", "ABANDONED", "DELETED", "DELETING"].includes(
          link.state,
        ),
        values: SHOWN_FIELDS.map((field) => ({
          field,
          A: base("A")[field] === undefined ? null : text(base("A")[field]),
          B: base("B")[field] === undefined ? null : text(base("B")[field]),
        })).filter((row) => row.A !== null || row.B !== null),
      };
    }),
  };
}

/**
 * The pair's stock items (section 9, Inventory): per mapped level the agreed number,
 * each store's seen number and state, last read, last write and drift (`seen -
 * target`), never 0 for an untracked item; with one item's stock log on request.
 */
export async function getStockLevels(actor: Actor, params: URLSearchParams) {
  const { ctx, canManage } = await context(actor);
  const { pair, workspaceId, automation } = ctx;
  const state = ["SEEDING", "SEED_BLOCKED", "ACTIVE", "RETIRED"].includes(
    params.get("state") ?? "",
  )
    ? params.get("state")!
    : "";
  const where = {
    storePairId: pair.id,
    ...(state ? { state } : { state: { not: "RETIRED" } }),
  };
  const total = await prisma.stockKey.count({ where });
  const page = clampPage(parsePage(params.get("page")), total, PAGE_SIZE);
  const keys = await prisma.stockKey.findMany({
    where,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: { sides: true },
  });
  const labels = await keyLabels(ctx, keys);
  const clamp = automation?.targetMode === "CLAMP";
  const target = (agreed: number | null) =>
    agreed === null ? null : clamp ? Math.max(0, agreed) : agreed;
  const keyId = (params.get("key") ?? "").slice(0, 100);
  // One item's stock log, only for a key of this pair.
  const logKey = keyId
    ? await prisma.stockKey.findFirst({
        where: { id: keyId, storePairId: pair.id, workspaceId },
      })
    : null;
  const log = logKey
    ? await prisma.stockEvent.findMany({
        where: { workspaceId, stockKeyId: logKey.id },
        orderBy: { at: "desc" },
        take: 50,
      })
    : [];
  const logLabel = logKey
    ? ((await keyLabels(ctx, [logKey])).get(logKey.id) ?? "Stock item")
    : null;
  return {
    canManage,
    pair: ctx.shops,
    state,
    pages: { page, pageSize: PAGE_SIZE, total },
    rows: keys.map((key) => ({
      id: key.id,
      label: labels.get(key.id) ?? "Stock item",
      state: key.state,
      agreed: key.agreed,
      oversold: key.oversold,
      sides: (["A", "B"] as const).map((side) => {
        const row = key.sides.find((s) => s.side === side);
        const tracked =
          !!row && !["UNTRACKED", "NOT_STOCKED", "GONE"].includes(row.status);
        const goal = target(key.agreed);
        return {
          side,
          status: row?.status ?? "MISSING",
          // An untracked item has no number: never show 0 for it.
          seen: tracked ? (row?.seen ?? null) : null,
          drift:
            tracked &&
            row?.seen !== null &&
            row?.seen !== undefined &&
            goal !== null
              ? row.seen - goal
              : null,
          readAt: row?.readAt ?? null,
          wroteAt: row?.lastWriteAt ?? null,
        };
      }),
    })),
    log: log.map((event) => ({
      id: event.id,
      at: event.at,
      kind: event.kind,
      side: event.side ? ctx.shops[event.side as Side] : null,
      storeBefore: event.storeBefore,
      storeAfter: event.storeAfter,
      delta: event.delta,
      agreedAfter: event.agreedAfter,
      source: event.source,
      note: event.note,
    })),
    logKey: logKey ? { id: logKey.id, label: logLabel } : null,
  };
}
