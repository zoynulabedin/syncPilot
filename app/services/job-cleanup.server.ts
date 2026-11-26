import type { Prisma } from "@prisma/client";
import { databaseNow } from "./database-clock.server";

type Tx = Prisma.TransactionClient;
type Job = { id: string; operation: string; payload: Prisma.JsonValue | null };

const payloadString = (payload: Prisma.JsonValue | null, key: string) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return undefined;
  const value = (payload as Prisma.JsonObject)[key];
  return typeof value === "string" ? value : undefined;
};

/**
 * A job that ends without running to its end leaves no work looking alive: its running
 * attempt, the catalog snapshot an import or refresh was filling, and the comparison
 * run it was writing are closed with the reason (WP04).
 */
export async function closeJobWork(tx: Tx, jobs: Job[], reason: string) {
  if (!jobs.length) return;
  const now = await databaseNow(tx);
  const ids = jobs.map((job) => job.id);
  await tx.syncAttempt.updateMany({
    where: { jobId: { in: ids }, status: "RUNNING" },
    data: { status: "CANCELLED", errorCode: reason, completedAt: now },
  });
  const snapshots = jobs
    .filter((job) =>
      ["CATALOG_IMPORT", "WEBHOOK_REFRESH"].includes(job.operation),
    )
    .map((job) => payloadString(job.payload, "snapshotId"))
    .filter((id): id is string => !!id);
  if (snapshots.length)
    await tx.catalogSnapshot.updateMany({
      where: { id: { in: snapshots }, status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "FAILED", lastError: reason },
    });
  const runs = jobs
    .filter((job) => job.operation === "RECONCILE")
    .map((job) => payloadString(job.payload, "runId"))
    .filter((id): id is string => !!id);
  if (runs.length)
    await tx.reconciliationRun.updateMany({
      where: { id: { in: runs }, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "FAILED", findings: { code: reason } },
    });
}

/** Cancels the jobs `where` selects, and closes the work each left open. */
export async function cancelJobs(
  tx: Tx,
  where: Prisma.SyncJobWhereInput,
  reason: string,
  lastError?: string,
) {
  const jobs = await tx.syncJob.findMany({
    where,
    select: { id: true, operation: true, payload: true },
  });
  if (!jobs.length) return 0;
  const { count } = await tx.syncJob.updateMany({
    where: { AND: [where, { id: { in: jobs.map((job) => job.id) } }] },
    data: {
      status: "CANCELLED",
      leaseUntil: null,
      leaseOwner: null,
      ...(lastError === undefined ? {} : { lastError }),
    },
  });
  await closeJobWork(tx, jobs, reason);
  return count;
}
