-- Product archive (WPAS-v2 section 7, package 7): the last copy of a product the delete
-- flow removes, kept for a person to recreate by hand. Additive and forward only; no image
-- bytes are stored. Rows hold product data and no customer data, and are reached only
-- through workspace-scoped actions.
-- CreateTable
CREATE TABLE "ProductArchive" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "productMappingId" TEXT NOT NULL,
    "linkKey" TEXT NOT NULL,
    "deletedFromShop" TEXT NOT NULL,
    "survivorShop" TEXT,
    "seenAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'WAITING',
    "lastCopy" JSONB,
    "otherSideBase" JSONB,
    "editedSinceBase" JSONB,

    CONSTRAINT "ProductArchive_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductArchive_workspaceId_seenAt_idx" ON "ProductArchive"("workspaceId", "seenAt");

-- CreateIndex
CREATE INDEX "ProductArchive_productMappingId_idx" ON "ProductArchive"("productMappingId");
