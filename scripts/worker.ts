import { randomUUID } from "node:crypto";
import { createWorkerCycle, stockLoopStep } from "./lib/worker-cycle";
import prisma from "../app/db.server";
import { logger } from "../app/services/logger.server";
import {
  databaseClockRemedy,
  databaseNow,
  readDatabaseClock,
} from "../app/services/database-clock.server";
import { scheduleAutomaticSync } from "../app/services/automatic-sync.server";
import {
  cleanHistory,
  cleanLapsedSignIns,
} from "../app/services/retention.server";
import { cleanExpiredRateLimits } from "../app/services/rate-limit.server";
import { processPrivacyRequests } from "../app/services/privacy.server";
import {
  scheduleNotifications,
  deliverNotification,
} from "../app/services/notifications.server";
import {
  runWorkerOnce,
  scheduleReconciliations,
} from "../app/services/sync-engine.server";
import {
  heartbeatGapBefore,
  recoverAllPairs,
  runStockOnce,
} from "../app/services/stock-lane.server";
import { purgeSyncRows } from "../app/services/sync-purge.server";
import { runProductSchedulerOnce } from "../app/services/product-scheduler.server";
// Registers every two-way job handler, the switch-on preview's included.
import "../app/services/two-way-jobs.server";
import { writeGates } from "../app/domain/write-gates";
import {
  type ShopifyApps,
  ShopifyAppsError,
  shopifyApps,
} from "../app/services/shopify-apps.server";

const workerId = `worker:${randomUUID()}`;
// App credentials it cannot use stop it here, as they stop the web, rather than
// failing every job.
let apps: ShopifyApps;
try {
  apps = shopifyApps();
} catch (error) {
  logger.fatal(
    { workerId, code: "SHOPIFY_APPS_INVALID" },
    error instanceof ShopifyAppsError
      ? error.message
      : "SHOPIFY_APPS could not be read",
  );
  process.exit(1);
}
// The library refuses to start the web without them, and the worker loads it only for
// a job. Production's Compose file no longer demands them, since SHOPIFY_APPS will do,
// so a deployment with neither stops here. Anywhere else it starts as before.
if (
  process.env.NODE_ENV === "production" &&
  apps.only &&
  (!apps.only.apiKey || !apps.only.apiSecretKey)
) {
  logger.fatal(
    { workerId, code: "APP_CREDENTIALS_MISSING" },
    "Set SHOPIFY_API_KEY and SHOPIFY_API_SECRET, or SHOPIFY_APPS with one app per store.",
  );
  process.exit(1);
}
let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
});
process.on("SIGTERM", () => {
  stopping = true;
});
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const runCycle = createWorkerCycle({
  maintenance: [
    { stage: "RECONCILIATION", run: scheduleReconciliations },
    { stage: "AUTOMATIC_SYNC", run: scheduleAutomaticSync },
    { stage: "PRIVACY", run: processPrivacyRequests },
    { stage: "RETENTION", run: cleanHistory },
    { stage: "SIGN_IN_CLEANUP", run: cleanLapsedSignIns },
    { stage: "RATE_LIMIT_CLEANUP", run: () => cleanExpiredRateLimits() },
    { stage: "ALERT_SCHEDULING", run: scheduleNotifications },
    { stage: "SYNC_PURGE", run: () => purgeSyncRows() },
  ],
  runJob: () => runWorkerOnce(workerId),
  deliverAlert: deliverNotification,
  onMaintenanceFailure: (stage) => {
    logger.error(
      { workerId, code: "WORKER_MAINTENANCE_FAILURE", stage },
      "Worker maintenance failed; job processing will continue",
    );
  },
});
const switches = writeGates();
logger.info(
  {
    workerId,
    writesEnabled: switches.SYNC,
    inventoryWritesEnabled: switches.INVENTORY,
    automaticSyncEnabled: switches.AUTOMATIC,
    productDeletesEnabled: switches.DELETE,
  },
  "SyncPilot worker starting",
);
const dependencyUnavailable = () =>
  logger.error(
    { workerId, code: "WORKER_DEPENDENCY_FAILURE" },
    "Worker dependency unavailable; persisted jobs will be recovered",
  );
/** Waits out an unreachable database; undefined only when stopped first. */
async function waitForDatabaseClock() {
  while (!stopping) {
    try {
      return await readDatabaseClock();
    } catch {
      dependencyUnavailable();
      await pause(5000);
    }
  }
}
try {
  // Raw SQL leases and schedules compare timestamps in the session zone, so no
  // maintenance or job may run until that zone is known to be UTC.
  const clock = await waitForDatabaseClock();
  if (clock && !clock.utc) {
    logger.fatal(
      {
        workerId,
        code: "DATABASE_TIME_ZONE_NOT_UTC",
        timeZone: clock.timeZone,
      },
      databaseClockRemedy(clock),
    );
    process.exitCode = 1;
    stopping = true;
  }
  // Read before either loop writes this worker's heartbeat: after a gap of over five
  // minutes signals may have been missed, so recovery signals every side once.
  let gapRead = stopping;
  let recoveryDue = false;
  while (!gapRead && !stopping) {
    try {
      recoveryDue = await heartbeatGapBefore(workerId);
      gapRead = true;
    } catch {
      dependencyUnavailable();
      await pause(5000);
    }
  }
  // Recovery itself never holds the loops back: one that fails is logged and tried
  // again from the stock loop.
  const recover = async () => {
    if (!recoveryDue) return;
    try {
      await recoverAllPairs();
      recoveryDue = false;
    } catch {
      logger.error(
        { workerId, code: "STOCK_RECOVERY_FAILED" },
        "Stock recovery failed; the stock loop will try again",
      );
    }
  };
  // Two loops in one process: jobs, and intake with the stock lane, so a long import
  // cannot block a sale's signal. Both finish before the database is let go.
  const jobs = async () => {
    while (!stopping) {
      try {
        const result = await runCycle();
        if (!result.processed) await pause(1000);
      } catch {
        dependencyUnavailable();
        await pause(5000);
      }
    }
  };
  const stock = async () => {
    while (!stopping) {
      try {
        await recover();
        // The scheduler (package 3): due dirty rows become passes, sweeps on cadence.
        // Its failure never pauses the stock lane.
        const sleepMs = await stockLoopStep({
          runStock: () => runStockOnce(workerId),
          runScheduler: () => runProductSchedulerOnce(),
          onSchedulerFailure: () =>
            logger.error(
              { workerId, code: "PRODUCT_SCHEDULER_FAILED" },
              "Product scheduler failed; the stock lane continues",
            ),
        });
        if (sleepMs) await pause(sleepMs);
      } catch {
        dependencyUnavailable();
        await pause(5000);
      }
    }
  };
  await Promise.all([jobs(), stock()]);
} finally {
  await databaseNow()
    .then((seenAt) =>
      prisma.workerHeartbeat.updateMany({
        where: { id: workerId },
        data: { status: "STOPPED", seenAt },
      }),
    )
    .catch(() => undefined);
  await prisma.$disconnect();
  logger.info({ workerId }, "SyncPilot worker stopped");
}
