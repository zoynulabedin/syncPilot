import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  Prisma,
  type PrismaClient,
  type SyncJob,
  type SyncPolicy,
} from "@prisma/client";
import { z } from "zod";
import prisma from "../db.server";
import { DomainError } from "../domain/guards";
import { databaseNow } from "./database-clock.server";
import { locationSides, productSides, variantSides } from "../domain/sides";
import {
  NEW_OPERATIONS,
  NEW_WRITE_OPERATIONS,
  OLD_PLAN_OPERATIONS,
  holdsOnLostLease,
  isNewOperation,
  isNewWriteOperation,
  wouldWriteDelay,
} from "../domain/job-operations";
import { CLOSED_GATE_CODES, writeGates } from "../domain/write-gates";
import { closeJobWork } from "./job-cleanup.server";
import {
  assertCurrentPlan,
  assertWriteGates,
  buildSyncPreview,
  mutationErrors,
  retryDelay,
  sameValue,
  selectedValue,
  targetedFields,
  stableHash,
  SyncError,
  type CatalogRecords,
  type Json,
  type Mappings,
  type ProductRecord,
  type SyncChange,
  type VariantRecord,
} from "../domain/sync";
import {
  INVENTORY_LEVEL_QUERY,
  INVENTORY_SET,
  PRODUCT_UPDATE,
  RESOURCES_QUERY,
  SHOP_QUERY,
  VARIANT_UPDATE,
} from "../domain/sync-operations";
import {
  executeCatalogImport,
  enqueueSystemImport,
  productSchema,
  variantSchema,
} from "./catalog.server";
import { shopifyRequest } from "./shopify-client.server";
import { logger } from "./logger.server";
import { oldPathRefused } from "./pair-controls.server";
import {
  assertJobConsent,
  processAutomaticPreview,
} from "./automatic-sync.server";

type Database = PrismaClient | Prisma.TransactionClient;
const toJson = (value: unknown) => value as Prisma.InputJsonValue;
const LEASE_MS = 120_000;
const leaseFrom = (now: Date) => new Date(now.getTime() + LEASE_MS);
const workerIdentity = `${hostname()}:${process.pid}:${randomUUID()}`;
const changeSchema = z.object({
  kind: z.enum(["PRODUCT", "PRICE", "VARIANT", "INVENTORY", "HOLD"]),
  sourceId: z.string(),
  targetId: z.string().optional(),
  field: z.string().optional(),
  before: z.unknown().optional(),
  after: z.unknown().optional(),
  sourceProductId: z.string().optional(),
  targetProductId: z.string().optional(),
  sourceLocationId: z.string().optional(),
  targetLocationId: z.string().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
});
const payloadObject = (payload: Prisma.JsonValue | null) =>
  payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload
    : {};

async function policyContext(
  policyId: string,
  executing = false,
  db: Database = prisma,
) {
  const policy = await db.syncPolicy.findUnique({ where: { id: policyId } });
  if (!policy)
    throw new SyncError(
      "INVALID_INPUT",
      "The synchronization policy no longer exists.",
    );
  const workspace = await db.workspace.findUnique({
    where: { id: policy.workspaceId },
  });
  const connections = await db.shopConnection.findMany({
    where: {
      workspaceId: policy.workspaceId,
      status: "CONNECTED",
      uninstalledAt: null,
    },
  });
  if (
    workspace?.state !== "ACTIVE" ||
    connections.length !== 2 ||
    !connections.some((c) => c.shopDomain === policy.sourceShopDomain) ||
    !connections.some((c) => c.shopDomain === policy.targetShopDomain)
  )
    throw new SyncError(
      "NOT_PAIRED",
      "Both installations must be active members of this workspace.",
    );
  const pair = await db.storePair.findFirst({
    where: {
      workspaceId: policy.workspaceId,
      status: "VERIFIED",
      OR: [
        {
          sourceShop: policy.sourceShopDomain,
          targetShop: policy.targetShopDomain,
        },
        {
          sourceShop: policy.targetShopDomain,
          targetShop: policy.sourceShopDomain,
        },
      ],
    },
  });
  if (!pair)
    throw new SyncError(
      "NOT_PAIRED",
      "The two-store authorization was revoked.",
    );
  if (executing) {
    if (
      !policy.enabled ||
      policy.status !== "ACTIVE" ||
      !policy.approvedAt ||
      !policy.approvedBy
    )
      throw new SyncError(
        "POLICY_PAUSED",
        "This policy is not approved and active.",
      );
    await assertApprover(
      policy.approvedBy,
      policy.workspaceId,
      [policy.sourceShopDomain, policy.targetShopDomain],
      db,
    );
  }
  return { policy, connections, pair };
}
async function assertApprover(
  actorKey: string,
  workspaceId: string,
  shops: string[],
  db: Database = prisma,
) {
  const colon = actorKey.lastIndexOf(":");
  const shop = actorKey.slice(0, colon),
    userId = actorKey.slice(colon + 1);
  if (colon < 1 || !shops.includes(shop))
    throw new SyncError(
      "TENANT_DENIED",
      "Approval does not belong to this store pair.",
    );
  const member = await db.workspaceMember.findUnique({
    where: {
      workspaceId_shopDomain_userId: { workspaceId, shopDomain: shop, userId },
    },
  });
  if (!member || member.status !== "ACTIVE" || member.role !== "OWNER")
    throw new SyncError(
      "TENANT_DENIED",
      "The approving owner no longer has active workspace access.",
    );
}
export async function mappings(
  policy: SyncPolicy,
  db: Database = prisma,
): Promise<Mappings> {
  // Rows in either orientation, each read through its sides and turned to face this
  // policy. Only ACTIVE links and variant rows sync; the CHECK gives them both GIDs.
  const shops = [policy.sourceShopDomain, policy.targetShopDomain];
  const facing = {
    sourceShop: policy.sourceShopDomain,
    targetShop: policy.targetShopDomain,
  };
  const where = {
    workspaceId: policy.workspaceId,
    sourceShopDomain: { in: shops },
    targetShopDomain: { in: shops },
  };
  const [products, variants, locations] = await Promise.all([
    db.productMapping.findMany({ where: { ...where, state: "ACTIVE" } }),
    db.variantMapping.findMany({ where: { ...where, state: "ACTIVE" } }),
    db.locationMapping.findMany({ where }),
  ]);
  const distinct = <
    R extends { sourceShopDomain: string; targetShopDomain: string },
  >(
    rows: R[],
  ) => rows.filter((row) => row.sourceShopDomain !== row.targetShopDomain);
  return {
    products: distinct(products).flatMap((row) => {
      const sides = productSides(row, facing);
      return sides.A.productGid && sides.B.productGid
        ? [
            {
              id: row.id,
              sourceProductGid: sides.A.productGid,
              targetProductGid: sides.B.productGid,
              verifiedAt: row.verifiedAt,
            },
          ]
        : [];
    }),
    variants: distinct(variants).map((row) => {
      const sides = variantSides(row, facing);
      return {
        sourceVariantGid: sides.A.variantGid,
        targetVariantGid: sides.B.variantGid,
        sourceInventoryGid: sides.A.inventoryGid,
        targetInventoryGid: sides.B.inventoryGid,
        verifiedAt: row.verifiedAt,
      };
    }),
    locations: distinct(locations).map((row) => {
      const sides = locationSides(row, facing);
      return {
        sourceLocationGid: sides.A.locationGid,
        targetLocationGid: sides.B.locationGid,
        verifiedAt: row.verifiedAt,
      };
    }),
  };
}
async function importedState(
  shop: string,
  maps: Mappings,
  source: boolean,
): Promise<CatalogRecords> {
  // The last completed import, so an import in flight cannot block a comparison.
  const latest = await prisma.catalogSnapshot.findFirst({
    where: { shopDomain: shop, status: "COMPLETED" },
    orderBy: { startedAt: "desc" },
  });
  if (!latest)
    throw new SyncError(
      "IMPORT_REQUIRED",
      "Complete the latest catalog import for both stores before comparing.",
    );
  const productIds = maps.products.map((m) =>
    source ? m.sourceProductGid : m.targetProductGid,
  );
  const variantIds = maps.variants.map((m) =>
    source ? m.sourceVariantGid : m.targetVariantGid,
  );
  const locationIds = maps.locations.map((m) =>
    source ? m.sourceLocationGid : m.targetLocationGid,
  );
  const itemIds = maps.variants
    .map((m) => (source ? m.sourceInventoryGid : m.targetInventoryGid))
    .filter((id): id is string => !!id);
  const [connection, products, variants, locations, inventory] =
    await Promise.all([
      prisma.shopConnection.findUnique({ where: { shopDomain: shop } }),
      prisma.productSnapshot.findMany({
        where: { shopDomain: shop, productGid: { in: productIds } },
      }),
      prisma.variantSnapshot.findMany({
        where: { shopDomain: shop, variantGid: { in: variantIds } },
      }),
      prisma.locationSnapshot.findMany({
        where: { shopDomain: shop, locationGid: { in: locationIds } },
      }),
      prisma.inventorySnapshot.findMany({
        where: {
          shopDomain: shop,
          inventoryItemGid: { in: itemIds },
          locationGid: { in: locationIds },
        },
      }),
    ]);
  return {
    currency: connection?.currency ?? products[0]?.currency ?? null,
    products: products.map((p) => ({
      id: p.productGid,
      title: p.title,
      status: p.status,
      handle: p.handle,
      descriptionHtml: p.descriptionHtml,
      vendor: p.vendor,
      productType: p.productType,
      tags: p.tags,
      seo: productSchema.safeParse(p.data).data?.seo,
    })),
    variants: variants.map((v) => ({
      id: v.variantGid,
      product: { id: v.productGid },
      sku: v.sku,
      barcode: v.barcode,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      taxable: variantSchema.safeParse(v.data).data?.taxable,
      inventoryPolicy: variantSchema.safeParse(v.data).data?.inventoryPolicy,
      selectedOptions: Array.isArray(v.options)
        ? (v.options as { name: string; value: string }[])
        : [],
      inventoryItem: v.inventoryItemGid
        ? { id: v.inventoryItemGid, tracked: v.tracked }
        : null,
    })),
    locations: locations.map((l) => ({
      id: l.locationGid,
      name: l.name,
      isActive: l.isActive,
    })),
    inventory: inventory.map((l) => ({
      inventoryItemGid: l.inventoryItemGid,
      locationGid: l.locationGid,
      quantity: l.quantity,
    })),
  };
}
async function liveState(
  shop: string,
  maps: Mappings,
  source: boolean,
  inventoryEnabled: boolean,
  progress: () => Promise<void> = async () => {},
): Promise<CatalogRecords> {
  const { shop: info } = await shopifyRequest<{
    shop: { id: string; currencyCode: string };
  }>(shop, SHOP_QUERY);
  const records: CatalogRecords = {
    currency: info.currencyCode,
    products: [],
    variants: [],
    locations: [],
    inventory: [],
  };
  const ids = [
    ...new Set([
      ...maps.products.map((m) =>
        source ? m.sourceProductGid : m.targetProductGid,
      ),
      ...maps.variants.map((m) =>
        source ? m.sourceVariantGid : m.targetVariantGid,
      ),
      ...maps.locations.map((m) =>
        source ? m.sourceLocationGid : m.targetLocationGid,
      ),
    ]),
  ];
  for (let at = 0; at < ids.length; at += 100) {
    await progress();
    const { nodes } = await shopifyRequest<{ nodes: unknown[] }>(
      shop,
      RESOURCES_QUERY,
      { ids: ids.slice(at, at + 100) },
    );
    if (!Array.isArray(nodes))
      throw new SyncError(
        "PARTIAL_GRAPHQL_ERROR",
        "Shopify did not return resource nodes.",
      );
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      if ("descriptionHtml" in node)
        records.products.push(productSchema.parse(node));
      else if ("selectedOptions" in node)
        records.variants.push(variantSchema.parse(node));
      else if ("isActive" in node)
        records.locations.push(
          z
            .object({ id: z.string(), name: z.string(), isActive: z.boolean() })
            .parse(node),
        );
    }
  }
  if (inventoryEnabled) {
    const itemIds = [
      ...new Set(
        maps.variants
          .map((m) => (source ? m.sourceInventoryGid : m.targetInventoryGid))
          .filter((id): id is string => !!id),
      ),
    ];
    const locationIds = maps.locations.map((m) =>
      source ? m.sourceLocationGid : m.targetLocationGid,
    );
    for (const id of itemIds)
      for (const locationId of locationIds) {
        await progress();
        const level = await readLevel(shop, id, locationId);
        if (level)
          records.inventory.push({
            inventoryItemGid: id,
            locationGid: locationId,
            quantity: level.quantity,
          });
      }
  }
  return records;
}
async function readLevel(shop: string, id: string, locationId: string) {
  type Level = {
    inventoryItem: {
      id: string;
      tracked: boolean;
      inventoryLevel: {
        location: { id: string; isActive: boolean };
        quantities: { name: string; quantity: number }[];
      } | null;
    } | null;
  };
  const body = await shopifyRequest<Level>(shop, INVENTORY_LEVEL_QUERY, {
    id,
    locationId,
  });
  const item = body.inventoryItem,
    level = item?.inventoryLevel;
  const value = level?.quantities.find((q) => q.name === "available");
  if (
    !item?.tracked ||
    !level?.location.isActive ||
    !value ||
    !Number.isSafeInteger(value.quantity)
  )
    return null;
  return { quantity: value.quantity };
}

/** Used by authenticated control-plane services. Never grants caller authorization itself. */
export async function buildPreview(policyId: string) {
  const { policy } = await policyContext(policyId);
  const maps = await mappings(policy);
  const [source, target] = await Promise.all([
    importedState(policy.sourceShopDomain, maps, true),
    importedState(policy.targetShopDomain, maps, false),
  ]);
  return buildSyncPreview(policy, maps, source, target);
}
export async function buildLivePreview(
  policyId: string,
  progress: () => Promise<void> = async () => {},
) {
  const { policy } = await policyContext(policyId);
  const maps = await mappings(policy);
  const source = await liveState(
    policy.sourceShopDomain,
    maps,
    true,
    policy.syncInventory,
    progress,
  );
  const target = await liveState(
    policy.targetShopDomain,
    maps,
    false,
    policy.syncInventory,
    progress,
  );
  return buildSyncPreview(policy, maps, source, target);
}

async function renew(job: SyncJob, workerId: string) {
  const now = await databaseNow();
  const result = await prisma.syncJob.updateMany({
    where: {
      id: job.id,
      status: "RUNNING",
      leaseOwner: workerId,
      leaseUntil: { gt: now },
    },
    data: { leaseUntil: leaseFrom(now) },
  });
  if (result.count !== 1)
    throw new SyncError(
      "LEASE_LOST",
      "This job was cancelled or its worker lease expired.",
    );
  await prisma.workerHeartbeat.updateMany({
    where: { id: workerId },
    data: { seenAt: now, status: "RUNNING" },
  });
}
function groups(changes: SyncChange[]) {
  const grouped = new Map<string, SyncChange[]>();
  for (const change of changes) {
    if (!change.targetId || !change.field || change.kind === "HOLD")
      throw new SyncError(
        "INVALID_INPUT",
        "The approved plan contains an invalid or held change.",
      );
    const key = `${change.kind}:${change.targetId}:${change.targetLocationId ?? ""}`;
    grouped.set(key, [...(grouped.get(key) ?? []), change]);
  }
  return [...grouped.entries()];
}
async function readResource<T extends ProductRecord | VariantRecord>(
  shop: string,
  id: string,
  kind: "PRODUCT" | "PRICE" | "VARIANT",
) {
  const { nodes } = await shopifyRequest<{ nodes: unknown[] }>(
    shop,
    RESOURCES_QUERY,
    { ids: [id] },
  );
  const node = nodes?.[0];
  if (!node)
    throw new SyncError(
      "PRODUCT_NOT_FOUND",
      "A mapped resource was deleted or is no longer accessible.",
    );
  return (
    kind === "PRODUCT" ? productSchema.parse(node) : variantSchema.parse(node)
  ) as T;
}
function resourceValue(
  record: ProductRecord | VariantRecord,
  field: string,
): Json {
  const value = selectedValue(record, field);
  if (value === undefined)
    throw new SyncError(
      "INVALID_INPUT",
      "The selected field is not supported by this writer.",
    );
  return value;
}
async function executeGroup(
  policy: SyncPolicy,
  changes: SyncChange[],
  job: SyncJob,
  key: string,
  workerId: string,
) {
  const first = changes[0];
  if (!first || first.kind === "HOLD")
    throw new SyncError("INVALID_INPUT", "A held change cannot be executed.");
  const kind = first.kind;
  // An owner approved this exact plan, unless standing automatic consent queued it.
  const trigger = payloadObject(job.payload).consentId ? "automatic" : "owner";
  await renew(job, workerId);
  await prisma.$transaction(
    async (tx) => {
      const lock = await tx.$queryRaw<
        { locked: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(hashtext(${`stock:${policy.targetShopDomain}:${first.targetId}:${first.targetLocationId ?? ""}`})) AS locked`;
      if (!lock[0]?.locked)
        throw new SyncError(
          "RESOURCE_BUSY",
          "Another worker is changing this resource.",
          true,
        );
      const now = await databaseNow(tx);
      const current = await tx.syncJob.findFirst({
        where: {
          id: job.id,
          status: "RUNNING",
          leaseOwner: workerId,
          leaseUntil: { gt: now },
        },
      });
      if (!current)
        throw new SyncError(
          "LEASE_LOST",
          "This job was cancelled or its worker lease expired.",
        );
      await policyContext(policy.id, true, tx);
      await assertJobConsent(job, tx);
      const approval = await tx.syncPreview.findFirst({
        where: {
          id: job.previewId ?? "",
          policyId: policy.id,
          workspaceId: policy.workspaceId,
          status: "APPROVED",
          expiresAt: { gt: now },
        },
      });
      if (!approval?.approvedBy)
        throw new SyncError(
          "APPROVAL_REQUIRED",
          "The exact write approval expired or was revoked before this resource.",
        );
      await assertApprover(
        approval.approvedBy,
        policy.workspaceId,
        [policy.sourceShopDomain, policy.targetShopDomain],
        tx,
      );
      assertWriteGates(first.kind === "INVENTORY");
      // Check the exact mapping again after obtaining the single-writer resource lock.
      const maps = await mappings(policy, tx);
      if (
        first.kind === "PRODUCT" &&
        !maps.products.some(
          (m) =>
            m.verifiedAt &&
            m.sourceProductGid === first.sourceId &&
            m.targetProductGid === first.targetId,
        )
      )
        throw new SyncError(
          "MAPPING_MISSING",
          "Product mapping changed after preview.",
        );
      if (
        (first.kind === "PRICE" || first.kind === "VARIANT") &&
        !maps.variants.some(
          (m) =>
            m.verifiedAt &&
            m.sourceVariantGid === first.sourceId &&
            m.targetVariantGid === first.targetId,
        )
      )
        throw new SyncError(
          "MAPPING_MISSING",
          "Variant mapping changed after preview.",
        );
      if (
        first.kind === "INVENTORY" &&
        (!maps.variants.some(
          (m) =>
            m.verifiedAt &&
            m.sourceInventoryGid === first.sourceId &&
            m.targetInventoryGid === first.targetId,
        ) ||
          !maps.locations.some(
            (m) =>
              m.verifiedAt &&
              m.sourceLocationGid === first.sourceLocationId &&
              m.targetLocationGid === first.targetLocationId,
          ))
      )
        throw new SyncError(
          "MAPPING_MISSING",
          "Inventory or location mapping changed after preview.",
        );
      // Plain reads right before each mutation, consent included: a pause,
      // revocation or uninstall committed meanwhile refuses here, and none of
      // them waits for this transaction's Shopify calls.
      const verifyConsent = async () => {
        const checkedAt = await databaseNow(tx);
        const active = await tx.syncJob.findFirst({
          where: {
            id: job.id,
            status: "RUNNING",
            leaseOwner: workerId,
            leaseUntil: { gt: checkedAt },
          },
        });
        if (!active)
          throw new SyncError(
            "LEASE_LOST",
            "The job was cancelled or its worker lease expired.",
          );
        await policyContext(policy.id, true, tx);
        await assertJobConsent(job, tx);
        const exactApproval = await tx.syncPreview.findFirst({
          where: {
            id: job.previewId ?? "",
            policyId: policy.id,
            workspaceId: policy.workspaceId,
            status: "APPROVED",
            expiresAt: { gt: checkedAt },
          },
        });
        if (!exactApproval?.approvedBy)
          throw new SyncError(
            "APPROVAL_REQUIRED",
            "Approval was revoked or expired while reading Shopify state.",
          );
        await assertApprover(
          exactApproval.approvedBy,
          policy.workspaceId,
          [policy.sourceShopDomain, policy.targetShopDomain],
          tx,
        );
        assertWriteGates(kind === "INVENTORY");
      };
      let mutationStarted = false;
      try {
        if (kind === "INVENTORY") {
          const from = await readLevel(
            policy.sourceShopDomain,
            first.sourceId,
            first.sourceLocationId!,
          );
          const to = await readLevel(
            policy.targetShopDomain,
            first.targetId!,
            first.targetLocationId!,
          );
          if (!from || !to)
            throw new SyncError(
              "LOCATION_MISSING",
              "Both inventory items must remain tracked and stocked at active mapped locations.",
            );
          const desired = policy.allowNegative
            ? from.quantity - policy.buffer
            : Math.max(0, from.quantity - policy.buffer);
          if (desired !== first.after || to.quantity !== first.before)
            throw new SyncError(
              "STALE_QUANTITY",
              "Quantity changed after preview. Review a new comparison.",
            );
          const input = {
            name: "available",
            reason: "correction",
            referenceDocumentUri: `syncpilot://jobs/${job.id}`,
            quantities: [
              {
                inventoryItemId: first.targetId,
                locationId: first.targetLocationId,
                quantity: first.after,
                changeFromQuantity: first.before,
              },
            ],
          };
          await verifyConsent();
          mutationStarted = true;
          const result = await shopifyRequest<{
            inventorySetQuantities: unknown;
          }>(
            policy.targetShopDomain,
            INVENTORY_SET,
            { input, idempotencyKey: `syncpilot:${job.id}:${key}` },
            { write: true, inventory: true, trigger },
          );
          mutationErrors(result.inventorySetQuantities);
          const observed = await readLevel(
            policy.targetShopDomain,
            first.targetId!,
            first.targetLocationId!,
          );
          if (observed?.quantity !== first.after)
            throw new SyncError(
              "VERIFICATION_FAILED",
              "Inventory changed during verification. Review live stock before any repair.",
              false,
              true,
            );
        } else {
          const source = await readResource(
            policy.sourceShopDomain,
            first.sourceId,
            kind,
          );
          const target = await readResource(
            policy.targetShopDomain,
            first.targetId!,
            kind,
          );
          for (const change of changes)
            if (
              !sameValue(resourceValue(source, change.field!), change.after) ||
              !sameValue(resourceValue(target, change.field!), change.before)
            )
              throw new SyncError(
                "STALE_PREVIEW",
                "A selected source or destination field changed after preview.",
              );
          const fields = targetedFields(kind, changes);
          await verifyConsent();
          mutationStarted = true;
          if (kind === "PRODUCT") {
            const result = await shopifyRequest<{ productUpdate: unknown }>(
              policy.targetShopDomain,
              PRODUCT_UPDATE,
              { product: { id: first.targetId, ...fields } },
              { write: true, trigger },
            );
            mutationErrors(result.productUpdate);
          } else {
            if (
              (source as VariantRecord).product.id !== first.sourceProductId ||
              (target as VariantRecord).product.id !== first.targetProductId
            )
              throw new SyncError(
                "VARIANT_MISMATCH",
                "Variant parent identity changed.",
              );
            const result = await shopifyRequest<{
              productVariantsBulkUpdate: unknown;
            }>(
              policy.targetShopDomain,
              VARIANT_UPDATE,
              {
                productId: first.targetProductId,
                variants: [{ id: first.targetId, ...fields }],
              },
              { write: true, trigger },
            );
            mutationErrors(result.productVariantsBulkUpdate);
          }
          const observed = await readResource(
            policy.targetShopDomain,
            first.targetId!,
            kind,
          );
          if (
            changes.some(
              (change) =>
                !sameValue(
                  resourceValue(observed, change.field!),
                  change.after,
                ),
            )
          )
            throw new SyncError(
              "VERIFICATION_FAILED",
              "Shopify did not retain the approved field values. Review the current destination.",
              false,
              true,
            );
        }
        const payload = payloadObject(current.payload);
        const completed = Array.isArray(payload.completedGroups)
          ? payload.completedGroups.filter(
              (s): s is string => typeof s === "string",
            )
          : [];
        const fenced = await tx.syncJob.updateMany({
          where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
          data: {
            payload: toJson({
              ...payload,
              completedGroups: [...new Set([...completed, key])],
            }),
            leaseUntil: leaseFrom(await databaseNow(tx)),
          },
        });
        if (fenced.count !== 1)
          throw new SyncError(
            "LEASE_LOST",
            "The job was cancelled while Shopify was processing it.",
            false,
            true,
          );
        await tx.auditEvent.create({
          data: {
            workspaceId: policy.workspaceId,
            shopDomain: policy.targetShopDomain,
            actor: `worker:${workerId}`,
            action: "SYNC_RESOURCE_APPLIED",
            resourceType: first.kind,
            resourceId: first.targetId,
            details: {
              jobId: job.id,
              fields: changes.map((c) => c.field!),
              idempotencyKey: job.idempotencyKey,
            },
          },
        });
      } catch (error) {
        if (error instanceof SyncError) throw error;
        throw new SyncError(
          mutationStarted ? "UNKNOWN_OUTCOME" : "INVALID_INPUT",
          mutationStarted
            ? "A write may have completed before persistence failed. Inspect live state and approve a fresh comparison."
            : "The resource could not be validated.",
          false,
          mutationStarted,
        );
      }
    },
    { timeout: 90_000, maxWait: 5000 },
  );
}

/** The old path refuses a pair whose two-way automation is not OFF (WPAS-v2 section 6). */
async function refuseTwoWayPair(workspaceId: string) {
  if (await oldPathRefused(prisma, workspaceId))
    throw new SyncError(
      "AUTOMATION_ON",
      "Automatic two-way sync is set up for this pair; a one-way plan would undo a sale.",
    );
}

async function applyPreview(job: SyncJob, workerId: string) {
  await assertJobConsent(job);
  await refuseTwoWayPair(job.workspaceId);
  const previewId = job.previewId ?? payloadObject(job.payload).previewId;
  if (typeof previewId !== "string")
    throw new SyncError(
      "INVALID_INPUT",
      "Write job has no approved comparison.",
    );
  const preview = await prisma.syncPreview.findUnique({
    where: { id: previewId },
  });
  const { policy } = await policyContext(job.policyId, true);
  if (
    !preview ||
    preview.policyId !== policy.id ||
    preview.workspaceId !== job.workspaceId ||
    preview.status !== "APPROVED" ||
    !preview.approvedBy ||
    !preview.approvedAt ||
    preview.expiresAt <= (await databaseNow())
  )
    throw new SyncError(
      "APPROVAL_REQUIRED",
      "This comparison has expired or its approval was revoked.",
    );
  await assertApprover(preview.approvedBy, policy.workspaceId, [
    policy.sourceShopDomain,
    policy.targetShopDomain,
  ]);
  const changes = z
    .array(changeSchema)
    .min(1)
    .max(1000)
    .parse(preview.changes) as SyncChange[];
  if (changes.some((c) => c.kind === "HOLD"))
    throw new SyncError(
      "APPROVAL_REQUIRED",
      "Held changes cannot be executed.",
    );
  assertWriteGates(changes.some((c) => c.kind === "INVENTORY"));
  const live = await buildLivePreview(policy.id, () => renew(job, workerId));
  assertCurrentPlan(preview, live);
  if (stableHash(preview.changes) !== stableHash(live.changes))
    throw new SyncError(
      "STALE_PREVIEW",
      "The exact proposed changes no longer match live Shopify state.",
    );
  for (const [key, batch] of groups(changes)) {
    await refuseTwoWayPair(job.workspaceId);
    await executeGroup(policy, batch, job, key, workerId);
  }
  await prisma.syncPreview.update({
    where: { id: preview.id },
    data: { status: "APPLIED" },
  });
  await enqueueSystemImport(policy.targetShopDomain, `applied:${job.id}`);
}

async function reconcile(job: SyncJob, workerId: string) {
  const { policy } = await policyContext(job.policyId);
  const payload = payloadObject(job.payload);
  let runId = typeof payload.runId === "string" ? payload.runId : undefined;
  if (!runId) {
    const run = await prisma.reconciliationRun.create({
      data: {
        workspaceId: policy.workspaceId,
        policyId: policy.id,
        createdBy: "system",
      },
    });
    runId = run.id;
    await prisma.syncJob.update({
      where: { id: job.id },
      data: { payload: toJson({ ...payload, runId }) },
    });
  }
  const run = await prisma.reconciliationRun.findUnique({
    where: { id: runId },
  });
  if (
    !run ||
    run.workspaceId !== policy.workspaceId ||
    run.policyId !== policy.id
  )
    throw new SyncError(
      "TENANT_DENIED",
      "Reconciliation run does not belong to this policy.",
    );
  await prisma.reconciliationRun.update({
    where: { id: runId },
    data: { status: "RUNNING" },
  });
  const preview = await buildLivePreview(policy.id, () => renew(job, workerId));
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    await tx.reconciliationRun.update({
      where: { id: runId },
      data: {
        status: "COMPLETED",
        findings: toJson(preview.changes),
        total: preview.changes.length,
        drifted: preview.changes.filter((c) => c.kind !== "HOLD").length,
        completedAt: now,
      },
    });
    const existing = await tx.syncPreview.findFirst({
      where: {
        policyId: policy.id,
        workspaceId: policy.workspaceId,
        status: "PENDING",
        sourceHash: preview.sourceHash,
        targetHash: preview.targetHash,
        expiresAt: { gt: now },
      },
    });
    if (preview.changes.length && !existing)
      await tx.syncPreview.create({
        data: {
          workspaceId: policy.workspaceId,
          policyId: policy.id,
          createdBy: "system",
          sourceHash: preview.sourceHash,
          targetHash: preview.targetHash,
          changes: toJson(preview.changes),
          expiresAt: new Date(now.getTime() + 15 * 60_000),
        },
      });
    for (const hold of preview.changes.filter((c) => c.kind === "HOLD")) {
      const conflict = await tx.syncConflict.findFirst({
        where: {
          workspaceId: policy.workspaceId,
          policyId: policy.id,
          resourceId: hold.sourceId,
          code: hold.code,
          status: "OPEN",
        },
      });
      if (!conflict)
        await tx.syncConflict.create({
          data: {
            workspaceId: policy.workspaceId,
            policyId: policy.id,
            jobId: job.id,
            code: hold.code ?? "INVALID_INPUT",
            resourceId: hold.sourceId,
            field: hold.field,
            details: toJson({
              message:
                hold.message ?? "Review this mapping before synchronizing.",
            }),
          },
        });
    }
  });
}

async function recoverExpiredLeases() {
  const now = await databaseNow();
  const expired = await prisma.syncJob.findMany({
    where: { status: "RUNNING", leaseUntil: { lt: now } },
    take: 50,
  });
  for (const job of expired) {
    // An approved plan is held for a person; every other operation resumes from state.
    const writes = holdsOnLostLease(job.operation);
    await prisma.$transaction(async (tx) => {
      const changed = await tx.syncJob.updateMany({
        where: {
          id: job.id,
          status: "RUNNING",
          leaseUntil: { lt: now },
        },
        data: {
          status: writes ? "HELD" : "RETRY",
          leaseUntil: null,
          leaseOwner: null,
          availableAt: now,
          lastError: writes
            ? "UNKNOWN_OUTCOME: Worker stopped during an approved write. Inspect current state and approve a fresh comparison."
            : "WORKER_RESTART: Resuming the last persisted checkpoint.",
        },
      });
      if (!changed.count) return;
      if (writes) {
        if (job.previewId)
          await tx.syncPreview.updateMany({
            where: { id: job.previewId, status: "APPROVED" },
            data: { status: "HELD" },
          });
        await tx.syncConflict.create({
          data: {
            workspaceId: job.workspaceId,
            policyId: job.policyId,
            jobId: job.id,
            code: "UNKNOWN_OUTCOME",
            details: {
              message:
                "Worker stopped during a write. Compare live state before creating a new approval.",
            },
          },
        });
      }
      await tx.syncAttempt.updateMany({
        where: { jobId: job.id, status: "RUNNING" },
        data: {
          status: writes ? "HELD" : "INTERRUPTED",
          errorCode: "WORKER_RESTART",
          completedAt: now,
        },
      });
    });
  }
}

const NEW_OPS_SQL = Prisma.join([...NEW_OPERATIONS]);
const NEW_WRITES_SQL = Prisma.join([...NEW_WRITE_OPERATIONS]);
const OLD_PLAN_SQL = Prisma.join([...OLD_PLAN_OPERATIONS]);

/**
 * Takes the next job: lowest lane first, then the oldest due (WPAS-v2 section 6). A job
 * whose link already has one running waits, so one link's passes, copies and deletes
 * run strictly one at a time. One import or old-path job per shop runs at a time, as
 * before; the new operations are not held behind them. The old plan path runs only on
 * a pair whose automation is OFF or absent, and every run-mode gated job only in run
 * mode for its trigger (section 9, jobMode in app/domain/run-mode.ts), so a job outside
 * it stays PENDING and spends no attempt. Such a job also waits while either of its
 * stores is in the stock lane's backoff: work touching an unreachable store waits.
 */
async function claimJob(workerId: string) {
  const switches = writeGates();
  try {
    return await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { id: string; sourceShop: string; operation: string }[]
      >`SELECT j.id, j."sourceShop", j.operation FROM "SyncJob" j
        LEFT JOIN LATERAL (
          SELECT a.status, a."pauseReason", a."pausedFrom", a."pausedAt"
          FROM "PairAutomation" a
          JOIN "StorePair" p ON p.id = a."storePairId" AND p.status = 'VERIFIED'
          WHERE a."workspaceId" = j."workspaceId"
          ORDER BY a."updatedAt" DESC LIMIT 1
        ) pa ON true
        WHERE j.status IN ('PENDING','RETRY')
          AND j."availableAt" <= (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)
          AND j.attempts < j."maxAttempts"
          AND (j."linkId" IS NULL OR NOT EXISTS (
            SELECT 1 FROM "SyncJob" r WHERE r."linkId" = j."linkId" AND r.status = 'RUNNING'))
          AND (j.operation IN (${NEW_OPS_SQL}) OR NOT EXISTS (
            SELECT 1 FROM "SyncJob" running WHERE running.status = 'RUNNING'
              AND running."sourceShop" = j."sourceShop" AND running."leaseUntil" > NOW()
              AND running.operation NOT IN (${NEW_OPS_SQL})))
          AND (j.operation NOT IN (${OLD_PLAN_SQL}) OR pa.status IS NULL OR pa.status = 'OFF')
          AND (
            NOT (j."linkId" IS NOT NULL OR j.operation IN (${NEW_WRITES_SQL}) OR j.operation = 'CATALOG_SWEEP')
            OR pa.status = 'OBSERVING'
            OR (
              (pa.status = 'ON' OR (pa.status = 'PAUSED' AND pa."pauseReason" = 'OWNER' AND pa."pausedFrom" = 'ON'))
              AND NOT (j.operation IN (${NEW_WRITES_SQL}) AND NOT ${switches.SYNC})
              AND (
                (pa.status = 'ON' AND ${switches.AUTOMATIC})
                OR (j.payload->>'trigger' = 'owner' AND (
                  pa.status = 'ON'
                  OR (CASE WHEN j.payload->>'ownerAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                    THEN ((j.payload->>'ownerAt')::timestamptz AT TIME ZONE 'UTC') END) > pa."pausedAt"
                ))
              )
            )
          )
          AND NOT (
            (j."linkId" IS NOT NULL OR j.operation IN (${NEW_WRITES_SQL}) OR j.operation = 'CATALOG_SWEEP')
            AND EXISTS (SELECT 1 FROM "ShopStockHealth" h
              WHERE h."shopDomain" IN (j."sourceShop", j."targetShop")
                AND h."nextTryAt" > (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3)))
        ORDER BY j.lane, j."availableAt", j."createdAt"
        FOR UPDATE OF j SKIP LOCKED LIMIT 1`;
      const row = rows[0];
      if (!row) return null;
      const now = await databaseNow(tx);
      if (!isNewOperation(row.operation)) {
        const locked = await tx.$queryRaw<
          { locked: boolean }[]
        >`SELECT pg_try_advisory_xact_lock(hashtext(${`claim:${row.sourceShop}`})) AS locked`;
        if (!locked[0]?.locked) return null;
        if (
          await tx.syncJob.count({
            where: {
              sourceShop: row.sourceShop,
              status: "RUNNING",
              leaseUntil: { gt: now },
              operation: { notIn: [...NEW_OPERATIONS] },
            },
          })
        )
          return null;
      }
      const job = await tx.syncJob.update({
        where: { id: row.id },
        data: {
          status: "RUNNING",
          attempts: { increment: 1 },
          leaseOwner: workerId,
          leaseUntil: leaseFrom(now),
          startedAt: now,
          lastError: null,
        },
      });
      await tx.syncAttempt.create({
        data: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
      });
      return job;
    });
  } catch (error) {
    // The one-running-per-link index is the backstop: losing that race claims nothing.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
      return null;
    throw error;
  }
}
function safeFailure(error: unknown) {
  if (error instanceof SyncError) return error;
  if (error instanceof DomainError)
    return new SyncError(error.code, error.message);
  if (error instanceof z.ZodError)
    return new SyncError(
      "INVALID_INPUT",
      "The saved job or Shopify response did not match its required schema.",
    );
  return new SyncError(
    "UNKNOWN",
    "The worker could not safely complete this operation. Review diagnostics before retrying.",
  );
}

/** The automation of the workspace's verified pair, which the claim joined. */
async function automationOf(tx: Prisma.TransactionClient, workspaceId: string) {
  if (!workspaceId) return null;
  return tx.pairAutomation.findFirst({
    where: {
      workspaceId,
      storePairId: {
        in: (
          await tx.storePair.findMany({
            where: { workspaceId, status: "VERIFIED" },
            select: { id: true },
          })
        ).map((pair) => pair.id),
      },
    },
    orderBy: { updatedAt: "desc" },
  });
}

/**
 * Run mode without writing mode, or a closed switch: the job stops right before its
 * mutation (WPAS-v2 section 6). WOULD_WRITE is recorded once per job and version on its
 * attempt row, where Activity reads it. While the pair is ON the job then waits 60 s,
 * doubling to 5 minutes, with one more attempt allowed, so a closed gate never
 * dead-letters it; in OBSERVING it ends there.
 */
export async function stopBeforeWrite(
  job: SyncJob,
  workerId: string,
  wouldWrite: Prisma.InputJsonObject,
  version = "",
) {
  return prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const pair = await automationOf(tx, job.workspaceId);
    const ends = pair?.status === "OBSERVING";
    const [stops, recorded] = await Promise.all([
      tx.syncAttempt.count({ where: { jobId: job.id, status: "WAITING" } }),
      tx.syncAttempt.count({
        where: {
          jobId: job.id,
          errorCode: "WOULD_WRITE",
          details: { path: ["version"], equals: version },
        },
      }),
    ]);
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
      data: ends
        ? {
            status: "SUCCEEDED",
            completedAt: now,
            leaseOwner: null,
            leaseUntil: null,
            lastError: null,
          }
        : {
            status: "PENDING",
            availableAt: new Date(now.getTime() + wouldWriteDelay(stops)),
            maxAttempts: { increment: 1 },
            leaseOwner: null,
            leaseUntil: null,
            lastError:
              "WOULD_WRITE: Waiting for writing mode or a write switch.",
          },
    });
    if (!fenced.count) return false;
    await tx.syncAttempt.updateMany({
      where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
      data: {
        status: ends ? "SUCCEEDED" : "WAITING",
        completedAt: now,
        ...(recorded
          ? {}
          : { errorCode: "WOULD_WRITE", details: { version, wouldWrite } }),
      },
    });
    return true;
  });
}

async function failJob(job: SyncJob, workerId: string, error: unknown) {
  const failure = safeFailure(error);
  // A closed switch never dead-letters a state-based writer: it waits for the switch.
  if (
    isNewWriteOperation(job.operation) &&
    CLOSED_GATE_CODES.has(failure.code)
  ) {
    await stopBeforeWrite(job, workerId, {
      code: failure.code,
      message: failure.message,
    });
    return;
  }
  // THROTTLED and 429 spend no attempt: backing off 1, 2, 4, 8 s would dead-letter in
  // about 15 s. The wait is Shopify's, from Retry-After or throttleStatus.
  const throttled = failure.code === "THROTTLED";
  const retry =
    throttled ||
    (failure.retryable && !failure.uncertain && job.attempts < job.maxAttempts);
  const held =
    !throttled &&
    (failure.uncertain ||
      (!failure.retryable && holdsOnLostLease(job.operation)));
  const status = retry ? "RETRY" : held ? "HELD" : "DEAD_LETTER";
  const message = `${failure.code}: ${failure.message}`;
  const delay = throttled
    ? Math.max(1000, failure.retryAfterMs ?? retryDelay(job.attempts))
    : retryDelay(job.attempts);
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
      data: {
        status,
        lastError: message,
        leaseOwner: null,
        leaseUntil: null,
        availableAt: new Date(now.getTime() + delay),
        ...(throttled ? { maxAttempts: { increment: 1 } } : {}),
        ...(retry ? {} : { completedAt: now }),
      },
    });
    if (!fenced.count) {
      // Cancelled while it ran: close what this attempt left open. A job another
      // worker holds, or one recovered for a retry, keeps its snapshot and run.
      const current = await tx.syncJob.findUnique({ where: { id: job.id } });
      if (current?.status === "CANCELLED")
        await closeJobWork(tx, [current], "CANCELLED");
      else
        await tx.syncAttempt.updateMany({
          where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
          data: {
            status: "INTERRUPTED",
            errorCode: failure.code,
            completedAt: now,
          },
        });
      return;
    }
    await tx.syncAttempt.updateMany({
      where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
      data: {
        status,
        errorCode: failure.code,
        details: { message: failure.message },
        completedAt: now,
      },
    });
    if (job.operation === "CATALOG_IMPORT") {
      const current = await tx.syncJob.findUniqueOrThrow({
        where: { id: job.id },
      });
      const snapshotId = payloadObject(current.payload).snapshotId;
      if (typeof snapshotId === "string")
        await tx.catalogSnapshot.updateMany({
          where: { id: snapshotId, shopDomain: job.sourceShop },
          data: { status: retry ? "RUNNING" : "FAILED", lastError: message },
        });
    }
    if (job.operation === "RECONCILE") {
      const current = await tx.syncJob.findUniqueOrThrow({
        where: { id: job.id },
      });
      const runId = payloadObject(current.payload).runId;
      if (typeof runId === "string")
        await tx.reconciliationRun.updateMany({
          where: { id: runId, workspaceId: job.workspaceId },
          data: {
            status: retry ? "PENDING" : "FAILED",
            findings: { code: failure.code, message: failure.message },
          },
        });
    }
    if (held) {
      if (job.previewId)
        await tx.syncPreview.updateMany({
          where: { id: job.previewId, status: "APPROVED" },
          data: { status: "HELD" },
        });
      await tx.syncConflict.create({
        data: {
          workspaceId: job.workspaceId,
          policyId: job.policyId,
          jobId: job.id,
          code: failure.code,
          details: { message: failure.message },
        },
      });
    }
  });
  logger.warn(
    { jobId: job.id, code: failure.code, status, attempt: job.attempts },
    "Sync worker operation did not complete",
  );
}

/**
 * Queues a job under its key. A key that ended CANCELLED or DEAD_LETTER is requeued in
 * place, PENDING with five more attempts, as retryJob does; it is never inserted twice,
 * and a key still queued, running or succeeded is left alone (WPAS-v2 section 6).
 */
export async function queueJob(
  tx: Prisma.TransactionClient,
  job: {
    idempotencyKey: string;
    workspaceId: string;
    operation: string;
    sourceShop: string;
    targetShop: string;
    lane: number;
    linkId?: string | null;
    payload?: Prisma.InputJsonObject;
    availableAt?: Date;
  },
) {
  const existing = await tx.syncJob.findUnique({
    where: { idempotencyKey: job.idempotencyKey },
  });
  if (!existing)
    return tx.syncJob.create({
      data: {
        idempotencyKey: job.idempotencyKey,
        workspaceId: job.workspaceId,
        policyId: "",
        operation: job.operation,
        sourceShop: job.sourceShop,
        targetShop: job.targetShop,
        lane: job.lane,
        linkId: job.linkId ?? null,
        payload: job.payload,
        ...(job.availableAt ? { availableAt: job.availableAt } : {}),
      },
    });
  if (existing.status !== "CANCELLED" && existing.status !== "DEAD_LETTER")
    return existing;
  return tx.syncJob.update({
    where: { id: existing.id },
    data: {
      status: "PENDING",
      availableAt: job.availableAt ?? (await databaseNow(tx)),
      leaseUntil: null,
      leaseOwner: null,
      lastError: null,
      completedAt: null,
      maxAttempts: existing.attempts + 5,
      ...(job.payload ? { payload: job.payload } : {}),
    },
  });
}

/**
 * Where the two-way sync's operations (section 6) plug in as later packages build
 * them. Each re-checks its own state, and stops before a mutation without writing mode
 * through stopBeforeWrite. An operation with no handler is refused as unsupported.
 */
export type JobHandler = (
  job: SyncJob,
  renewLease: () => Promise<void>,
  workerId: string,
) => Promise<void | typeof STOPPED>;
/** What a handler returns after stopBeforeWrite has rescheduled or ended its job. */
export const STOPPED = "STOPPED" as const;
export const jobHandlers: Partial<Record<string, JobHandler>> = {};

/**
 * One bounded polling iteration of the job loop. Webhook intake runs in the worker's
 * other loop (runIntakeOnce), so a long import cannot delay a sale's signal.
 */
export async function runWorkerOnce(workerId = workerIdentity) {
  await prisma.workerHeartbeat.upsert({
    where: { id: workerId },
    create: { id: workerId, status: "RUNNING" },
    update: { seenAt: await databaseNow(), status: "RUNNING" },
  });
  await recoverExpiredLeases();
  const job = await claimJob(workerId);
  if (!job) return { processed: false };
  try {
    if (job.operation === "CATALOG_IMPORT") {
      const payload = payloadObject(job.payload),
        id = payload.snapshotId;
      if (typeof id !== "string" || job.sourceShop !== job.targetShop)
        throw new SyncError(
          "INVALID_INPUT",
          "Catalog job identity is invalid.",
        );
      if (
        typeof payload.requestedShop === "string" &&
        payload.requestedShop !== job.sourceShop
      ) {
        const connection = await prisma.shopConnection.findUnique({
          where: { shopDomain: payload.requestedShop },
        });
        if (
          !connection?.workspaceId ||
          connection.workspaceId !== job.workspaceId
        )
          throw new SyncError(
            "TENANT_DENIED",
            "The requesting shop is no longer paired.",
          );
        const target = await prisma.shopConnection.findUnique({
          where: { shopDomain: job.sourceShop },
        });
        const pair = await prisma.storePair.findFirst({
          where: {
            workspaceId: job.workspaceId,
            status: "VERIFIED",
            OR: [
              { sourceShop: payload.requestedShop, targetShop: job.sourceShop },
              { sourceShop: job.sourceShop, targetShop: payload.requestedShop },
            ],
          },
        });
        if (target?.workspaceId !== job.workspaceId || !pair)
          throw new SyncError(
            "NOT_PAIRED",
            "Catalog authorization was revoked.",
          );
      }
      await executeCatalogImport(
        id,
        job.sourceShop,
        () => renew(job, workerId),
        { skipStock: payload.skipStock === true },
      );
    } else if (job.operation === "AUTO_PREVIEW")
      await processAutomaticPreview(job, () => renew(job, workerId));
    else if (job.operation === "APPLY_PREVIEW")
      await applyPreview(job, workerId);
    else if (job.operation === "RECONCILE") await reconcile(job, workerId);
    else if (jobHandlers[job.operation]) {
      const handled = await jobHandlers[job.operation]!(
        job,
        () => renew(job, workerId),
        workerId,
      );
      // stopBeforeWrite already decided this job's state.
      if (handled === STOPPED)
        return { processed: true, jobId: job.id, status: STOPPED };
    } else
      throw new SyncError(
        "INVALID_INPUT",
        "This job operation is not supported.",
      );
    await prisma.$transaction(async (tx) => {
      const fenced = await tx.syncJob.updateMany({
        where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
        data: {
          status: "SUCCEEDED",
          completedAt: new Date(),
          leaseOwner: null,
          leaseUntil: null,
          lastError: null,
        },
      });
      if (!fenced.count)
        throw new SyncError(
          "LEASE_LOST",
          "Job lease changed before completion.",
        );
      await tx.syncAttempt.updateMany({
        where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
        data: { status: "SUCCEEDED", completedAt: new Date() },
      });
    });
    return { processed: true, jobId: job.id, status: "SUCCEEDED" };
  } catch (error) {
    await failJob(job, workerId, error);
    return { processed: true, jobId: job.id, status: "FAILED" };
  }
}

/** Schedule comparisons only. Repair always requires a separate, exact preview approval. */
export async function scheduleReconciliations(at?: Date) {
  const now = at ?? (await databaseNow());
  const policies = await prisma.syncPolicy.findMany({
    where: { enabled: true, status: "ACTIVE" },
    take: 1000,
  });
  let queued = 0;
  for (const policy of policies) {
    const slot = Math.floor(
      now.getTime() / (Math.max(5, policy.reconciliationMinutes) * 60_000),
    );
    const key = `scheduled:${policy.id}:${slot}`;
    try {
      await policyContext(policy.id);
      await prisma.syncJob.upsert({
        where: { idempotencyKey: key },
        create: {
          workspaceId: policy.workspaceId,
          policyId: policy.id,
          sourceShop: policy.sourceShopDomain,
          targetShop: policy.targetShopDomain,
          operation: "RECONCILE",
          idempotencyKey: key,
        },
        update: {},
      });
      queued++;
    } catch (error) {
      const failure = safeFailure(error);
      logger.warn(
        { policyId: policy.id, code: failure.code },
        "Scheduled comparison is paused",
      );
    }
  }
  await prisma.syncPreview.updateMany({
    where: { status: "PENDING", expiresAt: { lte: now } },
    data: { status: "EXPIRED" },
  });
  return queued;
}
