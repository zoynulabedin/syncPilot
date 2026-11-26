import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import prisma from "../../app/db.server";
import {
  gid,
  linkedProduct,
  mappedLocation,
  stockKey,
  syncingPair,
  type Pair,
} from "./two-way-fixtures";

// Nothing on these pages reads Shopify; any call fails the test.
vi.mock("../../app/services/shopify-client.server", () => ({
  shopifyRequest: () => {
    throw new Error("No Shopify call is expected here");
  },
  budgetBelowHalf: () => false,
}));
import {
  getDashboard,
  getLinks,
  getNeedsALook,
  getOverwritten,
  getStockLevels,
} from "../../app/services/dashboard.server";
import {
  ignoreNewProducts,
  letNewProductsThrough,
  skipRejectedField,
  tryFieldAgain,
} from "../../app/services/needs-a-look-actions.server";

const owner = (f: Pair) => ({
  shop: f.a,
  userId: "101",
  role: "OWNER" as const,
});
const staff = (f: Pair) => ({
  shop: f.a,
  userId: "909",
  role: "VIEWER" as const,
});
const conflict = (
  f: Pair,
  data: {
    code: string;
    resourceId?: string;
    field?: string;
    details?: Record<string, unknown>;
    status?: string;
    policyId?: string;
    sourceValue?: unknown;
    targetValue?: unknown;
  },
) =>
  prisma.syncConflict.create({
    data: {
      workspaceId: f.workspaceId,
      code: data.code,
      resourceId: data.resourceId,
      field: data.field,
      status: data.status ?? "OPEN",
      policyId: data.policyId,
      details: (data.details ?? {}) as object,
      ...(data.sourceValue !== undefined
        ? { sourceValue: data.sourceValue as object }
        : {}),
      ...(data.targetValue !== undefined
        ? { targetValue: data.targetValue as object }
        : {}),
    },
  });
const automation = (f: Pair) =>
  prisma.pairAutomation.findUniqueOrThrow({ where: { id: f.automation!.id } });
const byCode = <R extends { code: string }>(rows: R[], code: string) =>
  rows.filter((row) => row.code === code);
const intents = (row?: { actions: { intent: string }[] }) =>
  row?.actions.map((action) => action.intent) ?? [];

describe.skipIf(!process.env.TEST_DATABASE_URL)("Needs a look", () => {
  afterAll(() => prisma.$disconnect());

  it("shows every kind of row once, in plain words, with its choices, and nothing of another workspace", async () => {
    const f = await syncingPair();
    const other = await syncingPair();
    const location = await mappedLocation(f);
    const held = await linkedProduct(f);
    const heldKey = await stockKey(f, held.variants[0], location);
    const heldA = heldKey.sides.find((s) => s.side === "A")!;
    await prisma.stockKeySide.update({
      where: { id: heldA.id },
      data: { status: "HELD_LARGE", heldDelta: -60, lastRead: 40 },
    });
    await conflict(f, {
      code: "STOCK_HELD",
      resourceId: heldKey.id,
      field: "A",
      details: { side: "A", heldDelta: -60, read: 40 },
    });
    const baseline = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    await prisma.stockKeySide.updateMany({
      where: { stockKeyId: baseline.id, side: "B" },
      data: { status: "HELD_BASELINE" },
    });
    const blocked = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    await prisma.stockKeySide.updateMany({
      where: { stockKeyId: blocked.id, side: "B" },
      data: { status: "BLOCKED_NEGATIVE" },
    });
    const refused = await prisma.stockOp.create({
      data: {
        id: randomUUID(),
        workspaceId: f.workspaceId,
        stockKeyId: blocked.id,
        side: "B",
        shopDomain: f.b,
        fromQty: 0,
        toQty: -1,
        delta: -1,
        requestJson: "{}",
        status: "FAILED",
        firstSentAt: new Date(),
      },
    });
    const ledger = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    await prisma.stockKeySide.updateMany({
      where: { stockKeyId: ledger.id },
      data: { status: "LEDGER_INCONSISTENT" },
    });
    const oversold = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    await prisma.stockKey.update({
      where: { id: oversold.id },
      data: { agreed: -1, oversold: true },
    });
    await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
      "SEED_BLOCKED",
    );
    const invalid = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    await conflict(f, {
      code: "STOCK_BOTH_INVALID",
      resourceId: invalid.id,
      field: "A",
      details: { A: 50, B: 40, agreed: 40 },
    });
    const failed = await linkedProduct(f, {
      state: "FAILED",
      oneGid: true,
      linkSides: false,
    });
    await linkedProduct(f, {
      state: "EXCLUDED",
      oneGid: true,
      linkSides: false,
    });
    await prisma.productMapping.updateMany({
      where: { workspaceId: f.workspaceId, state: "EXCLUDED" },
      data: { holdReason: "GIFT_CARD" },
    });
    const gone = await linkedProduct(f, { state: "DELETE_HELD" });
    await prisma.productMapping.update({
      where: { id: gone.link.id },
      data: { deletedSide: "B" },
    });
    const variantHeld = await linkedProduct(f);
    await prisma.variantMapping.update({
      where: { id: variantHeld.variants[0].id },
      data: { state: "DELETE_HELD" },
    });
    const copyHeld = await linkedProduct(f, {
      state: "HELD",
      oneGid: true,
      linkSides: false,
    });
    await prisma.productMapping.update({
      where: { id: copyHeld.link.id },
      data: { holdReason: "SKU_AMBIGUOUS" },
    });
    await conflict(f, {
      code: "SKU_AMBIGUOUS",
      resourceId: copyHeld.link.id,
      details: { link: copyHeld.link.id, side: "A", sku: "SKU-1" },
    });
    await conflict(f, {
      code: "FIELD_REJECTED",
      resourceId: held.link.id,
      field: "vendor",
      details: { side: "B", message: "Vendor is too long" },
      sourceValue: "A vendor",
      targetValue: "B vendor",
    });
    await conflict(f, {
      code: "PRODUCT_DELETE_WAITING",
      resourceId: gone.link.id,
      details: { message: "A row a later package adds" },
    });
    await conflict(f, {
      code: "STALE_QUANTITY",
      policyId: "policy-1",
      details: { message: "Destination quantity changed" },
    });
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: {
        stockStop: "MANY_SMALL_EDITS",
        stockStopSide: "B",
        holds: {
          "NEW_PRODUCTS:A": {
            held: true,
            count: 60,
            limit: 50,
            links: [gid("Product", 1)],
          },
          "CHANGED_FIELDS:B": { held: true, count: 120, limit: 100, links: [] },
          "PRODUCT_DELETES:A": { held: true, count: 64, limit: 5, links: [] },
        },
      },
    });
    // Another workspace's rows never show.
    await conflict(other, { code: "STOCK_STUCK", details: { side: "A" } });

    const { rows, total } = await getNeedsALook(owner(f));
    const codes = rows.map((row) => row.code);
    // The held side shows once, with its row's choices; Set both after Accept and Reject.
    expect(byCode(rows, "HELD_LARGE")).toHaveLength(1);
    expect(intents(byCode(rows, "HELD_LARGE")[0])).toEqual([
      "stock-accept",
      "stock-reject",
      "stock-set-both",
    ]);
    expect(byCode(rows, "HELD_LARGE")[0].held).toEqual({
      keyId: heldKey.id,
      side: "A",
    });
    expect(intents(byCode(rows, "HELD_BASELINE")[0])).toEqual([
      "stock-rebaseline",
      "stock-rebaseline",
      "stock-set-both",
    ]);
    expect(intents(byCode(rows, "BLOCKED_NEGATIVE")[0])).toEqual([
      "stock-retry",
      "stock-clamp",
    ]);
    expect(byCode(rows, "BLOCKED_NEGATIVE")[0].actions[1].fields).toEqual({
      opId: refused.id,
    });
    // Both sides of the key are inconsistent; the key shows once.
    expect(byCode(rows, "LEDGER_INCONSISTENT")).toHaveLength(1);
    expect(intents(byCode(rows, "LEDGER_INCONSISTENT")[0])).toEqual([
      "stock-rebaseline",
      "stock-rebaseline",
    ]);
    expect(byCode(rows, "OVERSOLD")[0].actions[0]).toMatchObject({
      intent: "stock-set-both",
      quantity: 0,
    });
    expect(intents(byCode(rows, "SEED_BLOCKED")[0])).toEqual(["stock-retry"]);
    expect(intents(byCode(rows, "STOCK_BOTH_INVALID")[0])).toEqual([
      "stock-set-both",
      "stock-leave",
    ]);
    expect(byCode(rows, "STOCK_BOTH_INVALID")[0].detail).toContain(
      "came back at 50",
    );
    expect(intents(byCode(rows, "STOCK_STOP")[0])).toEqual([
      "stock-stop-real",
      "stock-stop-put-back",
    ]);
    expect(byCode(rows, "STOCK_STOP")[0].store).toBe(f.b);
    // The guard's stops, with section 11's choices; deletes' are package 7's.
    const holds = byCode(rows, "GUARD_HOLD");
    expect(holds.map((row) => [row.id, intents(row)])).toEqual([
      ["hold:NEW_PRODUCTS:A", ["guard-let-through", "guard-ignore"]],
      ["hold:CHANGED_FIELDS:B", ["guard-let-through", "guard-undo"]],
      ["hold:PRODUCT_DELETES:A", ["guard-let-through", "guard-restore"]],
    ]);
    expect(intents(byCode(rows, "SKU_AMBIGUOUS")[0])).toEqual(["copy-hold"]);
    expect(byCode(rows, "SKU_AMBIGUOUS")[0].link?.href).toBe("/app/mappings");
    expect(intents(byCode(rows, "FIELD_REJECTED")[0])).toEqual([
      "field-try-again",
      "field-skip",
    ]);
    expect(byCode(rows, "FIELD_REJECTED")[0]).toMatchObject({ store: f.b });
    expect(intents(byCode(rows, "FAILED_LINK")[0])).toEqual(["retry-failed"]);
    expect(byCode(rows, "FAILED_LINK")[0].id).toBe(`link:${failed.link.id}`);
    expect(byCode(rows, "EXCLUDED")[0]).toMatchObject({
      subject: "1 products",
      actions: [],
    });
    // The held copy shows once, as its SKU row; a delete row the page does not know
    // shows its message, covers its link, and takes that held delete's choices.
    expect(codes.filter((code) => code === "HELD_LINK")).toEqual([]);
    expect(byCode(rows, "PRODUCT_DELETE_WAITING")[0]).toMatchObject({
      detail: "A row a later package adds",
    });
    expect(intents(byCode(rows, "PRODUCT_DELETE_WAITING")[0])).toEqual([
      "delete-now",
      "keep-it",
    ]);
    expect(byCode(rows, "DELETE_HELD_LINK")).toEqual([]);
    expect(byCode(rows, "DELETE_HELD_VARIANT")).toHaveLength(1);
    // The old exact-plan path keeps its own decision.
    expect(intents(byCode(rows, "STALE_QUANTITY")[0])).toEqual([
      "conflict-keep",
      "conflict-retry",
    ]);
    expect(codes).not.toContain("STOCK_STUCK");
    expect(total).toBeGreaterThanOrEqual(rows.length - 1);

    // A held delete link with no row of its own shows as one.
    await prisma.syncConflict.updateMany({
      where: { code: "PRODUCT_DELETE_WAITING", workspaceId: f.workspaceId },
      data: { status: "RESOLVED" },
    });
    const again = await getNeedsALook(owner(f));
    expect(byCode(again.rows, "DELETE_HELD_LINK")[0]).toMatchObject({ store: f.b });
    expect(intents(byCode(again.rows, "DELETE_HELD_LINK")[0])).toEqual([
      "delete-now",
      "keep-it",
    ]);
    expect(byCode(again.rows, "DELETE_HELD_LINK")[0].actions[0].fields).toEqual({
      linkId: gone.link.id,
    });
  });

  it("puts Set both first when both stores moved, and offers Did not land only where 4.3 allows it", async () => {
    const f = await syncingPair();
    const location = await mappedLocation(f);
    const both = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    await prisma.stockKeySide.updateMany({
      where: { stockKeyId: both.id },
      data: { status: "HELD_LARGE", heldDelta: -50 },
    });
    const stuck = await stockKey(
      f,
      (await linkedProduct(f)).variants[0],
      location,
    );
    const op = await prisma.stockOp.create({
      data: {
        id: randomUUID(),
        workspaceId: f.workspaceId,
        stockKeyId: stuck.id,
        side: "B",
        shopDomain: f.b,
        fromQty: 10,
        toQty: 7,
        delta: -3,
        requestJson: "{}",
        status: "SENT",
        concurrentSince: new Date(),
        lastErrorCode: "CONCURRENT",
        firstSentAt: new Date(),
      },
    });
    await prisma.stockKeySide.updateMany({
      where: { stockKeyId: stuck.id, side: "B" },
      data: { openOpId: op.id },
    });
    await conflict(f, {
      code: "STOCK_STUCK",
      resourceId: stuck.id,
      field: "B",
      details: { side: "B", opId: op.id },
    });
    const { rows } = await getNeedsALook(owner(f));
    const held = byCode(rows, "HELD_LARGE");
    expect(held).toHaveLength(2);
    expect(intents(held[0])[0]).toBe("stock-set-both");
    expect(intents(byCode(rows, "STOCK_STUCK")[0])).toEqual([
      "stock-landed",
      "stock-set-both",
    ]);
    await prisma.stockOp.update({
      where: { id: op.id },
      data: { lastErrorCode: "ADJUST_QUANTITIES_FAILED" },
    });
    expect(
      intents(byCode((await getNeedsALook(owner(f))).rows, "STOCK_STUCK")[0]),
    ).toEqual(["stock-landed", "stock-not-landed", "stock-set-both"]);
  });

  it("lets a new-products stop through: the first copy's held links copy again under a raised allowance, and held new products are classified again", async () => {
    const f = await syncingPair();
    const run = await prisma.firstCopyRun.create({
      data: {
        workspaceId: f.workspaceId,
        originShop: f.a,
        targetShop: f.b,
        startedBy: `${f.a}:101`,
        counts: { allowance: 2, previewed: 2 },
      },
    });
    const copied = [];
    for (let i = 0; i < 2; i++) {
      const link = await linkedProduct(f, {
        state: "QUEUED",
        oneGid: true,
        linkSides: false,
      });
      await prisma.productMapping.update({
        where: { id: link.link.id },
        data: {
          firstCopyRunId: run.id,
          state: "ACTIVE",
          targetProductGid: gid("Product", 900_000 + i),
        },
      });
      copied.push(link);
    }
    const held = [];
    for (let i = 0; i < 3; i++) {
      const link = await linkedProduct(f, {
        state: "HELD",
        oneGid: true,
        linkSides: false,
      });
      await prisma.productMapping.update({
        where: { id: link.link.id },
        data: {
          firstCopyRunId: run.id,
          state: "HELD",
          holdReason: "NEW_PRODUCTS",
          originSide: "A",
        },
      });
      held.push(link.link.id);
    }
    const newGid = gid("Product", 777_001);
    await prisma.dirtyResource.create({
      data: {
        workspaceId: f.workspaceId,
        shopDomain: f.a,
        gid: newGid,
        version: 3n,
        processedVersion: 2n,
        queuedVersion: 3n,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        nextRunAt: new Date(),
      },
    });
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: {
        holds: {
          "NEW_PRODUCTS:A": {
            held: true,
            count: 3,
            limit: 2,
            since: new Date().toISOString(),
            links: [...held, newGid],
          },
        },
      },
    });
    // Staff cannot; an owner can.
    await expect(
      letNewProductsThrough(staff(f), { side: "A" }),
    ).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      letNewProductsThrough(owner(f), { side: "B" }),
    ).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      letNewProductsThrough(owner(f), { side: "A" }),
    ).resolves.toEqual({
      copies: 3,
      products: 1,
    });
    const links = await prisma.productMapping.findMany({
      where: { id: { in: held } },
    });
    expect(
      links.map((link) => [link.state, link.copyRound, link.holdReason]),
    ).toEqual([
      ["QUEUED", 1, null],
      ["QUEUED", 1, null],
      ["QUEUED", 1, null],
    ]);
    const copies = await prisma.syncJob.findMany({
      where: { workspaceId: f.workspaceId, operation: "PRODUCT_COPY" },
    });
    expect(copies).toHaveLength(3);
    for (const job of copies)
      expect(job.payload).toMatchObject({
        trigger: "owner",
        round: 1,
        fromSide: "A",
        runId: run.id,
      });
    // 2 started and 3 held, plus 10%.
    const counts = (
      await prisma.firstCopyRun.findUniqueOrThrow({ where: { id: run.id } })
    ).counts as Record<string, unknown>;
    expect(counts).toMatchObject({ allowance: 6, previewed: 2 });
    const classify = await prisma.syncJob.findMany({
      where: { workspaceId: f.workspaceId, operation: "NEW_PRODUCT" },
    });
    expect(classify).toHaveLength(1);
    expect(classify[0].idempotencyKey).toMatch(
      new RegExp(`^new:${f.a}:${newGid}:3:owner:`),
    );
    expect(classify[0].payload).toMatchObject({
      trigger: "owner",
      shop: f.a,
      gid: newGid,
      version: 3,
    });
    const hold = (
      (await automation(f)).holds as Record<string, Record<string, unknown>>
    )["NEW_PRODUCTS:A"];
    expect(hold).toMatchObject({ held: false, allowance: 2 });
    expect(Date.parse(String(hold.allowanceUntil))).toBeGreaterThan(
      Date.now() + 50 * 60_000,
    );
    expect(
      await prisma.auditEvent.count({
        where: { workspaceId: f.workspaceId, action: "GUARD_LET_THROUGH" },
      }),
    ).toBe(1);
    // Released: a second press finds nothing held.
    await expect(
      letNewProductsThrough(owner(f), { side: "A" }),
    ).rejects.toMatchObject({
      code: "NOT_HELD",
    });
  });

  it("ignores a new-products stop: nothing held is copied and its deliveries are ignored from now on", async () => {
    const f = await syncingPair();
    const link = await linkedProduct(f, {
      state: "HELD",
      oneGid: true,
      linkSides: false,
    });
    await prisma.productMapping.update({
      where: { id: link.link.id },
      data: { holdReason: "NEW_PRODUCTS" },
    });
    const newGid = gid("Product", 777_101);
    await prisma.dirtyResource.create({
      data: {
        workspaceId: f.workspaceId,
        shopDomain: f.b,
        gid: newGid,
        version: 2n,
        processedVersion: 1n,
        queuedVersion: 2n,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        nextRunAt: new Date(),
      },
    });
    await prisma.pairAutomation.update({
      where: { id: f.automation!.id },
      data: {
        holds: {
          "NEW_PRODUCTS:B": {
            held: true,
            count: 2,
            links: [link.link.id, newGid],
          },
          "CHANGED_FIELDS:A": { held: true, count: 200 },
        },
      },
    });
    await expect(ignoreNewProducts(owner(f), { side: "B" })).resolves.toEqual({
      links: 1,
      products: 1,
    });
    expect(
      await prisma.productMapping.findUniqueOrThrow({
        where: { id: link.link.id },
      }),
    ).toMatchObject({ state: "EXCLUDED", holdReason: "IGNORED" });
    const excluded = await prisma.productMapping.findFirstOrThrow({
      where: { workspaceId: f.workspaceId, targetProductGid: newGid },
    });
    expect(excluded).toMatchObject({
      state: "EXCLUDED",
      holdReason: "IGNORED",
    });
    expect(
      await prisma.dirtyResource.findFirstOrThrow({
        where: { shopDomain: f.b, gid: newGid },
      }),
    ).toMatchObject({ processedVersion: 2n, productMappingId: excluded.id });
    const holds = (await automation(f)).holds as Record<string, unknown>;
    expect(holds["NEW_PRODUCTS:B"]).toBeUndefined();
    expect(holds["CHANGED_FIELDS:A"]).toMatchObject({ held: true });
    expect(
      await prisma.syncJob.count({ where: { workspaceId: f.workspaceId } }),
    ).toBe(0);
  });

  it("Try again clears the refused value and runs a pass; Skip answers the row and keeps it skipped; another workspace's row is not found", async () => {
    const f = await syncingPair();
    const other = await syncingPair();
    const { link } = await linkedProduct(f);
    await prisma.linkSide.updateMany({
      where: { productMappingId: link.id, side: "B" },
      data: {
        rejected: {
          vendor: { sourceHash: "a", targetHash: "b", at: "x" },
          title: { sourceHash: "c", targetHash: "d", at: "x" },
        },
      },
    });
    const row = await conflict(f, {
      code: "FIELD_REJECTED",
      resourceId: link.id,
      field: "vendor",
      details: { side: "B", link: link.id, message: "Too long" },
    });
    await expect(
      tryFieldAgain({ ...owner(other), shop: other.a }, { conflictId: row.id }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      tryFieldAgain(staff(f), { conflictId: row.id }),
    ).rejects.toMatchObject({
      status: 403,
    });
    await tryFieldAgain(owner(f), { conflictId: row.id });
    const sides = await prisma.linkSide.findMany({
      where: { productMappingId: link.id },
      orderBy: { side: "asc" },
    });
    expect(sides.map((side) => side.baseVersion)).toEqual([1, 1]);
    expect(Object.keys(sides[1].rejected as object)).toEqual(["title"]);
    expect(
      await prisma.syncConflict.findUniqueOrThrow({ where: { id: row.id } }),
    ).toMatchObject({ status: "RESOLVED", resolution: "TRY_AGAIN" });
    const pass = await prisma.syncJob.findFirstOrThrow({
      where: { workspaceId: f.workspaceId, operation: "PRODUCT_PASS" },
    });
    expect(pass).toMatchObject({ linkId: link.id, lane: 0 });
    expect(pass.payload).toMatchObject({ trigger: "owner", full: true });
    await expect(
      tryFieldAgain(owner(f), { conflictId: row.id }),
    ).rejects.toMatchObject({
      status: 409,
    });

    const skipped = await conflict(f, {
      code: "FIELD_REJECTED",
      resourceId: link.id,
      field: "title",
      details: { side: "B", link: link.id },
    });
    await skipRejectedField(owner(f), { conflictId: skipped.id });
    expect(
      await prisma.syncConflict.findUniqueOrThrow({
        where: { id: skipped.id },
      }),
    ).toMatchObject({ status: "RESOLVED", resolution: "SKIPPED" });
    const kept = await prisma.linkSide.findFirstOrThrow({
      where: { productMappingId: link.id, side: "B" },
    });
    expect(Object.keys(kept.rejected as object)).toEqual(["title"]);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "the dashboard's readers",
  () => {
    afterAll(() => prisma.$disconnect());

    it("reads the status line, today's work by direction, health and the overwritten values", async () => {
      vi.stubEnv("SYNC_WRITE_ENABLED", "true");
      vi.stubEnv("INVENTORY_WRITE_ENABLED", "true");
      vi.stubEnv("AUTOMATIC_SYNC_ENABLED", "true");
      try {
        const f = await syncingPair();
        await prisma.workerHeartbeat.upsert({
          where: { id: "dashboard-test-worker" },
          create: { id: "dashboard-test-worker", status: "RUNNING" },
          update: { status: "RUNNING", seenAt: new Date() },
        });
        const { link } = await linkedProduct(f);
        await prisma.linkSide.updateMany({
          where: { productMappingId: link.id },
          data: { base: { title: "Blue mug", vendor: "Acme" } },
        });
        await prisma.writeIntent.create({
          data: {
            productMappingId: link.id,
            side: "B",
            shopDomain: f.b,
            kind: "FIELDS",
            sent: {},
            status: "APPLIED",
            resolvedAt: new Date(),
          },
        });
        await conflict(f, {
          code: "AUTO_OVERWRITE",
          status: "RESOLVED",
          resourceId: link.id,
          field: "title",
          sourceValue: "Blue mug",
          targetValue: "Navy mug",
          details: {
            winner: "A",
            landed: true,
            timeA: "2026-11-26T10:00:00.000Z",
            timeB: "2026-11-26T09:00:00.000Z",
          },
        });
        const dashboard = await getDashboard(owner(f));
        expect(dashboard.status).toMatchObject({
          row: "ON",
          line: "On, syncing both ways, deletes off",
        });
        expect(dashboard.today.directions[0]).toMatchObject({
          label: `${f.a} → ${f.b}`,
          updated: 1,
          overwritten: 1,
        });
        expect(dashboard.health.worker.fresh).toBe(true);
        expect(
          dashboard.health.stores.map((store) => !!store.lastWriteAt),
        ).toEqual([false, true]);
        expect(dashboard.switches).toEqual([
          { label: "Writes", on: true },
          { label: "Stock writes", on: true },
          { label: "Automatic", on: true },
          { label: "Deletes", on: false },
        ]);
        const overwritten = await getOverwritten(
          owner(f),
          new URLSearchParams(),
        );
        expect(overwritten.rows).toEqual([
          expect.objectContaining({
            title: "Blue mug",
            field: "title",
            valueA: "Blue mug",
            valueB: "Navy mug",
            winner: f.a,
            landed: "Yes",
          }),
        ]);
        const links = await getLinks(owner(f), new URLSearchParams());
        expect(links.rows[0]).toMatchObject({
          title: "Blue mug",
          syncing: true,
          stoppable: true,
        });
        expect(links.rows[0].values).toContainEqual({
          field: "vendor",
          A: "Acme",
          B: "Acme",
        });

        await prisma.pairAutomation.update({
          where: { id: f.automation!.id },
          data: { status: "PAUSED", pausedFrom: "ON", pauseReason: "SCOPE" },
        });
        expect((await getDashboard(owner(f))).status.row).toBe("PAUSED");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("never shows 0 for an untracked item, and shows one item's log only for a key of this pair", async () => {
      const f = await syncingPair();
      const other = await syncingPair();
      const location = await mappedLocation(f);
      const key = await stockKey(
        f,
        (await linkedProduct(f)).variants[0],
        location,
      );
      await prisma.stockKeySide.updateMany({
        where: { stockKeyId: key.id, side: "B" },
        data: { status: "UNTRACKED", seen: 0 },
      });
      await prisma.stockKeySide.updateMany({
        where: { stockKeyId: key.id, side: "A" },
        data: { seen: 12 },
      });
      await prisma.stockEvent.create({
        data: {
          workspaceId: f.workspaceId,
          stockKeyId: key.id,
          kind: "MANUAL",
          note: "Set both",
        },
      });
      const levels = await getStockLevels(
        owner(f),
        new URLSearchParams({ key: key.id }),
      );
      expect(levels.rows[0].sides).toEqual([
        expect.objectContaining({ side: "A", seen: 12, drift: 2 }),
        expect.objectContaining({
          side: "B",
          seen: null,
          drift: null,
          status: "UNTRACKED",
        }),
      ]);
      expect(levels.log).toHaveLength(1);
      expect(levels.logKey?.id).toBe(key.id);
      const elsewhere = await getStockLevels(
        owner(other),
        new URLSearchParams({ key: key.id }),
      );
      expect(elsewhere.rows).toEqual([]);
      expect(elsewhere.log).toEqual([]);
      expect(elsewhere.logKey).toBeNull();
    });
  },
);
