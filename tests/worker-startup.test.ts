import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

const SECRET = "synthetic-worker-app-secret";
const CLIENT_ID = "wrkr42-synthetic-worker-app-key";
const app = {
  clientId: CLIENT_ID,
  clientSecret: SECRET,
  shops: ["worker-a.myshopify.com"],
};
const LEGACY = {
  SHOPIFY_API_KEY: "synthetic-legacy-key",
  SHOPIFY_API_SECRET: "synthetic-legacy-secret",
};
const NO_LEGACY = { SHOPIFY_API_KEY: "", SHOPIFY_API_SECRET: "" };
/**
 * The worker as a deployment starts it. Its database is a port nothing listens on, so
 * one that got past its checks only waits there, and is stopped once it says enough.
 */
function startWorker(env: Record<string, string>, enough = /(?!)/) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const worker = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/worker.ts"],
      {
        env: {
          ...process.env,
          DATABASE_URL: "postgresql://nobody:nobody@127.0.0.1:9/none",
          LOG_LEVEL: "info",
          SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    const read = (data: Buffer) => {
      output += data;
      if (enough.test(output)) worker.kill();
    };
    worker.stdout.on("data", read);
    worker.stderr.on("data", read);
    const timer = setTimeout(() => worker.kill("SIGKILL"), 20_000);
    worker.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

describe("the worker's start", () => {
  it.each<[string, Record<string, string>, string]>([
    [
      "a SHOPIFY_APPS that is not JSON",
      { SHOPIFY_APPS: `[{"clientSecret": "${SECRET}"` },
      "SHOPIFY_APPS is not valid JSON.",
    ],
    [
      "one client ID in two entries",
      {
        SHOPIFY_APPS: JSON.stringify([
          app,
          { ...app, shops: ["worker-b.myshopify.com"] },
        ]),
      },
      "SHOPIFY_APPS entry 2 repeats the client ID of an earlier entry.",
    ],
    [
      "SHOPIFY_APPS without SESSION_ENCRYPTION_KEY",
      { SHOPIFY_APPS: JSON.stringify([app]), SESSION_ENCRYPTION_KEY: "" },
      "SHOPIFY_APPS needs SESSION_ENCRYPTION_KEY",
    ],
  ])(
    "refuses %s at once, saying why without repeating it",
    async (_, env, reason) => {
      const { code, output } = await startWorker(env);
      expect(code).toBe(1);
      expect(output).toContain("SHOPIFY_APPS_INVALID");
      expect(output).toContain(reason);
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain(CLIENT_ID);
      expect(output).not.toContain("SyncPilot worker starting");
    },
    30_000,
  );

  it.each(["production", "test"])(
    "names each store and the start of its app's client ID, and nothing more, with NODE_ENV %s and no SHOPIFY_API_KEY",
    async (mode) => {
      const { output } = await startWorker(
        { NODE_ENV: mode, SHOPIFY_APPS: JSON.stringify([app]), ...NO_LEGACY },
        /SyncPilot worker starting/,
      );
      expect(output).toContain("Each store is served by its own Shopify app");
      expect(output).toContain('"clientId":"wrkr42"');
      expect(output).toContain("worker-a.myshopify.com");
      expect(output).toContain("SyncPilot worker starting");
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain(CLIENT_ID);
    },
    30_000,
  );

  it.each(["production", "test"])(
    "starts as before with one app for every store, with NODE_ENV %s",
    async (mode) => {
      const { output } = await startWorker(
        { NODE_ENV: mode, SHOPIFY_APPS: "", ...LEGACY },
        /SyncPilot worker starting/,
      );
      expect(output).toContain("SyncPilot worker starting");
      expect(output).not.toContain("SHOPIFY_APPS");
      expect(output).not.toContain("synthetic-legacy");
    },
    30_000,
  );

  // The Compose file demands neither, since either will do. The web cannot start
  // without one, and the worker would otherwise claim every job only to fail it.
  it.each<[string, Record<string, string>]>([
    ["neither its key nor its secret", NO_LEGACY],
    ["no secret", { ...LEGACY, SHOPIFY_API_SECRET: "" }],
    ["no key", { ...LEGACY, SHOPIFY_API_KEY: "" }],
  ])(
    "in production, refuses one app for every store with %s, at once and without repeating any of it",
    async (_, env) => {
      const { code, output } = await startWorker({
        NODE_ENV: "production",
        SHOPIFY_APPS: "",
        ...env,
      });
      expect(code).toBe(1);
      expect(output).toContain("APP_CREDENTIALS_MISSING");
      expect(output).toContain(
        "Set SHOPIFY_API_KEY and SHOPIFY_API_SECRET, or SHOPIFY_APPS",
      );
      expect(output).not.toContain("synthetic-legacy");
      expect(output).not.toContain("SyncPilot worker starting");
    },
    30_000,
  );

  it("outside production starts without app credentials, as before", async () => {
    const { output } = await startWorker(
      { NODE_ENV: "development", SHOPIFY_APPS: "", ...NO_LEGACY },
      /SyncPilot worker starting/,
    );
    expect(output).toContain("SyncPilot worker starting");
    expect(output).not.toContain("APP_CREDENTIALS_MISSING");
  }, 30_000);
});
