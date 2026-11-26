-- The stock lane (WPAS-v2 section 7): one row per pair, one key per matched variant and
-- mapped location pair, its two sides, the writes and the log. Plain ids, no Workspace
-- relation: erasure deletes these explicitly.
-- CreateTable
CREATE TABLE "PairAutomation" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "storePairId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OFF',
    "pausedFrom" TEXT,
    "pauseReason" TEXT,
    "stockStop" TEXT,
    "stockStopSide" TEXT,
    "needsRebaseline" BOOLEAN NOT NULL DEFAULT false,
    "originSide" TEXT,
    "targetMode" TEXT NOT NULL DEFAULT 'MIRROR',
    "deleteAtoB" JSONB,
    "deleteBtoA" JSONB,
    "limits" JSONB NOT NULL,
    "publicationMap" JSONB NOT NULL DEFAULT '{}',
    "holds" JSONB NOT NULL DEFAULT '{}',
    "trialTag" TEXT,
    "graceMinutes" INTEGER NOT NULL DEFAULT 10,
    "previewId" TEXT,
    "turnedOnBy" TEXT,
    "turnedOnAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "recoveryUntil" TIMESTAMP(3),
    "manualUntil" TIMESTAMP(3),
    "lastManual" JSONB,
    "sweepState" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PairAutomation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockKey" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "storePairId" TEXT NOT NULL,
    "variantMappingId" TEXT NOT NULL,
    "locationMappingId" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'SEEDING',
    "seedSide" TEXT,
    "seedKnownOther" INTEGER,
    "agreed" INTEGER,
    "oversold" BOOLEAN NOT NULL DEFAULT false,
    "rebaselineFrom" TEXT,
    "manualUntil" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "wakeAt" TIMESTAMP(3),
    "leaseOwner" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockKeySide" (
    "id" TEXT NOT NULL,
    "stockKeyId" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "itemGid" TEXT NOT NULL,
    "locationGid" TEXT NOT NULL,
    "retiredAt" TIMESTAMP(3),
    "seen" INTEGER,
    "seenCommitted" INTEGER NOT NULL DEFAULT 0,
    "lastRead" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'OK',
    "needsAnchor" BOOLEAN NOT NULL DEFAULT false,
    "needRead" BOOLEAN NOT NULL DEFAULT false,
    "forceAccept" BOOLEAN NOT NULL DEFAULT false,
    "epoch" INTEGER NOT NULL DEFAULT 0,
    "openOpId" TEXT,
    "signalSeq" BIGINT NOT NULL DEFAULT 0,
    "readSeq" BIGINT NOT NULL DEFAULT 0,
    "lastSignal" TEXT,
    "signalUpdatedAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "readNotBefore" TIMESTAMP(3),
    "writeNotBefore" TIMESTAMP(3),
    "sweptAt" TIMESTAMP(3),
    "refusedRun" INTEGER NOT NULL DEFAULT 0,
    "staleTries" INTEGER NOT NULL DEFAULT 0,
    "lookedAt" INTEGER,
    "largeSince" TIMESTAMP(3),
    "largeDelta" INTEGER,
    "lastLargeAt" TIMESTAMP(3),
    "lastLargeDelta" INTEGER,
    "heldDelta" INTEGER,
    "putBack" BOOLEAN NOT NULL DEFAULT false,
    "lastEditAt" TIMESTAMP(3),
    "editWindowStart" TIMESTAMP(3),
    "editCount" INTEGER NOT NULL DEFAULT 0,
    "lastWriteFrom" INTEGER,
    "lastWriteAt" TIMESTAMP(3),
    "lastWriteCreatedAt" TIMESTAMP(3),
    "bothOutUntil" TIMESTAMP(3),

    CONSTRAINT "StockKeySide_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockOp" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "stockKeyId" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "shopDomain" TEXT NOT NULL,
    "fromQty" INTEGER NOT NULL,
    "toQty" INTEGER NOT NULL,
    "delta" INTEGER NOT NULL,
    "requestJson" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "origin" TEXT NOT NULL DEFAULT 'AUTOMATIC',
    "firstSentAt" TIMESTAMP(3) NOT NULL,
    "lastSentAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "failedAnswers" INTEGER NOT NULL DEFAULT 0,
    "concurrentSince" TIMESTAMP(3),
    "groupGid" TEXT,
    "groupCreatedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,

    CONSTRAINT "StockOp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockEvent" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "stockKeyId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, clock_timestamp()),
    "kind" TEXT NOT NULL,
    "side" TEXT,
    "storeBefore" INTEGER,
    "storeAfter" INTEGER,
    "delta" INTEGER,
    "agreedAfter" INTEGER,
    "source" TEXT,
    "opId" TEXT,
    "actor" TEXT,
    "note" TEXT,

    CONSTRAINT "StockEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShopStockHealth" (
    "shopDomain" TEXT NOT NULL,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3),
    "state" TEXT NOT NULL DEFAULT 'OK',
    "lastOkAt" TIMESTAMP(3),
    "lastFailedAt" TIMESTAMP(3),
    "refreshLeaseUntil" TIMESTAMP(3),

    CONSTRAINT "ShopStockHealth_pkey" PRIMARY KEY ("shopDomain")
);

-- CreateIndex
CREATE UNIQUE INDEX "PairAutomation_storePairId_key" ON "PairAutomation"("storePairId");

-- CreateIndex
CREATE INDEX "PairAutomation_status_idx" ON "PairAutomation"("status");

-- CreateIndex
CREATE INDEX "StockKey_variantMappingId_locationMappingId_idx" ON "StockKey"("variantMappingId", "locationMappingId");

-- CreateIndex
CREATE INDEX "StockKey_storePairId_state_idx" ON "StockKey"("storePairId", "state");

-- CreateIndex
CREATE INDEX "StockKeySide_shopDomain_sweptAt_idx" ON "StockKeySide"("shopDomain", "sweptAt");

-- CreateIndex
CREATE INDEX "StockKeySide_shopDomain_lastEditAt_idx" ON "StockKeySide"("shopDomain", "lastEditAt");

-- CreateIndex
CREATE UNIQUE INDEX "StockKeySide_stockKeyId_side_key" ON "StockKeySide"("stockKeyId", "side");

-- CreateIndex
CREATE INDEX "StockOp_stockKeyId_status_idx" ON "StockOp"("stockKeyId", "status");

-- CreateIndex
CREATE INDEX "StockOp_workspaceId_resolvedAt_idx" ON "StockOp"("workspaceId", "resolvedAt");

-- CreateIndex
CREATE INDEX "StockEvent_stockKeyId_at_idx" ON "StockEvent"("stockKeyId", "at");

-- CreateIndex
CREATE INDEX "StockEvent_workspaceId_at_idx" ON "StockEvent"("workspaceId", "at");

-- AddForeignKey
ALTER TABLE "StockKeySide" ADD CONSTRAINT "StockKeySide_stockKeyId_fkey" FOREIGN KEY ("stockKeyId") REFERENCES "StockKey"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Prisma cannot express partial indexes. One live side per store level, one live key per
-- variant and location pair (a retired key and its replacement may share them), the due
-- index with no state filter (SEEDING, SEED_BLOCKED, ACTIVE and RETIRED keys with an open
-- op all wake), and at most one open write per side.
CREATE UNIQUE INDEX "StockKeySide_live_level" ON "StockKeySide"("shopDomain","itemGid","locationGid") WHERE "retiredAt" IS NULL;
CREATE UNIQUE INDEX "StockKey_live" ON "StockKey"("variantMappingId","locationMappingId") WHERE "state" <> 'RETIRED';
CREATE INDEX "StockKey_due" ON "StockKey"("agreed","wakeAt") WHERE "wakeAt" IS NOT NULL;
CREATE UNIQUE INDEX "StockOp_one_open" ON "StockOp"("stockKeyId","side") WHERE "status" IN ('SENT','AMBIGUOUS');
