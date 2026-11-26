import { describe, expect, it } from "vitest";
import { NEW_OPERATIONS } from "../app/domain/job-operations";

/**
 * The worker loads every two-way job handler (app/services/two-way-jobs.server.ts), so
 * a job the web process queues is never refused as unsupported. PRODUCT_DELETE is
 * package 7's.
 */
describe("the worker's two-way job handlers", () => {
  it("has a handler for every new operation built so far", async () => {
    const { jobHandlers } = await import("../app/services/two-way-jobs.server");
    const missing = NEW_OPERATIONS.filter(
      (operation) => operation !== "PRODUCT_DELETE" && !jobHandlers[operation],
    );
    expect(missing).toEqual([]);
  });
});
