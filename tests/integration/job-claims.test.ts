import { randomUUID } from "node:crypto";
import type { SyncJob } from "@prisma/client";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import prisma from "../../app/db.server";
import { SyncError } from "../../app/domain/sync";
import {
  STOPPED,
  jobHandlers,
  queueJob,
  runWorkerOnce,
  stopBeforeWrite,
} from "../../app/services/sync-engine.server";
import {
  cancelJob,
  retryJob,
  saveMapping,
} from "../../app/services/control-plane.server";
import { updateInstallationScopes } from "../../app/services/installation.server";
import { databaseNow } from "../../app/services/database-clock.server";
import { useSimulatedClock } from "./simulated-clock";
import { syncingPair, type Pair } from "./two-way-fixtures";

const SECOND = 1000;
const FAR = new Date("2999-01-01");
const owner = (f: Pair) => ({
  shop: f.a,
  userId: "101",
  role: "OWNER" as const,
});

/** A job the test owns; everything else due is parked, so only this can be claimed. */
async function job(
  f: Pair,
  operation: string,
  data: Partial<SyncJob> & { payload?: object } = {},
) {
  return prisma.syncJob.create({
    data: {
      workspaceId: f.workspaceId,
      policyId: "",
      sourceShop: f.a,
      targetShop: f.b,
      operation,
      idempotencyKey: `test:${randomUUID()}`,
      availableAt: new Date("2000-01-01"),
      ...data,
      payload: data.payload ?? undefined,
    } as never,
  });
}
const reload = (id: string) =>
  prisma.syncJob.findUniqueOrThrow({ where: { id } });
const setSwitches = (on: {
  SYNC?: boolean;
  INVENTORY?: boolean;
  AUTOMATIC?: boolean;
}) => {
  vi.stubEnv("SYNC_WRITE_ENABLED", on.SYNC ? "true" : "false");
  vi.stubEnv("INVENTORY_WRITE_ENABLED", on.INVENTORY ? "true" : "false");
  vi.stubEnv("AUTOMATIC_SYNC_ENABLED", on.AUTOMATIC ? "true" : "false");
};
/** Runs one claim; a handler records the job it was given. */
async function claimOnce(worker = `claims-${randomUUID()}`) {
  return runWorkerOnce(worker);
}

describe.skipIf(!process.env.TEST_DATABASE_URL)("job claims", () => {
  const clock = useSimulatedClock();
  const ran: string[] = [];
  beforeEach(async () => {
    ran.length = 0;
    await prisma.syncJob.updateMany({
      where: { status: { in: ["PENDING", "RETRY"] } },
      data: { availableAt: FAR },
    });
    for (const operation of [
      "PRODUCT_PASS",
      "PRODUCT_COPY",
      "MEDIA_FOLLOWUP",
      "CATALOG_SWEEP",
      "SWITCH_ON_PREVIEW",
    ])
      jobHandlers[operation] = async (claimed) => {
        ran.push(claimed.id);
      };
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const key of Object.keys(jobHandlers)) delete jobHandlers[key];
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("claims a gated job only in run mode for its trigger", async () => {
    const cases: [string, object, object, string, boolean][] = [
      [
        "OFF pair",
        { status: "OFF" },
        { SYNC: true, AUTOMATIC: true },
        "automatic",
        false,
      ],
      ["watching", { status: "OBSERVING" }, {}, "automatic", true],
      [
        "ON, all on",
        { status: "ON" },
        { SYNC: true, AUTOMATIC: true },
        "automatic",
        true,
      ],
      [
        "ON, AUTOMATIC off",
        { status: "ON" },
        { SYNC: true },
        "automatic",
        false,
      ],
      [
        "ON, AUTOMATIC off, owner",
        { status: "ON" },
        { SYNC: true },
        "owner-after",
        true,
      ],
      [
        "ON, SYNC off, owner",
        { status: "ON" },
        { AUTOMATIC: true },
        "owner-after",
        false,
      ],
      [
        "paused by owner, owner after",
        { status: "PAUSED", pauseReason: "OWNER", pausedFrom: "ON" },
        { SYNC: true, AUTOMATIC: true },
        "owner-after",
        true,
      ],
      [
        "paused by owner, owner before",
        { status: "PAUSED", pauseReason: "OWNER", pausedFrom: "ON" },
        { SYNC: true, AUTOMATIC: true },
        "owner-before",
        false,
      ],
      [
        "paused for scope",
        { status: "PAUSED", pauseReason: "SCOPE", pausedFrom: "ON" },
        { SYNC: true, AUTOMATIC: true },
        "owner-after",
        false,
      ],
    ];
    for (const [name, pairState, switches, trigger, claimable] of cases) {
      const f = await syncingPair("ON");
      const now = await databaseNow();
      await prisma.pairAutomation.update({
        where: { id: f.automation!.id },
        data: { ...pairState, pausedAt: new Date(now.getTime() - 60 * SECOND) },
      });
      const payload =
        trigger === "automatic"
          ? {}
          : {
              trigger: "owner",
              ownerAt: new Date(
                now.getTime() + (trigger === "owner-after" ? 0 : -120 * SECOND),
              ).toISOString(),
            };
      const created = await job(f, "PRODUCT_PASS", {
        linkId: randomUUID(),
        payload,
      });
      setSwitches(switches);
      await claimOnce();
      const after = await reload(created.id);
      expect([ran.includes(created.id), after.attempts > 0], name).toEqual([
        claimable,
        claimable,
      ]);
      if (!claimable) expect(after.status, name).toBe("PENDING");
      await prisma.syncJob.update({
        where: { id: created.id },
        data: { status: "CANCELLED" },
      });
      ran.length = 0;
    }
  });

  it("claims the old plan path only while the pair's automation is OFF or absent", async () => {
    setSwitches({});
    for (const [status, claimable] of [
      [null, true],
      ["OFF", true],
      ["OBSERVING", false],
      ["ON", false],
      ["PAUSED", false],
    ] as const) {
      const f = await syncingPair(status);
      const created = await job(f, "AUTO_PREVIEW", { policyId: "missing" });
      await claimOnce();
      expect((await reload(created.id)).attempts > 0, String(status)).toBe(
        claimable,
      );
      await prisma.syncJob.update({
        where: { id: created.id },
        data: { status: "CANCELLED" },
      });
    }
  });

  it("never claims a job whose link already has one running, and lets other links' jobs pass", async () => {
    setSwitches({ SYNC: true, INVENTORY: true, AUTOMATIC: true });
    const f = await syncingPair();
    const link = randomUUID();
    const now = await databaseNow();
    await job(f, "PRODUCT_PASS", {
      linkId: link,
      status: "RUNNING",
      leaseOwner: "elsewhere",
      leaseUntil: new Date(now.getTime() + 60 * SECOND),
    });
    const waiting = await job(f, "PRODUCT_PASS", { linkId: link });
    const other = await job(f, "PRODUCT_PASS", {
      linkId: randomUUID(),
      availableAt: new Date("2000-01-02"),
    });
    await claimOnce();
    expect(ran).toEqual([other.id]);
    expect(await reload(waiting.id)).toMatchObject({
      status: "PENDING",
      attempts: 0,
    });
    // The index is the backstop: two running jobs of one link cannot exist.
    await expect(
      job(f, "PRODUCT_COPY", { linkId: link, status: "RUNNING" }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("takes the lowest lane first, then the oldest due, and does not hold new work behind a shop's import", async () => {
    setSwitches({ SYNC: true, INVENTORY: true, AUTOMATIC: true });
    const f = await syncingPair();
    const now = await databaseNow();
    await job(f, "CATALOG_IMPORT", {
      sourceShop: f.a,
      targetShop: f.a,
      status: "RUNNING",
      leaseOwner: "importer",
      leaseUntil: new Date(now.getTime() + 60 * SECOND),
    });
    const sweep = await job(f, "CATALOG_SWEEP", {
      lane: 1,
      availableAt: new Date("2000-01-01"),
    });
    const live = await job(f, "PRODUCT_PASS", {
      lane: 0,
      linkId: randomUUID(),
      availableAt: new Date("2001-01-01"),
    });
    const copy = await job(f, "PRODUCT_COPY", {
      lane: 2,
      linkId: randomUUID(),
      availableAt: new Date("1999-01-01"),
    });
    for (let i = 0; i < 3; i++) await claimOnce();
    expect(ran).toEqual([live.id, sweep.id, copy.id]);
    // An old-path job of that shop still waits for the import, as before.
    const reconcile = await job(f, "RECONCILE", { policyId: "missing" });
    await claimOnce();
    expect((await reload(reconcile.id)).attempts).toBe(0);
  });

  it("stops a job before its mutation: WOULD_WRITE once per version, 60 s later doubling, one attempt more, and it ends while watching", async () => {
    setSwitches({});
    const f = await syncingPair("ON");
    const worker = `would-${randomUUID()}`;
    const stops: SyncJob[] = [];
    jobHandlers.PRODUCT_PASS = async (claimed, _renew, workerId) => {
      stops.push(claimed);
      await stopBeforeWrite(claimed, workerId, { title: "New" }, "version-1");
      return STOPPED;
    };
    setSwitches({ SYNC: true, AUTOMATIC: true });
    const created = await job(f, "PRODUCT_PASS", { linkId: randomUUID() });
    const before = await databaseNow();
    await runWorkerOnce(worker);
    let after = await reload(created.id);
    expect(after).toMatchObject({
      status: "PENDING",
      attempts: 1,
      maxAttempts: 6,
    });
    expect(
      after.availableAt.getTime() - before.getTime(),
    ).toBeGreaterThanOrEqual(60 * SECOND);
    expect(after.availableAt.getTime() - before.getTime()).toBeLessThan(
      65 * SECOND,
    );
    // Not due again until the minute has passed, on the database's clock.
    await runWorkerOnce(worker);
    expect(stops).toHaveLength(1);
    await clock.advance(61 * SECOND);
    await runWorkerOnce(worker);
    expect(stops).toHaveLength(2);
    after = await reload(created.id);
    expect(after).toMatchObject({
      status: "PENDING",
      attempts: 2,
      maxAttempts: 7,
    });
    const attempts = await prisma.syncAttempt.findMany({
      where: { jobId: created.id },
      orderBy: { attempt: "asc" },
    });
    expect(attempts.map((row) => [row.status, row.errorCode])).toEqual([
      ["WAITING", "WOULD_WRITE"],
      ["WAITING", null],
    ]);
    expect(attempts[0].details).toMatchObject({
      version: "version-1",
      wouldWrite: { title: "New" },
    });
    expect(
      after.availableAt.getTime() - (await databaseNow()).getTime(),
    ).toBeGreaterThan(115 * SECOND);
    // In OBSERVING the job ends there.
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: { status: "OBSERVING" },
    });
    await clock.advance(5 * 60 * SECOND);
    await prisma.syncJob.updateMany({
      where: {
        id: { not: created.id },
        status: { in: ["PENDING", "RETRY", "RUNNING"] },
      },
      data: { status: "CANCELLED" },
    });
    await runWorkerOnce(worker);
    expect(await reload(created.id)).toMatchObject({ status: "SUCCEEDED" });
  });

  it("never dead-letters a new writer at a closed switch, and spends no attempt on a throttle", async () => {
    setSwitches({ SYNC: true, AUTOMATIC: true });
    const f = await syncingPair("ON");
    jobHandlers.PRODUCT_PASS = async () => {
      throw new SyncError("AUTOMATIC_DISABLED", "Automatic is off.");
    };
    const gated = await job(f, "PRODUCT_PASS", {
      linkId: randomUUID(),
      maxAttempts: 1,
    });
    await claimOnce();
    expect(await reload(gated.id)).toMatchObject({
      status: "PENDING",
      maxAttempts: 2,
      lastError: expect.stringContaining("WOULD_WRITE"),
    });
    const throttle = new SyncError("THROTTLED", "Slow down.", true);
    throttle.retryAfterMs = 30 * SECOND;
    jobHandlers.CATALOG_SWEEP = async () => {
      throw throttle;
    };
    const throttled = await job(f, "CATALOG_SWEEP", { maxAttempts: 1 });
    const before = await databaseNow();
    await claimOnce();
    const after = await reload(throttled.id);
    // Its one attempt is used, and it still retries, from Shopify's wait.
    expect(after).toMatchObject({
      status: "RETRY",
      attempts: 1,
      maxAttempts: 2,
    });
    expect(
      after.availableAt.getTime() - before.getTime(),
    ).toBeGreaterThanOrEqual(30 * SECOND);
    expect(after.availableAt.getTime() - before.getTime()).toBeLessThan(
      35 * SECOND,
    );
  });

  it("queues under a round key, requeueing a cancelled or dead-lettered row in place and never inserting twice", async () => {
    const f = await syncingPair();
    const key = `copy:${randomUUID()}:1`;
    const spec = {
      idempotencyKey: key,
      workspaceId: f.workspaceId,
      operation: "PRODUCT_COPY",
      sourceShop: f.a,
      targetShop: f.b,
      lane: 2,
      linkId: randomUUID(),
    };
    const first = await prisma.$transaction((tx) => queueJob(tx, spec));
    await prisma.syncJob.update({
      where: { id: first.id },
      data: { status: "CANCELLED", attempts: 3 },
    });
    const requeued = await prisma.$transaction((tx) => queueJob(tx, spec));
    expect(requeued).toMatchObject({
      id: first.id,
      status: "PENDING",
      maxAttempts: 8,
    });
    await prisma.syncJob.update({
      where: { id: first.id },
      data: { status: "SUCCEEDED" },
    });
    expect(await prisma.$transaction((tx) => queueJob(tx, spec))).toMatchObject(
      {
        id: first.id,
        status: "SUCCEEDED",
      },
    );
    expect(await prisma.syncJob.count({ where: { idempotencyKey: key } })).toBe(
      1,
    );
  });

  it("recovers a new writer's lost lease by retrying from state, not holding it", async () => {
    const f = await syncingPair();
    const now = await databaseNow();
    const lost = await job(f, "PRODUCT_PASS", {
      linkId: randomUUID(),
      status: "RUNNING",
      leaseOwner: "gone",
      leaseUntil: new Date(now.getTime() - SECOND),
      availableAt: FAR,
    });
    await claimOnce();
    expect(await reload(lost.id)).toMatchObject({ status: "RETRY" });
    expect(await prisma.syncConflict.count({ where: { jobId: lost.id } })).toBe(
      0,
    );
  });

  describe("cancel paths close what they leave open (WP04)", () => {
    it("cancelJob closes the job's snapshot, attempt and run", async () => {
      const f = await syncingPair();
      const snapshot = await prisma.catalogSnapshot.create({
        data: { shopDomain: f.a, status: "RUNNING" },
      });
      const run = await prisma.reconciliationRun.create({
        data: {
          workspaceId: f.workspaceId,
          policyId: "p",
          status: "RUNNING",
          createdBy: "system",
        },
      });
      const importing = await job(f, "CATALOG_IMPORT", {
        sourceShop: f.a,
        targetShop: f.a,
        status: "RUNNING",
        attempts: 1,
        payload: { snapshotId: snapshot.id },
        availableAt: FAR,
      });
      const comparing = await job(f, "RECONCILE", {
        status: "RETRY",
        attempts: 1,
        payload: { runId: run.id },
        availableAt: FAR,
      });
      for (const created of [importing, comparing])
        await prisma.syncAttempt.create({
          data: { jobId: created.id, attempt: 1, status: "RUNNING" },
        });
      await cancelJob(owner(f), importing.id);
      await cancelJob(owner(f), comparing.id);
      expect(
        await prisma.catalogSnapshot.findUniqueOrThrow({
          where: { id: snapshot.id },
        }),
      ).toMatchObject({
        status: "FAILED",
        lastError: "CANCELLED",
      });
      expect(
        await prisma.reconciliationRun.findUniqueOrThrow({
          where: { id: run.id },
        }),
      ).toMatchObject({
        status: "FAILED",
      });
      expect(
        await prisma.syncAttempt.count({
          where: {
            jobId: { in: [importing.id, comparing.id] },
            status: "RUNNING",
          },
        }),
      ).toBe(0);
    });

    it("a job cancelled while it runs has its work closed by the fenced failure", async () => {
      const f = await syncingPair();
      const snapshot = await prisma.catalogSnapshot.create({
        data: { shopDomain: f.a, status: "RUNNING" },
      });
      jobHandlers.CATALOG_SWEEP = async (claimed) => {
        await prisma.syncJob.update({
          where: { id: claimed.id },
          data: { status: "CANCELLED", leaseOwner: null, leaseUntil: null },
        });
        throw new SyncError("NETWORK_TIMEOUT", "Lost.", true);
      };
      setSwitches({ SYNC: true, AUTOMATIC: true });
      const sweeping = await job(f, "CATALOG_SWEEP", {
        operation: "CATALOG_SWEEP",
        payload: { snapshotId: snapshot.id },
      });
      await claimOnce();
      expect(await reload(sweeping.id)).toMatchObject({ status: "CANCELLED" });
      expect(
        await prisma.syncAttempt.findFirstOrThrow({
          where: { jobId: sweeping.id },
        }),
      ).toMatchObject({ status: "CANCELLED", errorCode: "CANCELLED" });
    });

    it("a scope change cancels the two-way sync's writers too, and a mapping change does not", async () => {
      const f = await syncingPair();
      const pass = await job(f, "PRODUCT_PASS", {
        linkId: randomUUID(),
        availableAt: FAR,
      });
      const sweep = await job(f, "CATALOG_SWEEP", { availableAt: FAR });
      await prisma.shopConnection.update({
        where: { shopDomain: f.a },
        data: {
          scopes:
            "read_products,write_products,read_inventory,write_inventory,read_locations",
        },
      });
      await updateInstallationScopes(f.a, ["read_products"], {
        updatedAt: new Date(),
      });
      expect(await reload(pass.id)).toMatchObject({ status: "CANCELLED" });
      expect(await reload(sweep.id)).toMatchObject({ status: "PENDING" });
    });
  });

  describe("owner job actions", () => {
    it("retries a cancelled new operation, and still refuses to replay an approved plan", async () => {
      const f = await syncingPair();
      const cancelled = await job(f, "PRODUCT_COPY", {
        linkId: randomUUID(),
        status: "CANCELLED",
        attempts: 2,
        availableAt: FAR,
      });
      expect(await retryJob(owner(f), cancelled.id)).toMatchObject({
        status: "PENDING",
        maxAttempts: 7,
      });
      const plan = await job(f, "APPLY_PREVIEW", {
        status: "DEAD_LETTER",
        availableAt: FAR,
      });
      await expect(retryJob(owner(f), plan.id)).rejects.toMatchObject({
        code: "FRESH_PREVIEW_REQUIRED",
      });
      const oldCancelled = await job(f, "CATALOG_IMPORT", {
        status: "CANCELLED",
        sourceShop: f.a,
        targetShop: f.a,
        availableAt: FAR,
      });
      await expect(retryJob(owner(f), oldCancelled.id)).rejects.toMatchObject({
        code: "JOB_NOT_RETRYABLE",
      });
    });

    it("lets a read-only job run beside a location map change, not a write or an automation that is on", async () => {
      const f = await syncingPair("PAUSED");
      for (const [shop, locationGid] of [
        [f.a, "gid://shopify/Location/71"],
        [f.b, "gid://shopify/Location/72"],
      ])
        await prisma.locationSnapshot.create({
          data: { shopDomain: shop, locationGid, name: "Main", isActive: true },
        });
      const now = await databaseNow();
      const lease = {
        status: "RUNNING",
        leaseOwner: "w",
        leaseUntil: new Date(now.getTime() + 60 * SECOND),
        availableAt: FAR,
      };
      const importing = await job(f, "CATALOG_IMPORT", {
        ...lease,
        sourceShop: f.a,
        targetShop: f.a,
      });
      const mapping = {
        kind: "LOCATION",
        sourceShop: f.a,
        targetShop: f.b,
        sourceGid: "gid://shopify/Location/71",
        targetGid: "gid://shopify/Location/72",
      };
      await expect(saveMapping(owner(f), mapping)).resolves.toBeDefined();
      await prisma.syncJob.update({
        where: { id: importing.id },
        data: { status: "CANCELLED" },
      });
      const writing = await job(f, "PRODUCT_PASS", {
        ...lease,
        linkId: randomUUID(),
      });
      await expect(saveMapping(owner(f), mapping)).rejects.toMatchObject({
        code: "JOB_RUNNING",
      });
      await prisma.syncJob.update({
        where: { id: writing.id },
        data: { status: "CANCELLED" },
      });
      await prisma.pairAutomation.update({
        where: { id: f.automation!.id },
        data: { status: "ON" },
      });
      await expect(saveMapping(owner(f), mapping)).rejects.toMatchObject({
        code: "PAUSE_REQUIRED",
      });
    });
  });
});
