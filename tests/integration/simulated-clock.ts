import { afterAll, beforeAll } from "vitest";
import prisma from "../../app/db.server";
import { readDatabaseClock } from "../../app/services/database-clock.server";

/**
 * The simulated clock (WPAS-v2 section 13). In this disposable database only,
 * `pg_catalog.clock_timestamp()` and `pg_catalog.now()` are replaced, as
 * withMachineClockSkewed does, but by the machine's clock plus an offset read from the
 * one-row table `test_clock`. So `advance(ms)` moves the database's clock, and every
 * default and comparison made with it, with no reconnect and no sleep. Prisma's
 * `@default(now())` is stamped by its engine and does not move, which is why compared
 * columns take database defaults.
 */
export function useSimulatedClock() {
  const run = async (statements: string[]) => {
    const { database } = await readDatabaseClock();
    if (!/^syncpilot_test_[a-f0-9]+$/.test(database))
      throw new Error("Only a disposable test database's clock may be moved");
    for (const statement of statements)
      await prisma.$executeRawUnsafe(statement);
    // PostgreSQL does not replan a statement for a changed built-in function. Once
    // the functions read the table, a later advance needs no reconnect.
    await prisma.$disconnect();
  };
  const machine = (name: string, volatility: string) =>
    `CREATE OR REPLACE FUNCTION pg_catalog.machine_${name}() RETURNS timestamptz LANGUAGE internal ${volatility} AS '${name}'`;
  // A built-in is called by its OID, so the replacement works only because PostgreSQL
  // inlines a one-expression SQL body into each query. A sub-select would stop the
  // inlining, so the offset is read by a function of its own.
  const moved = (name: string, volatility: string) =>
    `CREATE OR REPLACE FUNCTION pg_catalog.${name}() RETURNS timestamptz LANGUAGE sql ${volatility} AS $$SELECT pg_catalog.machine_${name}() + public.test_clock_offset()$$`;
  const internal = (name: string, volatility: string) =>
    `CREATE OR REPLACE FUNCTION pg_catalog.${name}() RETURNS timestamptz LANGUAGE internal ${volatility} AS '${name}'`;
  beforeAll(() =>
    run([
      `CREATE TABLE IF NOT EXISTS public.test_clock (id integer PRIMARY KEY, offset_ms double precision NOT NULL DEFAULT 0)`,
      `INSERT INTO public.test_clock (id, offset_ms) VALUES (1, 0) ON CONFLICT (id) DO UPDATE SET offset_ms = 0`,
      `CREATE OR REPLACE FUNCTION public.test_clock_offset() RETURNS interval LANGUAGE plpgsql STABLE AS $$BEGIN RETURN make_interval(secs => (SELECT offset_ms FROM public.test_clock WHERE id = 1) / 1000.0); END$$`,
      machine("clock_timestamp", "VOLATILE"),
      machine("now", "STABLE"),
      moved("clock_timestamp", "VOLATILE"),
      moved("now", "STABLE"),
    ]),
  );
  afterAll(() =>
    run([
      internal("clock_timestamp", "VOLATILE"),
      internal("now", "STABLE"),
      "DROP FUNCTION IF EXISTS pg_catalog.machine_clock_timestamp()",
      "DROP FUNCTION IF EXISTS pg_catalog.machine_now()",
      "DROP FUNCTION IF EXISTS public.test_clock_offset()",
      "DROP TABLE IF EXISTS public.test_clock",
    ]),
  );
  return {
    /** Moves the database's clock forward by `ms`, for every connection at once. */
    advance: async (ms: number) => {
      await prisma.$executeRaw`UPDATE public.test_clock SET offset_ms = offset_ms + ${ms} WHERE id = 1`;
    },
    /** Back to the machine's own time. */
    reset: async () => {
      await prisma.$executeRaw`UPDATE public.test_clock SET offset_ms = 0 WHERE id = 1`;
    },
    offset: async () =>
      Number(
        (
          await prisma.$queryRaw<{ offset_ms: number }[]>`
            SELECT offset_ms FROM public.test_clock WHERE id = 1`
        )[0]?.offset_ms ?? 0,
      ),
  };
}
