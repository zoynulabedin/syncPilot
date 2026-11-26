import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-products";
import {
  advance,
  productPair,
  reload,
  settle,
  switches,
  twins,
} from "./harness";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

const MINUTE = 60_000;

describe.skipIf(!process.env.TEST_DATABASE_URL)("product sweeps", () => {
  const clock = useSimulatedClock();
  beforeEach(() => {
    fake.reset();
    switches();
  });
  afterEach(async () => {
    expect(fake.crossed()).toEqual([]);
    vi.unstubAllEnvs();
    await clock.reset();
  });
  afterAll(() => prisma.$disconnect());

  it("the changed sweep, every 15 minutes, finds an edit that sent no delivery", async () => {
    const f = await productPair({ sweeps: true });
    const { a, b } = await twins(f);
    await settle(clock);
    await fake.edit(f.a, a.id, { title: "No webhook" }, false);
    await advance(clock, 16 * MINUTE);
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("No webhook");
    expect(
      fake.calls.filter(
        (call) => call.operation === "SyncPilotChangedProducts",
      ).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it("the full sweep marks a link whose product the store no longer lists, and the pass starts the delete flow; an unknown product takes the new-product path", async () => {
    const f = await productPair({ sweeps: true });
    const kept = await twins(f);
    const lost = await twins(f);
    fake.stores.get(f.b)!.delete(lost.b.id);
    // A kind the copy never sends, so the new-product path ends at its exclusion.
    const stranger = fake.product(f.a, { title: "Not linked", giftCard: true });
    await settle(clock);
    // NEW_PRODUCT settles until the product is 30 s old (5.3 step 4).
    await advance(clock, 60_000);
    await settle(clock);
    expect(await reload(lost.link.id)).toMatchObject({
      state: "DELETE_WAIT",
      deletedSide: "B",
    });
    expect((await reload(kept.link.id)).state).toBe("ACTIVE");
    const excluded = await prisma.productMapping.findFirstOrThrow({
      where: { workspaceId: f.workspaceId, sourceProductGid: stranger.id },
    });
    expect(excluded).toMatchObject({
      state: "EXCLUDED",
      holdReason: "GIFT_CARD",
      targetProductGid: null,
    });
    expect(
      await prisma.dirtyResource.findFirstOrThrow({
        where: { shopDomain: f.a, gid: stranger.id },
      }),
    ).toMatchObject({ productMappingId: excluded.id });
    expect(fake.mutations()).toEqual([]);
  });

  it("runs the full sweep once when recovery or a Resume opens its window, whatever the hourly cadence says", async () => {
    const f = await productPair();
    const { a, b } = await twins(f);
    const now = await databaseNow();
    const recent = new Date(now.getTime() - 30 * MINUTE).toISOString();
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: {
        recoveryUntil: new Date(now.getTime() + 10 * MINUTE),
        sweepState: {
          products: {
            A: { changedQueuedAt: now.toISOString(), fullQueuedAt: recent },
            B: { changedQueuedAt: now.toISOString(), fullQueuedAt: recent },
          },
        },
      },
    });
    await fake.edit(f.a, a.id, { title: "Missed in the outage" }, false);
    await settle(clock);
    expect(fake.get(f.b, b.id)!.title).toBe("Missed in the outage");
    expect(
      await prisma.syncJob.count({
        where: { workspaceId: f.workspaceId, operation: "CATALOG_SWEEP" },
      }),
    ).toBe(2);
  });

  it("a store that answers for another stops everything from its side, and nothing is marked", async () => {
    const f = await productPair({ sweeps: true });
    const { b } = await twins(f);
    fake.answerAs.set(f.b, "somewhere-else.myshopify.com");
    fake.stores.get(f.b)!.delete(b.id);
    await settle(clock);
    const holds = (
      await prisma.pairAutomation.findUniqueOrThrow({
        where: { id: f.automation!.id },
      })
    ).holds as Record<string, { held: boolean }>;
    expect(holds["SHOP_MISMATCH:B"]).toMatchObject({ held: true });
    expect(
      await prisma.dirtyResource.count({ where: { shopDomain: f.b } }),
    ).toBe(0);
  });
});
