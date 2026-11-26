import { createHash } from "node:crypto";
import {
  Prisma,
  type LinkSide,
  type PairAutomation,
  type ProductMapping,
  type StorePair,
  type SyncJob,
  type VariantMapping,
  type WriteIntent,
} from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import {
  bucketStart,
  guardWindows,
  holdKey,
  readHolds,
  type GuardKind,
} from "../domain/guard-limits";
import { ASYNC_VARIANTS, skusOf } from "../domain/first-copy";
import { PRODUCT_OPERATION_QUERY } from "../domain/first-copy-operations";
import { DomainError } from "../domain/guards";
import { jobKeys, LANES, type JobTrigger } from "../domain/job-operations";
import {
  LOOP_WINDOW_MS,
  loopSuspected,
  type SentValue,
} from "../domain/product-merge";
import {
  STRUCTURE_REWRITE_MUTATION,
  VARIANTS_CREATE_MUTATION,
  VARIANTS_DELETE_MUTATION,
  VARIANTS_UPDATE_MUTATION,
} from "../domain/product-operations";
import { jobMode } from "../domain/run-mode";
import { otherSide, shopOfSide, variantSides, type Side } from "../domain/sides";
import { SyncError } from "../domain/sync";
import {
  VARIANT_FIELD_NAMES,
  baseOfVariant,
  compareStructure,
  comparedFields,
  decideVariantField,
  decideVariants,
  liveVariantOf,
  optionKey,
  optionNames,
  productOptionNames,
  sameVariantValue,
  sentFieldsOf,
  suspiciousPrice,
  variantCreateInput,
  variantDiffers,
  variantUpdateInput,
  type LiveVariant,
  type ProductOption,
  type VariantBase,
  type VariantField,
  type VariantFields,
  type VariantNode,
  type VariantPlan,
  type VariantRow,
} from "../domain/variant-merge";
import { writeGates } from "../domain/write-gates";
import {
  type Actor,
  requireOwner,
  requireWorkspace,
} from "./authorization.server";
import { databaseNow } from "./database-clock.server";
import {
  lockAutomation,
  reserveGuard,
  sideStopped,
  type Reservation,
} from "./product-guard.server";
import { mappedLocations, readProductVariants } from "./product-links.server";
import { passInternals } from "./product-pass.server";
import { productGone, type LiveProduct } from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import {
  liveKeysOf,
  openSeedingKey,
  readStockLevels,
  retireKeys,
} from "./stock-lane.server";
import { STOPPED, queueJob } from "./sync-engine.server";

type Tx = Prisma.TransactionClient;
const SIDES = ["A", "B"] as const;

/**
 * The variant step of a product pass (WPAS-v2 5.4 Variants and Structure), and the
 * variant half of the manual link. Each pass, after the product's own read: re-created
 * variants are rebound (step 1); unlinked ones pair by option values or are created in
 * the other store (step 2); variant fields follow the decision rule (step 3); a variant
 * gone from one side is removed in the other, or held as DELETE_HELD while deletes are
 * off or the direction is unapproved (step 4); gone from both, REMOVED (step 5). Then the
 * structure compare raises or closes STRUCTURE_HOLD. Every mutation goes through the
 * three steps of "Every mutation" under the link's fence, and no transaction stays open
 * across a Shopify call. Images are package 6's: `mediaLinkId` is not synced here.
 */

/** A side's `rejected` entry, the product pass's own form. */
type RejectedEntry = {
  sourceHash: string;
  targetHash: string;
  message?: string;
  kind?: string;
  at: string;
};

/** What the product pass shares with the variant step. Its State satisfies this. */
export type PassView = {
  ctx: {
    job: SyncJob;
    workerId: string;
    trigger: JobTrigger;
    payload: { choice?: { action: string; kind: string; side: Side } };
    link: ProductMapping;
    pair: StorePair;
    automation: PairAutomation;
    gids: Record<Side, string>;
    rows: Record<Side, LinkSide>;
    versionTag: string;
  };
  versions: Record<Side, number>;
  base: Record<Side, Record<string, unknown>>;
  reads: Partial<Record<Side, LiveProduct | null>>;
  rejected: Record<Side, Record<string, RejectedEntry>>;
  refused: Set<string>;
  reserved: Set<string>;
  counted: Set<string>;
  leftWaiting: boolean;
  lastWrite: Partial<Record<Side, Date>>;
  wouldWrite: Record<string, unknown>[];
  wouldReason?: string;
  renew: () => Promise<void>;
};

type Outcome = "ok" | "ended" | typeof STOPPED;

const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex")
    .slice(0, 16);
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
const objectOf = (value: Prisma.JsonValue | null | undefined) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Fields each guard kind covers, for Undo (section 11). */
const KIND_FIELDS: Partial<Record<string, readonly VariantField[]>> = {
  PRICES: ["price"],
  SUSPICIOUS_PRICES: ["price"],
  CHANGED_FIELDS: VARIANT_FIELD_NAMES,
  AUTO_OVERWRITES: VARIANT_FIELD_NAMES,
};
/** Codes of a create that mean the two structures differ (5.4 Variants step 2). */
const STRUCTURE_CODES = new Set([
  "VARIANT_ALREADY_EXISTS",
  "VARIANT_ALREADY_EXISTS_CHANGE_OPTION_VALUE",
  "NEED_TO_ADD_OPTION_VALUES",
  "OPTION_VALUES_FOR_NUMBER_OF_UNKNOWN_OPTIONS",
  "OPTION_DOES_NOT_EXIST",
  "OPTION_VALUE_DOES_NOT_EXIST",
  "CANNOT_DELETE_LAST_VARIANT",
]);
/** Shopify's limit on variants in one bulk array (section 8). */
const BULK_LIMIT = 250;
/** A rewrite polls its operation again this soon when it is still running (5.2 f). */
const REWRITE_POLL_MS = 5_000;

type RewritePoll =
  | { kind: "waiting" }
  | { kind: "refused"; errors: { code?: string | null; message: string }[] }
  | { kind: "product"; id: string; updatedAt: string | null };
/**
 * An asynchronous rewrite's operation (package 4's SyncPilotProductOperation), read
 * without assuming status names: done when it names a product or user errors.
 */
async function pollRewrite(shop: string, operationId: string): Promise<RewritePoll> {
  const body = await shopifyRequest<{
    productOperation: {
      product?: { id: string; updatedAt?: string | null } | null;
      userErrors?: { code?: string | null; message: string }[] | null;
    } | null;
  }>(shop, PRODUCT_OPERATION_QUERY, { id: operationId });
  const operation = body.productOperation;
  if (operation?.userErrors?.length) return { kind: "refused", errors: operation.userErrors };
  if (operation?.product?.id)
    return {
      kind: "product",
      id: operation.product.id,
      updatedAt: operation.product.updatedAt ?? null,
    };
  return { kind: "waiting" };
}

/** Test-only crash points between the effects of a variant mutation. */
export const variantHooks: {
  effect?: (
    point: "intent-committed" | "mutation-returned" | "bases-committed",
    kind: Work["kind"],
  ) => void | Promise<void>;
} = {};

/** A variant row as the pass reads it, by side. */
type Row = VariantRow & {
  item: Record<Side, string | null>;
  lastCopy: Record<string, unknown> | null;
  record: VariantMapping;
};
function rowOf(record: VariantMapping, pair: StorePair): Row {
  const sides = variantSides(record, pair);
  const base = (value: Prisma.JsonValue | null) =>
    (objectOf(value) as VariantBase | null) ?? null;
  return {
    id: record.id,
    state: record.state,
    gid: { A: sides.A.variantGid, B: sides.B.variantGid },
    item: { A: sides.A.inventoryGid, B: sides.B.inventoryGid },
    base: { A: base(record.baseA), B: base(record.baseB) },
    lastCopy: objectOf(record.lastCopy),
    record,
  };
}
/** The columns that hold one side of a row: rows from the old path can be reversed. */
function columnsOf(record: { sourceShopDomain: string }, pair: StorePair, side: Side) {
  return record.sourceShopDomain === shopOfSide(pair, side)
    ? ({ variant: "sourceVariantGid", item: "sourceInventoryGid" } as const)
    : ({ variant: "targetVariantGid", item: "targetInventoryGid" } as const);
}

/** Every variant of a product in its own store, with every synced field; null when gone. */
export async function readLiveVariants(shop: string, productGid: string) {
  const nodes = await readProductVariants(shop, productGid);
  return nodes
    ? (nodes as unknown as VariantNode[]).map((node) => liveVariantOf(node))
    : null;
}

/** The structure a side shows, as kept in LinkSide.base to notice an option change. */
export function structureOf(
  options: readonly ProductOption[] | undefined,
  variants: readonly LiveVariant[],
) {
  return hash([
    [...(options ?? [])]
      .sort((x, y) => (x.position ?? 0) - (y.position ?? 0))
      .map((option) => [
        option.name,
        (option.optionValues ?? [])
          .filter((value) => value.hasVariants !== false)
          .map((value) => value.name),
      ]),
    variants.map((variant) => optionKey(variant.options)).sort(),
  ]);
}

type Overwrite = {
  field: VariantField;
  winner: Side;
  tie: boolean;
  times: Record<Side, string | null>;
  pinned?: boolean;
};
type FieldItem = {
  rowId: string;
  variantId: string;
  fields: Partial<VariantFields>;
  overwrites: Overwrite[];
  /** The price this side showed before, for the suspicious-price rule. */
  priceBefore: unknown;
  suspicious: boolean;
};
type Work =
  | { kind: "update"; items: FieldItem[]; from?: string }
  | { kind: "create"; items: { from: Side; variant: LiveVariant }[] }
  | {
      kind: "delete";
      items: { rowId: string; variantId: string; edited: boolean }[];
    }
  | {
      kind: "rewrite";
      use: Side;
      input: Record<string, unknown>;
      dropped: string[];
      matched: { rowId: string; variantId: string }[];
      added: LiveVariant[];
    };

type IntentSent = {
  kind: Work["kind"];
  update?: { rowId: string; variantId: string; fields: Partial<VariantFields> }[];
  create?: {
    from: Side;
    options: string;
    fields: VariantFields;
    /** The variant copied, so a create that landed unseen is booked as step 3 books it. */
    variantId?: string;
    itemId?: string | null;
  }[];
  delete?: { rowId: string; variantId: string }[];
  /** What step 3 books when the rewrite lands, kept for a response that never came. */
  rewrite?: {
    use: Side;
    matched?: { rowId: string; variantId: string }[];
    added?: LiveVariant[];
  };
  /** The SKUs a create or a rewrite's new variants claimed until the intent closes. */
  skus?: string[];
};
/**
 * The SKUs a create sends: claimed while the create is in flight, as package 4's copy
 * claims its SKUs (5.1), so the SKU guard sees a variant that is about to exist.
 */
function createdSkus(work: Work) {
  const variants =
    work.kind === "create"
      ? work.items.map((item) => item.variant)
      : work.kind === "rewrite"
        ? work.added
        : [];
  return skusOf(variants.map((variant) => ({ sku: variant.fields.sku })));
}
async function releaseCreateClaims(tx: Tx, linkId: string, skus: string[]) {
  if (skus.length)
    await tx.skuClaim.deleteMany({ where: { productMappingId: linkId, sku: { in: skus } } });
}

type IntentPrevious = {
  update?: Record<
    string,
    { own: Partial<VariantFields>; other: Partial<VariantFields> }
  >;
};

export class VariantSession {
  rows: Row[] | null = null;
  live: Partial<Record<Side, LiveVariant[]>> = {};
  intents: WriteIntent[] = [];
  /** Rows changed by this pass: new pairs and creates take part in the compare. */
  private paired = new Map<string, Record<Side, string>>();
  /** Why the structures still differ though the compare may not show it. */
  private blocked: string[] = [];
  /** The rewrite ran: the rest of the variant step waits for the next pass. */
  private done = false;
  private holdOpen = false;
  private skipped = false;
  /** Sides this pass wrote `tracked = true` to, by row: the other side tracked first. */
  private trackedBy = new Map<string, Side>();
  private present: VariantPlan["present"] = [];
  private plan: VariantPlan | null = null;

  constructor(private state: PassView) {}

  private get ctx() {
    return this.state.ctx;
  }
  private get observing() {
    return this.ctx.automation.status === "OBSERVING";
  }
  /**
   * The owner's choice on a DELETE_HELD variant row (5.4 Variants step 4, package 7's
   * Delete now and Keep it), carried by the PRODUCT_PASS the action queued.
   */
  private heldChoice(): { rowId: string; action: "DELETE_NOW" | "KEEP_IT" } | null {
    const raw = objectOf(this.ctx.job.payload as Prisma.JsonValue);
    const choice = objectOf((raw?.variantChoice ?? null) as Prisma.JsonValue);
    const action = choice?.action;
    return typeof choice?.rowId === "string" && (action === "DELETE_NOW" || action === "KEEP_IT")
      ? { rowId: choice.rowId, action }
      : null;
  }
  /** The held row the owner chose, its removed side, and the variant that stayed. */
  private heldRow(action: "DELETE_NOW" | "KEEP_IT") {
    const choice = this.heldChoice();
    if (choice?.action !== action) return null;
    const row = this.rows!.find((r) => r.id === choice.rowId && r.state === "DELETE_HELD");
    const removed = row?.lastCopy?.removedSide;
    if (!row || (removed !== "A" && removed !== "B")) return null;
    const stayed = otherSide(removed);
    const survivor = this.live[stayed]!.find((v) => v.id === row.gid[stayed]);
    // Re-created meanwhile, or gone from both stores: steps 1 and 5 decide instead.
    if (!survivor || this.live[removed]!.some((v) => v.id === row.gid[removed])) return null;
    return { row, removed, stayed, survivor };
  }

  /**
   * Keep it on a held variant row: the variant is created again in the store that removed
   * it, from the one that stayed, with the create step (package 4's claims included), and
   * the held row is rebound to it, ACTIVE, with keys seeding from the side that stayed.
   */
  private async keepHeld(): Promise<Outcome> {
    const held = this.heldRow("KEEP_IT");
    if (!held) return "ok";
    if (this.holdOpen) {
      this.wait();
      return "ok";
    }
    const result = await this.create([{ from: held.stayed, variant: held.survivor }]);
    // The row now lives on as the created one; the held entry leaves the pass's list.
    if (result === "ok") this.rows = this.rows!.filter((r) => r !== held.row);
    return result;
  }

  /**
   * Delete now on a held variant row: the removal step for that row, which re-checks
   * both delete gates and counts in the guard again; the row is REMOVED, its keys retired.
   */
  private async deleteHeldNow(): Promise<Outcome> {
    const held = this.heldRow("DELETE_NOW");
    if (!held) return "ok";
    const { row, stayed, survivor } = held;
    // The store must keep one variant (CANNOT_DELETE_LAST_VARIANT).
    if (this.live[stayed]!.length <= 1) {
      this.blocked.push("LAST_VARIANT");
      return "ok";
    }
    return this.mutate(stayed, {
      kind: "delete",
      items: [
        {
          rowId: row.id,
          variantId: survivor.id,
          edited: variantDiffers(survivor, row.base[stayed], comparedFields({ [stayed]: survivor })),
        },
      ],
    });
  }

  private structureChoice(): Side | null {
    const raw = objectOf(this.ctx.job.payload as Prisma.JsonValue);
    const structure = objectOf((raw?.structure ?? null) as Prisma.JsonValue);
    const use = structure?.use;
    return use === "A" || use === "B" ? use : null;
  }

  private async load() {
    if (this.rows) return;
    const records = await prisma.variantMapping.findMany({
      where: {
        productMappingId: this.ctx.link.id,
        workspaceId: this.ctx.link.workspaceId,
        state: { in: ["ACTIVE", "DELETE_HELD"] },
      },
      orderBy: { createdAt: "asc" },
    });
    this.rows = records.map((record) => rowOf(record, this.ctx.pair));
    this.intents = await prisma.writeIntent.findMany({
      where: {
        productMappingId: this.ctx.link.id,
        status: "PENDING",
        kind: { in: ["VARIANTS", "STRUCTURE"] },
      },
      orderBy: { startedAt: "asc" },
    });
  }

  private async read(sides: readonly Side[]) {
    for (const side of sides) {
      if (this.live[side]) continue;
      const variants = await readLiveVariants(
        shopOfSide(this.ctx.pair, side),
        this.ctx.gids[side],
      );
      if (!variants)
        throw new SyncError(
          "PARTIAL_GRAPHQL_ERROR",
          "The product's variants could not be read.",
          true,
        );
      this.live[side] = variants;
    }
  }

  private standing(side: Side, key: string, value: unknown) {
    const own = this.state.rejected[side][key],
      other = this.state.rejected[otherSide(side)][key];
    return own?.targetHash === hash(value) || other?.sourceHash === hash(value);
  }

  /**
   * Whether these sides show any variant work, for the echo path: a variant no row
   * holds, a row's variant missing, a field or option value off its base, a structure
   * change, or an open intent or the owner's structure choice.
   */
  async differs(sides: readonly Side[]) {
    await this.load();
    if (this.intents.length || this.structureChoice() || this.heldChoice()) return true;
    await this.read(sides);
    for (const side of sides) {
      const live = this.live[side]!;
      const byId = new Map(live.map((variant) => [variant.id, variant]));
      const held = new Set(this.rows!.map((row) => row.gid[side]));
      if (live.some((variant) => !held.has(variant.id))) return true;
      for (const row of this.rows!) {
        const variant = byId.get(row.gid[side]);
        if (row.state === "DELETE_HELD") {
          if (!variant && row.lastCopy?.removedSide !== side) return true;
          continue;
        }
        if (!variant) return true;
        const base = row.base[side];
        if (
          optionKey(variant.options) !== optionKey(base?.options ?? []) ||
          variantDiffers(variant, base, comparedFields({ [side]: variant }), (field) =>
            this.standing(side, `variant:${row.id}:${field}`, variant.fields[field]),
          )
        )
          return true;
      }
      const structure = structureOf(this.state.reads[side]?.options, live);
      if (this.state.base[side].structure !== structure) return true;
    }
    return false;
  }

  /** Adds, rebinds, pairs and variant fields: before the product's own fields (5.4 write order). */
  async before(): Promise<Outcome> {
    await this.load();
    await this.read(SIDES);
    if ((await this.resolveIntents()) === "waiting") {
      await passInternals.reschedule(this.ctx as never, REWRITE_POLL_MS, "REWRITE_RUNNING");
      return STOPPED;
    }
    const choice = this.structureChoice();
    this.holdOpen = !!(await this.openHold());
    if (choice && this.holdOpen) {
      // Steps 1 and 2 first: a variant both stores have keeps its id in the rewrite.
      if (!this.observing) {
        const early = decideVariants(this.rows!, { A: this.live.A!, B: this.live.B! });
        for (const rebind of early.rebinds) await this.rebind(rebind);
        for (const pair of early.pairs) await this.pair(pair);
      }
      const result = await this.rewrite(choice);
      if (result !== "ok") return result;
      this.done = true;
      return "ok";
    }
    if (this.ctx.payload.choice?.action === "UNDO") await this.undo();
    const plan = decideVariants(this.rows!, {
      A: this.live.A!,
      B: this.live.B!,
    });
    this.plan = plan;
    this.present = [...plan.present];
    for (const row of this.rows!)
      if (row.state === "ACTIVE")
        this.paired.set(row.id, { A: row.gid.A, B: row.gid.B });
    if (this.observing) {
      this.would(plan);
      return "ok";
    }
    for (const rebind of plan.rebinds) await this.rebind(rebind);
    for (const entry of plan.restored) await this.restore(entry);
    for (const pair of plan.pairs) await this.pair(pair);
    const creates = plan.creates;
    if (creates.length) {
      if (this.holdOpen) this.wait();
      else {
        const result = await this.create(creates);
        if (result !== "ok") return result;
      }
    }
    const kept = await this.keepHeld();
    if (kept !== "ok") return kept;
    const result = await this.updateFields();
    if (result !== "ok") return result;
    await this.openTrackedKeys();
    return "ok";
  }

  /** Removals after adds, then gone rows, then the structure compare (5.4). */
  async after(): Promise<Outcome> {
    if (!this.plan || this.done || this.observing) return "ok";
    const plan = this.plan;
    if (plan.missing.length) {
      if (this.holdOpen) this.wait();
      else {
        const missing = await this.confirmMissing(plan.missing);
        if (missing === STOPPED) return STOPPED;
        const result = await this.remove(missing);
        if (result !== "ok") return result;
      }
    }
    const deleted = await this.deleteHeldNow();
    if (deleted !== "ok") return deleted;
    if (plan.gone.length) await this.goneRows(plan.gone);
    await this.compare();
    return "ok";
  }

  /**
   * In OBSERVING every variant mutation the pass would send is recorded, and nothing
   * moves (section 9): no row is paired, rebound or held, and no base moves.
   */
  private would(plan: VariantPlan) {
    const push = (entry: Record<string, unknown>) =>
      this.state.wouldWrite.push({ variants: true, ...entry });
    for (const create of plan.creates)
      push({ create: create.variant.id, to: otherSide(create.from) });
    for (const missing of plan.missing)
      push({ remove: missing.survivor.id, removedIn: missing.side });
    for (const work of this.fieldWork().values())
      push({ update: work.map((item) => item.variantId) });
    if (this.state.wouldWrite.length) this.state.wouldReason ??= "WOULD_WRITE";
  }

  private wait() {
    this.skipped = true;
    this.state.leftWaiting = true;
  }

  private async openHold(db: Tx | typeof prisma = prisma) {
    return db.syncConflict.findFirst({
      where: {
        workspaceId: this.ctx.link.workspaceId,
        code: "STRUCTURE_HOLD",
        status: "OPEN",
        resourceId: this.ctx.link.id,
      },
    });
  }

  // ---- Fenced transactions that change only the database ----

  private async fenced<T>(work: (tx: Tx, now: Date) => Promise<T>) {
    return prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      await passInternals.fence(tx, this.ctx as never, this.state.versions);
      return work(tx, now);
    });
  }

  /** Keys for a row at every mapped location that has none live (4.4). */
  private async openKeys(
    tx: Tx,
    rowId: string,
    items: Record<Side, string | null>,
    seed: { side: Side | null; knownOther?: Map<string, number | null> },
    now: Date,
  ) {
    if (!items.A || !items.B) return 0;
    const { link, pair, trigger } = this.ctx;
    const locations = await mappedLocations(tx, link.workspaceId, pair);
    const live = new Set(
      (
        await tx.stockKey.findMany({
          where: { variantMappingId: rowId, state: { not: "RETIRED" } },
          select: { locationMappingId: true },
        })
      ).map((key) => key.locationMappingId),
    );
    let opened = 0;
    for (const location of locations) {
      if (live.has(location.id)) continue;
      const key = await openSeedingKey(
        tx,
        {
          workspaceId: link.workspaceId,
          storePairId: pair.id,
          variantMappingId: rowId,
          locationMappingId: location.id,
          seedSide: seed.side,
          seedKnownOther: seed.knownOther?.get(location.id) ?? null,
          sides: {
            A: {
              shopDomain: pair.sourceShop,
              itemGid: items.A,
              locationGid: location.A,
            },
            B: {
              shopDomain: pair.targetShop,
              itemGid: items.B,
              locationGid: location.B,
            },
          },
        },
        now,
      );
      // Keys a job carrying trigger owner opens get the owner-action window (section 6).
      if (trigger.trigger === "owner")
        await tx.stockKey.update({
          where: { id: key.id },
          data: { manualUntil: new Date(now.getTime() + 10 * 60_000) },
        });
      opened++;
    }
    return opened;
  }

  /**
   * Step 1: the row takes the re-created variant and its inventory item; a DELETE_HELD
   * row returns to ACTIVE. Its keys retire and new ones open as two existing variants,
   * with the side that stayed as X: equal numbers, or the re-created side at 0, take the
   * stayed side's number; anything else is HELD_BASELINE.
   */
  private async rebind(rebind: VariantPlan["rebinds"][number]) {
    const row = this.rows!.find((item) => item.id === rebind.rowId)!;
    const { pair } = this.ctx;
    const columns = columnsOf(row.record, pair, rebind.side);
    await this.fenced(async (tx, now) => {
      await retireKeys(
        tx,
        await liveKeysOf(tx, { variantMappingIds: [row.id] }),
        now,
      );
      await tx.variantMapping.update({
        where: { id: row.id },
        data: {
          [columns.variant]: rebind.variant.id,
          [columns.item]: rebind.variant.itemId,
          state: "ACTIVE",
        },
      });
      row.gid[rebind.side] = rebind.variant.id;
      row.item[rebind.side] = rebind.variant.itemId;
      const stayed = otherSide(rebind.side);
      const other = this.live[stayed]!.find((v) => v.id === row.gid[stayed]);
      if (rebind.variant.fields.tracked && other?.fields.tracked)
        await this.openKeys(tx, row.id, row.item, { side: stayed }, now);
      await tx.auditEvent.create({
        data: {
          actor: "system:pass",
          shopDomain: shopOfSide(pair, rebind.side),
          workspaceId: this.ctx.link.workspaceId,
          action: "VARIANT_REBOUND",
          resourceType: "VariantMapping",
          resourceId: row.id,
          details: {
            side: rebind.side,
            variant: rebind.variant.id,
            wasHeld: row.state === "DELETE_HELD",
          },
        },
      });
    });
    if (row.state === "DELETE_HELD") {
      row.state = "ACTIVE";
      const live = {
        A: this.live.A!.find((v) => v.id === row.gid.A),
        B: this.live.B!.find((v) => v.id === row.gid.B),
      };
      if (live.A && live.B)
        this.present.push({ rowId: row.id, live: { A: live.A, B: live.B } });
    }
    this.paired.set(row.id, { A: row.gid.A, B: row.gid.B });
  }

  /** A DELETE_HELD row whose own two variants are live again returns to ACTIVE, keys kept. */
  private async restore(entry: VariantPlan["restored"][number]) {
    const row = this.rows!.find((item) => item.id === entry.rowId)!;
    await this.fenced(async (tx) => {
      await tx.variantMapping.update({ where: { id: row.id }, data: { state: "ACTIVE" } });
      await tx.auditEvent.create({
        data: {
          actor: "system:pass",
          shopDomain: this.ctx.pair.sourceShop,
          workspaceId: this.ctx.link.workspaceId,
          action: "VARIANT_RESTORED",
          resourceType: "VariantMapping",
          resourceId: row.id,
          details: { removedSide: (row.lastCopy?.removedSide as string) ?? null },
        },
      });
    });
    row.state = "ACTIVE";
    this.present.push(entry);
    this.paired.set(row.id, { A: row.gid.A, B: row.gid.B });
  }

  /** A new row in pair orientation, reusing a dead row that would block its unique indexes. */
  private async newRow(
    tx: Tx,
    variants: Record<Side, { id: string; itemId: string | null }>,
    base: Record<Side, VariantBase | null>,
    now: Date,
  ) {
    const { link, pair } = this.ctx;
    const columns = {
      workspaceId: link.workspaceId,
      sourceShopDomain: pair.sourceShop,
      sourceVariantGid: variants.A.id,
      sourceInventoryGid: variants.A.itemId,
      targetShopDomain: pair.targetShop,
      targetVariantGid: variants.B.id,
      targetInventoryGid: variants.B.itemId,
      productMappingId: link.id,
      state: "ACTIVE",
      verifiedAt: now,
      baseA: base.A ? json(base.A) : Prisma.DbNull,
      baseB: base.B ? json(base.B) : Prisma.DbNull,
    };
    const blocking = await tx.variantMapping.findMany({
      where: {
        sourceShopDomain: pair.sourceShop,
        targetShopDomain: pair.targetShop,
        OR: [
          { sourceVariantGid: variants.A.id },
          { targetVariantGid: variants.B.id },
        ],
      },
      include: { productMapping: { select: { state: true } } },
    });
    const live = blocking.find(
      (row) =>
        row.state !== "REMOVED" &&
        row.productMappingId !== link.id &&
        row.productMapping &&
        !["UNLINKED", "ABANDONED", "DELETED"].includes(row.productMapping.state),
    );
    if (live)
      throw new DomainError(
        "MAPPING_COLLISION",
        "A variant of this product is already linked through another product.",
        409,
      );
    const [reuse, ...rest] = blocking;
    if (rest.length) {
      await retireKeys(
        tx,
        await liveKeysOf(tx, { variantMappingIds: rest.map((row) => row.id) }),
        now,
      );
      await tx.variantMapping.deleteMany({
        where: { id: { in: rest.map((row) => row.id) } },
      });
    }
    if (reuse) {
      await retireKeys(
        tx,
        await liveKeysOf(tx, { variantMappingIds: [reuse.id] }),
        now,
      );
      return tx.variantMapping.update({ where: { id: reuse.id }, data: columns });
    }
    return tx.variantMapping.create({ data: columns });
  }

  /**
   * Step 2, both sides unlinked with the same option values: one row with no bases, so
   * every field counts as changed on both sides and newest wins; keys open as two
   * existing variants with no winner.
   */
  private async pair(pair: Record<Side, LiveVariant>) {
    const versions = { ...this.state.versions };
    try {
      const row = await this.fenced(async (tx, now) => {
        const created = await this.newRow(
          tx,
          {
            A: { id: pair.A.id, itemId: pair.A.itemId },
            B: { id: pair.B.id, itemId: pair.B.itemId },
          },
          { A: null, B: null },
          now,
        );
        if (pair.A.fields.tracked && pair.B.fields.tracked)
          await this.openKeys(
            tx,
            created.id,
            { A: pair.A.itemId, B: pair.B.itemId },
            { side: null },
            now,
          );
        return created;
      });
      const entry = rowOf(row, this.ctx.pair);
      this.rows!.push(entry);
      this.present.push({ rowId: row.id, live: pair });
      this.paired.set(row.id, { A: pair.A.id, B: pair.B.id });
    } catch (error) {
      if (error instanceof DomainError) {
        // The transaction rolled back, so the fence's raised versions go back with it,
        // and the compare's own transaction raises the hold.
        Object.assign(this.state.versions, versions);
        this.blocked.push("VARIANT_LINKED_ELSEWHERE");
        return;
      }
      throw error;
    }
  }

  // ---- Step 3: variant fields ----

  private pinOf(to: Side, key: string) {
    return this.state.rejected[to][`pin:${key}`];
  }
  private pinnedWinner(
    rowId: string,
    field: VariantField,
    live: Record<Side, LiveVariant>,
  ): Side | null {
    let winner: Side | null = null;
    const key = `variant:${rowId}:${field}`;
    for (const to of SIDES) {
      const pin = this.pinOf(to, key);
      if (!pin) continue;
      if (
        pin.sourceHash === hash(live[otherSide(to)].fields[field]) &&
        pin.targetHash === hash(live[to].fields[field])
      )
        winner = otherSide(to);
      else delete this.state.rejected[to][`pin:${key}`];
    }
    return winner;
  }
  private stillRejected(
    rowId: string,
    field: VariantField,
    live: Record<Side, LiveVariant>,
  ) {
    const key = `variant:${rowId}:${field}`;
    let stands = false;
    for (const to of SIDES) {
      const entry = this.state.rejected[to][key];
      if (!entry) continue;
      if (
        entry.sourceHash === hash(live[otherSide(to)].fields[field]) &&
        entry.targetHash === hash(live[to].fields[field])
      )
        stands = true;
      else {
        delete this.state.rejected[to][key];
        this.rejectedClear.push({ side: to, key });
      }
    }
    return stands;
  }
  /** Rejections that stopped standing: their FIELD_REJECTED closes with the next save. */
  private rejectedClear: { side: Side; key: string }[] = [];
  /** Values no input can send, recorded as rejected with the next save (5.4 Rejected values). */
  private neverSent: {
    to: Side;
    key: string;
    live: Record<Side, LiveVariant>;
    field: VariantField;
    message: string;
  }[] = [];

  /**
   * Undo (section 11): for what a hold left unwritten from the held store, still
   * standing, both bases take the held store's value, so the other store wins and
   * writes it back. The pin goes with the bases.
   */
  private async undo() {
    const choice = this.ctx.payload.choice!;
    const fields = KIND_FIELDS[choice.kind];
    if (!fields) return;
    const held = choice.side,
      winner = otherSide(held);
    for (const row of this.rows!) {
      const a = this.live.A!.find((v) => v.id === row.gid.A);
      const b = this.live.B!.find((v) => v.id === row.gid.B);
      if (!a || !b || row.state !== "ACTIVE") continue;
      const live = { A: a, B: b };
      for (const field of fields) {
        const key = `pin:variant:${row.id}:${field}`;
        const pin = this.state.rejected[winner][key];
        if (
          !pin ||
          pin.sourceHash !== hash(live[held].fields[field]) ||
          pin.targetHash !== hash(live[winner].fields[field])
        )
          continue;
        row.base[held] = { ...(row.base[held] ?? {}), [field]: live[held].fields[field] };
        row.base[winner] = {
          ...(row.base[winner] ?? {}),
          [field]: live[held].fields[field],
        };
        delete this.state.rejected[winner][key];
        this.undone.add(row.id);
      }
    }
    // The bases and the pin's removal go in one fenced transaction, as the product
    // pass's savePending does, so a write that waits cannot leave the Undo reversed.
    // OBSERVING moves no base (section 9).
    if (this.undone.size && !this.observing)
      await this.fenced(async (tx) => {
        for (const row of this.rows!)
          if (this.undone.has(row.id)) await this.saveBases(tx, row);
        await this.saveRejected(tx);
      });
  }
  private undone = new Set<string>();

  /** Every field decision of the rows present on both sides, by the side written. */
  private fieldWork() {
    const origin: Side = this.ctx.automation.originSide === "B" ? "B" : "A";
    const work = new Map<Side, FieldItem[]>();
    this.sameEdits = [];
    this.neverSent = [];
    for (const { rowId, live } of this.present) {
      const row = this.rows!.find((item) => item.id === rowId)!;
      for (const field of comparedFields(live)) {
        const decision = decideVariantField({
          field,
          base: row.base,
          live,
          originSide: origin,
          pinned: this.pinnedWinner(rowId, field, live),
        });
        if (decision.kind === "same-edit") {
          this.sameEdits.push({ rowId, field, live });
          continue;
        }
        if (decision.kind !== "write") continue;
        if (this.stillRejected(rowId, field, live)) continue;
        // Removing a weight is not something Shopify's WeightInput can send: it is
        // recorded as a value never sent, so the echo path holds until either side moves.
        if (field === "weight" && decision.value === null) {
          this.neverSent.push({
            to: decision.to,
            key: `variant:${rowId}:${field}`,
            live,
            field,
            message: "A weight cannot be removed through Shopify's variant input.",
          });
          continue;
        }
        const list = work.get(decision.to) ?? [];
        let item = list.find((entry) => entry.rowId === rowId);
        if (!item) {
          item = {
            rowId,
            variantId: live[decision.to].id,
            fields: {},
            overwrites: [],
            priceBefore: row.base[decision.from]?.price ?? live[decision.to].fields.price,
            suspicious: false,
          };
          list.push(item);
          work.set(decision.to, list);
        }
        (item.fields as Record<string, unknown>)[field] = decision.value;
        if (decision.overwrite)
          item.overwrites.push({
            field,
            winner: decision.overwrite.winner,
            tie: decision.overwrite.tie,
            times: decision.overwrite.times,
            ...(decision.overwrite.pinned ? { pinned: true } : {}),
          });
      }
    }
    for (const list of work.values())
      for (const item of list) {
        if (item.fields.price === undefined) continue;
        const row = this.present.find((entry) => entry.rowId === item.rowId)!;
        const fromSide = SIDES.find((side) => row.live[side].id !== item.variantId)!;
        const compareAt = row.live[fromSide].fields.compareAtPrice;
        const base = this.rows!.find((r) => r.id === item.rowId)!.base[fromSide];
        const compareAtSet =
          compareAt !== null &&
          !sameVariantValue("compareAtPrice", compareAt, base?.compareAtPrice);
        item.suspicious = suspiciousPrice(
          item.priceBefore,
          item.fields.price,
          compareAtSet,
        );
      }
    return work;
  }
  private sameEdits: {
    rowId: string;
    field: VariantField;
    live: Record<Side, LiveVariant>;
  }[] = [];

  private async updateFields(): Promise<Outcome> {
    const work = this.fieldWork();
    const switches = writeGates();
    for (const to of SIDES) {
      const from = otherSide(to);
      let items = work.get(to) ?? [];
      if (!items.length) continue;
      if (sideStopped(readHolds(this.ctx.automation.holds), from)) {
        this.wait();
        continue;
      }
      // With INVENTORY off, tracking is left out and waits like a held kind (5.4).
      if (!switches.INVENTORY) {
        const waiting = items.filter((item) => item.fields.tracked !== undefined);
        if (waiting.length) {
          this.wait();
          await prisma.auditEvent.create({
            data: {
              actor: "system:pass",
              shopDomain: shopOfSide(this.ctx.pair, to),
              workspaceId: this.ctx.link.workspaceId,
              action: "WOULD_WRITE",
              resourceType: "ProductMapping",
              resourceId: this.ctx.link.id,
              details: json({
                side: to,
                field: "tracked",
                variants: waiting.map((item) => ({
                  variant: item.variantId,
                  tracked: item.fields.tracked,
                })),
                reason: "INVENTORY_WRITE_ENABLED is off",
              }) as Prisma.InputJsonObject,
            },
          });
        }
        items = items
          .map((item) => {
            const fields = { ...item.fields };
            delete fields.tracked;
            return {
              ...item,
              fields,
              overwrites: item.overwrites.filter((o) => o.field !== "tracked"),
            };
          })
          .filter((item) => Object.keys(item.fields).length);
      }
      for (let at = 0; at < items.length; at += BULK_LIMIT) {
        const result = await this.mutate(to, {
          kind: "update",
          items: items.slice(at, at + BULK_LIMIT),
        });
        if (result !== "ok") return result;
        await this.state.renew();
      }
    }
    if (this.sameEdits.length) await this.saveSameEdits();
    return "ok";
  }

  /** Both sides made the same edit: the bases move, nothing is written or logged. */
  private async saveSameEdits() {
    const edits = this.sameEdits;
    this.sameEdits = [];
    await this.fenced(async (tx) => {
      for (const { rowId, field, live } of edits) {
        const row = this.rows!.find((item) => item.id === rowId)!;
        for (const side of SIDES)
          row.base[side] = {
            ...(row.base[side] ?? { options: live[side].options }),
            [field]: live[side].fields[field],
          };
        await this.saveBases(tx, row);
      }
      await this.saveRejected(tx);
    });
  }

  private async saveBases(tx: Tx, row: Row) {
    await tx.variantMapping.update({
      where: { id: row.id },
      data: {
        ...this.baseColumns(row),
      },
    });
  }
  private baseColumns(row: Row) {
    return {
      baseA: row.base.A ? json(row.base.A) : Prisma.DbNull,
      baseB: row.base.B ? json(row.base.B) : Prisma.DbNull,
    };
  }
  private async saveRejected(tx: Tx) {
    const now =
      this.neverSent.length || this.rejectedClear.length ? await databaseNow(tx) : null;
    for (const { to, key, live, field, message } of this.neverSent.splice(0)) {
      this.state.rejected[to][key] = {
        sourceHash: hash(live[otherSide(to)].fields[field]),
        targetHash: hash(live[to].fields[field]),
        message,
        at: now!.toISOString(),
      };
      await tx.syncConflict.create({
        data: {
          workspaceId: this.ctx.link.workspaceId,
          jobId: this.ctx.job.id,
          code: "FIELD_REJECTED",
          resourceId: this.ctx.link.id,
          field: key,
          sourceValue: json(live.A.fields[field]),
          targetValue: json(live.B.fields[field]),
          details: json({ side: to, link: this.ctx.link.id, variant: key.split(":")[1], field, message }) as Prisma.InputJsonObject,
        },
      });
    }
    for (const side of SIDES)
      await tx.linkSide.update({
        where: { id: this.ctx.rows[side].id },
        data: { rejected: json(this.state.rejected[side]) },
      });
    // A rejection that no longer stands closes with the save that drops it, as the
    // product pass's rejectedClear does.
    for (const { side, key } of this.rejectedClear.splice(0))
      await tx.syncConflict.updateMany({
        where: {
          workspaceId: this.ctx.link.workspaceId,
          code: "FIELD_REJECTED",
          status: "OPEN",
          resourceId: this.ctx.link.id,
          field: key,
          details: { path: ["side"], equals: side },
        },
        data: { status: "RESOLVED", resolvedAt: now!, resolution: "AUTO" },
      });
  }

  // ---- Step 2: creates ----

  private async create(creates: VariantPlan["creates"]): Promise<Outcome> {
    for (const to of SIDES) {
      const from = otherSide(to);
      const items = creates.filter((item) => item.from === from);
      if (!items.length) continue;
      if (sideStopped(readHolds(this.ctx.automation.holds), from)) {
        this.wait();
        continue;
      }
      const target = this.state.reads[to]!;
      const names = productOptionNames(target.options ?? []);
      const taken = new Set(this.live[to]!.map((v) => optionKey(v.options)));
      const ok = items.filter(
        ({ variant }) =>
          optionNames(variant.options) === names &&
          !taken.has(optionKey(variant.options)),
      );
      if (ok.length < items.length) this.blocked.push("CREATE_STRUCTURE");
      for (let at = 0; at < ok.length; at += BULK_LIMIT) {
        const result = await this.mutate(to, {
          kind: "create",
          items: ok.slice(at, at + BULK_LIMIT),
        });
        if (result !== "ok") return result;
        await this.state.renew();
      }
    }
    return "ok";
  }

  // ---- Step 4: removals ----

  /**
   * A variant missing from the product's read is gone only when `nodes` in its own store
   * says so (5.4 Rejected values): a read can lag the app's own create. One that still
   * exists is never removed: the pass reads again in 5 s, three times, then leaves it.
   */
  private async confirmMissing(missing: VariantPlan["missing"]) {
    const confirmed: VariantPlan["missing"] = [];
    for (const item of missing) {
      const row = this.rows!.find((r) => r.id === item.rowId)!;
      if (await productGone(shopOfSide(this.ctx.pair, item.side), row.gid[item.side]))
        confirmed.push(item);
    }
    if (confirmed.length === missing.length) return confirmed;
    const raw = objectOf(this.ctx.job.payload as Prisma.JsonValue);
    const tries = typeof raw?.variantLagTries === "number" ? raw.variantLagTries : 0;
    if (tries < 3)
      return passInternals.reschedule(this.ctx as never, 5000, "VARIANT_READ_LAG", {
        variantLagTries: tries + 1,
      });
    this.state.leftWaiting = true;
    return confirmed;
  }

  private async remove(missing: VariantPlan["missing"]): Promise<Outcome> {
    const switches = writeGates();
    for (const to of SIDES) {
      const removedIn = otherSide(to);
      const items = missing.filter((item) => item.side === removedIn);
      if (!items.length) continue;
      if (sideStopped(readHolds(this.ctx.automation.holds), removedIn)) {
        this.wait();
        continue;
      }
      await this.keepLastCopy(items);
      const approval =
        removedIn === "A"
          ? this.ctx.automation.deleteAtoB
          : this.ctx.automation.deleteBtoA;
      if (!switches.DELETE || !approval) {
        await this.holdRemovals(items, "DELETES_OFF");
        continue;
      }
      // The store must keep one variant (CANNOT_DELETE_LAST_VARIANT).
      if (items.length >= this.live[to]!.length) {
        this.blocked.push("LAST_VARIANT");
        continue;
      }
      const work: Work = {
        kind: "delete",
        items: items.map(({ rowId, survivor }) => {
          const row = this.rows!.find((r) => r.id === rowId)!;
          return {
            rowId,
            variantId: survivor.id,
            edited: variantDiffers(survivor, row.base[to], comparedFields({ [to]: survivor })),
          };
        }),
      };
      const result = await this.mutate(to, work);
      if (result !== "ok") return result;
    }
    return "ok";
  }

  /** The removed variant's last values, both bases and the surviving store's live values. */
  private async keepLastCopy(items: VariantPlan["missing"]) {
    await this.fenced(async (tx, now) => {
      for (const { rowId, side, survivor } of items) {
        const row = this.rows!.find((r) => r.id === rowId)!;
        row.lastCopy = {
          removedSide: side,
          seenAt: now.toISOString(),
          base: row.base,
          survivor: { id: survivor.id, options: survivor.options, ...survivor.fields },
        };
        await tx.variantMapping.update({
          where: { id: rowId },
          data: { lastCopy: json(row.lastCopy) },
        });
      }
    });
  }

  /** DELETE_HELD (5.4 Variants step 4): the row keeps its keys; only Delete now or Keep it release it. */
  private async holdRemovals(items: VariantPlan["missing"], reason: string) {
    await this.fenced(async (tx) => {
      for (const { rowId, side } of items) {
        await tx.variantMapping.update({
          where: { id: rowId },
          data: { state: "DELETE_HELD" },
        });
        this.rows!.find((r) => r.id === rowId)!.state = "DELETE_HELD";
        this.paired.delete(rowId);
        await tx.auditEvent.create({
          data: {
            actor: "system:pass",
            shopDomain: shopOfSide(this.ctx.pair, side),
            workspaceId: this.ctx.link.workspaceId,
            action: "VARIANT_DELETE_HELD",
            resourceType: "VariantMapping",
            resourceId: rowId,
            details: { removedSide: side, reason },
          },
        });
      }
    });
  }

  /** Step 5: gone from both stores: REMOVED, its keys retired. */
  private async goneRows(ids: string[]) {
    await this.fenced(async (tx, now) => {
      await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: ids }), now);
      await tx.variantMapping.updateMany({
        where: { id: { in: ids } },
        data: { state: "REMOVED" },
      });
    });
    for (const id of ids) this.paired.delete(id);
  }

  // ---- Keys for tracking turned on later (4.4) ----

  private async openTrackedKeys() {
    const rows = this.present
      .map(({ rowId, live }) => ({
        row: this.rows!.find((item) => item.id === rowId)!,
        live,
      }))
      .filter(({ row }) => row.state === "ACTIVE");
    if (!rows.length) return;
    const tracked = (rowId: string, side: Side, live: LiveVariant) =>
      this.trackedBy.get(rowId) === side ? true : !!live.fields.tracked;
    const candidates = rows.filter(
      ({ row, live }) =>
        tracked(row.id, "A", live.A) &&
        tracked(row.id, "B", live.B) &&
        row.item.A &&
        row.item.B,
    );
    if (!candidates.length) return;
    const locations = await mappedLocations(
      prisma as unknown as Tx,
      this.ctx.link.workspaceId,
      this.ctx.pair,
    );
    if (!locations.length) return;
    const keys = await prisma.stockKey.findMany({
      where: {
        variantMappingId: { in: candidates.map(({ row }) => row.id) },
        state: { not: "RETIRED" },
      },
      select: {
        id: true,
        variantMappingId: true,
        locationMappingId: true,
        state: true,
        seedSide: true,
        seedKnownOther: true,
      },
    });
    const has = new Set(
      keys.map((key) => `${key.variantMappingId}|${key.locationMappingId}`),
    );
    for (const { row } of candidates) {
      const missing = locations.filter((l) => !has.has(`${row.id}|${l.id}`));
      // The app's own write tracked one side: the other was tracked first, and Y's live
      // number is read now for seedKnownOther. Otherwise people tracked both. Keys that
      // write's own transaction opened (stepThree, resolveIntents) take Y's number here.
      const writtenTo = this.trackedBy.get(row.id);
      const opened = writtenTo
        ? keys.filter(
            (key) =>
              key.variantMappingId === row.id &&
              key.state === "SEEDING" &&
              key.seedSide === otherSide(writtenTo) &&
              key.seedKnownOther === null,
          )
        : [];
      if (!missing.length && !opened.length) continue;
      const known = new Map<string, number | null>();
      let seedSide: Side | null = null;
      if (writtenTo) {
        seedSide = otherSide(writtenTo);
        const levels = locations.filter(
          (l) => missing.includes(l) || opened.some((key) => key.locationMappingId === l.id),
        );
        for (const location of levels) {
          try {
            const reads = await readStockLevels(
              shopOfSide(this.ctx.pair, writtenTo),
              location[writtenTo],
              [row.item[writtenTo]!],
            );
            const read = reads.get(row.item[writtenTo]!);
            known.set(location.id, read?.kind === "VALUE" ? read.available : null);
          } catch {
            known.set(location.id, null);
          }
        }
      }
      if (missing.length)
        await this.fenced((tx, now) =>
          this.openKeys(tx, row.id, row.item, { side: seedSide, knownOther: known }, now),
        );
      // Only while the seed has not run: it then reads Y with no number given.
      for (const key of opened) {
        const value = known.get(key.locationMappingId);
        if (typeof value === "number")
          await prisma.stockKey.updateMany({
            where: { id: key.id, state: "SEEDING", seedKnownOther: null },
            data: { seedKnownOther: value },
          });
      }
    }
  }

  // ---- The structure compare (5.4 Structure) ----

  private async compare() {
    const paired = [...this.paired.entries()]
      .filter(([rowId]) => this.rows!.find((row) => row.id === rowId)?.state === "ACTIVE")
      .map(([, gids]) => gids);
    const result = compareStructure(
      {
        A: { options: this.state.reads.A?.options ?? [], variants: this.live.A! },
        B: { options: this.state.reads.B?.options ?? [], variants: this.live.B! },
      },
      paired,
    );
    const reasons = [...result.reasons, ...this.blocked];
    await this.fenced(async (tx, now) => {
      const open = await this.openHold(tx);
      // Adds and removals that waited for the hold re-test their own reason first:
      // closing a hold they would raise again only flaps it and resends a refusal.
      if (!reasons.length && open && this.holdOpen) reasons.push(...this.stillBlocked(open));
      if (reasons.length && !open)
        await tx.syncConflict.create({
          data: {
            workspaceId: this.ctx.link.workspaceId,
            jobId: this.ctx.job.id,
            code: "STRUCTURE_HOLD",
            resourceId: this.ctx.link.id,
            details: json({
              link: this.ctx.link.id,
              reasons,
              A: this.summary("A"),
              B: this.summary("B"),
            }) as Prisma.InputJsonObject,
          },
        });
      else if (!reasons.length && open) {
        await tx.syncConflict.update({
          where: { id: open.id },
          data: { status: "RESOLVED", resolvedAt: now, resolution: "AUTO" },
        });
        // Adds and removals waited for the hold: one more pass now does them.
        if (this.skipped)
          await queueJob(tx, {
            idempotencyKey: `pass:${this.ctx.link.id}:structure:${open.id}`,
            workspaceId: this.ctx.link.workspaceId,
            operation: "PRODUCT_PASS",
            sourceShop: this.ctx.pair.sourceShop,
            targetShop: this.ctx.pair.targetShop,
            lane: LANES.LIVE,
            linkId: this.ctx.link.id,
            availableAt: now,
            payload: json({
              trigger: this.ctx.trigger.trigger,
              ...(this.ctx.trigger.ownerAt
                ? { ownerAt: this.ctx.trigger.ownerAt.toISOString() }
                : {}),
              full: true,
            }) as Prisma.InputJsonObject,
          });
      }
      // The structure each side shows now, so an option change alone is noticed.
      for (const side of SIDES) {
        this.state.base[side] = {
          ...this.state.base[side],
          structure: structureOf(this.state.reads[side]?.options, this.live[side]!),
        };
        await tx.linkSide.update({
          where: { id: this.ctx.rows[side].id },
          data: { base: json(this.state.base[side]) },
        });
      }
      // What no write moves joins the bases, so the echo path holds: option values once
      // the structures agree, and barcodes that one side's overflow leaves unsynced.
      for (const { rowId, live } of this.present) {
        const row = this.rows!.find((item) => item.id === rowId);
        if (!row || row.state !== "ACTIVE") continue;
        let moved = false;
        for (const side of SIDES) {
          const base = row.base[side];
          if (!base) continue;
          if (!result.reasons.length && optionKey(base.options ?? []) !== optionKey(live[side].options)) {
            base.options = live[side].options;
            moved = true;
          }
          if (
            !comparedFields(live).includes("barcodes") &&
            !sameVariantValue("barcodes", base.barcodes, live[side].fields.barcodes)
          ) {
            base.barcodes = live[side].fields.barcodes;
            moved = true;
          }
        }
        if (moved) await this.saveBases(tx, row);
      }
      if (this.neverSent.length || this.rejectedClear.length) await this.saveRejected(tx);
    });
  }

  /**
   * The reasons work that waited for an open hold would still stop for (5.4 Structure):
   * a create whose option names differ or whose values the other store has; removals
   * of a store's last variants; and a refusal from Shopify while neither store's
   * structure has changed since the hold opened.
   */
  private stillBlocked(open: { details: Prisma.JsonValue }) {
    const reasons = new Set<string>();
    const plan = this.plan!;
    for (const { from, variant } of plan.creates) {
      const to = otherSide(from);
      const taken = new Set(this.live[to]!.map((v) => optionKey(v.options)));
      if (
        optionNames(variant.options) !==
          productOptionNames(this.state.reads[to]?.options ?? []) ||
        taken.has(optionKey(variant.options))
      )
        reasons.add("CREATE_STRUCTURE");
    }
    const switches = writeGates();
    for (const removedIn of SIDES) {
      const items = plan.missing.filter((item) => item.side === removedIn);
      const approval =
        removedIn === "A" ? this.ctx.automation.deleteAtoB : this.ctx.automation.deleteBtoA;
      if (
        items.length &&
        switches.DELETE &&
        approval &&
        items.length >= this.live[otherSide(removedIn)]!.length
      )
        reasons.add("LAST_VARIANT");
    }
    const details = objectOf(open.details);
    const held = Array.isArray(details?.reasons) ? (details.reasons as string[]) : [];
    const refusal = held.find((reason) => STRUCTURE_CODES.has(reason) || reason === "REFUSED");
    const shape = (summary: unknown) => {
      const s = summary as {
        options?: { name: string; values: string[] }[];
        variants?: { name: string; value: string }[][];
      };
      return JSON.stringify([
        (s?.options ?? []).map((o) => [o.name, o.values]),
        (s?.variants ?? []).map((v) => v.map((o) => [o.name, o.value])),
      ]);
    };
    if (
      refusal &&
      SIDES.every((side) => shape(details?.[side]) === shape(this.summary(side)))
    )
      reasons.add(refusal);
    return [...reasons];
  }

  private summary(side: Side) {
    return {
      options: (this.state.reads[side]?.options ?? []).map((option) => ({
        name: option.name,
        values: (option.optionValues ?? [])
          .filter((value) => value.hasVariants !== false)
          .map((value) => value.name),
      })),
      variants: this.live[side]!.map((variant) => variant.options),
    };
  }

  // ---- Open intents (5.4 Uncertain outcome) ----

  /**
   * A variant write whose outcome is unknown, resolved from this pass's read of its
   * side: per field, live equals sent: landed, both bases move; live equals the
   * previous base: not applied; neither: nobody can tell, the bases stay. A create
   * landed when the store now has a variant with its option values, which the variant
   * step then pairs; a removal landed when the variant is gone. The intent then closes.
   */
  private async resolveIntents(): Promise<"waiting" | void> {
    if (!this.intents.length) return;
    for (const intent of this.intents) {
      if ((intent.sent as IntentSent | null)?.kind !== "rewrite" || !intent.operationId)
        continue;
      const polled = await pollRewrite(shopOfSide(this.ctx.pair, intent.side as Side), intent.operationId);
      if (polled.kind === "waiting") return "waiting";
      // Done: the variants it wrote are read again.
      delete this.live[intent.side as Side];
      await this.read([intent.side as Side]);
    }
    const closes: { id: string; status: string }[] = [];
    // What step 3 would have booked, had the response come back.
    const tracking: Row[] = [];
    const creates: {
      source: Side;
      to: Side;
      origin: { id: string; itemId: string | null };
      copy: LiveVariant;
      sent: NonNullable<IntentSent["create"]>[number];
    }[] = [];
    const rewrites: { to: Side; rewrite: NonNullable<IntentSent["rewrite"]> }[] = [];
    // The SKUs a create claimed whose answer was lost: released as its intent closes.
    const claimed: string[] = [];
    for (const intent of this.intents) {
      const side = intent.side as Side;
      const sent = (intent.sent ?? {}) as IntentSent;
      const previous = (intent.previousBase ?? {}) as IntentPrevious;
      const live = this.live[side]!;
      let landed = false;
      if (sent.kind === "update")
        for (const item of sent.update ?? []) {
          const row = this.rows!.find((r) => r.id === item.rowId);
          const variant = live.find((v) => v.id === item.variantId);
          if (!row || !variant) continue;
          for (const [name, value] of Object.entries(item.fields)) {
            const field = name as VariantField;
            const before = previous.update?.[item.rowId];
            let outcome: boolean | "unknown";
            if (sameVariantValue(field, variant.fields[field], value)) {
              outcome = true;
              landed = true;
              row.base[side] = { ...(row.base[side] ?? {}), [field]: variant.fields[field] };
              const other = otherSide(side);
              row.base[other] = {
                ...(row.base[other] ?? {}),
                [field]: before?.other?.[field] !== undefined ? before.other[field] : value,
              };
              // The app's own write tracked this side: the other was tracked first (4.4).
              if (field === "tracked" && value === true) {
                this.trackedBy.set(row.id, side);
                if (this.live[other]!.find((v) => v.id === row.gid[other])?.fields.tracked)
                  tracking.push(row);
              }
            } else if (
              before &&
              sameVariantValue(field, variant.fields[field], before.own[field] ?? null)
            )
              outcome = false;
            else outcome = "unknown";
            this.marks.push({ intentId: intent.id, field, variant: item.rowId, landed: outcome });
          }
        }
      else if (sent.kind === "create")
        for (const item of sent.create ?? []) {
          const copy = live.find(
            (v) =>
              optionKey(v.options) === item.options &&
              !this.rows!.some((r) => r.gid[side] === v.id),
          );
          if (!copy) continue;
          landed = true;
          if (item.variantId)
            creates.push({
              source: item.from,
              to: side,
              origin: { id: item.variantId, itemId: item.itemId ?? null },
              copy,
              sent: item,
            });
        }
      else if (sent.kind === "delete")
        for (const item of sent.delete ?? []) {
          const gone = !live.some((v) => v.id === item.variantId);
          if (gone) landed = true;
          // The removal's overwrite row, when the survivor was edited.
          this.marks.push({ intentId: intent.id, field: "variant", variant: item.rowId, landed: gone });
        }
      else if (sent.kind === "rewrite") {
        const paired = this.rows!
          .filter((row) => row.state === "ACTIVE")
          .map((row) => row.gid);
        landed = compareStructure(
          {
            A: { options: this.state.reads.A?.options ?? [], variants: this.live.A! },
            B: { options: this.state.reads.B?.options ?? [], variants: this.live.B! },
          },
          paired,
        ).same;
        if (landed && sent.rewrite) rewrites.push({ to: side, rewrite: sent.rewrite });
      }
      closes.push({ id: intent.id, status: landed ? "APPLIED" : "NOT_APPLIED" });
      claimed.push(...(sent.skus ?? []));
    }
    const made: Row[] = [];
    await this.fenced(async (tx, now) => {
      for (const row of this.rows!) await this.saveBases(tx, row);
      for (const row of tracking)
        await this.openKeys(tx, row.id, row.item, { side: otherSide(this.trackedBy.get(row.id)!) }, now);
      // A create that landed: its row and keys as step 3 opens them, the copy's base its
      // live value where that equals what was sent, so a later edit in either store shows.
      const locations = creates.length
        ? await mappedLocations(tx, this.ctx.link.workspaceId, this.ctx.pair)
        : [];
      for (const { source, to, origin, copy, sent } of creates) {
        const options = (JSON.parse(sent.options) as [string, string][]).map(
          ([name, value]) => ({ name, value }),
        );
        const copied = Object.fromEntries(
          VARIANT_FIELD_NAMES.map((field) => [
            field,
            sameVariantValue(field, copy.fields[field], sent.fields[field])
              ? copy.fields[field]
              : sent.fields[field],
          ]),
        );
        const sides = {
          [source]: origin,
          [to]: { id: copy.id, itemId: copy.itemId },
        } as Record<Side, { id: string; itemId: string | null }>;
        const base = {
          [source]: { ...sent.fields, options },
          [to]: { ...copied, options: copy.options },
        } as Record<Side, VariantBase>;
        const record = await this.newRow(tx, sides, base, now);
        if (sent.fields.tracked && copy.itemId)
          await this.openKeys(
            tx,
            record.id,
            { A: sides.A.itemId, B: sides.B.itemId },
            { side: source, knownOther: new Map(locations.map((l) => [l.id, 0])) },
            now,
          );
        made.push(rowOf(record, this.ctx.pair));
      }
      // A rewrite that landed is booked from what was sent, and never sent again.
      for (const { to, rewrite } of rewrites)
        await this.rewriteApplied(
          tx,
          to,
          {
            kind: "rewrite",
            use: rewrite.use,
            input: {},
            dropped: [],
            matched: rewrite.matched ?? [],
            added: rewrite.added ?? [],
          },
          this.live[to]!,
          now,
        );
      for (const close of closes)
        await tx.writeIntent.updateMany({
          where: { id: close.id, status: "PENDING" },
          data: { status: close.status, resolvedAt: now },
        });
      await releaseCreateClaims(tx, this.ctx.link.id, claimed);
      await this.markOverwrites(tx);
    });
    this.rows!.push(...made);
    if (rewrites.length) {
      // The rewrite's rows changed in the database: the variant step reads them again.
      this.rows = null;
      await this.load();
    }
    this.intents = [];
  }
  private marks: {
    intentId: string;
    field: string;
    variant: string;
    landed: boolean | "unknown";
  }[] = [];
  private async markOverwrites(tx: Tx) {
    for (const mark of this.marks.splice(0)) {
      const rows = await tx.syncConflict.findMany({
        where: {
          workspaceId: this.ctx.link.workspaceId,
          code: "AUTO_OVERWRITE",
          field: mark.field,
          details: { path: ["intentId"], equals: mark.intentId },
        },
      });
      for (const row of rows)
        if ((row.details as Record<string, unknown>)?.variant === mark.variant)
          await tx.syncConflict.update({
            where: { id: row.id },
            data: {
              details: {
                ...(row.details as Record<string, unknown>),
                landed: mark.landed,
              } as Prisma.InputJsonObject,
            },
          });
    }
  }

  // ---- Every mutation (5.4) ----

  /** The guard units a mutation needs (section 11), by the side whose change it carries. */
  private reservations(to: Side, work: Work): Reservation[] {
    const from = otherSide(to);
    const list: Reservation[] = [];
    if (work.kind === "update" && work.from) return list;
    const changed = holdKey("CHANGED_FIELDS", from);
    if (work.kind !== "delete" && !this.state.reserved.has(changed))
      list.push({
        kind: "CHANGED_FIELDS",
        side: from,
        units: this.state.counted.has(changed) ? 0 : 1,
      });
    if (work.kind === "update") {
      const prices = work.items.filter((item) => item.fields.price !== undefined);
      if (prices.length)
        list.push({ kind: "PRICES", side: from, units: prices.length });
      if (work.items.some((item) => item.suspicious))
        list.push({ kind: "SUSPICIOUS_PRICES", side: from, units: 1 });
      const overwrites = work.items.reduce((n, item) => n + item.overwrites.length, 0);
      if (overwrites)
        list.push({ kind: "AUTO_OVERWRITES", side: from, units: overwrites });
    }
    if (work.kind === "delete") {
      list.push({ kind: "VARIANT_REMOVALS", side: from, units: work.items.length });
      const edited = work.items.filter((item) => item.edited).length;
      if (edited) list.push({ kind: "AUTO_OVERWRITES", side: from, units: edited });
    }
    if (work.kind === "rewrite" && work.dropped.length)
      list.push({
        kind: "VARIANT_REMOVALS",
        side: from,
        units: work.dropped.length,
      });
    const choice = this.ctx.payload.choice;
    // Undo writes the held kind back as the owner chose: it reserves nothing for that.
    return list.filter(
      (item) =>
        !(
          choice?.action === "UNDO" &&
          this.undone.size &&
          item.kind === choice.kind &&
          item.side === otherSide(choice.side)
        ),
    );
  }

  /** What is left of an update once refused kinds are dropped, with what was dropped. */
  private withoutRefused(to: Side, work: Extract<Work, { kind: "update" }>) {
    const from = otherSide(to);
    const refused = (kind: GuardKind) => this.state.refused.has(holdKey(kind, from));
    if (refused("CHANGED_FIELDS"))
      return {
        kept: null,
        dropped: work.items.flatMap((item) =>
          Object.keys(item.fields).map((field) => ({ item, field: field as VariantField })),
        ),
      };
    const dropped: { item: FieldItem; field: VariantField }[] = [];
    const items = work.items
      .map((item) => {
        const fields = { ...item.fields };
        const drop = (field: VariantField) => {
          if (fields[field] === undefined) return;
          delete fields[field];
          dropped.push({ item, field });
        };
        if (refused("PRICES")) drop("price");
        if (refused("SUSPICIOUS_PRICES") && item.suspicious) drop("price");
        if (refused("AUTO_OVERWRITES"))
          for (const overwrite of item.overwrites) drop(overwrite.field);
        return {
          ...item,
          fields,
          overwrites: item.overwrites.filter((o) => fields[o.field] !== undefined),
        };
      })
      .filter((item) => Object.keys(item.fields).length);
    return { kept: items.length ? { ...work, items } : null, dropped };
  }

  /**
   * Step 1: one short transaction re-checks the lease, the fence, the link, writing mode
   * for the job's trigger, the owner, the loop stop and the guard, and for a removal the
   * delete switch and the direction's approval; then the intent, and with it the
   * overwrite rows.
   */
  private async stepOne(
    to: Side,
    work: Work,
  ): Promise<
    | { go: true; intent: WriteIntent; work: Work }
    | { go: false; reason: "WOULD_WRITE" | "OWNER_INACTIVE" | "LOOP" | "HELD" | "LEASE_LOST" | "DELETES_OFF" }
  > {
    const { ctx, state } = this;
    return prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      const automation = await lockAutomation(tx, ctx.automation.id);
      ctx.automation = automation;
      const lease = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "SyncJob"
        WHERE id = ${ctx.job.id} AND status = 'RUNNING' AND "leaseOwner" = ${ctx.workerId}
          AND "leaseUntil" > ${now}::timestamp
        FOR UPDATE`;
      if (!lease.length) return { go: false, reason: "LEASE_LOST" } as const;
      const switches = writeGates();
      const mode = jobMode(automation, switches, {
        trigger: ctx.trigger,
        writes: true,
      });
      if (!mode.writing) return { go: false, reason: "WOULD_WRITE" } as const;
      if (!(await passInternals.ownerActive(tx, automation, ctx.pair)))
        return { go: false, reason: "OWNER_INACTIVE" } as const;
      const from = otherSide(to);
      if (work.kind === "delete" || work.kind === "rewrite") {
        const lossFrom = work.kind === "rewrite" ? work.use : from;
        const approval =
          lossFrom === "A" ? automation.deleteAtoB : automation.deleteBtoA;
        if (!switches.DELETE || !approval)
          return { go: false, reason: "DELETES_OFF" } as const;
      }
      await passInternals.fence(tx, ctx as never, state.versions);
      if (await this.loop(tx, work, now)) {
        await tx.productMapping.update({
          where: { id: ctx.link.id },
          data: { state: "HELD", holdReason: "LOOP_SUSPECTED" },
        });
        await tx.syncConflict.create({
          data: {
            workspaceId: ctx.link.workspaceId,
            jobId: ctx.job.id,
            code: "LOOP_SUSPECTED",
            resourceId: ctx.link.id,
            details: { link: ctx.link.id },
          },
        });
        return { go: false, reason: "LOOP" } as const;
      }
      const changed = holdKey("CHANGED_FIELDS", from);
      if (!state.reserved.has(changed) && !state.counted.has(changed)) {
        const [window] = guardWindows("CHANGED_FIELDS", { links: 0 });
        const counted = await tx.writeIntent.count({
          where: {
            productMappingId: ctx.link.id,
            side: to,
            kind: { in: ["FIELDS", "VARIANTS"] },
            startedAt: { gte: bucketStart(new Date(now.getTime() - window.windowMs)) },
          },
        });
        if (counted) state.counted.add(changed);
      }
      const refused = await reserveGuard(
        tx,
        {
          automation,
          pair: ctx.pair,
          reservations: this.reservations(to, work),
          linkId: ctx.link.id,
        },
        now,
      );
      for (const key of refused) state.refused.add(key);
      if (work.kind !== "delete") state.reserved.add(changed);
      if (refused.size) state.leftWaiting = true;
      let kept: Work | null = work;
      if (work.kind === "update") {
        const result = this.withoutRefused(to, work);
        kept = result.kept;
        // What the hold leaves unwritten is pinned with both values (as product fields are).
        for (const { item, field } of result.dropped) {
          const present = this.present.find((p) => p.rowId === item.rowId)!;
          state.rejected[to][`pin:variant:${item.rowId}:${field}`] = {
            sourceHash: hash(present.live[from].fields[field]),
            targetHash: hash(present.live[to].fields[field]),
            kind: [...state.refused].filter((k) => k.endsWith(`:${from}`)).join(","),
            at: now.toISOString(),
          };
        }
        if (result.dropped.length) await this.saveRejected(tx);
      } else if (
        [...refused].some((key) => key.endsWith(`:${work.kind === "rewrite" ? work.use : from}`)) ||
        // A create is a changed product; a removal is its own kind (section 11).
        (work.kind === "create" && state.refused.has(changed))
      )
        kept = null;
      if (!kept) return { go: false, reason: "HELD" } as const;
      const { sent, previous } = this.intentOf(to, kept);
      const intent = await tx.writeIntent.create({
        data: {
          productMappingId: ctx.link.id,
          side: to,
          shopDomain: shopOfSide(ctx.pair, to),
          kind: kept.kind === "rewrite" ? "STRUCTURE" : "VARIANTS",
          sent: json(sent),
          previousBase: json(previous),
          jobId: ctx.job.id,
        },
      });
      await this.logOverwrites(tx, to, intent.id, kept, now);
      for (const sku of createdSkus(kept))
        await tx.skuClaim.upsert({
          where: {
            workspaceId_sku_productMappingId: {
              workspaceId: ctx.link.workspaceId,
              sku,
              productMappingId: ctx.link.id,
            },
          },
          create: {
            workspaceId: ctx.link.workspaceId,
            sku,
            productMappingId: ctx.link.id,
            originShop: shopOfSide(ctx.pair, kept.kind === "rewrite" ? kept.use : from),
          },
          update: {
            originShop: shopOfSide(ctx.pair, kept.kind === "rewrite" ? kept.use : from),
          },
        });
      return { go: true, intent, work: kept } as const;
    });
  }

  /** The loop stop (5.4): this link's write rounds and variant field flips in 10 minutes. */
  private async loop(tx: Tx, work: Work, now: Date) {
    const { ctx } = this;
    const resumed = await tx.syncConflict.findFirst({
      where: {
        workspaceId: ctx.link.workspaceId,
        code: "LOOP_SUSPECTED",
        resourceId: ctx.link.id,
        resolvedAt: { not: null },
      },
      orderBy: { resolvedAt: "desc" },
    });
    const since = new Date(
      Math.max(now.getTime() - LOOP_WINDOW_MS, resumed?.resolvedAt?.getTime() ?? 0),
    );
    const recent = await tx.writeIntent.findMany({
      where: { productMappingId: ctx.link.id, startedAt: { gte: since } },
    });
    const values = (round: string, at: Date, sent: IntentSent): SentValue[] =>
      (sent.update ?? []).flatMap((item) =>
        Object.entries(item.fields).map(([field, value]) => ({
          round,
          at,
          field: `${item.rowId}:${field}`,
          value,
        })),
      );
    const history = [
      ...recent.flatMap((intent) =>
        intent.kind === "VARIANTS"
          ? values(intent.jobId ?? intent.id, intent.startedAt, (intent.sent ?? {}) as IntentSent)
          : [],
      ),
      ...(work.kind === "update"
        ? values(ctx.job.id, now, {
            kind: "update",
            update: work.items.map((item) => ({
              rowId: item.rowId,
              variantId: item.variantId,
              fields: item.fields,
            })),
          })
        : []),
    ];
    const rounds = new Set([...recent.map((i) => i.jobId ?? i.id), ctx.job.id]);
    return (
      loopSuspected(history) ||
      loopSuspected([...rounds].map((round) => ({ round, at: now, field: "", value: round })))
    );
  }

  private intentOf(to: Side, work: Work): { sent: IntentSent; previous: IntentPrevious } {
    if (work.kind === "update") {
      const previous: IntentPrevious = { update: {} };
      for (const item of work.items) {
        const row = this.rows!.find((r) => r.id === item.rowId)!;
        const present = this.present.find((p) => p.rowId === item.rowId)!;
        const fields = Object.keys(item.fields) as VariantField[];
        previous.update![item.rowId] = {
          own: Object.fromEntries(
            fields.map((field) => [field, row.base[to]?.[field] ?? null]),
          ) as Partial<VariantFields>,
          other: Object.fromEntries(
            fields.map((field) => [field, present.live[otherSide(to)].fields[field]]),
          ) as Partial<VariantFields>,
        };
      }
      return {
        sent: {
          kind: "update",
          update: work.items.map((item) => ({
            rowId: item.rowId,
            variantId: item.variantId,
            fields: item.fields,
          })),
        },
        previous,
      };
    }
    if (work.kind === "create")
      return {
        sent: {
          kind: "create",
          create: work.items.map(({ from, variant }) => ({
            from,
            options: optionKey(variant.options),
            fields: sentFieldsOf(variant),
            variantId: variant.id,
            itemId: variant.itemId,
          })),
          skus: createdSkus(work),
        },
        previous: {},
      };
    if (work.kind === "delete")
      return {
        sent: {
          kind: "delete",
          delete: work.items.map(({ rowId, variantId }) => ({ rowId, variantId })),
        },
        previous: {},
      };
    return {
      sent: {
        kind: "rewrite",
        rewrite: { use: work.use, matched: work.matched, added: work.added },
        skus: createdSkus(work),
      },
      previous: {},
    };
  }

  /** AUTO_OVERWRITE rows, RESOLVED at insert, before the call, so a lost response keeps them. */
  private async logOverwrites(tx: Tx, to: Side, intentId: string, work: Work, now: Date) {
    const { ctx } = this;
    const rows: {
      field: string;
      variant: string;
      A: unknown;
      B: unknown;
      details: Record<string, unknown>;
      resolution: string;
    }[] = [];
    if (work.kind === "update")
      for (const item of work.items) {
        const row = this.rows!.find((r) => r.id === item.rowId)!;
        const live = this.present.find((p) => p.rowId === item.rowId)!.live;
        for (const overwrite of item.overwrites)
          rows.push({
            field: overwrite.field,
            variant: item.rowId,
            A: live.A.fields[overwrite.field],
            B: live.B.fields[overwrite.field],
            resolution: "AUTO_NEWEST",
            details: {
              baseA: row.base.A?.[overwrite.field] ?? null,
              baseB: row.base.B?.[overwrite.field] ?? null,
              timeA: overwrite.times.A,
              timeB: overwrite.times.B,
              clock: "APPROXIMATE",
              winner: overwrite.winner,
              tie: overwrite.tie,
              ...(overwrite.pinned ? { pinned: true } : {}),
            },
          });
      }
    if (work.kind === "delete")
      for (const item of work.items.filter((i) => i.edited)) {
        const row = this.rows!.find((r) => r.id === item.rowId)!;
        rows.push({
          field: "variant",
          variant: item.rowId,
          A: to === "A" ? row.lastCopy?.survivor ?? null : null,
          B: to === "B" ? row.lastCopy?.survivor ?? null : null,
          resolution: "REMOVAL_WINS",
          details: { removedSide: otherSide(to), lastCopy: row.lastCopy },
        });
      }
    for (const row of rows)
      await tx.syncConflict.create({
        data: {
          workspaceId: ctx.link.workspaceId,
          jobId: ctx.job.id,
          code: "AUTO_OVERWRITE",
          status: "RESOLVED",
          resolvedAt: now,
          resolution: row.resolution,
          resourceId: ctx.link.id,
          field: row.field,
          sourceValue: json(row.A),
          targetValue: json(row.B),
          details: json({
            ...row.details,
            link: ctx.link.id,
            variant: row.variant,
            intentId,
            landed: null,
          }) as Prisma.InputJsonObject,
        },
      });
  }

  /** One variant mutation through the three steps of Every mutation. */
  private async mutate(to: Side, work: Work): Promise<Outcome> {
    const { ctx, state } = this;
    const would = () =>
      state.wouldWrite.push({ side: to, variants: work.kind, count: "items" in work ? work.items.length : 0 });
    if (state.wouldWrite.length) {
      would();
      return "ok";
    }
    const one = await this.stepOne(to, work);
    if (!one.go) {
      // A gate closed since the owner's click: the hold stays, and the pass does not
      // reschedule (5.4 Structure).
      if (work.kind === "rewrite" && one.reason !== "LEASE_LOST") {
        await passInternals.endWith(ctx as never, "STRUCTURE_REWRITE_REFUSED", {
          reason: one.reason,
        });
        return STOPPED;
      }
      if (one.reason === "WOULD_WRITE" || one.reason === "OWNER_INACTIVE") {
        state.wouldReason = one.reason;
        would();
        return "ok";
      }
      if (one.reason === "LEASE_LOST") return STOPPED;
      if (one.reason === "LOOP") {
        await passInternals.endWith(ctx as never, "LOOP_SUSPECTED", {});
        return STOPPED;
      }
      if (one.reason === "DELETES_OFF" && work.kind === "delete") {
        await this.holdRemovals(
          this.plan!.missing.filter((m) => work.items.some((i) => i.rowId === m.rowId)),
          "DELETES_OFF",
        );
        return "ok";
      }
      return "ok";
    }
    await variantHooks.effect?.("intent-committed", work.kind);
    type Answer = {
      product?: { id: string; updatedAt?: string | null } | null;
      productVariants?: VariantNode[] | null;
      userErrors?: { code?: string | null; field?: string[] | null; message: string }[];
    };
    let answer: Answer | undefined;
    const shop = shopOfSide(ctx.pair, to);
    const options = { trigger: ctx.trigger.trigger };
    try {
      if (one.work.kind === "update") {
        const body = await shopifyRequest<{ productVariantsBulkUpdate: Answer }>(
          shop,
          VARIANTS_UPDATE_MUTATION,
          {
            productId: ctx.gids[to],
            variants: one.work.items.map((item) =>
              variantUpdateInput(item.variantId, item.fields),
            ),
          },
          options,
        );
        answer = body.productVariantsBulkUpdate;
      } else if (one.work.kind === "create") {
        const body = await shopifyRequest<{ productVariantsBulkCreate: Answer }>(
          shop,
          VARIANTS_CREATE_MUTATION,
          {
            productId: ctx.gids[to],
            variants: one.work.items.map(({ variant }) => variantCreateInput(variant)),
            // A create never removes a variant: the standalone one stays.
            strategy: "PRESERVE_STANDALONE_VARIANT",
          },
          options,
        );
        answer = body.productVariantsBulkCreate;
      } else if (one.work.kind === "delete") {
        const body = await shopifyRequest<{ productVariantsBulkDelete: Answer }>(
          shop,
          VARIANTS_DELETE_MUTATION,
          {
            productId: ctx.gids[to],
            variantsIds: one.work.items.map((item) => item.variantId),
          },
          { ...options, kind: "delete" as const },
        );
        answer = body.productVariantsBulkDelete;
      } else {
        // Above 100 variants the rewrite is asynchronous, as a create is (5.2 f, T15):
        // its operation is polled with package 4's SyncPilotProductOperation.
        const large = this.live[one.work.use]!.length > ASYNC_VARIANTS;
        const body = await shopifyRequest<{
          productSet: Answer & {
            product?: {
              id: string;
              updatedAt?: string | null;
              variants?: { nodes: VariantNode[] };
            } | null;
            productSetOperation?: { id: string; status?: string | null } | null;
          };
        }>(
          shop,
          STRUCTURE_REWRITE_MUTATION,
          {
            input: one.work.input,
            identifier: { id: ctx.gids[to] },
            synchronous: !large,
            variantsFirst: Math.min(
              BULK_LIMIT,
              Math.max(1, this.live[one.work.use]!.length + 5),
            ),
          },
          { ...options, kind: "delete" as const },
        );
        const productSet = body.productSet;
        answer = {
          product: productSet.product,
          productVariants: productSet.product?.variants?.nodes ?? null,
          userErrors: productSet.userErrors,
        };
        const operation = productSet.productSetOperation;
        if (!productSet.product && operation?.id && !productSet.userErrors?.length) {
          await prisma.writeIntent.update({
            where: { id: one.intent.id },
            data: { operationId: operation.id },
          });
          const polled = await pollRewrite(shop, operation.id);
          if (polled.kind === "waiting") {
            // Still running: the intent stays PENDING with its operation, and the pass
            // polls it again (resolveIntents) before anything else.
            await passInternals.reschedule(ctx as never, REWRITE_POLL_MS, "REWRITE_RUNNING");
            return STOPPED;
          }
          answer =
            polled.kind === "refused"
              ? { product: null, productVariants: null, userErrors: polled.errors }
              : {
                  product: { id: polled.id, updatedAt: polled.updatedAt },
                  // The operation names the product only: the variants are read now.
                  productVariants:
                    ((await readProductVariants(shop, ctx.gids[to])) as unknown as
                      | VariantNode[]
                      | null) ?? [],
                  userErrors: [],
                };
        }
      }
    } catch (error) {
      // The outcome is unknown: the intent stays PENDING, the job retries, never HELD.
      if (error instanceof SyncError && error.uncertain)
        throw new SyncError(error.code, error.message, true, false);
      throw error;
    }
    await variantHooks.effect?.("mutation-returned", one.work.kind);
    const errors = answer?.userErrors ?? [];
    if (errors.length) return this.refused(to, one.work, one.intent, errors);
    if (!answer?.product || answer.product.id !== ctx.gids[to])
      throw new SyncError(
        "UNKNOWN_OUTCOME",
        "Shopify's answer did not name the product written.",
        true,
        false,
      );
    await this.stepThree(to, one.work, one.intent, answer.product, answer.productVariants ?? []);
    await variantHooks.effect?.("bases-committed", one.work.kind);
    return "ok";
  }

  /**
   * Step 3: the written side's base is the response's value for each field, the other
   * side's its own value as read; the intent is APPLIED and its overwrite rows landed.
   * A create opens its rows and SEEDING keys from the store it was copied from, at 0;
   * a removal makes its rows REMOVED and retires their keys.
   */
  private async stepThree(
    to: Side,
    work: Work,
    intent: WriteIntent,
    product: { id: string; updatedAt?: string | null },
    nodes: VariantNode[],
  ) {
    const { ctx } = this;
    const from = otherSide(to);
    const written = nodes.map((node) => liveVariantOf(node));
    const created: { row: Row; live: Record<Side, LiveVariant> }[] = [];
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      await passInternals.fence(tx, ctx as never, this.state.versions);
      if (work.kind === "update") {
        for (const item of work.items) {
          const row = this.rows!.find((r) => r.id === item.rowId)!;
          const live = this.present.find((p) => p.rowId === item.rowId)!.live;
          const response = written.find((v) => v.id === item.variantId);
          for (const [name, value] of Object.entries(item.fields)) {
            const field = name as VariantField;
            const stored = response ? response.fields[field] : value;
            row.base[to] = { ...(row.base[to] ?? { options: live[to].options }), [field]: stored };
            row.base[from] = {
              ...(row.base[from] ?? { options: live[from].options }),
              [field]: live[from].fields[field],
            };
            if (!sameVariantValue(field, stored, value))
              await tx.syncConflict.create({
                data: {
                  workspaceId: ctx.link.workspaceId,
                  jobId: ctx.job.id,
                  code: "READ_BACK_DIFFERS",
                  status: "RESOLVED",
                  resolvedAt: now,
                  resourceId: ctx.link.id,
                  field,
                  details: json({ side: to, variant: row.id, sent: value, stored }) as Prisma.InputJsonObject,
                },
              });
            if (field === "tracked" && value === true) this.trackedBy.set(row.id, to);
            delete this.state.rejected[to][`pin:variant:${row.id}:${field}`];
            delete this.state.rejected[from][`pin:variant:${row.id}:${field}`];
          }
          // Option values join the base; a field still undecided keeps no base, so it is
          // decided again (a held kind on a pair made in this pass).
          if (!row.base[to]!.options) row.base[to]!.options = live[to].options;
          if (!row.base[from]!.options) row.base[from]!.options = live[from].options;
          await this.saveBases(tx, row);
          // This write tracked `to` and `from` was tracked first (4.4): its keys open in
          // this transaction, so no crash after it loses the seed side.
          if (item.fields.tracked === true && row.base[to]!.tracked === true && live[from].fields.tracked)
            await this.openKeys(tx, row.id, row.item, { side: from }, now);
        }
        await this.saveRejected(tx);
      } else if (work.kind === "create") {
        for (const { from: source, variant } of work.items) {
          const response = written.find(
            (v) => optionKey(v.options) === optionKey(variant.options),
          );
          if (!response) continue;
          const sides = {
            [source]: { id: variant.id, itemId: variant.itemId },
            [to]: { id: response.id, itemId: response.itemId },
          } as Record<Side, { id: string; itemId: string | null }>;
          const sentFields = sentFieldsOf(variant);
          const base = {
            [source]: baseOfVariant(variant),
            [to]: { ...sentFields, ...response.fields, options: response.options },
          } as Record<Side, VariantBase>;
          const record = await this.newRow(tx, sides, base, now);
          if (variant.fields.tracked && response.itemId)
            await this.openKeys(
              tx,
              record.id,
              { A: sides.A.itemId, B: sides.B.itemId },
              { side: source, knownOther: new Map(
                (await mappedLocations(tx, ctx.link.workspaceId, ctx.pair)).map((l) => [l.id, 0]),
              ) },
              now,
            );
          const row = rowOf(record, ctx.pair);
          created.push({
            row,
            live: { [source]: variant, [to]: response } as Record<Side, LiveVariant>,
          });
        }
      } else if (work.kind === "delete") {
        const ids = work.items.map((item) => item.rowId);
        await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: ids }), now);
        await tx.variantMapping.updateMany({
          where: { id: { in: ids } },
          data: { state: "REMOVED" },
        });
        for (const id of ids) {
          const row = this.rows!.find((r) => r.id === id);
          if (row) row.state = "REMOVED";
          this.paired.delete(id);
        }
      } else await this.rewriteApplied(tx, to, work, written, now);
      if (product.updatedAt) {
        const at = new Date(product.updatedAt);
        await tx.linkSide.update({
          where: { id: ctx.rows[to].id },
          data: { lastWriteUpdatedAt: at },
        });
        this.state.lastWrite[to] = at;
      }
      await tx.writeIntent.update({
        where: { id: intent.id },
        data: { status: "APPLIED", resolvedAt: now },
      });
      // The created variants have rows now: their claims go (5.1, as a copy's do).
      await releaseCreateClaims(tx, ctx.link.id, createdSkus(work));
      const landed = await tx.syncConflict.findMany({
        where: {
          workspaceId: ctx.link.workspaceId,
          code: "AUTO_OVERWRITE",
          details: { path: ["intentId"], equals: intent.id },
        },
      });
      for (const row of landed)
        await tx.syncConflict.update({
          where: { id: row.id },
          data: {
            details: { ...(row.details as Record<string, unknown>), landed: true } as Prisma.InputJsonObject,
          },
        });
      await tx.auditEvent.create({
        data: {
          actor: "system:pass",
          shopDomain: shopOfSide(ctx.pair, to),
          workspaceId: ctx.link.workspaceId,
          action: "SYNC_RESOURCE_APPLIED",
          resourceType: "ProductMapping",
          resourceId: ctx.link.id,
          details: json({
            side: to,
            variants: work.kind,
            ...(work.kind === "update"
              ? {
                  fields: work.items.map((item) => ({
                    variant: item.variantId,
                    after: item.fields,
                  })),
                }
              : {}),
          }) as Prisma.InputJsonObject,
        },
      });
    });
    for (const entry of created) {
      this.rows!.push(entry.row);
      this.paired.set(entry.row.id, { A: entry.row.gid.A, B: entry.row.gid.B });
    }
  }

  /**
   * A refused variant write. An update over several fields is split into single fields
   * once; a single bad field keeps its base, is recorded in LinkSide.rejected and opens
   * FIELD_REJECTED. A variant the refusal shows gone leaves it to the next pass's read.
   * A refused create, removal or rewrite is a structure the stores do not share:
   * STRUCTURE_HOLD.
   */
  private async refused(
    to: Side,
    work: Work,
    intent: WriteIntent,
    errors: { code?: string | null; message: string }[],
  ): Promise<Outcome> {
    const { ctx } = this;
    const message = errors.map((error) => error.message).join("; ").slice(0, 500);
    const codes = errors.map((error) => error.code ?? "");
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      await tx.writeIntent.update({
        where: { id: intent.id },
        data: { status: "NOT_APPLIED", resolvedAt: now },
      });
      await releaseCreateClaims(tx, ctx.link.id, createdSkus(work));
      const logged = await tx.syncConflict.findMany({
        where: {
          workspaceId: ctx.link.workspaceId,
          code: "AUTO_OVERWRITE",
          details: { path: ["intentId"], equals: intent.id },
        },
      });
      for (const row of logged)
        await tx.syncConflict.update({
          where: { id: row.id },
          data: {
            details: { ...(row.details as Record<string, unknown>), landed: false } as Prisma.InputJsonObject,
          },
        });
    });
    if (codes.includes("PRODUCT_VARIANT_DOES_NOT_EXIST") || codes.includes("PRODUCT_DOES_NOT_EXIST"))
      return passInternals.reschedule(ctx as never, 5000, "VARIANT_GONE").then(() => STOPPED);
    if (work.kind !== "update") {
      this.blocked.push(codes.find((code) => STRUCTURE_CODES.has(code)) ?? "REFUSED");
      await this.recordStructureRefusal(to, work.kind, message);
      return "ok";
    }
    const parts = work.items.flatMap((item) =>
      Object.keys(item.fields).map((field) => ({
        ...item,
        fields: { [field]: item.fields[field as VariantField] },
        overwrites: item.overwrites.filter((o) => o.field === field),
      })),
    );
    if (parts.length === 1 || work.from) {
      const item = parts[0];
      const field = Object.keys(item.fields)[0] as VariantField;
      const live = this.present.find((p) => p.rowId === item.rowId)!.live;
      const from = otherSide(to);
      await prisma.$transaction(async (tx) => {
        const now = await databaseNow(tx);
        await passInternals.fence(tx, ctx as never, this.state.versions);
        this.state.rejected[to][`variant:${item.rowId}:${field}`] = {
          sourceHash: hash(live[from].fields[field]),
          targetHash: hash(live[to].fields[field]),
          message,
          at: now.toISOString(),
        };
        await this.saveRejected(tx);
        await tx.syncConflict.create({
          data: {
            workspaceId: ctx.link.workspaceId,
            jobId: ctx.job.id,
            code: "FIELD_REJECTED",
            resourceId: ctx.link.id,
            field: `variant:${item.rowId}:${field}`,
            sourceValue: json(live.A.fields[field]),
            targetValue: json(live.B.fields[field]),
            details: json({ side: to, link: ctx.link.id, variant: item.rowId, field, message }) as Prisma.InputJsonObject,
          },
        });
      });
      return "ok";
    }
    for (const part of parts) {
      await this.state.renew();
      const result = await this.mutate(to, { kind: "update", items: [part], from: intent.id });
      if (result !== "ok") return result;
    }
    return "ok";
  }

  private async recordStructureRefusal(to: Side, kind: string, message: string) {
    await prisma.auditEvent.create({
      data: {
        actor: "system:pass",
        shopDomain: shopOfSide(this.ctx.pair, to),
        workspaceId: this.ctx.link.workspaceId,
        action: "VARIANT_WRITE_REFUSED",
        resourceType: "ProductMapping",
        resourceId: this.ctx.link.id,
        details: { side: to, kind, message },
      },
    });
  }

  // ---- "Use store A's" and "Use store B's" (5.4 Structure) ----

  /**
   * The rewrite: store L gets the chosen store W's complete option and variant list
   * through productSet, with L's variant ids for every variant matched through its row,
   * so they keep their ids, items and stock; variants only L has are left out and
   * removed. `files` and each variant's `file` are left out, so images are untouched.
   * L's variants are read immediately before the call.
   */
  private async rewrite(use: Side): Promise<Outcome> {
    const loser = otherSide(use);
    const switches = writeGates();
    const approval =
      use === "A" ? this.ctx.automation.deleteAtoB : this.ctx.automation.deleteBtoA;
    if (!switches.DELETE || !approval)
      return passInternals
        .endWith(this.ctx as never, "STRUCTURE_REWRITE_REFUSED", {
          reason: "Deletes are off, or that direction is not approved.",
        })
        .then(() => STOPPED);
    delete this.live[loser];
    await this.read([loser]);
    const winner = this.live[use]!;
    const losing = this.live[loser]!;
    const loserIds = new Set(losing.map((v) => v.id));
    const options = [...(this.state.reads[use]?.options ?? [])].sort(
      (x, y) => (x.position ?? 0) - (y.position ?? 0),
    );
    const matched: { rowId: string; variantId: string }[] = [];
    const added: LiveVariant[] = [];
    const variants: Record<string, unknown>[] = [];
    for (const variant of winner) {
      const row = this.rows!.find((r) => r.gid[use] === variant.id);
      const optionValues = variant.options.map((option) => ({
        optionName: option.name,
        name: option.value,
      }));
      if (row && loserIds.has(row.gid[loser])) {
        matched.push({ rowId: row.id, variantId: row.gid[loser] });
        variants.push({ id: row.gid[loser], optionValues });
      } else {
        added.push(variant);
        const create = variantCreateInput(variant);
        const { inventoryItem, ...rest } = create;
        const item = inventoryItem as Record<string, unknown>;
        const { sku, ...itemRest } = item;
        variants.push({
          ...rest,
          ...(sku !== undefined ? { sku } : {}),
          inventoryItem: itemRest,
        });
      }
    }
    // A new variant carries its tracking, which needs INVENTORY (section 10): the pass
    // ends with the hold open, as for a closed delete gate, and sends nothing.
    if (added.length && !switches.INVENTORY)
      return passInternals
        .endWith(this.ctx as never, "STRUCTURE_REWRITE_REFUSED", {
          reason: "Inventory writes are off, and the rewrite adds variants.",
        })
        .then(() => STOPPED);
    const kept = new Set(matched.map((m) => m.variantId));
    const dropped = losing.filter((v) => !kept.has(v.id)).map((v) => v.id);
    const input = {
      productOptions: options.map((option, index) => ({
        name: option.name,
        position: index + 1,
        values: (option.optionValues ?? [])
          .filter((value) => value.hasVariants !== false)
          .map((value) => ({ name: value.name })),
      })),
      variants,
    };
    return this.mutate(loser, { kind: "rewrite", use, input, dropped, matched, added });
  }

  /** The rewrite landed: matched rows keep their ids, new ones get rows and keys, dropped ones go. */
  private async rewriteApplied(
    tx: Tx,
    to: Side,
    work: Extract<Work, { kind: "rewrite" }>,
    written: LiveVariant[],
    now: Date,
  ) {
    const { ctx } = this;
    const use = work.use;
    const present = new Set(written.map((v) => v.id));
    const winner = this.live[use]!;
    for (const { rowId } of work.matched) {
      const row = this.rows!.find((r) => r.id === rowId);
      // Booked a pass later (a lost response), a matched variant may be gone since.
      const live = row && winner.find((v) => v.id === row.gid[use]);
      if (!row || !live) continue;
      row.base[to] = { ...(row.base[to] ?? {}), options: live.options };
      await this.saveBases(tx, row);
    }
    // Rows whose variant in this store the rewrite removed.
    const removed = this.rows!.filter(
      (row) => !present.has(row.gid[to]) && !work.added.some((v) => v.id === row.gid[use]),
    );
    if (removed.length) {
      const ids = removed.map((row) => row.id);
      await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: ids }), now);
      await tx.variantMapping.updateMany({
        where: { id: { in: ids } },
        data: { state: "REMOVED" },
      });
    }
    const locations = await mappedLocations(tx, ctx.link.workspaceId, ctx.pair);
    for (const variant of work.added) {
      const response = written.find(
        (v) => optionKey(v.options) === optionKey(variant.options),
      );
      if (!response) continue;
      const sides = {
        [use]: { id: variant.id, itemId: variant.itemId },
        [to]: { id: response.id, itemId: response.itemId },
      } as Record<Side, { id: string; itemId: string | null }>;
      const base = {
        [use]: baseOfVariant(variant),
        [to]: { ...sentFieldsOf(variant), options: response.options },
      } as Record<Side, VariantBase>;
      const held = this.rows!.find((r) => r.gid[use] === variant.id);
      let rowId: string;
      if (held) {
        // A DELETE_HELD row whose variant the rewrite re-creates is rebound to it.
        const columns = columnsOf(held.record, ctx.pair, to);
        await retireKeys(tx, await liveKeysOf(tx, { variantMappingIds: [held.id] }), now);
        await tx.variantMapping.update({
          where: { id: held.id },
          data: {
            [columns.variant]: response.id,
            [columns.item]: response.itemId,
            state: "ACTIVE",
          },
        });
        rowId = held.id;
      } else rowId = (await this.newRow(tx, sides, base, now)).id;
      if (variant.fields.tracked && response.itemId)
        await this.openKeys(
          tx,
          rowId,
          { A: sides.A.itemId, B: sides.B.itemId },
          { side: use, knownOther: new Map(locations.map((l) => [l.id, 0])) },
          now,
        );
    }
    await tx.syncConflict.updateMany({
      where: {
        workspaceId: ctx.link.workspaceId,
        code: "STRUCTURE_HOLD",
        status: "OPEN",
        resourceId: ctx.link.id,
      },
      data: {
        status: "RESOLVED",
        resolvedAt: now,
        resolution: use === "A" ? "USE_A" : "USE_B",
      },
    });
  }
}

export const variantSession = (state: PassView) => new VariantSession(state);

// ---- The owner's choice on STRUCTURE_HOLD ----

const notFound = () =>
  new DomainError("MAPPING_NOT_FOUND", "Mapping not found.", 404);

/**
 * "Use store A's" or "Use store B's" on STRUCTURE_HOLD (5.4 Structure): owner only,
 * audited, workspace scoped. Refused in plain words while PRODUCT_DELETE_ENABLED or the
 * approval of the direction whose store loses variants is off, or while the pair has no
 * writing mode for trigger owner; the hold stays. Otherwise it queues the link's pass
 * carrying trigger owner and the choice.
 */
export async function useStoreStructure(actor: Actor, input: unknown) {
  const { linkId, use } = z
    .object({ linkId: z.string().min(1).max(100), use: z.enum(["A", "B"]) })
    .strict()
    .parse(input);
  requireOwner(actor);
  return prisma.$transaction(
    async (tx) => {
      const { workspaceId, pair } = await requireWorkspace(actor, tx);
      const link = await tx.productMapping.findFirst({
        where: { id: linkId, workspaceId },
      });
      if (!link) throw notFound();
      const hold = await tx.syncConflict.findFirst({
        where: {
          workspaceId,
          code: "STRUCTURE_HOLD",
          status: "OPEN",
          resourceId: link.id,
        },
      });
      if (!hold || link.state !== "ACTIVE")
        throw new DomainError(
          "NOT_HELD",
          "This product's variants and options are not held.",
          409,
        );
      const found = await tx.pairAutomation.findUnique({
        where: { storePairId: pair.id },
      });
      const automation =
        found && found.workspaceId === workspaceId
          ? await lockAutomation(tx, found.id)
          : null;
      const now = await databaseNow(tx);
      const loser = otherSide(use);
      const shopName = (side: Side) => shopOfSide(pair, side);
      const switches = writeGates();
      if (!switches.DELETE)
        throw new DomainError(
          "DELETES_DISABLED",
          `Product deletes are off on the server. Using ${shopName(use)}'s options removes variants in ${shopName(loser)}, so it waits until deletes are on. Until then, make the options match by hand and the hold closes by itself.`,
          409,
        );
      const approval = use === "A" ? automation?.deleteAtoB : automation?.deleteBtoA;
      if (!approval)
        throw new DomainError(
          "DELETE_DIRECTION_UNAPPROVED",
          `Deletes from ${shopName(use)} to ${shopName(loser)} are not approved. Using ${shopName(use)}'s options removes variants in ${shopName(loser)}, so approve that direction first, or make the options match by hand.`,
          409,
        );
      // A variant the rewrite adds carries its tracking, which needs INVENTORY (section
      // 10): the hold shows more variants in the chosen store than the link pairs.
      if (!switches.INVENTORY) {
        const shown = objectOf(objectOf(hold.details)?.[use] as Prisma.JsonValue);
        const variants = Array.isArray(shown?.variants) ? shown.variants.length : 0;
        const paired = await tx.variantMapping.count({
          where: { productMappingId: link.id, state: "ACTIVE" },
        });
        if (variants > paired)
          throw new DomainError(
            "INVENTORY_WRITES_DISABLED",
            `Inventory writes are off on the server. Using ${shopName(use)}'s options adds variants to ${shopName(loser)}, and a new variant is sent with its tracking, so it waits until inventory writes are on. Until then, make the options match by hand and the hold closes by itself.`,
            409,
          );
      }
      const mode = jobMode(automation, switches, {
        trigger: { trigger: "owner", ownerAt: now },
        writes: true,
      });
      if (!mode.writing)
        throw new DomainError(
          "NOT_WRITING",
          "SyncPilot cannot write for you now: turn it on, or resume it, first.",
          409,
        );
      const event = await tx.auditEvent.create({
        data: {
          actor: `${actor.shop}:${actor.userId}`,
          shopDomain: actor.shop,
          workspaceId,
          action: "STRUCTURE_CHOICE",
          resourceType: "ProductMapping",
          resourceId: link.id,
          details: { use, hold: hold.id },
        },
      });
      const rows = await tx.dirtyResource.findMany({
        where: { productMappingId: link.id, kind: "PRODUCT" },
        select: { version: true },
      });
      const version = rows.reduce((sum, row) => sum + row.version, 0n);
      const job = await queueJob(tx, {
        idempotencyKey: jobKeys.byOwner(jobKeys.pass(link.id, version), event.id),
        workspaceId,
        operation: "PRODUCT_PASS",
        sourceShop: pair.sourceShop,
        targetShop: pair.targetShop,
        lane: LANES.LIVE,
        linkId: link.id,
        availableAt: now,
        payload: {
          trigger: "owner",
          ownerAt: now.toISOString(),
          full: true,
          structure: { use, auditId: event.id },
        },
      });
      return { jobId: job.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 },
  );
}
