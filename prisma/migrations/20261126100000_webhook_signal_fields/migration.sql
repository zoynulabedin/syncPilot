-- What intake reads from a delivery, so a sale's signal needs no import: the level's
-- location, the body's signed updated_at, the products/* hashes, and intake's outcome.
ALTER TABLE "WebhookEvent" ADD COLUMN     "catalogHash" TEXT,
ADD COLUMN     "locationGid" TEXT,
ADD COLUMN     "outcome" TEXT,
ADD COLUMN     "signedUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "stockHash" TEXT,
ALTER COLUMN "receivedAt" SET DEFAULT timezone('UTC'::text, clock_timestamp());

-- Settle refresh work the old path left queued; afterwards an unknown operation would
-- dead-letter it. The three run in this order, because the first two find their rows
-- through the jobs the third cancels. A refresh job keeps its snapshotId in payload.
UPDATE "CatalogSnapshot" s SET "status" = 'FAILED', "lastError" = 'SUPERSEDED'
  WHERE s."status" = 'RUNNING' AND EXISTS (SELECT 1 FROM "SyncJob" j WHERE j."operation" = 'WEBHOOK_REFRESH'
    AND j."status" IN ('PENDING','RETRY','RUNNING','PROCESSING') AND j."payload"->>'snapshotId' = s."id");
UPDATE "WebhookEvent" e SET "status" = 'IGNORED', "outcome" = 'SUPERSEDED', "processedAt" = timezone('UTC'::text, clock_timestamp())
  WHERE e."status" = 'DISPATCHED' AND EXISTS (SELECT 1 FROM "SyncJob" j WHERE j."operation" = 'WEBHOOK_REFRESH'
    AND j."eventId" = e."id" AND j."status" IN ('PENDING','RETRY','RUNNING','PROCESSING'));
UPDATE "SyncJob" SET "status" = 'CANCELLED', "lastError" = 'SUPERSEDED', "leaseUntil" = NULL, "leaseOwner" = NULL
  WHERE "operation" = 'WEBHOOK_REFRESH' AND "status" IN ('PENDING','RETRY','RUNNING','PROCESSING');
