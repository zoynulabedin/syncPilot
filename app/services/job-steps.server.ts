import { Prisma, type SyncJob } from "@prisma/client";
import prisma from "../db.server";
import { databaseNow } from "./database-clock.server";
import { STOPPED } from "./sync-engine.server";

/**
 * How a two-way job ends or waits without spending an attempt (WPAS-v2 section 6): a
 * wait reschedules the job with one more attempt allowed, and an end records what the
 * job found on its attempt row, where Activity reads it. Both are fenced by the lease.
 */
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
const payloadOf = (job: SyncJob) =>
  job.payload && typeof job.payload === "object" && !Array.isArray(job.payload)
    ? (job.payload as Record<string, unknown>)
    : {};

/** The job waits `delayMs` and runs again, its payload patched. */
export async function rescheduleJob(
  job: SyncJob,
  workerId: string,
  delayMs: number,
  code: string,
  patch: Record<string, unknown> = {},
) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
      data: {
        status: "PENDING",
        availableAt: new Date(now.getTime() + Math.max(0, delayMs)),
        maxAttempts: { increment: 1 },
        leaseOwner: null,
        leaseUntil: null,
        lastError: code,
        payload: json({ ...payloadOf(job), ...patch }),
      },
    });
    if (fenced.count)
      await tx.syncAttempt.updateMany({
        where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
        data: { status: "RESCHEDULED", errorCode: code, completedAt: now },
      });
  });
  return STOPPED;
}

/** The job ends here with a code and what it found. */
export async function endJobWith(
  job: SyncJob,
  workerId: string,
  code: string,
  details: Record<string, unknown> = {},
) {
  await prisma.$transaction(async (tx) => {
    const now = await databaseNow(tx);
    const fenced = await tx.syncJob.updateMany({
      where: { id: job.id, status: "RUNNING", leaseOwner: workerId },
      data: {
        status: "SUCCEEDED",
        completedAt: now,
        leaseOwner: null,
        leaseUntil: null,
        lastError: null,
      },
    });
    if (fenced.count)
      await tx.syncAttempt.updateMany({
        where: { jobId: job.id, attempt: job.attempts, status: "RUNNING" },
        data: {
          status: "SUCCEEDED",
          errorCode: code,
          details: json(details),
          completedAt: now,
        },
      });
  });
  return STOPPED;
}
