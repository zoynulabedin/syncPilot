import { afterAll, describe, expect, it } from "vitest";
import prisma from "../../app/db.server";
import { databaseNow } from "../../app/services/database-clock.server";
import { useSimulatedClock } from "./simulated-clock";

const HOUR = 3_600_000;

describe.skipIf(!process.env.TEST_DATABASE_URL)("the simulated clock", () => {
  const clock = useSimulatedClock();
  afterAll(() => prisma.$disconnect());

  it("moves clock_timestamp(), now(), databaseNow and database-clock defaults together, with no reconnect", async () => {
    const before = await databaseNow();
    await clock.advance(3 * HOUR);
    const [row] = await prisma.$queryRaw<{ clock: Date; now: Date }[]>`
      SELECT (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS clock,
        (now() AT TIME ZONE 'UTC')::timestamp(3) AS now`;
    const moved = await databaseNow();
    for (const time of [row.clock, row.now, moved]) {
      expect(time.getTime() - before.getTime()).toBeGreaterThanOrEqual(
        3 * HOUR,
      );
      expect(time.getTime() - before.getTime()).toBeLessThan(3 * HOUR + 60_000);
    }
    const stamped = await prisma.workerHeartbeat.create({
      data: { id: `clock-${Date.now()}`, status: "RUNNING" },
    });
    expect(stamped.seenAt.getTime()).toBeGreaterThanOrEqual(moved.getTime());
    // Each advance adds; reset returns to the machine's time.
    await clock.advance(HOUR);
    expect(await clock.offset()).toBe(4 * HOUR);
    await clock.reset();
    expect((await databaseNow()).getTime() - before.getTime()).toBeLessThan(
      60_000,
    );
  });
});
