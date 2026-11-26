# SyncPilot implementation status

Date: 2026-11-26. Branch: `feat/complete-syncpilot`, local commits; the two-way sync is not pushed and not deployed.

## What is built

SyncPilot keeps two Shopify stores' products and stock the same, both ways, after a first copy into the empty store. The design is `docs/design/WPAS-v2.md`; it is built as eight packages, one commit each.

| Work | Commit | What it adds |
| --- | --- | --- |
| WPSA, WPSA2 | `e80aefd`, `0568ca0` | The dashboard outside the Shopify admin, signed in through Shopify; one signed cookie per store and `?shop=` on every address; one token operation per store |
| WPMA | `7c14d71` | One custom app per store from one server (`SHOPIFY_APPS`), credentials chosen by shop |
| Package 1 | `463e483`, fixes `22d318a` | Webhook intake with no body stored, the stock lane's reads, `inventory_items/update`, run mode and writing mode, the write gate on every mutation (`WRITE_GATES`), job claims, privacy and SYNC_PURGE for the new tables |
| Package 2 | `ec890d7`, fixes `3e88609` | Stock writes: one agreed number per matched variant and mapped location, idempotent adjustments with compare-and-swap, the stock stops, person actions (Accept, Reject, Set both, Landed, Did not land, Re-baseline, Retry, Check now, Switch to CLAMP), Pause, Resume, Sync now, Turn off, sweeps, the dev-store contract script's stock cases |
| Package 3 | `e3bf5b4`, fixes `22840e3` | Product passes for linked products: fields and tags both ways, newest `updatedAt` wins, every overwrite logged, the product guard with Let these through and Undo, the loop stop, product sweeps, Sync this product |
| Package 4 | `8dcfaf3`, merged `7177403` | Watch only and Start on the switch-on page, the first copy into the empty store (`productSet` with a pair-id marker), publishing, new products in either store copied to the other, the copy's status line and Retry failed |
| Packages 5, 6, 7 | building in parallel | Variants and prices with the structure hold; images; deletes with the Deleted products page and delete approvals |
| Package 8 | this branch, `wp/p8-dashboard` | The dashboard, Needs a look with every row and its choices, the Overwritten tab, Synced products, Stock levels, Help, the docs |

Migrations, in order, add three for the two-way sync: `20261126100000_webhook_signal_fields`, `20261126110000_stock_lane`, `20261126120000_product_links`. Package 7 adds `*_product_archive`. All are forward only.

## The dashboard (package 8)

- `/app`: the pair's status line, read from the section 9 table top to bottom ("Off", "Watching only", "On, syncing both ways, deletes off", "Stopped: ...", "Waiting for <store>, last read 14:02", "Manual sync running", "Paused by you" and the rest), or the first copy's own line while it runs; Pause, Resume (with "how do the stock numbers stand" after pairing again or a restore), Sync now, Turn off (with the unsettled stock writes it waits for, and Landed or Did not land where allowed), Retry failed, the last manual sync's result, the delete approvals read-only, Needs a look, waiting deletes, today's work by direction, health (worker, waiting work, each store's connection, reads, last change synced in and last sweeps), the four deployment switches read-only, and recent errors with Retry.
- `/app/conflicts`, now "Needs a look": every OPEN row, open guard holds, the stock stop, oversold, SEED_BLOCKED, HELD_*, BLOCKED_* and LEDGER_INCONSISTENT stock items, FAILED, HELD, EXCLUDED and DELETE_HELD links and DELETE_HELD variant rows, each in plain words with its choices; Accept all and Reject all for held stock; a code the page does not know shows its message with no choice. Tabs: Overwritten (field, both values, both times, winner, landed) and Answered.
- `/app/links` (Synced products): links in every state, both stores' last synced values side by side, Sync this product, Stop syncing this product.
- `/app/stock` (Stock levels): agreed, each store's number and state, drift, last read and write, never 0 for an untracked item, one item's stock log, Check now.
- Help: the two-way flow, the controls, the stops and every limit of design section 15.
- Sync Rules, Stock pools and Reconciliation are hidden from the menu, not removed; they serve pairs whose automation is OFF.
- New choices: Let these through and Ignore on the new-products stop (both the first copy's allowance hold and the new-product guard hold), and Try again and Skip on a refused value (`app/services/needs-a-look-actions.server.ts`).

## Verification on 2026-11-26 (package 8, worktree `syncPilot-p8`)

Windows 11, Node 24, local PostgreSQL in UTC on a disposable database.

- `npm run typecheck`, `npm run lint`, `npm run build`: pass.
- Unit: 605 pass, 893 database tests skip without a database (baseline before package 8: 508).
- Database, one file at a time: `tests/integration/dashboard-needs-a-look.test.ts` 7 of 7, three runs; `clock-skew-pages` 10 of 10; `standalone-auth` 279 of 279. The full database suite is run by the lead after each merge; the last merged run at `f9f7ed9` passed 798 of 800 (the time-zone test, plus a load-only webhook flake).
- HTTP and browser (`npm run test:e2e`): 23 of 23, including the browser test, which now opens a paired owner's dashboard, Needs a look, the Overwritten tab, Synced products, Stock levels and Help at 375 px wide and finds no horizontal scroll.

## Not tested on a real store

Nothing in the two-way sync has run on a Shopify store. Every figure in the design comes from models of the 2026-10 documentation. In particular:

- Contract test T1 (a same-key resend after a success returns that success even after the number moved) has not run. If it fails, crash recovery for stock does not hold and stock writes must stay off. The script is `npm run contract:devstore -- --shop <dev-store>`; it refuses any store that is not a development store and stops on T1. It runs only when the project owner says so.
- No real webhook has been observed against this app; delivery delays, duplicates and which edits fire `products/update` (T2, T3, T12, T13) are assumptions.
- No first copy, publish, new-product copy, product pass, stock write, delete, guard stop or dashboard choice has run against Shopify. The dashboard and its choices are tested with the services mocked and on PostgreSQL with fixture rows.
- The standalone sign-in has not been tried on a dev store: whether an online grant leaves the offline refresh token alone, what status a token revoked by logout gets, and what limited staff can read.
- The encrypted backup/restore drill and the Docker image build were not re-run.

## Before any real store

The order is design section 14: WPMA cutover on the dev stores, dev stores read only (Watch only), the contract tests with writes on for one test product, automatic on the dev stores, deletes on the dev stores, then the real stores read only, a small trial, and the whole catalog. Each stage needs the project owner's approval; deploying, switches, pairing and installing are asked each time. The project owner adds to `shopify.app.toml`: the `inventory_items/update` subscription to `/webhooks/inventory/items/update`, `[product.metafields.app.sync_id]` with `type = "id"`, and the scopes `write_files,read_publications,write_publications`. Partner Support must confirm that two custom apps syncing through one backend is acceptable.

Do not call this production-ready.
