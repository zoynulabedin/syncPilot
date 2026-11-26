import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../app/db.server";
import {
  letGuardThrough,
  undoGuardHold,
} from "../../../app/services/product-actions.server";
import { useSimulatedClock } from "../simulated-clock";
import { fake } from "./fake-products";
import { owner, productPair, reload, settle, switches, twins } from "./harness";
import { syncingPair, type Pair } from "../two-way-fixtures";

vi.mock("../../../app/services/shopify-client.server", async () => {
  const { fake } = await import("./fake-products");
  return {
    shopifyRequest: (...args: Parameters<typeof fake.request>) =>
      fake.request(...args),
  };
});

/** The owner may lower a kind's limit; these tests do, so a few links trip it. */
async function limit(f: Pair, guard: Record<string, number>) {
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: { limits: { guard } },
  });
}
const holds = async (f: Pair) =>
  (
    await prisma.pairAutomation.findUniqueOrThrow({
      where: { id: f.automation!.id },
    })
  ).holds as Record<string, { held: boolean; count?: number }>;

describe.skipIf(!process.env.TEST_DATABASE_URL)("the product guard", () => {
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

  it("holds products with changed fields from one side over the limit, and Let these through gives every held link a pass", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 3 });
    const links: Awaited<ReturnType<typeof twins>>[] = [];
    for (let i = 0; i < 5; i++) links.push(await twins(f));
    for (const { a } of links)
      await fake.edit(f.a, a.id, { title: "Bulk edit" });
    await settle(clock);
    const crossed = () =>
      links.filter(({ b }) => fake.get(f.b, b.id)!.title === "Bulk edit")
        .length;
    expect(crossed()).toBe(3);
    expect((await holds(f))["CHANGED_FIELDS:A"]).toMatchObject({
      held: true,
      count: 5,
      limit: 3,
      links: expect.arrayContaining(
        links
          .filter(({ b }) => fake.get(f.b, b.id)!.title !== "Bulk edit")
          .map(({ link }) => link.id),
      ),
    });
    // An owner of another workspace acts only on their own pair, where nothing is held.
    const stranger = await syncingPair("ON");
    await expect(
      letGuardThrough(
        { shop: stranger.a, userId: "101", role: "OWNER" },
        { kind: "CHANGED_FIELDS", side: "A" },
      ),
    ).rejects.toMatchObject({ code: "NOT_HELD" });
    expect(
      await prisma.auditEvent.count({
        where: { workspaceId: f.workspaceId, action: "GUARD_HOLD" },
      }),
    ).toBe(1);
    // A change from the other side is another direction, and still flows.
    await fake.edit(f.b, links[0].b.id, { vendor: "From B" });
    await settle(clock);
    expect(fake.get(f.a, links[0].a.id)!.vendor).toBe("From B");
    const { links: released } = await letGuardThrough(owner(f), {
      kind: "CHANGED_FIELDS",
      side: "A",
    });
    expect(released).toBe(2);
    await settle(clock);
    expect(crossed()).toBe(5);
    expect((await holds(f))["CHANGED_FIELDS:A"]).toMatchObject({
      held: false,
      allowance: 6,
    });
  });

  it("holds a status moved away from ACTIVE over its limit, while the rest of the pass still syncs", async () => {
    const f = await productPair();
    await limit(f, { STATUS_AWAY: 1 });
    const links = [await twins(f), await twins(f), await twins(f)];
    for (const { a } of links)
      await fake.edit(f.a, a.id, { status: "UNLISTED", vendor: "Moved" });
    await settle(clock);
    expect(links.map(({ b }) => fake.get(f.b, b.id)!.vendor)).toEqual([
      "Moved",
      "Moved",
      "Moved",
    ]);
    expect(
      links.filter(({ b }) => fake.get(f.b, b.id)!.status === "UNLISTED"),
    ).toHaveLength(1);
    expect((await holds(f))["STATUS_AWAY:A"]).toMatchObject({ held: true });
  });

  it("holds automatic overwrites over their limit", async () => {
    const f = await productPair();
    await limit(f, { AUTO_OVERWRITES: 1 });
    const links = [await twins(f), await twins(f)];
    for (const { a, b } of links) {
      await fake.edit(f.b, b.id, { title: "B wrote" }, false);
      await fake.edit(f.a, a.id, { title: "A wrote later" });
    }
    await settle(clock);
    expect(
      links.filter(({ b }) => fake.get(f.b, b.id)!.title === "A wrote later"),
    ).toHaveLength(1);
    expect(
      await prisma.syncConflict.count({
        where: { workspaceId: f.workspaceId, code: "AUTO_OVERWRITE" },
      }),
    ).toBe(1);
    expect((await holds(f))["AUTO_OVERWRITES:A"]).toMatchObject({ held: true });
  });

  it("Undo writes the other store's values back into the held links", async () => {
    const f = await productPair();
    await limit(f, { CHANGED_FIELDS: 1 });
    const links = [await twins(f), await twins(f), await twins(f)];
    for (const { b } of links)
      await fake.edit(f.b, b.id, { title: "Mistake", tags: ["oops"] });
    await settle(clock);
    expect(
      links.filter(({ a }) => fake.get(f.a, a.id)!.title === "Mistake"),
    ).toHaveLength(1);
    await undoGuardHold(owner(f), { kind: "CHANGED_FIELDS", side: "B" });
    await settle(clock);
    const held = links.filter(
      ({ a }) => fake.get(f.a, a.id)!.title !== "Mistake",
    );
    expect(held).toHaveLength(2);
    for (const { a, b } of held) {
      expect(fake.get(f.b, b.id)!.title).toBe("Hat");
      expect(fake.get(f.b, b.id)!.tags).toEqual([]);
      expect(fake.get(f.a, a.id)!.tags).toEqual([]);
    }
    expect((await holds(f))["CHANGED_FIELDS:B"]).toBeUndefined();
  });

  it("a wiped store stops everything from its side: no product is marked gone and no edit crosses", async () => {
    const f = await productPair({ sweeps: true });
    const links = [];
    for (let i = 0; i < 12; i++) links.push(await twins(f));
    for (const { b } of links.slice(1)) fake.stores.get(f.b)!.delete(b.id);
    await settle(clock);
    expect((await holds(f))["WIPED:B"]).toMatchObject({ held: true });
    await fake.edit(f.b, links[0].b.id, { title: "From a wiped store" });
    await settle(clock);
    expect(fake.get(f.a, links[0].a.id)!.title).toBe("Hat");
    for (const { link } of links)
      expect((await reload(link.id)).state).toBe("ACTIVE");
    expect(fake.mutations()).toEqual([]);
    // The owner checked the store and lets it through: the waiting edit crosses.
    await letGuardThrough(owner(f), { kind: "WIPED", side: "B" });
    await settle(clock);
    expect((await holds(f))["WIPED:B"]).toMatchObject({ held: false });
    expect(fake.get(f.a, links[0].a.id)!.title).toBe("From a wiped store");
  });
});
