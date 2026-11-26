-- Product links (WPAS-v2 section 7). Rows that exist before the upgrade keep state ACTIVE,
-- so the old path still sees them, and have no LinkSide, so the new path leaves them alone
-- until the owner links them at Start. No column is dropped.
-- AlterTable
ALTER TABLE "ProductMapping" ADD COLUMN     "copyRound" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "copySentAt" TIMESTAMP(3),
ADD COLUMN     "copyStartedAt" TIMESTAMP(3),
ADD COLUMN     "createdBy" TEXT NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "deleteDueAt" TIMESTAMP(3),
ADD COLUMN     "deleteGatesOpenAtSeen" BOOLEAN,
ADD COLUMN     "deletedSide" TEXT,
ADD COLUMN     "firstCopyRunId" TEXT,
ADD COLUMN     "holdReason" TEXT,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "linkKey" TEXT,
ADD COLUMN     "originSide" TEXT,
ADD COLUMN     "retiredGids" JSONB,
ADD COLUMN     "state" TEXT NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "tagBase" JSONB,
ALTER COLUMN "sourceProductGid" DROP NOT NULL,
ALTER COLUMN "targetProductGid" DROP NOT NULL;

-- AlterTable
ALTER TABLE "SyncJob" ADD COLUMN     "lane" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "linkId" TEXT;

-- AlterTable
ALTER TABLE "VariantMapping" ADD COLUMN     "baseA" JSONB,
ADD COLUMN     "baseB" JSONB,
ADD COLUMN     "lastCopy" JSONB,
ADD COLUMN     "productMappingId" TEXT,
ADD COLUMN     "state" TEXT NOT NULL DEFAULT 'ACTIVE';


-- Every existing link gets a fresh linkKey, then the column is required.
UPDATE "ProductMapping" SET "linkKey" = gen_random_uuid()::text WHERE "linkKey" IS NULL;
ALTER TABLE "ProductMapping" ALTER COLUMN "linkKey" SET NOT NULL;

-- A variant row joins its product link through either variant's snapshot, in either
-- orientation, and only where exactly one link matches. Rows that do not resolve stay
-- null and show on Mappings.
WITH candidates AS (
  SELECT v."id" AS vid, p."id" AS pid
  FROM "VariantMapping" v
  JOIN "VariantSnapshot" sv
    ON (sv."shopDomain" = v."sourceShopDomain" AND sv."variantGid" = v."sourceVariantGid")
    OR (sv."shopDomain" = v."targetShopDomain" AND sv."variantGid" = v."targetVariantGid")
  JOIN "ProductMapping" p ON p."workspaceId" = v."workspaceId"
    AND ((p."sourceShopDomain" = sv."shopDomain" AND p."sourceProductGid" = sv."productGid")
      OR (p."targetShopDomain" = sv."shopDomain" AND p."targetProductGid" = sv."productGid"))
    AND ((p."sourceShopDomain" = v."sourceShopDomain" AND p."targetShopDomain" = v."targetShopDomain")
      OR (p."sourceShopDomain" = v."targetShopDomain" AND p."targetShopDomain" = v."sourceShopDomain"))
  WHERE v."productMappingId" IS NULL
), single AS (
  SELECT vid, min(pid) AS pid FROM candidates GROUP BY vid HAVING count(DISTINCT pid) = 1
)
UPDATE "VariantMapping" v SET "productMappingId" = single.pid FROM single WHERE v."id" = single.vid;

-- CreateTable
CREATE TABLE "LinkSide" (
    "id" TEXT NOT NULL,
    "productMappingId" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "base" JSONB,
    "baseVersion" INTEGER NOT NULL DEFAULT 0,
    "lastReadUpdatedAt" TIMESTAMP(3),
    "lastWriteUpdatedAt" TIMESTAMP(3),
    "lastDeliveryUpdatedAt" TIMESTAMP(3),
    "lastCatalogHash" TEXT,
    "lastStockHash" TEXT,
    "mediaJobId" TEXT,
    "rejected" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "LinkSide_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MediaLink" (
    "id" TEXT NOT NULL,
    "productMappingId" TEXT NOT NULL,
    "gidA" TEXT,
    "gidB" TEXT,
    "state" TEXT NOT NULL DEFAULT 'ACTIVE',
    "altA" TEXT,
    "altB" TEXT,
    "stampA" JSONB,
    "stampB" JSONB,
    "mediaType" TEXT,
    "lastErrorCode" TEXT,

    CONSTRAINT "MediaLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WriteIntent" (
    "id" TEXT NOT NULL,
    "productMappingId" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sent" JSONB NOT NULL,
    "previousBase" JSONB,
    "jobId" TEXT,
    "operationId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, clock_timestamp()),
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "WriteIntent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DirtyResource" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'PRODUCT',
    "gid" TEXT NOT NULL,
    "productMappingId" TEXT,
    "version" BIGINT NOT NULL DEFAULT 0,
    "processedVersion" BIGINT NOT NULL DEFAULT 0,
    "queuedVersion" BIGINT NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'WEBHOOK',

    CONSTRAINT "DirtyResource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SkuClaim" (
    "workspaceId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "productMappingId" TEXT NOT NULL,
    "originShop" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SkuClaim_pkey" PRIMARY KEY ("workspaceId","sku","productMappingId")
);

-- CreateTable
CREATE TABLE "GuardCounter" (
    "workspaceId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "bucketStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "GuardCounter_pkey" PRIMARY KEY ("workspaceId","kind","side","bucketStart")
);

-- CreateTable
CREATE TABLE "FirstCopyRun" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "originShop" TEXT NOT NULL,
    "targetShop" TEXT NOT NULL,
    "previewId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "counts" JSONB NOT NULL DEFAULT '{}',
    "startedBy" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, clock_timestamp()),
    "finishedAt" TIMESTAMP(3),
    "lastError" TEXT,

    CONSTRAINT "FirstCopyRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LinkSide_productMappingId_side_key" ON "LinkSide"("productMappingId", "side");

-- CreateIndex
CREATE UNIQUE INDEX "MediaLink_productMappingId_gidA_key" ON "MediaLink"("productMappingId", "gidA");

-- CreateIndex
CREATE UNIQUE INDEX "MediaLink_productMappingId_gidB_key" ON "MediaLink"("productMappingId", "gidB");

-- CreateIndex
CREATE INDEX "WriteIntent_productMappingId_status_idx" ON "WriteIntent"("productMappingId", "status");

-- CreateIndex
CREATE INDEX "DirtyResource_nextRunAt_idx" ON "DirtyResource"("nextRunAt");

-- CreateIndex
CREATE UNIQUE INDEX "DirtyResource_shopDomain_kind_gid_key" ON "DirtyResource"("shopDomain", "kind", "gid");

-- CreateIndex
CREATE INDEX "SkuClaim_workspaceId_sku_idx" ON "SkuClaim"("workspaceId", "sku");

-- CreateIndex
CREATE UNIQUE INDEX "ProductMapping_linkKey_key" ON "ProductMapping"("linkKey");

-- CreateIndex
CREATE INDEX "SyncJob_status_lane_availableAt_idx" ON "SyncJob"("status", "lane", "availableAt");

-- CreateIndex
CREATE INDEX "VariantMapping_sourceShopDomain_sourceInventoryGid_idx" ON "VariantMapping"("sourceShopDomain", "sourceInventoryGid");

-- CreateIndex
CREATE INDEX "VariantMapping_targetShopDomain_targetInventoryGid_idx" ON "VariantMapping"("targetShopDomain", "targetInventoryGid");

-- CreateIndex
CREATE INDEX "VariantMapping_productMappingId_idx" ON "VariantMapping"("productMappingId");

-- AddForeignKey
ALTER TABLE "VariantMapping" ADD CONSTRAINT "VariantMapping_productMappingId_fkey" FOREIGN KEY ("productMappingId") REFERENCES "ProductMapping"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LinkSide" ADD CONSTRAINT "LinkSide_productMappingId_fkey" FOREIGN KEY ("productMappingId") REFERENCES "ProductMapping"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaLink" ADD CONSTRAINT "MediaLink_productMappingId_fkey" FOREIGN KEY ("productMappingId") REFERENCES "ProductMapping"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WriteIntent" ADD CONSTRAINT "WriteIntent_productMappingId_fkey" FOREIGN KEY ("productMappingId") REFERENCES "ProductMapping"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Prisma cannot express CHECKs or partial indexes. QUEUED, COPYING, FAILED, HELD, EXCLUDED
-- and ABANDONED rows may hold one GID; every other state needs both. One running job per
-- link makes its passes, copies and deletes strictly serial.
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_gids_set" CHECK (("sourceProductGid" IS NOT NULL OR "targetProductGid" IS NOT NULL) AND ("state" NOT IN ('ACTIVE','DELETE_WAIT','DELETING','DELETE_HELD','DELETED','UNLINKED') OR ("sourceProductGid" IS NOT NULL AND "targetProductGid" IS NOT NULL)));
CREATE UNIQUE INDEX "SyncJob_one_running_link" ON "SyncJob"("linkId") WHERE "status" = 'RUNNING' AND "linkId" IS NOT NULL;
CREATE INDEX "SyncConflict_code" ON "SyncConflict"("workspaceId","code","createdAt");
