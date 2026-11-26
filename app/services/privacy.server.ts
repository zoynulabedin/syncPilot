import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { normalizeShop } from "../domain/guards";
import { databaseNow } from "./database-clock.server";

export const PRIVACY_TOPICS = [
  "SHOP_REDACT",
  "CUSTOMERS_REDACT",
  "CUSTOMERS_DATA_REQUEST",
];
/**
 * Shopify sends shop/redact 48 hours after an uninstall and allows 30 days to act
 * on it. Erasure cannot be undone, and neither delivery's headers are signed, so
 * captured bodies replayed together must not erase a live store in one worker
 * cycle. A request waits out the same 48 hours from the uninstall recorded here,
 * and a reinstall in that time holds it for review.
 */
const ERASURE_HOLD_MS = 48 * 3_600_000;
const erasureCutoff = (now: Date) => new Date(now.getTime() - ERASURE_HOLD_MS);

/** Call only with the topic/shop returned by Shopify's webhook authenticator. Never persist its payload. */
export async function receivePrivacyRequest(
  shopDomain: string,
  topic: string,
  deliveryId: string,
) {
  const shop = normalizeShop(shopDomain);
  if (!PRIVACY_TOPICS.includes(topic) || !deliveryId || deliveryId.length > 200)
    throw new Response("Invalid privacy delivery", { status: 400 });
  const customerRequest = topic !== "SHOP_REDACT";
  const deliveryKey = createHash("sha256")
    .update(`${shop}:${deliveryId}`)
    .digest("hex");
  await prisma.privacyRequest.createMany({
    data: {
      deliveryKey,
      shopDomain: shop,
      topic,
      ...(customerRequest
        ? {
            status: "COMPLETED",
            outcome: "NO_CUSTOMER_DATA_STORED",
            completedAt: new Date(),
          }
        : {}),
    },
    skipDuplicates: true,
  });
  return prisma.privacyRequest.findUniqueOrThrow({ where: { deliveryKey } });
}

/**
 * Every model, by how erasure empties it for one store. A test walks Prisma's data model
 * and fails on any model listed nowhere, so a new table cannot be left behind. The new
 * tables hold product data and no customer data; Workspace relations are Restrict, so
 * the plain-id ones are deleted by hand, before the mapping deletes.
 */
export const ERASURE_COVERAGE = {
  byWorkspace: [
    "Workspace",
    "WorkspaceMember",
    "StorePair",
    "SyncPolicy",
    "ProductMapping",
    "VariantMapping",
    "LocationMapping",
    "SyncJob",
    "SyncConflict",
    "SyncPreview",
    "ReconciliationRun",
    "NotificationSetting",
    "AutomaticConsent",
    "StockPool",
    "AuditEvent",
    "PairAutomation",
    "StockKey",
    "StockOp",
    "StockEvent",
    "DirtyResource",
    "SkuClaim",
    "GuardCounter",
    "FirstCopyRun",
    "ProductArchive",
  ],
  byShop: [
    "ShopConnection",
    "Session",
    "StorePairingRequest",
    "CatalogSnapshot",
    "ProductSnapshot",
    "VariantSnapshot",
    "LocationSnapshot",
    "InventorySnapshot",
    "CatalogOperation",
    "WebhookEvent",
    "ShopStockHealth",
  ],
  byCascade: {
    StockKeySide: "StockKey",
    LinkSide: "ProductMapping",
    MediaLink: "ProductMapping",
    WriteIntent: "ProductMapping",
    SyncAttempt: "SyncJob",
    StockAllocation: "StockPool",
    StockReservation: "StockPool",
    StockLedgerOperation: "StockPool",
    OperationalAlert: "Workspace",
    NotificationDelivery: "Workspace",
  },
  /** Kept: no store data, or the request's own receipt with its store removed. */
  kept: ["PrivacyRequest", "RequestRateLimit", "WorkerHeartbeat"],
} as const;

/** Rows deleted outside the erasure transaction, in batches, so it fits in 30 s. */
const ERASURE_BATCH = 1000;

type Eligibility =
  | { kind: "SKIP" }
  | { kind: "HOLD" }
  | { kind: "ERASE"; shop: string; ids: string[] };

/**
 * Whether this request may erase now, and every workspace the store ever belonged to.
 * Uninstall detaches connections, so historical references are found too.
 */
async function eligibility(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<Eligibility> {
  const request = await tx.privacyRequest.findUnique({ where: { id } });
  if (
    !request ||
    request.status !== "PENDING" ||
    !request.shopDomain ||
    request.topic !== "SHOP_REDACT"
  )
    return { kind: "SKIP" };
  const shop = request.shopDomain;
  const connection = await tx.shopConnection.findUnique({
    where: { shopDomain: shop },
  });
  if (
    connection &&
    (connection.status !== "UNINSTALLED" ||
      !connection.uninstalledAt ||
      connection.uninstalledAt > request.receivedAt)
  )
    return { kind: "HOLD" };
  if (
    connection?.uninstalledAt &&
    connection.uninstalledAt > erasureCutoff(await databaseNow(tx))
  )
    return { kind: "SKIP" };
  const either = {
    OR: [{ sourceShopDomain: shop }, { targetShopDomain: shop }],
  };
  const distinct = {
    select: { workspaceId: true },
    distinct: "workspaceId",
  } as const;
  const found = await Promise.all([
    tx.workspaceMember.findMany({ where: { shopDomain: shop }, ...distinct }),
    tx.storePair.findMany({
      where: { OR: [{ sourceShop: shop }, { targetShop: shop }] },
      ...distinct,
    }),
    tx.syncPolicy.findMany({ where: either, ...distinct }),
    tx.productMapping.findMany({ where: either, ...distinct }),
    tx.variantMapping.findMany({ where: either, ...distinct }),
    tx.locationMapping.findMany({ where: either, ...distinct }),
    tx.syncJob.findMany({
      where: { OR: [{ sourceShop: shop }, { targetShop: shop }] },
      ...distinct,
    }),
    tx.auditEvent.findMany({
      where: { shopDomain: shop, workspaceId: { not: null } },
      ...distinct,
    }),
    tx.dirtyResource.findMany({ where: { shopDomain: shop }, ...distinct }),
    tx.stockOp.findMany({ where: { shopDomain: shop }, ...distinct }),
    tx.stockKey.findMany({
      where: { sides: { some: { shopDomain: shop } } },
      ...distinct,
    }),
    tx.productArchive.findMany({
      where: { OR: [{ deletedFromShop: shop }, { survivorShop: shop }] },
      ...distinct,
    }),
  ]);
  const ids = [
    ...new Set(
      [
        connection?.workspaceId,
        ...found.flat().map((row) => row.workspaceId),
      ].filter((value): value is string => !!value),
    ),
  ];
  return { kind: "ERASE", shop, ids };
}

/**
 * The stock log and closed stock writes can be large, so they go first, a batch per
 * short transaction, each one re-checking that the request may still erase.
 */
async function eraseStockHistory(id: string) {
  for (;;) {
    const deleted = await prisma.$transaction(
      async (tx) => {
        const locked = await tx.$queryRaw<
          { id: string }[]
        >`SELECT id FROM "PrivacyRequest" WHERE id = ${id} AND status = 'PENDING' FOR UPDATE SKIP LOCKED`;
        if (!locked.length) return 0;
        const allowed = await eligibility(tx, id);
        if (allowed.kind !== "ERASE" || !allowed.ids.length) return 0;
        const events = await tx.stockEvent.findMany({
          where: { workspaceId: { in: allowed.ids } },
          select: { id: true },
          take: ERASURE_BATCH,
        });
        const ops = await tx.stockOp.findMany({
          where: {
            workspaceId: { in: allowed.ids },
            status: { notIn: ["SENT", "AMBIGUOUS"] },
          },
          select: { id: true },
          take: ERASURE_BATCH,
        });
        const removed =
          (
            await tx.stockEvent.deleteMany({
              where: { id: { in: events.map((row) => row.id) } },
            })
          ).count +
          (
            await tx.stockOp.deleteMany({
              where: { id: { in: ops.map((row) => row.id) } },
            })
          ).count;
        return removed;
      },
      { timeout: 30_000 },
    );
    if (deleted < ERASURE_BATCH) return;
  }
}

/** Erase store-specific data and revoke shared state, preserving every other shop's private catalog and sessions. */
export async function processPrivacyRequest(id: string) {
  await eraseStockHistory(id);
  return prisma.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM "PrivacyRequest" WHERE id = ${id} AND status = 'PENDING' FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return false;
      const allowed = await eligibility(tx, id);
      if (allowed.kind === "HOLD") {
        await tx.privacyRequest.update({
          where: { id },
          data: {
            status: "HELD",
            outcome: "INSTALLATION_CHANGED_REVIEW_REQUIRED",
          },
        });
        return false;
      }
      if (allowed.kind !== "ERASE") return false;
      const { shop, ids } = allowed;
      const workspace = { workspaceId: { in: ids } };
      await tx.shopConnection.updateMany({
        where: workspace,
        data: { workspaceId: null },
      });
      await tx.syncJob.deleteMany({
        where: { OR: [workspace, { sourceShop: shop }, { targetShop: shop }] },
      });
      await tx.syncConflict.deleteMany({ where: workspace });
      await tx.syncPreview.deleteMany({ where: workspace });
      await tx.reconciliationRun.deleteMany({ where: workspace });
      await tx.notificationSetting.deleteMany({ where: workspace });
      // The two-way sync's tables, by hand before the mapping deletes. Their sides,
      // link sides, media links and intents go by cascade.
      await tx.stockEvent.deleteMany({ where: workspace });
      await tx.stockOp.deleteMany({
        where: { OR: [workspace, { shopDomain: shop }] },
      });
      await tx.stockKey.deleteMany({
        where: { OR: [workspace, { sides: { some: { shopDomain: shop } } }] },
      });
      await tx.pairAutomation.deleteMany({ where: workspace });
      await tx.dirtyResource.deleteMany({
        where: { OR: [workspace, { shopDomain: shop }] },
      });
      await tx.skuClaim.deleteMany({ where: workspace });
      await tx.guardCounter.deleteMany({ where: workspace });
      await tx.firstCopyRun.deleteMany({ where: workspace });
      await tx.productArchive.deleteMany({
        where: {
          OR: [workspace, { deletedFromShop: shop }, { survivorShop: shop }],
        },
      });
      await tx.shopStockHealth.deleteMany({ where: { shopDomain: shop } });
      await tx.productMapping.deleteMany({ where: workspace });
      await tx.variantMapping.deleteMany({ where: workspace });
      await tx.locationMapping.deleteMany({ where: workspace });
      await tx.automaticConsent.deleteMany({ where: workspace });
      await tx.stockPool.deleteMany({ where: workspace });
      await tx.syncPolicy.deleteMany({ where: workspace });
      await tx.storePair.deleteMany({ where: workspace });
      await tx.workspaceMember.deleteMany({ where: workspace });
      await tx.auditEvent.deleteMany({
        where: { OR: [workspace, { shopDomain: shop }] },
      });
      await tx.storePairingRequest.deleteMany({
        where: { OR: [{ initiatingShop: shop }, { destinationShop: shop }] },
      });
      await tx.workspace.deleteMany({ where: { id: { in: ids } } });
      await tx.inventorySnapshot.deleteMany({ where: { shopDomain: shop } });
      await tx.variantSnapshot.deleteMany({ where: { shopDomain: shop } });
      await tx.productSnapshot.deleteMany({ where: { shopDomain: shop } });
      await tx.locationSnapshot.deleteMany({ where: { shopDomain: shop } });
      await tx.catalogSnapshot.deleteMany({ where: { shopDomain: shop } });
      await tx.catalogOperation.deleteMany({ where: { shopDomain: shop } });
      await tx.webhookEvent.deleteMany({ where: { shopDomain: shop } });
      await tx.session.deleteMany({ where: { shop } });
      await tx.shopConnection.deleteMany({ where: { shopDomain: shop } });
      await tx.privacyRequest.updateMany({
        where: { shopDomain: shop },
        data: {
          shopDomain: null,
          status: "COMPLETED",
          outcome: "SHOP_DATA_ERASED",
          completedAt: new Date(),
        },
      });
      return true;
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 30_000,
    },
  );
}

export async function processPrivacyRequests() {
  // A request inside the hold stays PENDING. Left in the batch, ten of them would
  // keep any request that is due from ever being reached.
  const cutoff = erasureCutoff(await databaseNow());
  const requests = await prisma.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM "PrivacyRequest" r
    LEFT JOIN "ShopConnection" c ON c."shopDomain" = r."shopDomain"
    WHERE r.status = 'PENDING'
      AND (c."uninstalledAt" IS NULL OR c."uninstalledAt" <= ${cutoff})
    ORDER BY r."receivedAt", r.id
    LIMIT 10`;
  let completed = 0;
  for (const request of requests)
    if (await processPrivacyRequest(request.id)) completed++;
  return completed;
}
