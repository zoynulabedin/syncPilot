# Decisions and open requirements

Date: 2026-11-26 for the two-way sync lines (11, 12, 13, 21, 22, 35, as `docs/design/WPAS-v2.md` section 2.5 requires); the rest dates from 2026-11-03. Branch: `feat/complete-syncpilot`, local commits, not pushed or deployed.

## Implemented choices

- Preserve the foundation's private/custom distribution and PostgreSQL schema rather than adopt main's public-app sample configuration or SQLite migration. The template's SQLite `Session` migration that arrived with the main merge was removed on 2026-11-03 because it broke `prisma migrate deploy` on every PostgreSQL database; a database that already recorded it as failed needs the RUNBOOK P3009 recovery.
- Use online Shopify owner identity for management, offline per-shop sessions for workers, and explicit staff membership with two roles: `VIEWER` (read-only) and `OPERATOR` (can also prepare imports, dry runs and reconciliation comparisons). Owner authority is never delegated.
- Require both owners to attest distribution eligibility, a destination challenge acceptance and source confirmation. No organization API verification is claimed.
- PostgreSQL is the durable queue/outbox authority. Redis is provisioned, not a second source of job truth.
- Two-way sync is turned on once per pair by a store owner, from a preview on `/app/automatic-sync` (Start, with two audited statements: nothing else writes stock or products, and the last unit can be oversold). After that, changes are written without per-change approval: stops on abnormally large changes replace plan approval (spec 6.6 line 425), every automatic overwrite is logged, and the owner can Pause, Resume, Sync now and Turn off. Writes also need the deployment switches `SYNC_WRITE_ENABLED`, `INVENTORY_WRITE_ENABLED`, `AUTOMATIC_SYNC_ENABLED` and, for deletes, `PRODUCT_DELETE_ENABLED`, each exactly `true`. Exact-plan approval stays only for pairs whose automation is OFF; the bounded consent of 2026-11-03 is left unused. Deploying, turning on switches and pairing are still asked of the project owner each time.
- Products sync both ways after a first copy into the empty store: fields, tags, prices, variants (added and removed), images and new products; on a field both stores changed, the newer `updatedAt` wins and the overwrite is logged. Deletes cross with a 10-minute grace, a last copy, rolling limits, `PRODUCT_DELETE_ENABLED` and a standing approval per direction, which replaces per-delete review; archiving is an ordinary synced status. Option renames, new options and reorders hold as STRUCTURE_HOLD for "Use store A's" or "Use store B's". Metafields, collections and markets are out of scope.
- Stock is mirrored both ways (spec Mode D, written out in `docs/design/WPAS-v2.md` section 4): one agreed number per matched variant and mapped location, each store moved to it with an idempotent adjustment and a compare-and-swap. Spec 6.3's `sum(allocations) <= physical` is deliberately not met: both stores advertise the whole number, which can oversell the last unit (spec line 362, Help, the Start statement). A safety buffer is refused on two-way pairs, because mirrored both ways it walks stock down. The owner's location map in the preview is the approval for activating and tracking at mapped locations.
- Request budgets are enforced only after Shopify authentication (per shop and user for admin, per shop for catalog webhooks). The app never trusts forwarding headers; per-IP and flood limits belong to the reverse proxy.
- PostgreSQL must run with session `TimeZone` UTC. The app refuses to become ready and the worker refuses to start otherwise; it never changes database settings itself.
- Local Compose binds PostgreSQL (default 5432) and Redis (default 6380) to loopback; ports are overridable in `.env`. Deployment flags stay false.

## Owner decisions recorded 2026-11-03

- Build the owner-facing automatic-sync page (done).
- The unused structural catalog-operation code stays removed and the `CatalogOperation` table stays unused (privacy erasure still clears it). Creates, variants, images and deletes are built by the two-way sync's own operations (Appendix A of the design), each gated by `WRITE_GATES`.
- Stock pools are hidden from navigation and unused (postponed by the project owner): their allocation rule refuses both stores holding the same stock, which two-way mirroring needs. Sync Rules and Reconciliation are hidden too; their code stays for pairs whose automation is OFF.
- Do not split `control-plane.server.ts` or `sync-engine.server.ts`; today's changes to them are formatting plus the listed fixes.
- The owner is updating the `shopify.app.toml` application/redirect URL placeholders and access scopes; they are not done yet.

## User-supplied second store

The owner supplied rankup-ai.myshopify.com and explicitly answered **Keep stores separate** when asked about read-only pairing. Both existing installations are independently connected. As recorded on 2026-11-02, Quickstart's completed read-only import contains 17 products/26 variants/2 locations; Rankup's contains 2 products/13 variants/1 location, and local metadata confirmed no workspace association, no pair, no active policy and disabled product/inventory write switches. Do not create or accept a pairing request under the current instruction.

The added field adapters cover selected SEO title/description, SKU, taxability and inventory policy. They do not authorize those fields for any real store. Retention and external alert delivery require owner opt-in; no destination is configured or contacted. The encrypted backup CLI is operator-host tooling, with separate backup/session keys. The migration set is now nine; the earlier development database had five applied after a backup on 2026-11-02 and was not re-checked on 2026-11-03. If `npm run dev` or `npm run setup` ran against it after the main merge (`d619e59`), it holds a failed SQLite migration row and refuses the remaining migrations with P3009 until that row is marked rolled back (RUNBOOK).

## Activation decisions still required

- If the owner later requests pairing, confirm distribution eligibility and obtain both actual owners' approvals then. The current separate-store decision remains in force.
- Decided 2026-11-08 without a client question (design section 16): both stores sell one shared physical stock, and each mapped location pair holds one number, one to one, never a total. A location left unmapped is shown with its stock and is not mirrored.
- Approve field ownership, currency handling, buffers and the selected pilot resources.
- Supply staging domain/app configuration, hosting access, secrets, reverse-proxy rate limits, alert destination and backup owner.
- Decide whether and when to enable automatic sync after a live pilot, and whether a HELD apply (unknown outcome) should stop a consent.
- Decide whether to implement structural catalog adapters (product creation, options, media, metafields, collections) or a Shopify-connected shared stock authority; otherwise drop the unused `CatalogOperation` table in a reviewed migration.

These are explicit release boundaries. Do not label the full master specification or production deployment complete until their empirical gates pass.

## Spec conflicts for two-way sync (WPAS-v2 section 2.5)

The client's requirements decide scope. These lines of `SYNCPILOT_MASTER_DEVELOPMENT_PROMPT.md` are overridden or read differently:

- 78, 316 (one-way first): two-way now, by the project owner's instruction of 2026-11-07, which reverses the first list's "B does not sync back". No question goes to the client.
- 354, 364 (not a two-way copy; Mode D only with an exact model): the design's section 4 is that model. Differences are merged, numbers are not copied.
- 362, 6.3 (`sum(allocations) <= physical`): deliberately not met; both stores advertise the whole number, which can oversell. The client accepts it by ticking its statement at Start.
- 374 (safety buffers): refused on two-way pairs.
- 391 (no hard guarantee on overselling): honoured; Help states it.
- 373 (no silent activation): the owner's location map in the preview is the approval; activation only at mapped locations; the preview says tracking follows.
- 329, 856, 982, 1104 (delete and archive default to HOLD): a standing approval per direction, with grace, guard and last copy; archive is an ordinary synced status.
- 330, 993, 1104 (never overwrite silently; approval for high-impact changes): overwritten automatically and logged on the Overwritten tab; the stops replace plan approval.
- 296-310 (metafields, collections, markets): out of scope.
- 437-441, 459 (Redis and BullMQ): PostgreSQL stays the queue.

## Two-way sync build deviations

- Stock lane, section 6 ("work keys, up to 4 at a time per shop"): a pass works its claimed keys one after another. Reads are grouped by store and location and run in parallel, so the Shopify calls are batched; only the per-key transactions and writes are sequential. A reviewer judged this acceptable as long as it is logged here. It is not changed.
- Stock lane, section 4.2 Finish: a key whose pass did nothing (no op resent or read, no read tried, no write tried, no signal arrived, and nothing became due that the pass did not try) waits a would-write retry (60 s) before what was already due wakes it again; a wait for a store's backoff keeps its own time, and a new signal still wakes the key at once. This keeps a key that wakes with nothing to do, such as a re-baseline key whose other store reads as gone, from filling every claim of 25 keys, while the claim order stays lowest `agreed` first, then oldest `wakeAt`.
- First copy, 5.2 step 2 (package 4 review): Start links in its own transaction only the links its preview listed (a sample of at most 100, with the owner's winners). Every other link made by hand before the upgrade and every UNLINKED row Turn off left is linked by the run's feed in a first `relink` phase, 10 rows a step, each read live with its store's own token before a short transaction, the origin the winner. Reading thousands of products live inside the Start request cannot finish within a request; the feed is leased and re-armed. The turnedOff phase also reads an UNLINKED row live before it copies it again, so a row whose copy still exists is linked, never copied.
- First copy, 5.2 f and h, T10 (package 4 review): a copy of a product that is ACTIVE or UNLISTED is created as a DRAFT, and PRODUCT_PUBLISH, once the stock has landed, gives it the origin's status through `SyncPilotProductFields` as Every mutation does (intent, call, the copy's base moved in a fenced transaction). Whether `productSet` publishes to a channel with `autoPublish` on is not known until T10 runs; a draft is not on sale on any channel either way.
- SKU guard, 5.1 (package 4 review): a product in the other store is linked only while its link is ACTIVE or in the delete flow and holds both GIDs; a QUEUED link (no claim yet) or one stopped by hand counts as unlinked and holds SKU_AMBIGUOUS. Only a COPYING link's `SkuClaim` counts, and Turn off and a dead-lettered copy release their claims.
- First copy allowance (package 4 review): a link the allowance held (HELD, NEW_PRODUCTS) opens a NEW_PRODUCTS row in Needs a look. Retry failed copies it again with `copyRound + 1` outside the allowance, resolves the row, and lifts the NEW_PRODUCTS hold once it names none of its links.
- Package 8, dashboard: Needs a look keeps the old address `/app/conflicts`, so links and tests keep working; its menu entry and title are "Needs a look". Section 9 puts the links in every state on Mappings and the per-level stock view on Inventory; they are two new pages instead, Synced products (`/app/links`) and Stock levels (`/app/stock`), next to those two in the menu, so the older import and mapping pages stay as they are.
- Package 8, dashboard: a FAILED link's Retry is Retry failed, which copies every FAILED link of the pair again; there is no per-link retry service. The first copy's allowance hold, released by Let these through, raises the run's allowance for the rest of the run rather than for 60 minutes, because the copy step reads no expiry; held new products get the usual 60-minute allowance.
- Integration, section 9's image choices: package 6 had no services for them, so `app/services/media-actions.server.ts` adds them. Retry on MEDIA_FAILED polls the image again from now through package 6's `queueFollowup` (its row ADDING); a row whose file is gone from its store loses the row, so the next pass adds the image again as new. Pair by position on a copy's row that turned READY as another picture accepts it with the stamp read then; on images a pass could not tell apart, the flagged images pair with the other side's candidates in their stores' order, one for one, the rest staying SKIPPED. Skip leaves the images unsynced (SKIPPED, OWNER_SKIPPED). Each is owner only, audited and answers the row once.
- Integration, the dashboard's delete choices: Delete now and Keep it on held link and variant rows, Keep it on Waiting to delete, Approve and Withdraw beside the approval line, and the product-deletes stop's Let these through and Restore all call package 7's services; Keep it is never offered for a stray (SyncPilot's own leftover copy), which package 7 refuses. A row of a code this page does not know that names a link in the delete flow takes that link's choices. VARIANT_REMOVALS is let through only, never undone.
