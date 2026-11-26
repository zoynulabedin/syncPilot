import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { isInfrastructureError } from "../app/services/intake.server";

const clientVersion = "6.19.3";
const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError("failed", {
    code,
    clientVersion,
    meta,
  });
// The message Prisma 6 gives a model query's other database errors, as this database raised them.
const unknown = (state: string) =>
  new Prisma.PrismaClientUnknownRequestError(
    `Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${state}", message: "x", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
    { clientVersion },
  );

describe("intake's errors of the database", () => {
  it("are an unreachable server, a busy pool, an expired transaction, a conflict and too many connections", () => {
    expect(
      isInfrastructureError(
        new Prisma.PrismaClientInitializationError(
          "Can't reach database server",
          clientVersion,
          "P1001",
        ),
      ),
    ).toBe(true);
    for (const code of [
      "P1001",
      "P1002",
      "P1008",
      "P1017",
      "P2024",
      "P2028",
      "P2034",
      "P2037",
    ])
      expect(isInfrastructureError(known(code)), code).toBe(true);
  });

  it("read the SQLSTATE of a raw query and of any other query", () => {
    for (const state of [
      "40001",
      "40P01",
      "55P03",
      "57014",
      "53300",
      "08006",
      "57P01",
    ]) {
      expect(
        isInfrastructureError(known("P2010", { code: state })),
        state,
      ).toBe(true);
      expect(isInfrastructureError(unknown(state)), state).toBe(true);
    }
  });

  it("leave out the event's own errors, which count toward its attempts", () => {
    for (const state of ["P0001", "23505", "22P02", "23503"]) {
      expect(isInfrastructureError(known("P2010", { code: state }))).toBe(
        false,
      );
      expect(isInfrastructureError(unknown(state))).toBe(false);
    }
    expect(isInfrastructureError(known("P2002"))).toBe(false);
    expect(isInfrastructureError(known("P2025"))).toBe(false);
    expect(isInfrastructureError(new Error("poisoned delivery"))).toBe(false);
    expect(isInfrastructureError("text")).toBe(false);
  });
});
