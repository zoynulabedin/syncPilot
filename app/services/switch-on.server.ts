import { randomUUID } from "node:crypto";
import { Prisma, type PairAutomation, type StorePair, type SyncJob } from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import {
  PAIR_ID_DEFINITION_QUERY,
  PREFLIGHT_QUERY,
  PREVIEW_PRODUCTS_QUERY,
  SWITCH_ON_LOCATIONS_QUERY,
} from "../domain/first-copy-operations";
import {
  SLOW_SWEEP_KEYS,
  choosePublications,
  copyStatusLine,
  estimateMinutes,
  excludedKind,
  missingScopes,
  proposeLocations,
  type LiveLocation,
  type LivePublication,
  type PublicationChoice,
} from "../domain/first-copy";
import { holdKey, readHolds } from "../domain/guard-limits";
import { DomainError, normalizeShop } from "../domain/guards";
import { jobKeys, LANES } from "../domain/job-operations";
import { PRODUCT_FIELD_NAMES, sameValue } from "../domain/product-merge";
import { pausedByOwner } from "../domain/run-mode";
import { otherSide, productSides, shopOfSide, type Side } from "../domain/sides";
import { writeGates } from "../domain/write-gates";
import {
  type Actor,
  requireOwner,
  requireWorkspace,
} from "./authorization.server";
import { getWorkspace, saveMapping } from "./control-plane.server";
import { databaseNow } from "./database-clock.server";
import {
  deleteDirections,
  recordDeleteApproval,
  switchOnDirection,
} from "./delete-flow.server";
import {
  findCopy,
  insertCopyHoldExclusion,
  pairLinks,
  queueCopy,
  queueFeed,
  runCounts,
  storePublications,
} from "./first-copy.server";
import { revokeStandingConsents } from "./installation.server";
import { endJobWith, rescheduleJob } from "./job-steps.server";
import { audit, ownerPair } from "./pair-controls.server";
import {
  linkProductSides,
  linkVariants,
  mappedLocations,
  readProductLink,
} from "./product-links.server";
import { readProductCore } from "./product-reads.server";
import { shopifyRequest } from "./shopify-client.server";
import { readStockLevels } from "./stock-lane.server";
import { jobHandlers, queueJob } from "./sync-engine.server";

/**
 * Turning on, once (WPAS-v2 5.2 steps 1 to 4 and section 9): the store checks, the
 * read-only SWITCH_ON_PREVIEW and its figures, the one-click location map, Watch only,
 * Start, Retry failed, the copy's status line, and the owner's answers to the holds a
 * copy or a new product raises. Every action is owner only, audited and workspace
 * scoped; the route adds the CSRF check.
 */
type Tx = Prisma.TransactionClient;
const HEARTBEAT_STALE_MS = 2 * 60_000;
const PREVIEW_TTL_MS = 60 * 60_000;
const PREVIEW_WAIT_MS = 30 * 60_000;
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const actorKey = (actor: Actor) => `${actor.shop}:${actor.userId}`;
const SIDES = ["A", "B"] as const;

async function serial<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 30_000,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2034" &&
        attempt < 2
      )
        continue;
      throw error;
    }
  }
}

/** The pair's automation row, created OFF the first time the switch-on page needs it. */
async function ensureAutomation(workspaceId: string, pair: StorePair) {
  const found = await prisma.pairAutomation.findUnique({
    where: { storePairId: pair.id },
  });
  if (found) return found;
  try {
    return await prisma.pairAutomation.create({
      data: { workspaceId, storePairId: pair.id, status: "OFF", limits: {} },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
      return prisma.pairAutomation.findUniqueOrThrow({
        where: { storePairId: pair.id },
      });
    throw error;
  }
}

// ---- 5.2 step 1: the checks ----

export type StoreCheck = {
  shop: string;
  currency: string | null;
  productsCount: { count: number; precision: string } | null;
  variantsCount: { count: number; precision: string } | null;
  missingScopes: string[];
  definition: { present: boolean; type: string | null; unique: boolean };
  locations: LiveLocation[];
  publications: LivePublication[];
};
export type Checks = {
  ok: boolean;
  problems: string[];
  stores: Record<Side, StoreCheck>;
};

async function checkStore(shop: string): Promise<StoreCheck> {
  type Preflight = {
    shop?: { myshopifyDomain?: string; currencyCode?: string } | null;
    productsCount?: { count: number; precision: string } | null;
    productVariantsCount?: { count: number; precision: string } | null;
    currentAppInstallation?: { accessScopes: { handle: string }[] } | null;
  };
  const preflight = await shopifyRequest<Preflight>(shop, PREFLIGHT_QUERY);
  const answered = preflight.shop?.myshopifyDomain;
  if (!answered || normalizeShop(answered) !== shop)
    throw new DomainError(
      "SHOP_MISMATCH",
      `Shopify answered for ${answered ?? "an unknown store"} instead of ${shop}. Reinstall the app in ${shop}.`,
      409,
    );
  const locations: LiveLocation[] = [];
  let after: string | null = null;
  for (let page = 0; page < 50; page++) {
    type Page = {
      locations: {
        nodes: LiveLocation[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
    const body: Page = await shopifyRequest<Page>(shop, SWITCH_ON_LOCATIONS_QUERY, {
      after,
    });
    locations.push(...body.locations.nodes);
    if (!body.locations.pageInfo.hasNextPage) break;
    after = body.locations.pageInfo.endCursor;
  }
  const publications = (await storePublications(shop)).map(({ id, title }) => ({
    id,
    title,
  }));
  const definition = await shopifyRequest<{
    metafieldDefinition: {
      type?: { name?: string } | null;
      capabilities?: { uniqueValues?: { enabled?: boolean } | null } | null;
    } | null;
  }>(shop, PAIR_ID_DEFINITION_QUERY);
  const type = definition.metafieldDefinition?.type?.name ?? null;
  const unique =
    type === "id" ||
    !!definition.metafieldDefinition?.capabilities?.uniqueValues?.enabled;
  return {
    shop,
    currency: preflight.shop?.currencyCode ?? null,
    productsCount: preflight.productsCount ?? null,
    variantsCount: preflight.productVariantsCount ?? null,
    missingScopes: missingScopes(
      (preflight.currentAppInstallation?.accessScopes ?? []).map((s) => s.handle),
    ),
    definition: { present: !!definition.metafieldDefinition, type, unique },
    locations,
    publications,
  };
}

/**
 * 5.2 step 1, read only and with each store's own token: the preflight, the locations
 * (which also fill LocationSnapshot, so the map page works before any import), the
 * sales channels and the pair id definition. Refused in plain words when the pair is
 * not VERIFIED, a scope is missing, the currencies differ, the definition is missing or
 * the worker is silent.
 */
export async function switchOnChecks(pair: StorePair): Promise<Checks> {
  const problems: string[] = [];
  if (pair.status !== "VERIFIED")
    problems.push("The two stores are not paired and verified.");
  const [A, B] = await Promise.all([
    checkStore(pair.sourceShop),
    checkStore(pair.targetShop),
  ]);
  const stores = { A, B };
  for (const side of SIDES) {
    const store = stores[side];
    const stamp = await prisma.$queryRaw<{ generation: number }[]>`
      SELECT nextval('"CatalogSnapshot_generation_seq"')::int AS generation`;
    for (const location of store.locations)
      await prisma.locationSnapshot.upsert({
        where: {
          shopDomain_locationGid: {
            shopDomain: store.shop,
            locationGid: location.id,
          },
        },
        create: {
          shopDomain: store.shop,
          locationGid: location.id,
          name: location.name,
          isActive: location.isActive,
          generation: stamp[0].generation,
        },
        update: { name: location.name, isActive: location.isActive },
      });
    if (store.missingScopes.length)
      problems.push(
        `${store.shop} has not granted ${store.missingScopes.join(", ")}. Approve the app's new permissions in that store.`,
      );
    if (!store.definition.present)
      problems.push(
        `${store.shop} has no SyncPilot link definition ($app:sync_id). The app's configuration must add it before turning on.`,
      );
    else if (!store.definition.unique)
      problems.push(
        `${store.shop}'s SyncPilot link definition does not refuse a second copy (unique values are off).`,
      );
  }
  if (A.currency && B.currency && A.currency !== B.currency)
    problems.push(
      `The stores sell in different currencies (${A.currency} and ${B.currency}). SyncPilot copies prices as they are, so it does not turn on.`,
    );
  const now = await databaseNow();
  const heartbeat = await prisma.workerHeartbeat.findFirst({
    orderBy: { seenAt: "desc" },
  });
  if (!heartbeat || now.getTime() - heartbeat.seenAt.getTime() > HEARTBEAT_STALE_MS)
    problems.push("The worker has stopped, so nothing would run. Start it first.");
  return { ok: !problems.length, problems, stores };
}

/** What the checks keep in the preview, without the live counts' noise. */
const markerTypes = (checks: Checks) => ({
  A: checks.stores.A.definition.type ?? "id",
  B: checks.stores.B.definition.type ?? "id",
});

async function ownerContext(actor: Actor) {
  requireOwner(actor);
  const { workspaceId, pair } = await requireWorkspace(actor);
  return { workspaceId, pair, automation: await ensureAutomation(workspaceId, pair) };
}

// ---- 5.2 step 3: the preview ----

const previewInput = z
  .object({ trialTag: z.string().trim().max(255).optional() })
  .strict();

/**
 * Runs the checks, then queues both stores' imports with `skipStock` and the read-only
 * SWITCH_ON_PREVIEW job, which writes the preview once both imports have finished.
 * Needs at least one mapped location.
 */
export async function requestSwitchOnPreview(actor: Actor, input: unknown = {}) {
  const { trialTag } = previewInput.parse(input ?? {});
  const { workspaceId, pair } = await ownerContext(actor);
  const checks = await switchOnChecks(pair);
  if (!checks.ok)
    throw new DomainError("CHECKS_FAILED", checks.problems.join(" "), 409);
  const mapped = await mappedLocations(prisma, workspaceId, pair);
  if (!mapped.length)
    throw new DomainError(
      "LOCATION_REQUIRED",
      "Map at least one location in each store before the preview.",
      409,
    );
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const snapshots: Record<string, string> = {};
    for (const side of SIDES) {
      const shop = shopOfSide(pair, side);
      const snapshot = await tx.catalogSnapshot.create({
        data: { shopDomain: shop, status: "QUEUED" },
      });
      snapshots[side] = snapshot.id;
      await tx.syncJob.create({
        data: {
          workspaceId,
          policyId: "",
          sourceShop: shop,
          targetShop: shop,
          operation: "CATALOG_IMPORT",
          payload: { snapshotId: snapshot.id, system: true, skipStock: true },
          idempotencyKey: `import-switch-on:${shop}:${snapshot.id}`,
        },
      });
    }
    const request = randomUUID();
    const job = await queueJob(tx, {
      idempotencyKey: jobKeys.preview(request),
      workspaceId,
      operation: "SWITCH_ON_PREVIEW",
      sourceShop: pair.sourceShop,
      targetShop: pair.targetShop,
      lane: LANES.SWEEP,
      payload: json({
        requestedBy: actorKey(actor),
        snapshots,
        trialTag: trialTag || null,
        checks: { stores: checks.stores },
      }) as Prisma.InputJsonObject,
      availableAt: now,
    });
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "SWITCH_ON_PREVIEW_REQUESTED",
      "SyncJob",
      job.id,
      { trialTag: trialTag || null },
    );
    return { jobId: job.id };
  });
}

export type Figures = Awaited<ReturnType<typeof computeFigures>>;

/** Sums available at one location for these items in one store, 100 items a call. */
async function stockAt(shop: string, location: string, items: string[]) {
  let units = 0,
    variants = 0;
  if (!items.length) return { units, variants };
  const reads = await readStockLevels(shop, location, items);
  for (const read of reads.values())
    if (read.kind === "VALUE") {
      units += read.available;
      if (read.available !== 0) variants++;
    }
  return { units, variants };
}

/**
 * The preview's figures (5.2 steps 2 and 3): who holds which product, the origin and
 * the empty-store refusal, what will be copied and how much goes on sale, exclusions,
 * stock at mapped and unmapped locations, publications pre-selected by name, links made
 * by hand with what differs, and the counts. Counts and samples, never a change list.
 */
export async function computeFigures(input: {
  workspaceId: string;
  pair: StorePair;
  automation: PairAutomation;
  checks: { stores: Record<Side, StoreCheck> };
  trialTag: string | null;
}) {
  const { workspaceId, pair, automation, checks, trialTag } = input;
  const index = await pairLinks(prisma, workspaceId, pair);
  const snapshots = {
    A: await prisma.productSnapshot.findMany({
      where: { shopDomain: pair.sourceShop },
      select: { productGid: true, tags: true },
    }),
    B: await prisma.productSnapshot.findMany({
      where: { shopDomain: pair.targetShop },
      select: { productGid: true, tags: true },
    }),
  };
  const exists = {
    A: new Set(snapshots.A.map((s) => s.productGid)),
    B: new Set(snapshots.B.map((s) => s.productGid)),
  };
  const held = { A: new Set<string>(), B: new Set<string>() };
  for (const link of index.links) {
    const sides = productSides(link, pair);
    const origin = (link.originSide as Side | null) ?? null;
    // A row Turn off left whose own origin-side product is gone holds nothing else.
    const orphaned =
      link.holdReason === "TURNED_OFF" &&
      origin &&
      sides[origin].productGid &&
      !exists[origin].has(sides[origin].productGid!);
    for (const side of SIDES) {
      const gid = sides[side].productGid;
      if (!gid) continue;
      if (orphaned && side !== origin) continue;
      held[side].add(gid);
    }
    // A create whose response was lost can have landed: its marker names this link.
    const one = !sides.A.productGid !== !sides.B.productGid;
    if (one && link.copySentAt) {
      const missing: Side = sides.A.productGid ? "B" : "A";
      const copy = await findCopy(shopOfSide(pair, missing), link.linkKey);
      if (copy) held[missing].add(copy.id);
    }
  }
  const rows = await prisma.syncConflict.findMany({
    where: {
      workspaceId,
      status: "OPEN",
      code: { in: ["SKU_AMBIGUOUS", "DUPLICATE_SKU_CROSS", "ORPHAN_MARKER"] },
    },
    select: { resourceId: true },
  });
  for (const row of rows)
    if (row.resourceId)
      for (const side of SIDES)
        if (exists[side].has(row.resourceId)) held[side].add(row.resourceId);
  const unheld = {
    A: snapshots.A.filter((s) => !held.A.has(s.productGid)),
    B: snapshots.B.filter((s) => !held.B.has(s.productGid)),
  };
  let origin = (automation.originSide as Side | null) ?? null;
  if (!origin) {
    if (unheld.A.length && !unheld.B.length) origin = "A";
    else if (unheld.B.length && !unheld.A.length) origin = "B";
    else if (unheld.A.length && unheld.B.length)
      origin = unheld.A.length >= unheld.B.length ? "A" : "B";
  }
  const copyStore = origin ? otherSide(origin) : null;
  const refusal =
    copyStore && unheld[copyStore].length
      ? `Store ${shopOfSide(pair, copyStore)} has ${unheld[copyStore].length} products. SyncPilot copies into an empty store only. Delete them, or link each one by hand on Mappings, then try again.`
      : null;
  // The origin's figures the import does not read.
  const originShop = origin ? shopOfSide(pair, origin) : null;
  type PreviewNode = {
    id: string;
    isGiftCard?: boolean | null;
    combinedListingRole?: string | null;
    hasVariantsThatRequiresComponents?: boolean | null;
    requiresSellingPlan?: boolean | null;
    variantsCount?: { count: number } | null;
    options?: { linkedMetafield?: unknown }[];
    otherMedia?: { nodes: unknown[] };
    resourcePublicationsV2?: { nodes: { publication: { id: string } }[] };
  };
  const nodes = new Map<string, PreviewNode>();
  if (originShop) {
    let after: string | null = null;
    for (let page = 0; page < 10_000; page++) {
      type Page = {
        products: {
          nodes: PreviewNode[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      const body: Page = await shopifyRequest<Page>(
        originShop,
        PREVIEW_PRODUCTS_QUERY,
        { after },
      );
      for (const node of body.products.nodes) nodes.set(node.id, node);
      if (!body.products.pageInfo.hasNextPage) break;
      after = body.products.pageInfo.endCursor;
    }
  }
  const publications = choosePublications({
    A: checks.stores.A.publications,
    B: checks.stores.B.publications,
  });
  const exclusions: Record<string, number> = {};
  const samples: { gid: string; reason: string }[] = [];
  let toCopy = 0,
    goLive = 0,
    trialExcluded = 0,
    linkedOptions = 0,
    otherMedia = 0;
  const copying: string[] = [];
  if (origin) {
    const selected = new Set(
      publications[origin].filter((p) => p.selected).map((p) => p.id),
    );
    for (const product of unheld[origin]) {
      const node = nodes.get(product.productGid);
      const reason = node ? excludedKind(node) : null;
      if (reason) {
        exclusions[reason] = (exclusions[reason] ?? 0) + 1;
        if (samples.length < 20) samples.push({ gid: product.productGid, reason });
        continue;
      }
      if (trialTag && !product.tags.includes(trialTag)) {
        trialExcluded++;
        continue;
      }
      toCopy++;
      copying.push(product.productGid);
      if (node?.options?.some((option) => option.linkedMetafield)) linkedOptions++;
      if (node?.otherMedia?.nodes.length) otherMedia++;
      if (
        node?.resourcePublicationsV2?.nodes.some((n) =>
          selected.has(n.publication.id),
        )
      )
        goLive++;
    }
  }
  // Rows Turn off left, and a second Start's trial links, are copied again too: an
  // ABANDONED row, and an UNLINKED one that Start does not link again because one of its
  // two products is gone (a person deleted the copy after Turn off).
  const bothExist = (link: (typeof index.links)[number]) => {
    const sides = productSides(link, pair);
    return SIDES.every(
      (side) => !!sides[side].productGid && exists[side].has(sides[side].productGid!),
    );
  };
  const reused = index.links.filter(
    (link) =>
      (link.holdReason === "TURNED_OFF" && link.state === "ABANDONED") ||
      (link.holdReason === "TURNED_OFF" && link.state === "UNLINKED" && !bothExist(link)) ||
      (!trialTag && link.state === "EXCLUDED" && link.holdReason === "TRIAL"),
  ).length;
  const variants = originShop
    ? await prisma.variantSnapshot.findMany({
        where: { shopDomain: originShop, productGid: { in: copying } },
        select: { sku: true, tracked: true, inventoryItemGid: true },
      })
    : [];
  const skuCount = new Map<string, number>();
  let blankSkus = 0;
  for (const variant of variants) {
    if (!variant.sku?.trim()) blankSkus++;
    else skuCount.set(variant.sku, (skuCount.get(variant.sku) ?? 0) + 1);
  }
  const repeatedSkus = [...skuCount.entries()]
    .filter(([, count]) => count > 1)
    .map(([sku]) => sku)
    .slice(0, 50);
  const tracked = variants
    .filter((v) => v.tracked && v.inventoryItemGid)
    .map((v) => v.inventoryItemGid!);
  const mapped = await mappedLocations(prisma, workspaceId, pair);
  const mappedStock = [];
  for (const location of mapped)
    mappedStock.push({
      id: location.id,
      A: location.A,
      B: location.B,
      ...(origin
        ? await stockAt(originShop!, location[origin], tracked)
        : { units: 0, variants: 0 }),
    });
  const unmapped: Record<Side, { id: string; name: string; units: number; variants: number }[]> = {
    A: [],
    B: [],
  };
  for (const side of SIDES) {
    const shop = shopOfSide(pair, side);
    const own = (
      await prisma.variantSnapshot.findMany({
        where: { shopDomain: shop, tracked: true, inventoryItemGid: { not: null } },
        select: { inventoryItemGid: true },
      })
    ).map((v) => v.inventoryItemGid!);
    for (const location of checks.stores[side].locations)
      if (location.isActive && !mapped.some((m) => m[side] === location.id))
        unmapped[side].push({
          id: location.id,
          name: location.name,
          ...(await stockAt(shop, location.id, own)),
        });
  }
  // Links made by hand, and rows Turn off left whose two products both still exist: a
  // sample of 100 to show. Start links these, and the run's feed every other such row.
  const manualLinks: {
    linkId: string;
    fields: string[];
    keysDiffer: number;
    toZero: number;
  }[] = [];
  const linkSides = await prisma.linkSide.findMany({
    where: { productMappingId: { in: index.links.map((link) => link.id) } },
    select: { productMappingId: true },
  });
  const linked = new Set(linkSides.map((row) => row.productMappingId));
  for (const link of index.links) {
    const sides = productSides(link, pair);
    if (!sides.A.productGid || !sides.B.productGid) continue;
    const candidate =
      (link.state === "ACTIVE" && !linked.has(link.id)) ||
      (link.state === "UNLINKED" && link.holdReason === "TURNED_OFF");
    if (!candidate || manualLinks.length >= 100) continue;
    const [a, b] = await Promise.all([
      readProductCore(pair.sourceShop, sides.A.productGid),
      readProductCore(pair.targetShop, sides.B.productGid),
    ]);
    if (!a || !b) continue;
    const fields = PRODUCT_FIELD_NAMES.filter(
      (field) => !sameValue(field, a.fields[field], b.fields[field]),
    );
    let keysDiffer = 0,
      toZero = 0;
    const rows = await prisma.variantMapping.findMany({
      where: { productMappingId: link.id, state: "ACTIVE" },
    });
    for (const location of mapped) {
      const items = (side: Side) =>
        rows
          .map((row) =>
            row.sourceShopDomain === shopOfSide(pair, side)
              ? row.sourceInventoryGid
              : row.targetInventoryGid,
          )
          .filter((item): item is string => !!item);
      const [levelsA, levelsB] = await Promise.all([
        items("A").length
          ? readStockLevels(pair.sourceShop, location.A, items("A"))
          : new Map(),
        items("B").length
          ? readStockLevels(pair.targetShop, location.B, items("B"))
          : new Map(),
      ]);
      const winner: Side = origin ?? "A";
      for (const row of rows) {
        const itemA =
          row.sourceShopDomain === pair.sourceShop
            ? row.sourceInventoryGid
            : row.targetInventoryGid;
        const itemB =
          row.sourceShopDomain === pair.sourceShop
            ? row.targetInventoryGid
            : row.sourceInventoryGid;
        const ra = itemA ? levelsA.get(itemA) : undefined;
        const rb = itemB ? levelsB.get(itemB) : undefined;
        if (ra?.kind !== "VALUE" || rb?.kind !== "VALUE") continue;
        if (ra.available !== rb.available) {
          keysDiffer++;
          const win = winner === "A" ? ra : rb;
          if (win.available === 0) toZero++;
        }
      }
    }
    manualLinks.push({ linkId: link.id, fields, keysDiffer, toZero });
  }
  const keys = tracked.length * mapped.length;
  return {
    kind: "SWITCH_ON" as const,
    trialTag,
    origin,
    /** Neither store has products no link holds: the owner picks the origin. */
    originChoice: !origin,
    refusal,
    stores: {
      A: {
        shop: pair.sourceShop,
        productsCount: checks.stores.A.productsCount,
        unheld: unheld.A.length,
      },
      B: {
        shop: pair.targetShop,
        productsCount: checks.stores.B.productsCount,
        unheld: unheld.B.length,
      },
    },
    copy: {
      products: toCopy,
      goLive,
      notOnSale: toCopy - goLive,
      variants: variants.length,
      keys,
      trialExcluded,
      reused,
    },
    exclusions,
    excludedSamples: samples,
    linkedOptions,
    otherMedia,
    blankSkus,
    repeatedSkus,
    locations: {
      mapped: mappedStock,
      unmapped,
      proposal: proposeLocations(
        { A: checks.stores.A.locations, B: checks.stores.B.locations },
        mapped.length,
      ),
    },
    publications,
    manualLinks,
    slowSweep: keys > SLOW_SWEEP_KEYS,
    minutes: estimateMinutes(toCopy, tracked.length),
    markerTypes: {
      A: checks.stores.A.definition.type ?? "id",
      B: checks.stores.B.definition.type ?? "id",
    },
  };
}

/**
 * SWITCH_ON_PREVIEW (lane 1, read only): waits for the two imports it was queued with,
 * then writes one SyncPreview of status SWITCH_ON, `policyId` empty, expiring 60
 * minutes after the database time. Reads need no switch.
 */
async function runPreview(
  job: SyncJob,
  renew: () => Promise<void>,
  workerId: string,
) {
  const payload = asObject(job.payload);
  const snapshotIds = Object.values(asObject(payload.snapshots)).filter(
    (id): id is string => typeof id === "string",
  );
  const snapshots = await prisma.catalogSnapshot.findMany({
    where: { id: { in: snapshotIds } },
  });
  const now = await databaseNow();
  if (snapshots.some((s) => s.status !== "COMPLETED" && s.status !== "FAILED")) {
    if (now.getTime() - job.createdAt.getTime() > PREVIEW_WAIT_MS)
      return endJobWith(job, workerId, "IMPORT_TOO_SLOW", {});
    return rescheduleJob(job, workerId, 5_000, "WAITING_FOR_IMPORTS");
  }
  if (snapshots.some((s) => s.status === "FAILED"))
    return endJobWith(job, workerId, "IMPORT_FAILED", {
      errors: snapshots.map((s) => s.lastError).filter(Boolean),
    });
  const pair = await prisma.storePair.findFirst({
    where: {
      workspaceId: job.workspaceId,
      status: "VERIFIED",
      sourceShop: job.sourceShop,
      targetShop: job.targetShop,
    },
  });
  if (!pair) return endJobWith(job, workerId, "NOT_PAIRED", {});
  const automation = await ensureAutomation(job.workspaceId, pair);
  const figures = await computeFigures({
    workspaceId: job.workspaceId,
    pair,
    automation,
    checks: asObject(payload.checks) as { stores: Record<Side, StoreCheck> },
    trialTag: typeof payload.trialTag === "string" ? payload.trialTag : null,
  });
  await renew();
  const preview = await prisma.$transaction(async (tx) => {
    const at = await databaseNow(tx);
    return tx.syncPreview.create({
      data: {
        workspaceId: job.workspaceId,
        policyId: "",
        createdBy: typeof payload.requestedBy === "string" ? payload.requestedBy : "",
        sourceHash: "",
        targetHash: "",
        changes: json(figures),
        status: "SWITCH_ON",
        expiresAt: new Date(at.getTime() + PREVIEW_TTL_MS),
      },
    });
  });
  return endJobWith(job, workerId, "PREVIEW_READY", { previewId: preview.id });
}
jobHandlers.SWITCH_ON_PREVIEW = runPreview;

/** The newest switch-on preview of the workspace and whether one is being prepared. */
export async function latestPreview(workspaceId: string) {
  const [preview, preparing] = await Promise.all([
    prisma.syncPreview.findFirst({
      where: { workspaceId, status: "SWITCH_ON" },
      orderBy: { createdAt: "desc" },
    }),
    prisma.syncJob.count({
      where: {
        workspaceId,
        operation: "SWITCH_ON_PREVIEW",
        status: { in: ["PENDING", "RETRY", "RUNNING"] },
      },
    }),
  ]);
  return {
    preview: preview
      ? {
          id: preview.id,
          expiresAt: preview.expiresAt,
          createdAt: preview.createdAt,
          figures: preview.changes as unknown as Figures,
        }
      : null,
    preparing: preparing > 0,
  };
}

// ---- The one-click location map ----

/**
 * Maps the two online-order locations through the existing saveMapping, only when
 * nothing is mapped and each store has exactly one active location that fulfils online
 * orders and is not a fulfillment service. Nothing is mapped without this click.
 */
export async function mapProposedLocations(actor: Actor) {
  const { workspaceId, pair } = await ownerContext(actor);
  const mapped = await mappedLocations(prisma, workspaceId, pair);
  const [A, B] = await Promise.all([
    checkStore(pair.sourceShop),
    checkStore(pair.targetShop),
  ]);
  for (const store of [A, B])
    for (const location of store.locations)
      await prisma.locationSnapshot.upsert({
        where: {
          shopDomain_locationGid: {
            shopDomain: store.shop,
            locationGid: location.id,
          },
        },
        create: {
          shopDomain: store.shop,
          locationGid: location.id,
          name: location.name,
          isActive: location.isActive,
        },
        update: { name: location.name, isActive: location.isActive },
      });
  const proposal = proposeLocations(
    { A: A.locations, B: B.locations },
    mapped.length,
  );
  if (!proposal)
    throw new DomainError(
      "NO_PROPOSAL",
      "Map the locations on the Mappings page: there is no single online-order location in each store to map in one click.",
      409,
    );
  if (await prisma.syncPolicy.count({ where: { workspaceId, enabled: true } }))
    throw new DomainError(
      "PAUSE_REQUIRED",
      "Pause the old sync policy on Sync rules first, then map the locations.",
      409,
    );
  return saveMapping(actor, {
    kind: "LOCATION",
    sourceShop: pair.sourceShop,
    targetShop: pair.targetShop,
    sourceGid: proposal.A.id,
    targetGid: proposal.B.id,
  });
}

// ---- Watch only ----

/** Watch only (section 9): offered only while OFF, after the checks and the location map. */
export async function watchOnly(actor: Actor) {
  const { workspaceId, pair } = await ownerContext(actor);
  const checks = await switchOnChecks(pair);
  if (!checks.ok)
    throw new DomainError("CHECKS_FAILED", checks.problems.join(" "), 409);
  if (!(await mappedLocations(prisma, workspaceId, pair)).length)
    throw new DomainError(
      "LOCATION_REQUIRED",
      "Map at least one location in each store first.",
      409,
    );
  return serial(async (tx) => {
    const { automation } = await ownerPair(actor, tx);
    if (automation.status !== "OFF")
      throw new DomainError(
        "NOT_OFF",
        "Watch only is offered only while automatic sync is off.",
        409,
      );
    await tx.pairAutomation.update({
      where: { id: automation.id },
      data: {
        status: "OBSERVING",
        limits: { ...asObject(automation.limits), markerTypes: markerTypes(checks) },
      },
    });
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "PAIR_WATCHING",
      "PairAutomation",
      automation.id,
      {},
    );
    return { status: "OBSERVING" };
  });
}

// ---- Start (5.2 step 4) ----

const startInput = z
  .object({
    previewId: z.string().min(1).max(100),
    /** "Nothing else changes stock or products in either store". */
    noOtherWriter: z.boolean(),
    /** "If both stores sell the last unit within seconds, both orders can go through". */
    oversell: z.boolean(),
    publications: z
      .object({
        A: z.array(z.string().max(150)).max(200),
        B: z.array(z.string().max(150)).max(200),
      })
      .strict(),
    winners: z.record(z.string().max(100), z.enum(["A", "B"])).optional(),
    originSide: z.enum(["A", "B"]).optional(),
    targetMode: z.enum(["MIRROR", "CLAMP"]).optional(),
    /**
     * Optional: the approval of deletes that reach the copy store (deletes in the origin
     * delete the copy), the only direction this page offers (section 9). Without it that
     * direction's deletes hold as DELETE_HELD until it is approved on Deleted products.
     */
    approveDeletes: z.boolean().optional(),
  })
  .strict();

const PERCENT_DRIFT = 0.05;

/**
 * Start, one owner action, serializable, modelled on grantAutomaticConsent. It needs an
 * unexpired preview with counts within 5% of now, both statements ticked, and
 * SYNC_WRITE_ENABLED and INVENTORY_WRITE_ENABLED exactly "true". It revokes standing
 * consents and disables the pair's old policies, links the links made by hand, turns
 * the pair ON (from OBSERVING, taking baselines again), writes the FirstCopyRun and
 * queues its feed. On an ON pair with a trial tag it is the second Start. With
 * `approveDeletes` it also records, in the same transaction and audited, the approval of
 * deletes that reach the copy store: switchOnDirection(origin), and no other.
 */
export async function startPair(actor: Actor, input: unknown) {
  const data = startInput.parse(input);
  requireOwner(actor);
  if (!data.noOtherWriter || !data.oversell)
    throw new DomainError(
      "STATEMENTS_REQUIRED",
      "Tick both statements before starting.",
      409,
    );
  const switches = writeGates();
  if (!switches.SYNC || !switches.INVENTORY)
    throw new DomainError(
      "WRITES_DISABLED",
      "Writes and stock writes are off on the server, so the first copy cannot start.",
      409,
    );
  const { workspaceId, pair, automation } = await ownerContext(actor);
  const now = await databaseNow();
  const preview = await prisma.syncPreview.findFirst({
    where: {
      id: data.previewId,
      workspaceId,
      status: "SWITCH_ON",
      expiresAt: { gt: now },
    },
  });
  if (!preview)
    throw new DomainError(
      "PREVIEW_REQUIRED",
      "Take a fresh preview first: the last one expired or belongs to another pair.",
      409,
    );
  const figures = preview.changes as unknown as Figures;
  if (figures.refusal) throw new DomainError("STORE_NOT_EMPTY", figures.refusal, 409);
  const second = automation.status === "ON" && !!automation.trialTag;
  refuseStart(automation, second);
  // The whole catalog needs a preview of what remains with the tag cleared: one taken
  // with the tag counts none of the trial's links in the new run's allowance.
  if (second && figures.trialTag)
    throw new DomainError(
      "TRIAL_PREVIEW",
      "Clear the trial tag and take a fresh preview of the whole catalog, then start it.",
      409,
    );
  const checks = await switchOnChecks(pair);
  if (!checks.ok)
    throw new DomainError("CHECKS_FAILED", checks.problems.join(" "), 409);
  const origin =
    (automation.originSide as Side | null) ??
    figures.origin ??
    (figures.originChoice ? (data.originSide ?? null) : null);
  if (!origin)
    throw new DomainError(
      "ORIGIN_REQUIRED",
      "Neither store has products: choose which store is the origin.",
      409,
    );
  // The counts must be within 5% of now, and the copy store must not have gained products.
  const drift = (side: Side) => {
    const was = figures.stores[side].productsCount?.count ?? 0;
    const is = checks.stores[side].productsCount?.count ?? 0;
    return { was, is };
  };
  const o = drift(origin),
    c = drift(otherSide(origin));
  if (Math.abs(o.is - o.was) > Math.max(1, Math.ceil(o.was * PERCENT_DRIFT)) || c.is > c.was)
    throw new DomainError(
      "PREVIEW_STALE",
      "The stores changed since the preview. Take a fresh preview.",
      409,
    );
  // Only publications the preview offered may be chosen.
  for (const side of SIDES) {
    const allowed = new Set(
      (figures.publications[side] as PublicationChoice[])
        .filter((p) => !p.disabled)
        .map((p) => p.id),
    );
    if (data.publications[side].some((id) => !allowed.has(id)))
      throw new DomainError(
        "PUBLICATION_INVALID",
        "Choose only sales channels the preview offered.",
        409,
      );
  }
  // Every Shopify read for the links made by hand happens before the transaction.
  const manual: {
    link: Awaited<ReturnType<typeof prisma.productMapping.findFirstOrThrow>>;
    winner: Side;
    reads: Awaited<ReturnType<typeof readProductLink>>;
  }[] = [];
  for (const entry of figures.manualLinks) {
    const link = await prisma.productMapping.findFirst({
      where: { id: entry.linkId, workspaceId },
    });
    if (!link) continue;
    const sides = productSides(link, pair);
    if (!sides.A.productGid || !sides.B.productGid) continue;
    const winner = data.winners?.[link.id] ?? origin;
    try {
      const reads = await readProductLink(
        pair,
        workspaceId,
        { A: sides.A.productGid, B: sides.B.productGid },
        winner,
        prisma,
      );
      manual.push({ link, winner, reads });
    } catch (error) {
      if (error instanceof DomainError && error.code === "PRODUCT_NOT_FOUND")
        continue;
      throw error;
    }
  }
  return serial(async (tx) => {
    const context = await ownerPair(actor, tx);
    const locked = context.automation;
    const now = context.now;
    refuseStart(locked, second);
    if (
      await tx.firstCopyRun.count({ where: { workspaceId, status: "RUNNING" } })
    )
      throw new DomainError(
        "COPY_RUNNING",
        "A first copy is already running.",
        409,
      );
    // Copies publish at the mapped locations the preview counted (5.2 step 3).
    const mapped = await mappedLocations(tx, workspaceId, pair);
    const previewed = figures.locations.mapped;
    if (!mapped.length)
      throw new DomainError(
        "LOCATION_REQUIRED",
        "Map at least one location in each store before starting.",
        409,
      );
    if (
      mapped.length !== previewed.length ||
      mapped.some(
        (location) =>
          !previewed.some(
            (seen) => seen.id === location.id && seen.A === location.A && seen.B === location.B,
          ),
      )
    )
      throw new DomainError(
        "PREVIEW_STALE",
        "The location map changed since the preview. Take a fresh preview.",
        409,
      );
    await revokeStandingConsents(
      tx,
      { workspaceId },
      { actor: actorKey(actor), shopDomain: actor.shop, reason: "TWO_WAY_STARTED" },
    );
    await tx.syncPolicy.updateMany({
      where: { workspaceId, enabled: true },
      data: { enabled: false },
    });
    if (locked.status === "OBSERVING") await rebaselineFromWatching(tx, locked, now);
    for (const { link, winner, reads } of manual) {
      const current = await tx.productMapping.findUnique({ where: { id: link.id } });
      if (!current || !["ACTIVE", "UNLINKED"].includes(current.state)) continue;
      const row = await tx.productMapping.update({
        where: { id: link.id },
        data: { state: "ACTIVE", holdReason: null },
      });
      await linkProductSides(
        tx,
        { workspaceId, pair, link: row, winner, products: reads.products },
        now,
      );
      await linkVariants(
        tx,
        {
          workspaceId,
          pair,
          link: row,
          winner,
          pairs: reads.pairs,
          levels: reads.levels,
          locationsRead: reads.locations,
        },
        now,
      );
    }
    await tx.pairAutomation.update({
      where: { id: locked.id },
      data: {
        status: "ON",
        pausedFrom: null,
        pauseReason: null,
        pausedAt: null,
        originSide: origin,
        targetMode: data.targetMode ?? locked.targetMode,
        publicationMap: data.publications,
        trialTag: second ? null : (figures.trialTag ?? null),
        turnedOnBy: actorKey(actor),
        turnedOnAt: now,
        previewId: preview.id,
        limits: {
          ...asObject(locked.limits),
          markerTypes: markerTypes(checks),
        } as Prisma.InputJsonObject,
      },
    });
    // The one delete direction switch-on offers: deletes in the origin reach the copy.
    const deleteDirection = data.approveDeletes ? switchOnDirection(origin) : null;
    if (deleteDirection) {
      await recordDeleteApproval(tx, {
        automation: locked,
        direction: deleteDirection,
        by: actorKey(actor),
        now,
      });
      const statement = deleteDirections(pair, {
        ...locked,
        originSide: origin,
      }).find((d) => d.direction === deleteDirection)!;
      await audit(
        tx,
        actor,
        actor.shop,
        workspaceId,
        "DELETE_DIRECTION_APPROVED",
        "PairAutomation",
        locked.id,
        {
          direction: deleteDirection,
          from: statement.from,
          to: statement.to,
          statement: statement.statement,
          fromLosingStore: actor.shop === statement.to,
          during: "START",
        },
      );
    }
    const run = await tx.firstCopyRun.create({
      data: {
        workspaceId,
        originShop: shopOfSide(pair, origin),
        targetShop: shopOfSide(pair, otherSide(origin)),
        previewId: preview.id,
        startedBy: actorKey(actor),
        startedAt: now,
        counts: {
          previewed: figures.copy.products,
          allowance: Math.ceil(
            (figures.copy.products + figures.copy.reused) * (1 + PERCENT_DRIFT),
          ),
          // The feed first links again every row the preview's sample left out.
          cursor: { phase: "relink", after: null },
        },
      },
    });
    await queueFeed(tx, run, now);
    const at = now.toISOString();
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      second ? "TWO_WAY_SECOND_START" : "TWO_WAY_STARTED",
      "PairAutomation",
      locked.id,
      {
        previewId: preview.id,
        runId: run.id,
        origin: shopOfSide(pair, origin),
        statements: {
          noOtherWriter: { by: actorKey(actor), at },
          oversell: { by: actorKey(actor), at },
        },
        publications: data.publications,
        trialTag: second ? null : figures.trialTag,
        linkedByHand: manual.length,
        deleteApproval: deleteDirection,
      },
    );
    return { runId: run.id, origin, second, deleteApproval: deleteDirection };
  });
}

function refuseStart(automation: PairAutomation, second: boolean) {
  if (automation.status === "PAUSED")
    throw new DomainError("PAUSED", "Resume the pair before starting.", 409);
  if (automation.status === "ON" && !second)
    throw new DomainError(
      "ALREADY_ON",
      "The pair is already on. Start again only after a trial, to copy the whole catalog.",
      409,
    );
}

/**
 * Start from OBSERVING takes baselines again (5.2 step 4): every ACTIVE key with a
 * `seedSide` is re-baselined to that side, and every other ACTIVE key seeds again.
 */
async function rebaselineFromWatching(tx: Tx, automation: PairAutomation, now: Date) {
  await tx.$executeRaw`
    UPDATE "StockKey" SET "rebaselineFrom" = "seedSide"
    WHERE "storePairId" = ${automation.storePairId} AND state = 'ACTIVE' AND "seedSide" IS NOT NULL`;
  await tx.$executeRaw`
    UPDATE "StockKeySide" s SET status = 'OK', "signalSeq" = s."signalSeq" + 1, "lastSignal" = 'OWNER'
    FROM "StockKey" k
    WHERE k.id = s."stockKeyId" AND k."storePairId" = ${automation.storePairId}
      AND k.state = 'ACTIVE' AND k."seedSide" IS NOT NULL AND s."retiredAt" IS NULL`;
  await tx.$executeRaw`
    UPDATE "StockKey" SET state = 'SEEDING', "seedKnownOther" = NULL, "wakeAt" = ${now}::timestamp
    WHERE "storePairId" = ${automation.storePairId} AND state = 'ACTIVE' AND "seedSide" IS NULL`;
  await tx.$executeRaw`
    UPDATE "StockKey" SET "wakeAt" = ${now}::timestamp
    WHERE "storePairId" = ${automation.storePairId} AND "rebaselineFrom" IS NOT NULL`;
}

// ---- Retry failed, the status line, and the owner's answers to copy holds ----

async function assertOwnerRun(automation: PairAutomation) {
  if (!(automation.status === "ON" || pausedByOwner(automation)))
    throw new DomainError(
      "NOT_ON",
      "Turn the pair on, or resume it, before copying again.",
      409,
    );
  if (!writeGates().SYNC)
    throw new DomainError("WRITES_DISABLED", "Writes are off on the server.", 409);
}

/** The links Retry failed copies again. */
const RETRYABLE: Prisma.ProductMappingWhereInput[] = [
  { state: "FAILED" },
  { state: "HELD", holdReason: "NEW_PRODUCTS" },
];

/**
 * Retry failed (5.2 step 7): every FAILED link, and every link a first copy's allowance
 * held (HELD, NEW_PRODUCTS), copies again with `copyRound + 1`, trigger owner. The
 * allowance's rows are resolved, and its hold lifted once it names none of its links.
 */
export async function retryFailed(actor: Actor) {
  return serial(async (tx) => {
    const { automation, pair, workspaceId, now } = await ownerPair(actor, tx);
    await assertOwnerRun(automation);
    const shops = [pair.sourceShop, pair.targetShop];
    const failed = await tx.productMapping.findMany({
      where: {
        workspaceId,
        OR: RETRYABLE,
        sourceShopDomain: { in: shops },
        targetShopDomain: { in: shops },
      },
    });
    const released = failed.filter((link) => link.state === "HELD").map((link) => link.id);
    if (released.length) {
      await tx.syncConflict.updateMany({
        where: { workspaceId, code: "NEW_PRODUCTS", status: "OPEN", resourceId: { in: released } },
        data: { status: "RESOLVED", resolvedAt: now, resolution: "RETRY", resolvedBy: actorKey(actor) },
      });
      const holds = readHolds(automation.holds);
      for (const side of SIDES) {
        const key = holdKey("NEW_PRODUCTS", side);
        if (!holds[key]) continue;
        const links = (holds[key].links ?? []).filter((id) => !released.includes(id));
        if (links.length) holds[key] = { ...holds[key], links };
        else delete holds[key];
      }
      await tx.pairAutomation.update({
        where: { id: automation.id },
        data: { holds: holds as Prisma.InputJsonObject },
      });
    }
    for (const link of failed) {
      const sides = productSides(link, pair);
      const from = ((link.originSide as Side | null) ??
        (sides.A.productGid ? "A" : "B")) as Side;
      const updated = await tx.productMapping.update({
        where: { id: link.id },
        data: {
          state: "QUEUED",
          copyRound: link.copyRound + 1,
          lastError: null,
          copyStartedAt: null,
          holdReason: null,
        },
      });
      await queueCopy(tx, {
        link: updated,
        pair,
        fromSide: from,
        trigger: { trigger: "owner", ownerAt: now },
        lane: LANES.LIVE,
        now,
      });
    }
    await audit(
      tx,
      actor,
      actor.shop,
      workspaceId,
      "COPY_RETRIED",
      "PairAutomation",
      automation.id,
      { links: failed.length },
    );
    return { retried: failed.length };
  });
}

/** The copy's status line (section 9), and whether Retry failed is shown. */
export async function copyStatus(workspaceId: string) {
  const run = await prisma.firstCopyRun.findFirst({
    where: { workspaceId },
    orderBy: { startedAt: "desc" },
  });
  if (!run) return null;
  const [counts, now, failedLinks] = await Promise.all([
    runCounts(run.id),
    databaseNow(),
    prisma.productMapping.count({ where: { workspaceId, OR: RETRYABLE } }),
  ]);
  // Before the feed has linked everything, the preview's count is the total.
  const previewed = asObject(run.counts).previewed;
  return {
    runId: run.id,
    status: run.status,
    line: copyStatusLine({
      status: run.status,
      total: Math.max(counts.total, typeof previewed === "number" ? previewed : 0),
      copied: counts.copied,
      failed: counts.failed,
      excluded: counts.excluded,
      startedAtMs: run.startedAt.getTime(),
      nowMs: now.getTime(),
    }),
    counts,
    retryFailed: failedLinks > 0,
  };
}

/** Everything the switch-on page shows; an unpaired store sees only that it must pair. */
export async function getSwitchOn(actor: Actor) {
  // Registers or reactivates the installation, as every other page's loader does; an
  // unpaired store sees the empty page, staff included.
  const { workspaceId: paired } = await getWorkspace(actor);
  const observedNow = (await databaseNow()).getTime();
  const switches = writeGates();
  if (!paired) return { paired: false as const, observedNow, switches };
  const { workspaceId, pair, role } = await requireWorkspace(actor);
  const automation = await prisma.pairAutomation.findUnique({
    where: { storePairId: pair.id },
  });
  const [mapped, preview, status] = await Promise.all([
    mappedLocations(prisma, workspaceId, pair),
    latestPreview(workspaceId),
    copyStatus(workspaceId),
  ]);
  // The delete approval Start offers, for each store that can be the origin: deletes in
  // the origin reach the copy store, named with both shop domains (section 9).
  const deleteOffers = Object.fromEntries(
    SIDES.map((origin) => {
      const direction = switchOnDirection(origin);
      const offer = deleteDirections(pair, {
        deleteAtoB: automation?.deleteAtoB ?? null,
        deleteBtoA: automation?.deleteBtoA ?? null,
        originSide: origin,
      }).find((d) => d.direction === direction)!;
      return [
        origin,
        {
          direction,
          statement: offer.statement,
          approvedBy: offer.approvedBy,
          approvedAt: offer.approvedAt,
        },
      ];
    }),
  ) as Record<
    Side,
    {
      direction: string;
      statement: string;
      approvedBy: string | null;
      approvedAt: string | null;
    }
  >;
  return {
    paired: true as const,
    observedNow,
    pair: { A: pair.sourceShop, B: pair.targetShop },
    canManage: role === "OWNER",
    status: automation?.status ?? "OFF",
    trialTag: automation?.trialTag ?? null,
    originSide: automation?.originSide ?? null,
    mapped: mapped.length,
    ...preview,
    copy: status,
    switches,
    deleteOffers,
  };
}

const holdInput = z
  .object({
    conflictId: z.string().min(1).max(100),
    action: z.enum(["COPY_ANYWAY", "COPY_AGAIN", "NEW_HANDLE", "TREAT_AS_NEW", "LEAVE_IT"]),
  })
  .strict();
const ACTIONS: Record<string, string[]> = {
  COPY_ANYWAY: ["SKU_AMBIGUOUS", "DUPLICATE_SKU_CROSS"],
  COPY_AGAIN: ["COPY_MAYBE_DELETED"],
  NEW_HANDLE: ["HANDLE_TAKEN"],
  TREAT_AS_NEW: ["ORPHAN_MARKER"],
  LEAVE_IT: ["COPY_MAYBE_DELETED", "ORPHAN_MARKER"],
};

/**
 * The owner's answers to a copy's or a new product's hold (section 9's table): Copy
 * anyway, Copy again, Copy with a new handle and Treat as new each re-run their job once
 * under a new key, carrying the answer, so the re-run does not hold again on the same
 * check; Leave it abandons a maybe-deleted copy, or gives an orphan an EXCLUDED link with
 * reason LEFT_ALONE so its deliveries are ignored.
 */
export async function resolveCopyHold(actor: Actor, input: unknown) {
  const { conflictId, action } = holdInput.parse(input);
  return serial(async (tx) => {
    const { automation, pair, workspaceId, now } = await ownerPair(actor, tx);
    const row = await tx.syncConflict.findFirst({
      where: { id: conflictId, workspaceId },
    });
    if (!row) throw new DomainError("CONFLICT_NOT_FOUND", "Not found.", 404);
    if (row.status !== "OPEN" || !ACTIONS[action].includes(row.code))
      throw new DomainError(
        "ACTION_INVALID",
        "That choice does not apply to this item.",
        409,
      );
    if (action !== "LEAVE_IT") await assertOwnerRun(automation);
    const event = await tx.auditEvent.create({
      data: {
        actor: actorKey(actor),
        shopDomain: actor.shop,
        workspaceId,
        action: `COPY_HOLD_${action}`,
        resourceType: "SyncConflict",
        resourceId: row.id,
        details: { code: row.code },
      },
    });
    await tx.syncConflict.update({
      where: { id: row.id },
      data: {
        status: "RESOLVED",
        resolvedAt: now,
        resolution: action,
        resolvedBy: actorKey(actor),
      },
    });
    const trigger = { trigger: "owner" as const, ownerAt: now };
    const link = row.resourceId
      ? await tx.productMapping.findFirst({
          where: { id: row.resourceId, workspaceId },
        })
      : null;
    if (link) {
      if (action === "LEAVE_IT") {
        await tx.productMapping.update({
          where: { id: link.id },
          data: { state: "ABANDONED", holdReason: null },
        });
        return { left: true };
      }
      if (link.state !== "HELD")
        throw new DomainError("LINK_STATE", "This product is no longer held.", 409);
      const updated = await tx.productMapping.update({
        where: { id: link.id },
        data: { state: "QUEUED", copyRound: link.copyRound + 1, holdReason: null },
      });
      const sides = productSides(link, pair);
      await queueCopy(tx, {
        link: updated,
        pair,
        fromSide: ((link.originSide as Side | null) ??
          (sides.A.productGid ? "A" : "B")) as Side,
        trigger,
        lane: LANES.LIVE,
        runId: link.firstCopyRunId,
        extra:
          action === "COPY_ANYWAY"
            ? { copyAnyway: updated.copyRound }
            : action === "COPY_AGAIN"
              ? { copyAgainAt: now.toISOString() }
              : { newHandle: true },
        now,
      });
      return { queued: true };
    }
    // A new product's hold: no link yet, the row names the store and the GID.
    const details = asObject(row.details);
    const shop = typeof details.shop === "string" ? details.shop : null;
    const gid = typeof details.gid === "string" ? details.gid : row.resourceId;
    if (!shop || !gid || ![pair.sourceShop, pair.targetShop].includes(shop))
      throw new DomainError("CONFLICT_NOT_FOUND", "Not found.", 404);
    if (action === "LEAVE_IT") {
      await insertCopyHoldExclusion(tx, {
        workspaceId,
        pair,
        shop,
        gid,
        reason: "LEFT_ALONE",
      });
      return { left: true };
    }
    const dirty = await tx.dirtyResource.findUnique({
      where: { shopDomain_kind_gid: { shopDomain: shop, kind: "PRODUCT", gid } },
    });
    await queueJob(tx, {
      idempotencyKey: jobKeys.byOwner(
        jobKeys.newProduct(shop, gid, dirty?.version ?? 0n),
        event.id,
      ),
      workspaceId,
      operation: "NEW_PRODUCT",
      sourceShop: pair.sourceShop,
      targetShop: pair.targetShop,
      lane: LANES.LIVE,
      payload: {
        trigger: "owner",
        ownerAt: now.toISOString(),
        shop,
        gid,
        version: Number(dirty?.version ?? 0n),
        ...(action === "TREAT_AS_NEW" ? { treatAsNew: true } : { copyAnyway: true }),
      },
      availableAt: now,
    });
    return { queued: true };
  });
}
