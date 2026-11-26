import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";

/** The last migration before the two-way sync's three: the schema at e80aefd. */
const BEFORE = "20261105140000_database_clock_defaults";

/** Applies the migrations up to `last` to the database `url`, as a deployment does. */
function deploy(url: string, last?: string) {
  const dir = mkdtempSync(join(tmpdir(), "syncpilot-upgrade-"));
  try {
    cpSync("prisma/schema.prisma", join(dir, "schema.prisma"));
    mkdirSync(join(dir, "migrations"), { recursive: true });
    for (const entry of readdirSync("prisma/migrations"))
      if (!last || entry === "migration_lock.toml" || entry <= last)
        cpSync(
          join("prisma/migrations", entry),
          join(dir, "migrations", entry),
          {
            recursive: true,
          },
        );
    const args = [
      "prisma",
      "migrate",
      "deploy",
      `--schema=${join(dir, "schema.prisma")}`,
    ];
    const env = { ...process.env, DATABASE_URL: url };
    const result =
      process.platform === "win32"
        ? spawnSync(["npm", "exec", "--", ...args].join(" "), {
            env,
            shell: true,
            encoding: "utf8",
          })
        : spawnSync("npm", ["exec", "--", ...args], { env, encoding: "utf8" });
    if (result.status !== 0)
      throw new Error(`${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "upgrading a database from e80aefd",
  () => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? "postgresql://x/y");
    const name = `${base.pathname.slice(1)}_upgrade`;
    const url = new URL(base);
    url.pathname = `/${name}`;
    const admin = new PrismaClient();
    const db = new PrismaClient({
      datasources: { db: { url: url.toString() } },
    });
    afterAll(async () => {
      await db.$disconnect();
      await admin.$executeRawUnsafe(
        `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
      );
      await admin.$disconnect();
    });

    it("keeps every row, backfills links and variant rows, settles queued refresh work, and enforces the new rules", async () => {
      if (!/^syncpilot_test_[a-f0-9]+_upgrade$/.test(name))
        throw new Error("not disposable");
      await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
      deploy(url.toString(), BEFORE);
      const sql = (text: string) => db.$executeRawUnsafe(text);
      // Rows as the app at e80aefd wrote them.
      await sql(
        `INSERT INTO "Workspace" (id, name, "updatedAt") VALUES ('w1', 'W', now())`,
      );
      await sql(`INSERT INTO "ProductMapping" (id, "workspaceId", "sourceShopDomain", "sourceProductGid", "targetShopDomain", "targetProductGid")
      VALUES ('p1', 'w1', 'a.myshopify.com', 'gid://shopify/Product/1', 'b.myshopify.com', 'gid://shopify/Product/2'),
             ('p2', 'w1', 'b.myshopify.com', 'gid://shopify/Product/20', 'a.myshopify.com', 'gid://shopify/Product/10')`);
      await sql(`INSERT INTO "VariantSnapshot" (id, "shopDomain", "variantGid", "productGid", price, options, data, hash)
      VALUES ('s1', 'a.myshopify.com', 'gid://shopify/ProductVariant/11', 'gid://shopify/Product/1', '1', '[]', '{}', 'h'),
             ('s2', 'a.myshopify.com', 'gid://shopify/ProductVariant/101', 'gid://shopify/Product/10', '1', '[]', '{}', 'h')`);
      await sql(`INSERT INTO "VariantMapping" (id, "workspaceId", "sourceShopDomain", "sourceVariantGid", "targetShopDomain", "targetVariantGid")
      VALUES ('v1', 'w1', 'a.myshopify.com', 'gid://shopify/ProductVariant/11', 'b.myshopify.com', 'gid://shopify/ProductVariant/21'),
             ('v2', 'w1', 'a.myshopify.com', 'gid://shopify/ProductVariant/101', 'b.myshopify.com', 'gid://shopify/ProductVariant/201'),
             ('v3', 'w1', 'a.myshopify.com', 'gid://shopify/ProductVariant/99', 'b.myshopify.com', 'gid://shopify/ProductVariant/98')`);
      await sql(
        `INSERT INTO "CatalogSnapshot" (id, "shopDomain", status) VALUES ('c1', 'a.myshopify.com', 'RUNNING'), ('c2', 'a.myshopify.com', 'RUNNING')`,
      );
      await sql(
        `INSERT INTO "WebhookEvent" (id, "shopDomain", "deliveryId", topic, status) VALUES ('e1', 'a.myshopify.com', 'd1', 'PRODUCTS_UPDATE', 'DISPATCHED')`,
      );
      await sql(`INSERT INTO "SyncJob" (id, "workspaceId", "policyId", "sourceShop", "targetShop", "eventId", operation, status, payload, "updatedAt")
      VALUES ('j1', 'w1', '', 'a.myshopify.com', 'a.myshopify.com', 'e1', 'WEBHOOK_REFRESH', 'RUNNING', '{"snapshotId":"c1"}', now()),
             ('j2', 'w1', '', 'a.myshopify.com', 'a.myshopify.com', NULL, 'CATALOG_IMPORT', 'RUNNING', '{"snapshotId":"c2"}', now())`);
      deploy(url.toString());

      const links = await db.productMapping.findMany({
        orderBy: { id: "asc" },
      });
      expect(links).toHaveLength(2);
      for (const link of links)
        expect(link).toMatchObject({
          state: "ACTIVE",
          createdBy: "MANUAL",
          copyRound: 0,
          linkKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
        });
      expect(links[0].linkKey).not.toBe(links[1].linkKey);
      // A variant row joins its link through its snapshot, in either orientation.
      expect(
        (await db.variantMapping.findMany({ orderBy: { id: "asc" } })).map(
          (row) => [row.id, row.productMappingId, row.state],
        ),
      ).toEqual([
        ["v1", "p1", "ACTIVE"],
        ["v2", "p2", "ACTIVE"],
        ["v3", null, "ACTIVE"],
      ]);
      expect(
        await db.syncJob.findUniqueOrThrow({ where: { id: "j1" } }),
      ).toMatchObject({
        status: "CANCELLED",
        lastError: "SUPERSEDED",
        lane: 1,
      });
      expect(
        await db.webhookEvent.findUniqueOrThrow({ where: { id: "e1" } }),
      ).toMatchObject({
        status: "IGNORED",
        outcome: "SUPERSEDED",
      });
      expect(
        (await db.catalogSnapshot.findMany({ orderBy: { id: "asc" } })).map(
          (row) => [row.id, row.status],
        ),
      ).toEqual([
        ["c1", "FAILED"],
        ["c2", "RUNNING"],
      ]);
      expect(
        await db.syncJob.findUniqueOrThrow({ where: { id: "j2" } }),
      ).toMatchObject({
        status: "RUNNING",
      });
      // Nothing writes until Start links them: no link side, no key, no job.
      expect(await db.linkSide.count()).toBe(0);
      expect(await db.stockKey.count()).toBe(0);

      // The CHECK lets a copy hold one GID, and every linked state needs both.
      const link = (
        state: string,
        source: string | null,
        target: string | null,
      ) =>
        sql(`INSERT INTO "ProductMapping" (id, "workspaceId", "sourceShopDomain", "sourceProductGid", "targetShopDomain", "targetProductGid", "linkKey", state)
        VALUES ('${state}-${Math.random()}', 'w1', 'a.myshopify.com', ${source ? `'${source}'` : "NULL"}, 'b.myshopify.com', ${target ? `'${target}'` : "NULL"}, gen_random_uuid()::text, '${state}')`);
      for (const state of [
        "QUEUED",
        "COPYING",
        "FAILED",
        "HELD",
        "EXCLUDED",
        "ABANDONED",
      ])
        await expect(
          link(state, `gid://shopify/Product/${state}`, null),
        ).resolves.toBe(1);
      for (const state of [
        "ACTIVE",
        "DELETE_WAIT",
        "DELETING",
        "DELETE_HELD",
        "DELETED",
        "UNLINKED",
      ]) {
        await expect(
          link(state, `gid://shopify/Product/one-${state}`, null),
        ).rejects.toThrow(/ProductMapping_gids_set/);
        await expect(
          link(
            state,
            `gid://shopify/Product/a-${state}`,
            `gid://shopify/Product/b-${state}`,
          ),
        ).resolves.toBe(1);
      }
      await expect(link("QUEUED", null, null)).rejects.toThrow(
        /ProductMapping_gids_set/,
      );
      // A copy finishing, Keep it and Turn off move between those states.
      await sql(
        `UPDATE "ProductMapping" SET "targetProductGid" = 'gid://shopify/Product/copy', state = 'ACTIVE' WHERE "sourceProductGid" = 'gid://shopify/Product/COPYING'`,
      );
      await sql(
        `UPDATE "ProductMapping" SET "sourceProductGid" = NULL, state = 'QUEUED', "copyRound" = 1 WHERE "sourceProductGid" = 'gid://shopify/Product/a-DELETE_WAIT'`,
      );
      await sql(
        `UPDATE "ProductMapping" SET state = 'ABANDONED', "holdReason" = 'TURNED_OFF' WHERE "sourceProductGid" = 'gid://shopify/Product/FAILED'`,
      );
      await expect(
        sql(
          `UPDATE "ProductMapping" SET state = 'UNLINKED' WHERE "sourceProductGid" = 'gid://shopify/Product/HELD'`,
        ),
      ).rejects.toThrow(/ProductMapping_gids_set/);
      // One running job per link.
      await sql(`INSERT INTO "SyncJob" (id, "workspaceId", "policyId", "sourceShop", "targetShop", operation, status, "linkId", "updatedAt")
      VALUES ('r1', 'w1', '', 'a', 'b', 'PRODUCT_PASS', 'RUNNING', 'p1', now())`);
      await expect(
        sql(`INSERT INTO "SyncJob" (id, "workspaceId", "policyId", "sourceShop", "targetShop", operation, status, "linkId", "updatedAt")
        VALUES ('r2', 'w1', '', 'a', 'b', 'PRODUCT_COPY', 'RUNNING', 'p1', now())`),
      ).rejects.toThrow(/23505/);
      // One live key per variant and location, one live side per store level, one open op per side.
      await sql(`INSERT INTO "StockKey" (id, "workspaceId", "storePairId", "variantMappingId", "locationMappingId", state, "updatedAt")
      VALUES ('k1', 'w1', 'sp', 'v1', 'l1', 'RETIRED', now()), ('k2', 'w1', 'sp', 'v1', 'l1', 'ACTIVE', now())`);
      await expect(
        sql(`INSERT INTO "StockKey" (id, "workspaceId", "storePairId", "variantMappingId", "locationMappingId", state, "updatedAt")
        VALUES ('k3', 'w1', 'sp', 'v1', 'l1', 'SEEDING', now())`),
      ).rejects.toThrow(/23505/);
      await sql(`INSERT INTO "StockKeySide" (id, "stockKeyId", side, "shopDomain", "itemGid", "locationGid", "retiredAt")
      VALUES ('x1', 'k1', 'A', 'a', 'i', 'l', now()), ('x2', 'k2', 'A', 'a', 'i', 'l', NULL)`);
      await expect(
        sql(
          `INSERT INTO "StockKeySide" (id, "stockKeyId", side, "shopDomain", "itemGid", "locationGid") VALUES ('x3', 'k1', 'B', 'a', 'i', 'l')`,
        ),
      ).rejects.toThrow(/23505/);
      const op = (id: string, status: string) =>
        sql(`INSERT INTO "StockOp" (id, "workspaceId", "stockKeyId", side, "shopDomain", "fromQty", "toQty", delta, "requestJson", status, "firstSentAt")
        VALUES ('${id}', 'w1', 'k2', 'A', 'a', 0, 1, 1, '{}', '${status}', now())`);
      await op("o1", "APPLIED");
      await op("o2", "SENT");
      await expect(op("o3", "AMBIGUOUS")).rejects.toThrow(/23505/);
    }, 300_000);
  },
);
