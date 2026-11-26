import { randomUUID } from "node:crypto";
import prisma from "../../../app/db.server";
import { databaseNow } from "../../../app/services/database-clock.server";
import { runStockOnce } from "../../../app/services/stock-lane.server";
import type { useSimulatedClock } from "../simulated-clock";
import {
  linkedProduct,
  mappedLocation,
  syncingPair,
  type Pair,
} from "../two-way-fixtures";
import { fake } from "./fake-shopify";

/**
 * Drives real code against the two-store fake on real PostgreSQL with the simulated
 * clock: deliveries become WebhookEvent rows as the routes store them, the lane runs
 * one exported step at a time, and the clock jumps to the next thing due. No test
 * sleeps.
 */
export type Clock = ReturnType<typeof useSimulatedClock>;
export type Letter = "A" | "B";
export const SECOND = 1000,
  MINUTE = 60_000,
  HOUR = 3_600_000;

const SWITCHES = [
  "SYNC_WRITE_ENABLED",
  "INVENTORY_WRITE_ENABLED",
  "AUTOMATIC_SYNC_ENABLED",
  "PRODUCT_DELETE_ENABLED",
] as const;
/** Sets the write switches for a test; returns a function that puts them back. */
export function switches(
  on: Partial<Record<"SYNC" | "INVENTORY" | "AUTOMATIC", boolean>>,
) {
  const before = Object.fromEntries(
    SWITCHES.map((name) => [name, process.env[name]]),
  );
  const set = (name: string, value: boolean | undefined) => {
    if (value === undefined) return;
    process.env[name] = value ? "true" : "false";
  };
  set("SYNC_WRITE_ENABLED", on.SYNC);
  set("INVENTORY_WRITE_ENABLED", on.INVENTORY);
  set("AUTOMATIC_SYNC_ENABLED", on.AUTOMATIC);
  return () => {
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  };
}
export const allOn = () =>
  switches({ SYNC: true, INVENTORY: true, AUTOMATIC: true });

export type WorldKey = {
  id: string;
  variantId: string;
  item: Record<Letter, string>;
  product: Record<Letter, string>;
  linkId: string;
  side: Record<Letter, string>;
};

export class World {
  worker = `world-${randomUUID()}`;
  keys: WorldKey[] = [];
  truth: number[] = [];
  /** Breaches a world's own checks found while it ran (i3b and the like). */
  extra: string[] = [];
  constructor(
    public f: Pair,
    public location: Record<Letter, string>,
    public locationId: string,
    public clock: Clock,
  ) {}
  get scope() {
    return { workspaceIds: [this.f.workspaceId] };
  }
  shop(letter: Letter) {
    return letter === "A" ? this.f.a : this.f.b;
  }
  async sync() {
    fake.syncClock(await databaseNow());
  }
  now() {
    return fake.now();
  }

  /** A linked variant with an ACTIVE key whose stores both show `start`. */
  async addKey(start: number | { A: number; B: number; agreed?: number }) {
    const numbers =
      typeof start === "number" ? { A: start, B: start, agreed: start } : start;
    const { variants, link, productA, productB } = await linkedProduct(this.f);
    const variant = variants[0];
    const item = {
      A: variant.sourceInventoryGid!,
      B: variant.targetInventoryGid!,
    };
    const key = await prisma.stockKey.create({
      data: {
        workspaceId: this.f.workspaceId,
        storePairId: this.f.pair.id,
        variantMappingId: variant.id,
        locationMappingId: this.locationId,
        state: "ACTIVE",
        agreed: numbers.agreed ?? numbers.A,
        settledAt: new Date(),
        sides: {
          create: (["A", "B"] as const).map((side) => ({
            side,
            shopDomain: this.shop(side),
            itemGid: item[side],
            locationGid: this.location[side],
            seen: numbers[side],
          })),
        },
      },
      include: { sides: true },
    });
    await this.sync();
    fake.stock(this.f.a, item.A, this.location.A, numbers.A, {
      product: productA,
    });
    fake.stock(this.f.b, item.B, this.location.B, numbers.B, {
      product: productB,
    });
    const entry: WorldKey = {
      id: key.id,
      variantId: variant.id,
      item,
      product: { A: productA, B: productB },
      linkId: link.id,
      side: {
        A: key.sides.find((s) => s.side === "A")!.id,
        B: key.sides.find((s) => s.side === "B")!.id,
      },
    };
    this.keys.push(entry);
    this.truth.push(numbers.agreed ?? numbers.A);
    return entry;
  }

  level(letter: Letter, index = 0) {
    return fake.level(
      this.shop(letter),
      this.keys[index].item[letter],
      this.location[letter],
    )!;
  }
  available(letter: Letter, index = 0) {
    return this.level(letter, index).available;
  }
  /** A real sale in one store. */
  sell(
    letter: Letter,
    units: number,
    index = 0,
    delivery: Parameters<typeof fake.sell>[4] = {},
  ) {
    fake.sell(
      this.shop(letter),
      this.keys[index].item[letter],
      this.location[letter],
      units,
      delivery,
    );
    this.truth[index] -= units;
  }
  /** A person types a number in one store; the truth moves by what they changed. */
  type(
    letter: Letter,
    available: number,
    index = 0,
    delivery: Parameters<typeof fake.type>[4] = {},
  ) {
    this.truth[index] += available - this.available(letter, index);
    fake.type(
      this.shop(letter),
      this.keys[index].item[letter],
      this.location[letter],
      available,
      delivery,
    );
  }

  async deliverDue() {
    const shops = new Set([this.f.a, this.f.b]);
    const due = fake.due().filter((delivery) => shops.has(delivery.shop));
    // Deliveries for other worlds' shops go back on the queue.
    for (const delivery of due)
      await prisma.webhookEvent.create({
        data: {
          shopDomain: delivery.shop,
          deliveryId: randomUUID(),
          topic: delivery.topic,
          resourceId: delivery.item,
          locationGid: delivery.location ?? null,
          signedUpdatedAt: delivery.updatedAt,
        },
      });
    return due.length;
  }

  /** One step of the stock loop. */
  async step(worker = this.worker) {
    fake.landStalled();
    await this.deliverDue();
    const result = await runStockOnce(worker, this.scope);
    await this.sync();
    return result;
  }

  /** The next time something is due for this world, after `now`. */
  private async nextTime(now: number) {
    const at = new Date(now);
    const [row] = await prisma.$queryRaw<{ next: Date | null }[]>`
      SELECT min(CASE WHEN "leaseUntil" > ${at}::timestamp THEN "leaseUntil" ELSE "wakeAt" END) AS next
      FROM "StockKey" WHERE "workspaceId" = ${this.f.workspaceId} AND "wakeAt" IS NOT NULL
        AND ("wakeAt" > ${at}::timestamp OR "leaseUntil" > ${at}::timestamp)`;
    const times = [
      row?.next?.getTime(),
      fake.nextDelivery() ?? undefined,
    ].filter((time): time is number => time !== undefined && time > now);
    return times.length ? Math.min(...times) : null;
  }

  /** Runs the loop for `ms` of simulated time, jumping to whatever is due next. */
  async run(
    ms: number,
    options: { worker?: string; idleStepMs?: number } = {},
  ) {
    await this.sync();
    const end = this.now() + ms;
    for (let round = 0; round < 6000; round++) {
      const result = await this.step(options.worker);
      const now = this.now();
      if (now >= end) return;
      if (result.intake.processed || result.worked || result.seeded) continue;
      const next = await this.nextTime(now);
      const target = Math.min(
        end,
        next ?? end,
        now + (options.idleStepMs ?? MINUTE),
      );
      await this.clock.advance(Math.max(1, target - now));
      await this.sync();
    }
    throw new Error("The world never settled");
  }

  async key(index = 0) {
    return prisma.stockKey.findUniqueOrThrow({
      where: { id: this.keys[index].id },
      include: { sides: { orderBy: { side: "asc" } } },
    });
  }
  async sideRow(letter: Letter, index = 0) {
    return prisma.stockKeySide.findUniqueOrThrow({
      where: { id: this.keys[index].side[letter] },
    });
  }
  writes(letter?: Letter) {
    return fake.applies(letter ? this.shop(letter) : undefined).length;
  }
  async events(kind?: string, index = 0) {
    return prisma.stockEvent.findMany({
      where: { stockKeyId: this.keys[index].id, ...(kind ? { kind } : {}) },
      orderBy: [{ at: "asc" }, { id: "asc" }],
    });
  }
  async conflicts(code?: string) {
    return prisma.syncConflict.findMany({
      where: { workspaceId: this.f.workspaceId, ...(code ? { code } : {}) },
    });
  }
  async ops(index = 0) {
    return prisma.stockOp.findMany({
      where: { stockKeyId: this.keys[index].id },
      orderBy: { firstSentAt: "asc" },
    });
  }

  /**
   * The invariants of section 3 that a finished world can be asked: i1 equal, i2 the
   * truth, i5 every landed write applied once and recorded as applied.
   */
  async invariants() {
    const broken: string[] = [...this.extra];
    for (let index = 0; index < this.keys.length; index++) {
      const a = this.available("A", index),
        b = this.available("B", index);
      if (a !== b) broken.push(`i1 key ${index}: ${a} / ${b}`);
      if (a !== this.truth[index] || b !== this.truth[index])
        broken.push(`i2 key ${index}: ${a} / ${b}, truth ${this.truth[index]}`);
    }
    for (const [key, times] of fake.applied)
      if (times > 1) broken.push(`i5 key ${key} applied ${times} times`);
    const ops = await prisma.stockOp.findMany({
      where: { workspaceId: this.f.workspaceId },
    });
    for (const op of ops) {
      const variables = JSON.parse(op.requestJson) as {
        idempotencyKey: string;
      };
      const landed = (fake.applied.get(variables.idempotencyKey) ?? 0) > 0;
      const recorded = ["APPLIED", "ASSUMED_APPLIED"].includes(op.status);
      if (landed && !recorded && op.status !== "SENT")
        broken.push(`i5 op ${op.id} landed but recorded ${op.status}`);
      if (recorded && !landed && !fake.assumptions.replayStale)
        broken.push(`i5 op ${op.id} recorded applied but never landed`);
    }
    return broken;
  }
}

const created: string[] = [];
/**
 * Turns every world this file made OFF, so a later file's stock loop, which claims
 * across workspaces, finds nothing of them to claim or sweep.
 */
export async function retireWorlds() {
  await prisma.pairAutomation.updateMany({
    where: { id: { in: created.splice(0) } },
    data: { status: "OFF" },
  });
}

/** A paired world, ON by default, with `turnedOnBy` an active owner of store A. */
export async function world(
  clock: Clock,
  options: {
    status?: string;
    targetMode?: string;
    limits?: Record<string, number>;
  } = {},
) {
  const f = await syncingPair(options.status ?? "ON");
  await prisma.pairAutomation.update({
    where: { id: f.automation!.id },
    data: {
      turnedOnBy: `${f.a}:101`,
      targetMode: options.targetMode ?? "MIRROR",
      limits: options.limits ?? {},
      // The nightly check runs only when a test asks for it.
      sweepState: {
        nightly: new Date(Date.now() + 365 * 24 * HOUR).toISOString(),
      },
    },
  });
  created.push(f.automation!.id);
  const location = await mappedLocation(f);
  const w = new World(
    f,
    { A: location.sourceLocationGid, B: location.targetLocationGid },
    location.id,
    clock,
  );
  await w.sync();
  return w;
}

/** The owner of store A, as requireOwner sees them. */
export const ownerOf = (w: World) => ({
  shop: w.f.a,
  userId: "101",
  role: "OWNER" as const,
});
export const ownerB = (w: World) => ({
  shop: w.f.b,
  userId: "202",
  role: "OWNER" as const,
});
