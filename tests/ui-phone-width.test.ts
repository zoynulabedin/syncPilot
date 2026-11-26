import { readFileSync } from "node:fs";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import {
  dashboard,
  links,
  overview,
  overwritten,
  partner,
  shop,
  stock,
} from "./dashboard-fixtures";

/**
 * The new pages at phone width (WPAS-v2 section 13, UI). Without a browser this checks
 * what makes a page fit 375 px: every table sits in its own scrolling region, nothing
 * sets a width wider than a phone, long store names can break, and the narrow-screen
 * rules stack the grids and let the menu scroll. tests/e2e/browser.spec.ts measures
 * the same pages in Chrome at 375 px.
 */
vi.mock("../app/db.server", () => ({ default: {} }));
vi.mock("../app/shopify.server", () => ({ authenticate: { admin: vi.fn() } }));
import Overview from "../app/routes/app._index";
import NeedsALook from "../app/routes/app.conflicts";
import SyncedProducts from "../app/routes/app.links";
import StockLevels from "../app/routes/app.stock";
import Help from "../app/routes/app.help";

function render(Component: ComponentType, path: string, data: unknown) {
  const Stub = createRoutesStub([
    { id: "page", path: path.split("?")[0], Component, loader: () => data },
  ]);
  return renderToStaticMarkup(
    createElement(Stub, {
      initialEntries: [`${path}${path.includes("?") ? "&" : "?"}shop=${shop}`],
      hydrationData: { loaderData: { page: data } },
    }),
  );
}

const pages: [string, () => string][] = [
  ["the dashboard", () => render(Overview, "/app", overview())],
  [
    "the dashboard while paused, with open writes",
    () =>
      render(
        Overview,
        "/app",
        overview({
          dashboard: dashboard({
            automation: {
              ...dashboard().automation,
              status: "PAUSED",
              pauseReason: "UNINSTALL",
              pausedFrom: "ON",
              needsRebaseline: true,
            },
            openWrites: [
              {
                id: "op1",
                keyId: "k1",
                side: "B",
                label:
                  "A product with a rather long title · SKU-0001 · Warehouse",
                shop: partner,
                fromQty: 10,
                toQty: 7,
                status: "AMBIGUOUS",
                firstSentAt: "2026-11-26T08:00:00.000Z",
                landed: true,
                notLanded: true,
              },
            ],
          }),
        }),
      ),
  ],
  [
    "Needs a look",
    () =>
      render(NeedsALook, "/app/conflicts", {
        paired: true,
        tab: "open",
        open: {
          canManage: true,
          pair: { A: shop, B: partner },
          rows: dashboard().needsALook.rows,
          total: 6,
          truncated: false,
        },
      }),
  ],
  [
    "the Overwritten tab",
    () =>
      render(NeedsALook, "/app/conflicts?tab=overwritten", {
        paired: true,
        tab: "overwritten",
        overwritten,
      }),
  ],
  [
    "Synced products",
    () => render(SyncedProducts, "/app/links", { paired: true, ...links }),
  ],
  [
    "Stock levels",
    () => render(StockLevels, "/app/stock", { paired: true, ...stock }),
  ],
  ["Help", () => render(Help, "/app/help", null)],
];

describe("the new pages fit a phone", () => {
  it.each(pages)(
    "%s keeps every table in its own scrolling region",
    (_, page) => {
      const html = page();
      const tables = html.match(/<table\b/g) ?? [];
      const regions =
        html.match(/<div class="sp-table-scroll" role="region"/g) ?? [];
      expect(regions.length).toBe(tables.length);
      // Each table follows its region directly, so a wide table scrolls inside it.
      expect(
        html.match(
          /<div class="sp-table-scroll"[^>]*><table class="sp-table">/g,
        )?.length ?? 0,
      ).toBe(tables.length);
    },
  );

  it.each(pages)("%s sets no width wider than a phone", (_, page) => {
    const html = page();
    for (const [, value, unit] of html.matchAll(
      /(?:min-)?width:\s*([\d.]+)(px|rem|em)/g,
    )) {
      const px = Number(value) * (unit === "px" ? 1 : 16);
      expect(px).toBeLessThanOrEqual(375 - 2 * 12);
    }
    expect(html).not.toMatch(/<pre\b/);
  });

  it.each(pages)("%s lets store names break", (_, page) => {
    const html = page();
    // Outside the tables and the status banner, a store name sits where it can wrap.
    const outside = html
      .replace(/<div class="sp-table-scroll"[\s\S]*?<\/table><\/div>/g, "")
      .replace(/<s-banner[\s\S]*?<\/s-banner>/g, "");
    for (const match of outside.matchAll(
      /<(span|td|div|p|strong)( class="([^"]*)")?[^>]*>([^<]*dash-[ab]\.myshopify\.com[^<]*)</g,
    )) {
      const [, , , className, content] = match;
      const wraps =
        (className ?? "").includes("sp-gid") || /\s/.test(content.trim());
      expect(wraps, content).toBe(true);
    }
  });

  it("the narrow-screen rules stack the grids, let the menu scroll and keep tables inside their regions", () => {
    const css = readFileSync("app/styles/app.css", "utf8");
    const narrow = [
      ...css.matchAll(/@media \(max-width: 760px\) \{([\s\S]*?)\n\}/g),
    ]
      .map(([, body]) => body)
      .join("\n");
    expect(narrow).toMatch(
      /\.sp-grid,\s*\.sp-form-grid\s*\{\s*grid-template-columns: 1fr;/,
    );
    expect(narrow).toMatch(
      /\.sp-metrics\s*\{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/,
    );
    expect(narrow).toMatch(/\.sp-nav\s*\{[^}]*overflow-x: auto;/);
    expect(narrow).toMatch(
      /\.sp-layout\s*\{\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
    expect(css).toMatch(
      /\.sp-table-scroll\s*\{\s*overflow-x: auto;\s*width: 100%;/,
    );
    expect(css).toMatch(/\.sp-gid\s*\{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.sp-main\s*\{\s*min-width: 0;/);
  });
});
