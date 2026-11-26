# Remaining work, in execution order

Updated 2026-11-26. Branch: `feat/complete-syncpilot`, local commits, not pushed or deployed. The plan is `docs/design/WPAS-v2.md`; IMPLEMENTATION_STATUS.md says what is built.

1. **Finish the code (design section 14 stage 1).**
   - Merge packages 5 (variants and prices), 6 (images) and 7 (deletes) and package 8 (dashboard and docs), then the lead's full run: typecheck, lint, unit, the database suite on several runs, build and `npm run test:e2e`.
   - After package 7: wire its choices into the dashboard. Needs a look already shows its rows (a code it does not know shows its message): Delete now and Keep it on DELETE_HELD links and variant rows, Keep it on Waiting to delete, Restore and Let these through on a product-deletes stop (`PENDING_GUARD_CHOICES` in `app/domain/dashboard.ts`, `guard-restore` in `app/components/owner-actions.server.ts`), Approve a delete direction and Withdraw a delete direction on the dashboard, and the Deleted products page in the menu.
   - After packages 5 and 6: "Use store A's" and "Use store B's" on STRUCTURE_HOLD, and Pair by position, Skip and Retry on MEDIA_PAIRING and MEDIA_FAILED rows; Let these through and Undo for PRICES, SUSPICIOUS_PRICES, VARIANT_REMOVALS and IMAGE_REMOVALS, which the dashboard already offers and the guard service must accept.
   - Activity: the plain outcomes (WOULD_WRITE, WOULD_COPY, NOT_LINKED and the rest) and a filter by product, as section 9 lists. Today Activity shows jobs, attempts and receipts; the stock log is on Stock levels.
2. **WPMA cutover on the dev stores (stage 2).** Two apps, one per dev store, before anything else runs on them.
3. **Dev stores, read only (stage 3).** The project owner sets the scopes and the TOML lines, deploys, pairs the dev stores, and chooses Watch only. Watch deliveries, webhook coverage, read costs and would-be writes.
4. **Contract tests (stage 4).** `npm run contract:devstore -- --shop <dev-store>`, with SYNC and INVENTORY on and AUTOMATIC off, one test product, in the order T1 to T18. Stop on T1: if it fails, stock writes stay off until a new recovery rule exists.
5. **Dev stores, automatic (stage 5)**, then **deletes on the dev stores (stage 6)**, with `PRODUCT_DELETE_ENABLED` only then.
6. **Real stores (stages 7 to 9).** Partner Support's answer on two custom apps through one backend first. Install through each store's link, pair, Watch only for a day; a small trial with a trial tag, Start pressed by the client as the account owner; then the whole catalog as a second Start. External alerts are decided again before stage 9; until then someone checks the dashboard daily.

Open, outside the code:

- `shopify.app.toml` needs, from the project owner: the `inventory_items/update` subscription to `/webhooks/inventory/items/update`, `[product.metafields.app.sync_id]` with `type = "id"`, and the scopes `write_files,read_publications,write_publications`. `docker-compose.production.yml` already carries the new scopes, so deploy it only together with the TOML change.
- The encrypted backup/restore drill and the Docker image build have not been re-run with the new migrations.
- Per-IP and flood limits at the reverse proxy; staging domain, secrets and monitoring.
- Unused code to remove in a later cleanup, not now: bounded automatic consent (`automatic-sync.server.ts`), stock pools, the old exact-plan path once no pair is OFF.

Nothing in the two-way sync has run on a Shopify store. Do not claim production readiness.
