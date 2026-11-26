import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import prisma from "../../../app/db.server";
import { confirmPairing } from "../../../app/services/control-plane.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { approveDeleteDirection } from "../../../app/services/delete-flow.server";
import { revokeInstallation } from "../../../app/services/installation.server";
import {
  pausePair,
  resumePair,
  turnOffPair,
} from "../../../app/services/pair-controls.server";
import {
  ERASURE_COVERAGE,
  processPrivacyRequest,
  receivePrivacyRequest,
} from "../../../app/services/privacy.server";
import { rearmNow } from "../../../app/services/product-scheduler.server";
import { purgeSyncRows } from "../../../app/services/sync-purge.server";
import { useSimulatedClock } from "../simulated-clock";
import { syncingPair, type Pair } from "../two-way-fixtures";
import { fake } from "../products/fake-products";
import {
  advance,
  owner,
  productPair,
  reload,
  settle,
  switches,
  twins,
} from "../products/harness";
import { deletes, personDeletes } from "./fake-deletes";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { request } = await import("./fake-deletes");
  return {
    shopifyRequest: (...args: Parameters<typeof request>) => request(...args),
  };
});

const MINUTE = 60_000;
const DAY = 86_400_000;
const ON = { SYNC: true, AUTOMATIC: true, DELETE: true };
const ownerB = (f: Pair) => ({
  shop: f.b,
  userId: "202",
  role: "OWNER" as const,
});

async function archive(
  f: Pair,
  status: string,
  seenAt: Date,
  appliedAt: Date | null = null,
  productMappingId: string = randomUUID(),
) {
  return prisma.productArchive.create({
    data: {
      workspaceId: f.workspaceId,
      productMappingId,
      linkKey: randomUUID(),
      deletedFromShop: f.b,
      survivorShop: f.a,
      seenAt,
      appliedAt,
      status,
      lastCopy: { source: "BASES", fields: { title: "Hat" } },
    },
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "deletes across a pair's lifecycle",
  () => {
    const clock = useSimulatedClock();
    beforeEach(() => {
      fake.reset();
      deletes.reset();
      switches(ON);
      rearmNow();
    });
    afterEach(async () => {
      expect(fake.crossed()).toEqual([]);
      vi.unstubAllEnvs();
      await clock.reset();
    });
    afterAll(() => prisma.$disconnect());

    it("Turn off, then delete copies: the origin is untouched, also with a dirty row and a waiting delete pending at Turn off", async () => {
      const f = await productPair();
      const waiting = await twins(f);
      const dirty = await twins(f);
      const plain = await twins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, waiting.b.id);
      await settle(clock);
      expect((await reload(waiting.link.id)).state).toBe("DELETE_WAIT");
      await pausePair(owner(f));
      // An edit that is still a dirty row when the pair turns off.
      await fake.edit(f.b, dirty.b.id, { title: "Late edit" });
      await settle(clock);
      const result = await turnOffPair(owner(f));
      expect(result).toMatchObject({ deletesDropped: 1 });
      expect(await reload(waiting.link.id)).toMatchObject({
        state: "UNLINKED",
        holdReason: "TURNED_OFF",
        deleteDueAt: null,
      });
      expect(
        await prisma.productArchive.findFirstOrThrow({
          where: { productMappingId: waiting.link.id },
        }),
      ).toMatchObject({ status: "CANCELLED" });
      expect(
        await prisma.auditEvent.count({
          where: {
            workspaceId: f.workspaceId,
            action: "PENDING_DELETES_DROPPED",
          },
        }),
      ).toBe(1);
      // A person now deletes the copies in B; nothing follows in A.
      await personDeletes(f.b, dirty.b.id);
      await personDeletes(f.b, plain.b.id);
      await settle(clock);
      await advance(clock, 30 * MINUTE);
      await settle(clock);
      expect(deletes.sent()).toEqual([]);
      for (const { a } of [waiting, dirty, plain])
        expect(fake.get(f.a, a.id)).toBeDefined();
      expect(fake.mutations()).toEqual([]);
    });

    it("uninstall during the grace, pair again, approve the direction, then Resume: the delete ends DELETE_HELD, and the archive moves with its link", async () => {
      const f = await productPair();
      const { a, b, link } = await twins(f);
      await approveDeleteDirection(owner(f), { direction: "B_TO_A" });
      await personDeletes(f.b, b.id);
      await settle(clock);
      expect((await reload(link.id)).deleteGatesOpenAtSeen).toBe(true);
      await revokeInstallation(f.b);
      await advance(clock, 2 * MINUTE);
      // B is installed again, then the two owners pair the stores from B.
      await prisma.shopConnection.update({
        where: { shopDomain: f.b },
        data: { status: "CONNECTED", uninstalledAt: null },
      });
      await prisma.workspaceMember.updateMany({
        where: { workspaceId: f.workspaceId },
        data: { status: "REVOKED" },
      });
      const now = await databaseNow();
      const request = await prisma.storePairingRequest.create({
        data: {
          initiatingShop: f.b,
          destinationShop: f.a,
          state: "ACCEPTED",
          expiresAt: new Date(now.getTime() + 60 * MINUTE),
          initiatingActor: "202",
          destinationActor: "101",
          destinationApprovedAt: now,
          organizationConfirmed: true,
        },
      });
      const { workspace } = await confirmPairing(ownerB(f), {
        requestId: request.id,
      });
      expect(await reload(link.id)).toMatchObject({
        workspaceId: workspace.id,
        state: "DELETE_WAIT",
        deleteGatesOpenAtSeen: null,
      });
      expect(
        await prisma.productArchive.findFirstOrThrow({
          where: { productMappingId: link.id },
        }),
      ).toMatchObject({ workspaceId: workspace.id, status: "WAITING" });
      await approveDeleteDirection(ownerB(f), { direction: "B_TO_A" });
      await resumePair(ownerB(f));
      rearmNow();
      await advance(clock, 10 * MINUTE);
      await settle(clock);
      expect((await reload(link.id)).state).toBe("DELETE_HELD");
      expect(deletes.sent()).toEqual([]);
      expect(fake.get(f.a, a.id)).toBeDefined();
    });

    it("erasure removes a store's archive rows, by workspace and by either shop, and keeps every other pair's", async () => {
      expect(ERASURE_COVERAGE.byWorkspace).toContain("ProductArchive");
      const f = await syncingPair();
      const other = await syncingPair();
      const now = await databaseNow();
      await archive(f, "APPLIED", now, now);
      await archive(f, "WAITING", now);
      await archive(other, "APPLIED", now, now);
      await revokeInstallation(f.a);
      const request = await receivePrivacyRequest(
        f.a,
        "SHOP_REDACT",
        randomUUID(),
      );
      await prisma.shopConnection.update({
        where: { shopDomain: f.a },
        data: { uninstalledAt: new Date(Date.now() - 49 * 3_600_000) },
      });
      expect(await processPrivacyRequest(request.id)).toBe(true);
      expect(
        await prisma.productArchive.count({
          where: { workspaceId: f.workspaceId },
        }),
      ).toBe(0);
      expect(
        await prisma.productArchive.count({
          where: { OR: [{ deletedFromShop: f.a }, { survivorShop: f.a }] },
        }),
      ).toBe(0);
      expect(
        await prisma.productArchive.count({
          where: { workspaceId: other.workspaceId },
        }),
      ).toBe(1);
    });

    it("SYNC_PURGE removes archive rows after a year, and never one whose delete is still in progress", async () => {
      const f = await syncingPair();
      const now = await databaseNow();
      const old = new Date(now.getTime() - 366 * DAY);
      const young = new Date(now.getTime() - 100 * DAY);
      const waiting = async (state: string) =>
        (
          await prisma.productMapping.create({
            data: {
              workspaceId: f.workspaceId,
              sourceShopDomain: f.a,
              sourceProductGid: `gid://shopify/Product/${randomUUID()}`,
              targetShopDomain: f.b,
              targetProductGid: `gid://shopify/Product/${randomUUID()}`,
              linkKey: randomUUID(),
              state,
              deletedSide: "B",
            },
          })
        ).id;
      const gone = [
        await archive(f, "APPLIED", old, old),
        await archive(f, "BOTH_GONE", old, old),
        await archive(f, "KEPT", old),
        await archive(f, "CANCELLED", old),
        // Its link left the delete flow some other way (Stop syncing).
        await archive(f, "WAITING", old, null, await waiting("UNLINKED")),
      ];
      const kept = [
        await archive(f, "APPLIED", old, young),
        await archive(f, "APPLIED", young, young),
        await archive(f, "WAITING", old, null, await waiting("DELETE_WAIT")),
        await archive(f, "SAVED", old, null, await waiting("DELETING")),
        await archive(f, "HELD", old, null, await waiting("DELETE_HELD")),
      ];
      const counts = await purgeSyncRows();
      expect(counts.productArchive).toBeGreaterThanOrEqual(gone.length);
      const left = (
        await prisma.productArchive.findMany({
          where: { workspaceId: f.workspaceId },
        })
      ).map((row) => row.id);
      expect(left.sort()).toEqual(kept.map((row) => row.id).sort());
    });
  },
);
