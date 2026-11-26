# WPAS: automatic two-way sync of products and stock (version 2)

Base: HEAD `e80aefd` on `feat/complete-syncpilot`, which holds the sign-in work (WPSA). Line references to the code are at that commit. WPSA2 and WPMA are planned before this work. WPMA's code is not needed to build or test any of the eight packages; if WPSA2 or WPMA adds a migration, these four follow it. WPMA must ship before any real store, and section 14 runs its cutover on the dev stores before anything else. Build through service functions rather than route auth.

This is version 2. It applies a review's corrections, the lead's eleven cuts, the fixes from two checks of version 2, the project owner's decision that no question goes to the client (section 16), and the fixes from four further checks (round 2); the changelog at the end lists all five. Build from this text alone.

Nothing in this design has run on a Shopify store or on real PostgreSQL. Every number below comes from models of the 2026-10 documentation, with assumed webhook delays of 0.3 to 3 s and API calls of 40 to 300 ms. Treat them as design evidence, not measurements. No real webhook has ever been observed against this app. Section 3 says which numbers predate version 2.

Rules for whoever builds it:
- Never contact a real Shopify store. Pass `DATABASE_URL=postgresql://postgres:postgres@localhost:54329/postgres` explicitly. Never read `.env` or `.env.coolify`. Do not run the `neon` or `shopify` CLI.
- Do not edit `shopify.app.toml`. The project owner edits it personally. Section 8 gives the exact lines to hand over.
- Migrations are forward only. Do not touch git state unless the lead asks.
- Use the Shopify dev MCP for every API question. Do not guess a field, topic or behaviour.
- Every behaviour change needs a test that fails without it.

Two words. "Owner", in an action or on a screen, means the Shopify account owner of either store in the pair, as `requireOwner` checks; on the real stores that is the client. "Project owner" means the person who runs this project, edits the TOML and approves each rollout stage.

## Package map

Eight packages, in the order of section 12, one commit each on the local branch when the lead says so, no push. Every package keeps the four write switches off by default and the dev stores unpaired. "Leaves off" names what a later package turns on. Every new owner action gets its tenant test (section 13) in the package that adds it.

**1. Intake and the stock lane's reads.**
- Sections: 4.2 Receipt and Dispatch, plus `SyncPilotStockRead` and `classifyRead`, which the link transaction uses for the other side's live number; 4.4 keys for manual links (the stock half of the link transaction: it reads both products' variants live with `SyncPilotProductVariants`, pairs them by option values into `VariantMapping` rows and opens keys SEEDING); 5.1 item 4's stock half (the per-link `saveMapping` path, `deleteMapping` retiring keys, location rows in pair orientation); 4.6 Recovery; 6 Routes, Intake, Worker (second loop, single-flight refresh) and Jobs (lane and `linkId`, claim order, the running-link clause, run-mode claims, WOULD_WRITE rescheduling, round keys), the THROTTLED rule, the `shopifyRequest` lanes, `WRITE_OPERATIONS` and the WP04 fixes; 7 Privacy and retention, with SYNC_PURGE, for its tables; 9 run mode and writing mode, which job claims use; 10 the write gate, with a `WRITE_GATES` entry for every mutation in Appendix A and for the old path's three (section 10). Each re-arm rule in section 6 is built with the job it re-arms.
- Migrations: `*_webhook_signal_fields`, `*_stock_lane`, `*_product_links`.
- Operations: `SyncPilotStockRead`, `SyncPilotProductVariants`.
- Tests: webhook routes, budgets, credentials, the simulated clock and its harness, migration, privacy erasure and SYNC_PURGE for its tables, the intake half of the storm test, single-flight refresh, an approved plan on an OFF pair still applying through the old path, and the parts of section 13's bullets tagged package 1. No `LinkSide` row exists before package 3, so intake's hash path is tested on `LinkSide` rows the test inserts.
- Leaves off: the scheduler (intake writes dirty rows, and hashes where a `LinkSide` row exists; no product job is created), every stock write.

**2. Stock writes.**
- Sections: 4.2 Claim to Finish; 4.3; 4.4 Seed and location map changes; 4.5; 4.6 except Recovery; 4.7 without `ProductArchive`, which package 7 adds to the re-pairing list; 9 the stock half of OBSERVING, and Pause, Resume, Sync now and Turn off as services, with Sync now covering stock only until package 3; 6 the old path refusing pairs with automation on; 14 stage 4's script `scripts/devstore-contract.ts`, with its refusal and the stock cases T1, T2 for own adjustments, T3, T4, T5, T11, T12, T16 and T18. 4.4 Publishing belongs to package 4.
- Operations: `SyncPilotStockApply`, `SyncPilotStockActivate`, `SyncPilotStockHistoryLink`, `SyncPilotChangedProducts` (the stock changed sweep, 4.6).
- Tests: the two-store fake, named stock scenarios except those marked package 4 or 5, stock crash enumeration, random worlds except the first-copy profile, which runs in package 4, stock sabotage, person actions, Retry, Turn off, the contract script's refusal on a shop that is not a development store, and the parts of section 13's bullets tagged package 2.
- Leaves off: every product write.

**3. Product passes.**
- Sections: 5.1 the manual link transaction (the product half: `LinkSide` rows and bases) and item 4's product half; 5.4 Pass, Fence, Every mutation, Base, Decision, Newest change, product fields and tags, Rejected values, Own writes, Loop stop; 5.6 Product sweeps; 6 Scheduler, without `NEW_PRODUCT`; 9 the product half of OBSERVING, the product half of Sync now, and "Sync this product"; 11 the product guard.
- Jobs: `PRODUCT_PASS`, `CATALOG_SWEEP`.
- Operations: `SyncPilotProductCore`, `SyncPilotProductMedia`, `SyncPilotProductExists`, `SyncPilotProductFields`, `SyncPilotTagsAdd`, `SyncPilotTagsRemove`, `SyncPilotProductSweepPage`.
- Tests: product scenarios for fields and tags, the storm test, the product side of the two-store fake with product sabotage and the field profiles of the random worlds, the guard limits of the kinds this package writes (changed fields, status, automatic overwrites, the wiped store), the overwrite log, the contract cases T8 for product fields and T13, and the parts of section 13's bullets tagged package 3.
- Leaves off: creates, variant and image work, deletes. The scheduler creates no `NEW_PRODUCT` job: a dirty row for a GID with no link waits, unscheduled, until package 4. A gone product goes to DELETE_HELD, and a test asserts that no delete mutation is sent.

**4. First copy and new products.**
- Sections: 5.1 marker and SKU guard, 5.2, 5.3, 4.4 first number for created items and Publishing, 6 the first-copy jobs and `NEW_PRODUCT` in the scheduler, 9 the switch-on page (Watch only and Start), the copy's status line and Retry failed.
- Operations: `SyncPilotPreflight`, `SyncPilotSwitchOnLocations`, `SyncPilotPublications`, `SyncPilotPairIdDefinition`, `SyncPilotPreviewProducts`, `SyncPilotProductSet`, `SyncPilotProductOperation`, `SyncPilotProductByPairId`, `SyncPilotNewProductClassify`, `SyncPilotVariantsBySku`, `SyncPilotProductPublications`, `SyncPilotPublish`, `SyncPilotMediaStatus`.
- Jobs: `FIRST_COPY_FEED`, `SWITCH_ON_PREVIEW`, `PRODUCT_COPY`, `NEW_PRODUCT`, `PRODUCT_PUBLISH`, `MEDIA_FOLLOWUP`.
- Tests: the first-copy stock scenario and random-world profile, copy and new-product scenarios, the copy and new-product crash scripts and the first-copy product profiles, the new-product guard, sales on products not yet fed during a first copy, switch-on from a fresh pair end to end, the switch-on choices (section 13), the whole catalog after a trial, Turn off then Start again, the contract cases T2 for creates and updates, T6, T7 for the marker and a resend, T10, T15 and T17, and the parts of section 13's bullets tagged package 4.
- Leaves off: delete approvals on the switch-on page. A stray copy goes to ORPHAN_MARKER, and a copy that finds its origin or its copy gone goes to DELETE_HELD (5.2 step 6 b and e).

**5. Variants.**
- Sections: 5.4 Variants (fields including price, add, remove, re-created) and Structure; 5.1 variant bases in the link transaction, with the variant field forms; 4.4 keys for re-created and paired variants and for tracking turned on later.
- Operations: `SyncPilotVariantsUpdate`, `SyncPilotVariantsCreate`, `SyncPilotVariantsDelete`, and `SyncPilotStructureRewrite` for "Use store A's" and "Use store B's".
- Tests: variant field scenarios with prices (section 13), the price, suspicious-price and variant-removal guard kinds, a create's barcodes not written back to the origin, the structure compare, the "Use store A's" and "Use store B's" rewrites and their refusal while deletes are off, T7's rewrite part, and the stock scenarios marked package 5 (a re-created variant, tracking turned on later).
- Leaves off: images. A variant removal becomes a DELETE_HELD variant row (5.4 Variants step 4), because no delete direction can be approved before package 7.

**6. Images.**
- Sections: 5.4 Images, including order with its job poll; image pairing by content stamp in the manual link transaction (5.1); `MEDIA_FOLLOWUP` for passes.
- Operations: `SyncPilotFileReferences`, `SyncPilotFileDelete`, `SyncPilotReorderMedia`, `SyncPilotJobStatus`, `SyncPilotVariantMediaAttach`, `SyncPilotVariantMediaDetach`, `SyncPilotStagedUpload`.
- Tests: image scenarios, the image crash scripts, the image-removal guard, a create's variant image not written back to the origin, an image that stays in ADDING, a read during a reorder job, the temporary `fileUpdate` refusals, and T9 except its delete part.
- Leaves off: deletes.

**7. Deletes.**
- Sections: 5.5, the stray rule in 5.3 step 2, 9 the Deleted products page, delete approvals on the switch-on page, "Approve a delete direction" and "Withdraw a delete direction", 11 the delete rows. `ProductArchive` joins privacy erasure, SYNC_PURGE and 4.7's re-pairing list.
- Migration: `*_product_archive`.
- Jobs: `PRODUCT_DELETE`.
- Operations: `SyncPilotProductDelete`, `SyncPilotItemLevels`.
- Tests: delete scenarios, the delete crash scripts and profiles, the product-delete guard kind, a delete held while the switch was off, Turn off then delete copies, the contract cases T14 and the delete parts of T2 and T9, and the parts of section 13's bullets tagged package 7.
- Leaves off: `PRODUCT_DELETE_ENABLED` stays false in every environment until section 14 stage 6.

**8. Dashboard and docs.**
- Sections: 9 the dashboard, Needs a look with every row of its table, the Overwritten tab, pages and Help; the docs named in 2.5 and 12.
- Tests: the UI suite and phone width.
- Leaves off: nothing new. The switches stay off until section 14 says otherwise.

## 1. Requirements as finally understood

Source: C = client's first list, L = client's later answers, O = project owner's latest instruction ("Whatever happens, happens in both stores, meaning it syncs"), F = fixed constraint.

| # | Requirement | Source |
|---|---|---|
| R1 | First copy from the store that has products into the empty store: products, descriptions, images, variants, SKUs, prices, starting stock | C, L, O |
| R2 | After that, fully two-way and symmetrical: product details, descriptions, images, variants, SKUs, prices, new products, deleted products, stock. This overrides the first list's "B does not sync back" | O |
| R3 | Stock: both stores show the same number for a matched SKU at mapped locations. Decreases and increases (sale, restock, return, cancelled order, hand edit) in either store reach the other. Example: A goes 100 to 90, B becomes 90 | C, L, O |
| R4 | A product deleted in either store is deleted in the other, with safeguards and a last copy (text and image URLs) a person can see and recreate from | L, O. The last copy is this design's safeguard; the client asked only that the product disappears |
| R5 | Only products and stock. Orders, customers, discounts, collections and themes are not synced. An order matters only through its stock change | O |
| R6 | Same field changed on both sides before they settle: compare each store with the last synced value. Changed on one side: that side wins. Changed on both: newest by Shopify's `updatedAt`, never by arrival order, and logged as approximate | O |
| R7 | The app's own creates, updates and deletes never bounce, duplicate a product or bring a deleted product back | O |
| R8 | Location mapping stays configurable | O |
| R9 | The owner turns automatic sync on once from a preview. Pause, logs, retry and a stop on abnormally large changes. No per-change approval | F |
| R10 | Manual sync option, basic dashboard, error logs, retry | C |
| R11 | One custom app per store on one server and database. One store's token is never used for the other | F |
| R12 | Sign-in through Shopify, dashboard outside the admin | F |
| R13 | `SYNC_WRITE_ENABLED`, `INVENTORY_WRITE_ENABLED`, `AUTOMATIC_SYNC_ENABLED` count only when exactly `"true"`, default off, the UI can never change them. All new writes stay behind them | F |
| R14 | Never claim zero overselling across stores. Delete needs explicit separate approval | F |

Working assumptions. On 2026-11-08 the project owner decided that no question goes to the client. Each row is settled here, from the client's own words where they exist, and the last column says what happens if one proves wrong (section 16):

| # | Assumption | If wrong |
|---|---|---|
| A1 | Both stores sell one shared physical stock. The client's own words say so: "A goes from 100 to 90, so B becomes 90", and stock going down in either store goes down in the other | If the client ever says the stocks are separate, Turn off the pair. Separate stocks are a different design (spec Mode B), not built |
| A2 | Locations map one to one, and each mapped pair mirrors its own number, never a total. `saveMapping` stores location rows in pair orientation and refuses a location that a row already maps in either orientation (5.1 item 4), so the two unique indexes on `LocationMapping` (`schema.prisma:175-176`) then hold one row per location | Two A locations feeding one B location needs an allocation rule this design lacks. A location left out of the map is shown with its stock at switch-on and is not mirrored (15.13) |
| A3 | Nothing else writes stock or products: no ERP, POS integration, Flow, second sync tool | Stock can be undone or drained. See section 15 |
| A4 | A negative number in the admin is acceptable as the honest record of an oversell | `targetMode` CLAMP shows 0 and keeps the debt. Part of this design, chosen at switch-on from T5 |
| A5 | One store is empty. The store with products is the origin, and the tie-break side for equal timestamps | Start refuses while the other store has products that no link holds (5.2 step 2). SKU matching returns to scope (section 16, question 8) |
| A6 | Status and inventory tracking follow both ways. Metafields, translations, collections, later publication changes and `templateSuffix` do not | Project owner decision, section 16 (questions 16 and 21) |
| A7 | Delete beats a live edit on the other store, grace 10 minutes | Decided in section 16, question 7 |
| A8 | The app's own writes produce deliveries. Docs imply it and never state it | The design works either way (`noEcho` profile) |
| A9 | A same-key resend after success returns the cached success, as the idempotency guide says | Crash recovery fails. Contract test T1 decides whether stock writes may ever be on |
| A10 | Catalog is at most tens of thousands of variants, no product over 250 variants | Over 250 variants is excluded until tested. The preview counts products, variants and keys before every Start. Above about 20,000 keys the sweeps slow down and the preview says so; a bulk read is added only if the trial's measured rates need it (section 16, question 9) |
| A11 | Same currency. The guard at `sync.ts:392-401` stays as a safety check | Refused at switch-on |
| A12 | Shopify accepts two custom apps syncing through one backend. The docs do not address it | The project owner asks Partner Support before real stores |

## 2. The chosen design

### 2.1 Choice

**Stock: the Shared Pool algorithm, with the first judge's required changes and the additions below.** One row per matched variant and mapped location pair holds the number both stores should show (`agreed`) and, per store, the number already accounted for (`seen`). A webhook only says "go and look". A live read gives `d = live - seen`, `agreed` moves by `d`, `seen` becomes `live`. Each store is then moved to `agreed` with `inventoryAdjustQuantities`, an idempotency key stored before the call, and a compare-and-swap. A confirmed own write moves `seen` and not `agreed`, so its echo reads as `d = 0`. Catching up after any gap is the same subtraction.

The Replica ledger has the same arithmetic. The names here come from it because `pool` collides with the unrelated `StockPool` tables.

Why this base over the Replica ledger:
- Only this base was run with its fixes on the full same-seed sweep. The ledger's own 25,000 clean worlds ran with its stops switched off (`fuzz.mjs` sets them to 0).
- Reading only the store that signalled, plus one verifying read, was fastest for one sale: stores differ 1.6 s at the median against 3.5 s.
- The ledger as written starves busy SKUs (3 sales/s per store: 128 units apart on average, worst 962, against 36 and 544 here, 3.1), its pair stop spreads 25 of 60 bad zeros and then halts all stock, and its 1-hour guess on a stuck write ends wrong in 1,111 of 6,000 worlds.

Taken from the ledger: the key edit limit, the changed-products sweep, the integrity check, the names. Taken from the authority design: separate limits by direction, prove-or-ask past the key window. The authority design itself is rejected: "A wins on return" ended wrong in 2,096 of 6,000 tracking worlds, its 5 s guard failed under read lag (12,549 of 24,000 worlds stopped for a person, 682 ended wrong), it has no fallback if negatives are refused, and it is not symmetrical as the project owner ordered.

**Products and deletes: the product and delete design**, with both judges' required changes and the decisions below.

### 2.2 Where the judges disagree

| Question | Judge 1 | Judge 2 | Decision and why |
|---|---|---|---|
| Base | Shared Pool, 8 | Replica ledger, 8 | Shared Pool, for the reasons in 2.1. Both judges end at nearly the same design, because Judge 2 adopts the pool's hold rule |
| Write unresolved past the 23 h key window | Prove or ask a person | Take the lower outcome automatically, logged | Prove or ask. Wrong worlds 1,187 to 27 of 5,000, and a landed write recorded as not applied 676 to 0. It needs a write in flight when an outage over 23 h starts, and a person is already involved then. Cost: 1,633 of 5,000 worlds wait for a person in that fault-heavy profile |
| Request stuck "in progress" | Wait, stay exact | Guess after 1 hour, bounds the freeze at 65 minutes | Wait and never guess. The guess was wrong in 1,111 of 6,000 worlds, up to 24 units low. Cost: that side's own changes wait, p99 4.3 h in a 5-hour stall profile. So the dashboard shows it at 15 minutes, and at 1 hour it enters Needs a look with the answers 4.3 allows, read from the inventory history link. The other direction keeps flowing. How often Shopify stalls is unknown |
| First number for a created item | Create with no quantities, then normal adjust from 0 | Create with the real number, correct from the read-back | No quantities. A late upsert then cannot set a quantity; whether it keeps the variants is T7. First copy under late landings: 2,261 wrong of 6,000 to 0. Judge 2's way leaves the sales since the seed (72 against 70). Cost: one extra write per tracked variant, plus an activate if the level is not active. What level exists after such a create is contract test T6 |
| Decrease limit | max(25, 5%) | max(5%, min(25, 20%)) | max(5, 5% of keys, min(25, 20% of keys)). Judge 1's floor let 20 of 30 zeros spread. Judge 2's has no floor, which holds every large edit on a tiny catalog. Tested: 0 of 20 spread, a 20-key shipment on 30 keys still passes |
| Pair stop | Many changed, any label | Only many small edit-labelled changes | Judge 2. A flash sale must not stop stock at the worst moment. Tested: 3 orders on each of 100 keys, 100 of 100 right, no stop |
| "Both typed 80" | Not added, owner decision | Hold at 5 units or more | Judge 1's, with a hold for large moves. Nothing merges two entries. A double count needs the second entry to land before the app's write reaches that store: with no rule, "100 to 80 typed in both stores" ended 60/60 in 10 of 10 runs 0.5 s apart, 9 of 10 at 1 s, 4 of 10 at 2 s and 0 of 10 at 3 s or later (10 seeds per gap). One person cannot type into two admin pages inside 2 s. A large move waits 60 s, and any large move in the same direction on both sides holds: "100 to 50 typed in both stores" up to 59 s apart held in 10 of 10, and the hold screen offers Set both first. Judge 2's hold stops a key for a person when both stores already agree (70 of 10,000 hand-edit-heavy worlds waited), and a trigger that broad fires falsely during a gap, when mislabelled sales pile up: the ledger's hold fired 120 to 204 times per 10,000 crash worlds |
| Product base after a write | Keep the sent value, mark dirty, carry it | Take the base from the mutation response | Both, on different paths. Normal path: response (no read-back), which keeps the origin from being rewritten: first copy on a normalising store 64,560 writes as written, 70,626 with Judge 1's rule, 47,906 here, the same as a store that does not normalise. Lost response, resolved by read: Judge 1's rule, because rewriting the sent value would overwrite a person's edit. A response is the base only for the fields it selects (5.2 g) |
| Stock signal from `products/update` | Every delivery | Only when its stock hash moves | Judge 2. Same coverage for sales, fewer reads for product edits |
| Fourth switch for deletes | Not addressed | Endorsed | Recommended. `PRODUCT_DELETE_ENABLED`, off by default. Project owner decision, because the fixed list has three switches |

### 2.3 Additions no design or judge specified

Each ran on the same seeds, except Tags: the model replaces the list and uses the sent list as the base. Files are under section 3.

- **Return of a side.** A difference on a returning side that `committed` fully explains is a real order and counts. Both sides invalid together: the lower number, logged. Tracking errors 440 to 69 of 6,000.
- **Tags** go through `tagsAdd` and `tagsRemove`, never a list replace, with one tag base shared by both sides (5.4). Shopify's input docs warn that updating `tags` overwrites existing tags.
- **Product read guard.** A read older than the `updatedAt` of this side's own last write is not believed, up to 3 retries. Under 20 s read lag: stale writes 358 to 81 of 2,000 worlds.
- **Simpler state than the Shared Pool as written.** One read-not-before time, one refusal count, and the intent and mark in one transaction. Crash enumeration on this form: 68,800 runs, 0 wrong (before the cuts, see section 3).

### 2.4 The judges' required changes, and where they went

| Change | Where |
|---|---|
| J1 POOL 1, J2 STOCK 1: refusal wait capped at 2 s, refusal count stored on the side | 4.2 Observe 5, Write |
| J1 POOL 2, J2 STOCK 2 and 3: limits by direction, orders skip the wait, per-key holds, Reject, pair stop for small edits only, small-catalog limit | 4.1, size rules, 4.5 |
| J1 POOL 3: prove or ask past the key window | 4.3 |
| J1 POOL 4: create with no quantities. J2 STOCK 4: decided against, publish-after-settle kept | 2.2, 4.4, 5.2 |
| J1 POOL 5, J2 PRODUCT 5: `inventory_items/update`, volatile fields out of the hashes | 6, 8 |
| J1 POOL 6: read the other store after a change, changed-products sweep | 4.2 Observe 9, 4.6 |
| J1 POOL 7: key edit limit, no store below zero while the other has a readable unread change | 4.2 Observe 7, Write |
| J1 carried: old path refuses, buffer refused, restore, `AUTOMATIC_SYNC_ENABLED` inside `shopifyRequest`, no-zero-oversell statement | 6, 2.5 and 9, 4.7, 10 |
| J2 STOCK 5: no silent default; differing numbers hold | 4.4 |
| J2 STOCK 6: state is per side, so a held or invalid side never blocks resolving the other side's open op. Both-invalid rule | 4.2 Observe 4, Finish |
| J2 STOCK 7: stock hash signal, per-shop backoff, reserve in the budget | 4.2 Dispatch, 4.7, 6 |
| J2 STOCK 8: batched settles tested on real PostgreSQL, nightly sum check, restore opens paused | 13, 4.6, 4.7 |
| J1 PRODUCT 1, J2 PRODUCT 1: bases | 2.2, 5.2 g, 5.4 |
| J1 PRODUCT 2: overwrite log with the intent | 5.4 |
| J1 PRODUCT 3: linking takes equal values as base | 5.1 |
| J1 PRODUCT 4: deleted copy, stray removal | 5.2 e, 5.3 |
| J1 PRODUCT 5: loop stop at 30 rounds | 5.4 |
| J2 PRODUCT 2: wait 2 minutes after an uncertain create, unique-metafield fallback | 5.2 e, 5.1 |
| J2 PRODUCT 3: existence check, 24-hour limit, shop domain check, Keep it defined, screen disclosures, fourth switch | 5.5, 5.6, 11, 5.2 |
| J2 PRODUCT 4: filename token, stamp at READY only | 5.2, 5.4 |
| J2 CODE: stock webhook budget, automatic check in `shopifyRequest`, shared write list | 6, 10 |
| Dev store gates of both judges, merged | 14 |

### 2.5 Spec conflicts, named

The client's requirements decide scope. These lines of `SYNCPILOT_MASTER_DEVELOPMENT_PROMPT.md` are overridden or read differently. `docs/DECISIONS.md` lines 11, 12, 13, 21, 22 and 35 must be rewritten to match.

| Spec | Says | Here |
|---|---|---|
| 78, 316 | One-way first, two-way later | Two-way now, by the project owner's instruction of 2026-11-07, which reverses the first list's "B does not sync back". No question goes to the client (section 16, question 6) |
| 354, 364 | Not a two-way copy. Mode D only with an exact model, never a toggle | This section is the written Mode D model. Differences are merged, numbers are not copied |
| 362, 6.3 | `sum(allocations) <= physical` | Deliberately not met: both stores advertise the whole number, and line 362 warns this can oversell. Say so to the client |
| 374 | Safety buffers | A non-zero buffer walks stock down when mirrored both ways (A 86 B 88, A 82 B 84, A 78 B 80). Refused on two-way pairs |
| 391 | No hard guarantees on overselling | Honoured. Keep the statement at `app.help.tsx:109` |
| 373 | No silent activation, approve tracking changes | The owner's location map in the preview is the approval. Activation only at mapped locations. The preview states that tracking follows |
| 329, 856, 982, 1104 | Delete and archive default to HOLD, separate approval | A standing approval per direction replaces per-delete review, with grace, guard and last copy. Archive is an ordinary synced status |
| 330, 993, 1104 | Never overwrite silently, high-impact changes need approval | Overwritten automatically and logged. The stops replace plan approval, citing 6.6 line 425. Deploying, switches and pairing are still asked each time |
| 296-310 | Metafields, collections, markets | Out of scope. Metafields are the open one |
| 437-441, 459 | Redis and BullMQ | PostgreSQL stays the queue, as already recorded |

## 3. The failing scenarios and what the simulator showed

Model code and results:
- Shared simulator with judges' results: `C:\Users\trust\AppData\Local\Temp\claude\fe8ed4b0306e6d3d\6c2a2297-f2ff-4fa8-b179-a2b2fe36c121\scratchpad\as-design\simulator` (`results\final\summary.txt`, `results\final\traces`, `results\final-with-required-changes`, `run-all.sh`).
- This brief's final form before version 2: `C:\Users\trust\AppData\Local\Temp\claude\fe8ed4b0306e6d3d\6c2a2297-f2ff-4fa8-b179-a2b2fe36c121\scratchpad\as-design\wpas-check` (`run-final.sh` rebuilds a copy from the authors' files, applies `patch-stock.mjs`, `patch-slim.mjs`, `patch-harness.mjs`, `patch-product.mjs`, and writes `results\summary.txt`, `results\final`, `results\final-no-count-once`). Deterministic.
- Judge attack scripts: `C:\Users\trust\AppData\Local\Temp\claude\fe8ed4b0306e6d3d\6c2a2297-f2ff-4fa8-b179-a2b2fe36c121\scratchpad\as-design\judge`.
- Runs behind version 2's cuts: `C:\Users\trust\AppData\Local\Temp\claude\fe8ed4b0306e6d3d\6c2a2297-f2ff-4fa8-b179-a2b2fe36c121\scratchpad\as-design\critic\requirements`: `out\scen-noonce.txt` (the named stock scenarios with cut 2 applied), `out\nohotnull\stock-table.txt` (busy SKUs with cut 8 applied), `out\noagree` (six profiles with cut 3 applied), `sim\stock\typed-gap.mjs` (the same number typed into both stores at gaps of 0.5 to 3 s), `sim\product\clock-compare.mjs` (who wins under cut 9).

**What predates version 2.** The runs in 3.1 to 3.3 are of the design before the cuts, which the changelog lists by number. Cut 3 was checked: with that stop disabled, the breach counts for the pauses, outage6h, outage40h, crashy, harsh and uncertain profiles equal the results below, and the scenario file is byte-identical. Numbers that cuts 2, 8 and 9 change are replaced from the runs above, and the old figure is marked stale where it is kept. Everything else, including both crash enumerations, was not re-run after the cuts, and the review's fixes were never modelled.

Invariants checked. Stock: i1 stores equal at the end; i2 final number equals start plus all real changes; i3 no write in the last quiet hour; i3b no write on a settled key with no real change for a minute; i4 an app write takes a store below zero only if real sales took the true number there; i5 a write lands at most once and a landed write is never recorded as not applied. Products: i6 a linked pair converges; i7 a field changed on one side only is never overwritten with the other's old value (7log: every overwrite logged; 7blind: an edit typed between the app's read and write); i8 no duplicate identity (8b: a copy made while the other store already had that SKU); i9 a deleted product stays deleted; i10 no endless writes (10b: no stale write on a settled pair).

Controls prove the checks can fail: a plain mirror breaks i2 in 462 to 500 of 500 worlds, a new key per send breaks i2 and i5 in about 88%, send-first-remember-after breaks i2 in 154 to 437 of 500, and on products sabotage breaks i6, i7, i8, i9 and i10 (`stock-controls.txt`, `product-scenarios.txt`).

### 3.1 Final design, stock, 222,200 worlds

Same seeds. Every column comes from `results\final-no-count-once` (rows "no count-once rule" in `results\summary.txt`), the run without the rule that cut 2 removes. That run still has the fallback that cut 8 removes; only the busy-SKU table below was re-run without it. The simulator's truth counts both of two equal hand edits as real, so this run gives this version's i2. It still let an equal large move on both sides pass and count twice, where this version holds it for a person, so held worlds can be higher than shown in the profiles where both stores made the same large move.

| Group | Worlds | i1 | i2 | i3 | i4 | i5 | Held worlds |
|---|---|---|---|---|---|---|---|
| Normal running, duplicates, lost and missing webhooks, hand edits, pauses | 92,000 | 0 | 0 | 0 | 0 | 0 | 19 |
| Crashes and uncertain writes | 41,000 | 0 | 0 | 0 | 0 | 0 | 18 |
| Read lag 2, 20, 90 s | 24,000 | 0 | 0 | 0 | 3 | 0 | 9 |
| Past the key window, stuck for hours | 11,000 | 0 | 27 | 0 | 0 | 0 | 1,633 |
| Tracking off and on | 24,000 | 0 | 1,362 | 0 | 6 | 0 | 3 |
| First copy under faults | 12,000 | 0 | 0 | 0 | 2 | 0 | 4 |
| Negatives refused, CLAMP set from the start | 6,000 | 0 | 0 | 0 | 0 | 0 | 2 |
| Same-key resend answers STALE (assumption wrong) | 6,000 | 0 | 5,256 | 0 | 175 | 5,304 | 12 |

The run with the rule had i2 of 101, 22, 16, 30, 1,376, 9, 0 and 5,167 in these groups (stale: those counts include the rule's merges).

Exhaustive crash points, every single crash and every pair among the first 40 effects: 68,800 runs, 0 wrong (before the cuts). Tracking errors concentrate in `trackingHarsh` (954 of 6,000) and in `trackingBoth` (166 of 6,000, the lower-number rule), because changes in the moments before the first read after re-tracking are overwritten.

One sale at a time: 0.99 writes, 4.28 reads, stores differ 1.8 s median, 3.1 s p95, 5.3 s max. Today's code costs about 20,000 to 30,000 reads per sale at 5,000 tracked variants, and writes nothing.

Busy SKU, 5 minutes of random sales, calls of 200 to 600 ms. This version's columns come from `out\nohotnull\stock-table.txt`, the run with cut 8 applied (300 to 1,000 worlds per row); the "as written" columns are the earlier designs, unchanged:

| Sales/s per store | Avg units apart | Worst | Pool as written | Ledger as written | Wrong |
|---|---|---|---|---|---|
| 0.05 | 0.21 | 4 | not run | not run | 0 |
| 0.2 | 0.56 | 7 | not run | not run | 0 |
| 0.5 | 1.09 | 12 | 1.08 / 13 | 1.45 / 125 | 0 |
| 1 | 2.46 | 33 | 2.49 / 40 | 14.48 / 319 | 0 |
| 3 | 36.24 | 544 | 37.41 / 402 | 127.64 / 962 | 0 |

Before cut 8 the design did 1.08 / 11, 2.02 / 18 and 5.41 / 37 at 0.5, 1 and 3 sales/s (stale). A small merchant sits at the top of this table.

How long the stores differ, p50 / p95 / p99: no faults 1.8 s / 4.4 s / 8.0 s; harsh 20.2 s / 4.4 min / 6.8 min; hand edits fire no webhook 2.0 s / 116 s / 4.4 min; no webhooks at all 3.1 min / 4.9 min / 9.5 min.

### 3.2 Failures found, and the change that closed each

| Failing scenario | As written | With the change, same seeds |
|---|---|---|
| Late `productSet` upsert resets a settled copy to 0 (create at zero) | Pool both -2 from truth 70, ledger both -5, 2,261 and 2,346 of 6,000 wrong | 70/70. Create carries no quantities. The model's upsert changes fields only; whether a real one keeps variants and media is T7 |
| Bad import, 60 of 200 keys to zero in B | Ledger copies 25, authority 24, pair stops, unrelated sale blocked | 0 copied, 60 held, unrelated sale flows. Reject restored 60 of 60 in the second judge's patched model, with no sales during the hold (section 13 adds that case) |
| Small catalog, 20 of 30 keys to zero | 20 of 20 copied | 0 copied, 20 held |
| Shipment, 40 of 200 keys +20 from 2 | Pool 0 of 40, ledger 25 of 40 and pair stops | 40 of 40, no person |
| Real order of 60 from 100 | Reaches B after 62.9 s | 2.8 s. Moves `committed` explains skip the wait |
| Write stuck when a 23 to 40 h outage starts | 1,187 of 5,000 wrong, 676 landed writes recorded as not applied | 27 wrong, at most 4 units; 0 recorded wrongly |
| Tracking back at the old number, B sold 30 meanwhile | Authority ends 100/100, truth 70 | 70/70 |
| Quiet key, tracking back at stored 0 | Both stores 0, truth 100 | 100/100, by `inventory_items/update` |
| Tracking back, a sale before the app looks | Sale lost | Counted, 68/68 |
| Both typed 80 from 100, 0.5 s apart | 60/60 silently | Not closed: 60/60, a known limit (section 15). From 3 s apart, 80/80. The earlier "80/80, logged" came from the rule cut 2 removes (stale) |
| Both typed 50 from 100, a large move | Held, then 0/0 when the person accepts both | Held on both sides. The hold screen offers Set both first, which gives 50/50. The earlier "50/50, logged" came from the rule cut 2 removes (stale) |
| Second sync tool mirroring differences | Drains to -260 | Stops at 38 on the edit limit |
| Hand edits fire no webhook | p99 26.7 min | p99 4.4 min |
| Product: a person types just after the app's write lands | Recorded as "normal form", the stores stay different. i6 232 of 6,000 | i6 0, the edit crosses |
| Product: two existing products linked with no base (the model linked them by SKU), then a sale stamps every field | A person's price edit overwritten. i7 101 of 6,000 | 1 of 6,000, the lost edit window on tags before the `tagsAdd` change. Measured on the SKU auto-link path that cut 10 removes (stale as a measure of this version); a manual link now sets every base when it is made (5.1) |
| Product: overwrite with a lost response | No log row. 7log 886 of 6,000 | 0. The row commits with the intent |
| Product: person deletes a copy whose create response was lost | Copy comes back. i9 198 of 4,000 harsh | 27. Held COPY_MAYBE_DELETED or delete flow |
| Product: normalising store, first copy | 30 of 30 origin descriptions rewritten | 0 of 30, on the normal path |
| Product: one busy person editing | 1,984 of 2,000 worlds held LOOP_SUSPECTED | 0 |
| Product: delete missed in an outage | Waits for the daily sweep, twin stays on sale | Found within the hour |

Product totals, 112,000 worlds, run with the per-field time source that cut 9 removes: i6 0, i8 0, i10 0, 7log 0, threw 0, 11,880 exhaustive crash runs 0 breaches. i7 104, mostly a removal or edit racing a crash or a late-landing write. i9 36, in crash-heavy profiles only: a worker stalled past its lease before the send, or a lost delete delivery. productSet has no conditional form, so this cannot reach 0. 7blind 1,745, the lost edit window plus oracle noise on edits during a delayed copy. 8b 4,019 only in the two profiles built to force the slow SKU case; those end held, never duplicated. Late or echoed webhooks never brought a deleted product back: 0 of 10,000. Mass delete of 64 of 200, and a wiped store: 0 deleted in the other store before a person. The cut 9 run (1,000 worlds per profile, same seeds) found no new invariant breach.

Who wins when both changed a field, deciding by `updatedAt` as this version does (`sim\product\clock-compare.mjs`, 1,000 worlds per profile, same seeds), wrong winners out of all overwrites: bothEdits 418 of 4,201 (10%), clean 305 of 2,051 (15%), lostDeliveries 330 of 2,094 (16%), harsh 428 of 2,034 (21%). Arrival order was wrong in 33.1% on bothEdits. Most errors come from a later sale or other edit moving `updatedAt`.

### 3.3 What the simulator proved false

- Taking the idempotency key from item, store, `changeFromQuantity` and delta (the facts sheet suggested it). When the same numbers recur within 24 hours Shopify answers from its first record and a real write is silently skipped: 872 of 1,500 worlds correct.
- Trusting the delivered `available`: 108 of 1,500 correct.
- Treating equal numbers as settled: 84,481 of 209,952 wrong. A 99, B 99 from base 100 must become 98.
- That compare-and-swap protects the sum. Removing it gave 0 wrong final numbers in 1,500 harsh worlds. The intent row and the key carry the weight. It stays because docs and spec ask for it and it avoids writing on a stale belief.
- That a guess past the key window is cheap (see 2.2), and that "A wins" is a simple repair.
- That `Product.updatedAt` reliably picks the newest change: a sale moves it. This version still decides by it, logged as approximate (3.2).
- This brief's first small-catalog limit, without a floor: it held every large edit on a one-key catalog. Floor of 5 added.

### 3.4 Not modelled

Batched reads across keys, Shopify rate limits, real SQL isolation, multiple locations, the stock and product paths running together. On stock: Reject (the model's person only accepts), re-created variants. On products: tags through `tagsAdd` (the model replaces the list), options and the structure hold, the "Use store A's" and "Use store B's" rewrites, image order, variant-image links, publications, payloads over 100 variants, failed media, special products. The Shopify in the model is the docs as read, and it has never been compared with a store.

## 4. Stock algorithm

Terms: a key is one `StockKey`. A side S is A (`StorePair.sourceShop`) or B (`StorePair.targetShop`), fixed for life, also when the stores are paired again (4.7). Side comes from the shop, never from the column: `sidesOf(row, pair)` returns as side A the columns whose shop domain equals `pair.sourceShop`. Every read of a `ProductMapping`, `VariantMapping` or `LocationMapping` row goes through it, and the new per-link `saveMapping` path (5.1 item 4) stores rows in pair orientation whatever the form sent. O is the other side. The origin of the first copy is independent of the sides. All times come from the database clock. Every read and write for a side goes through `shopifyRequest(side.shopDomain, ...)`, so a token never crosses stores.

Only `available` is synced. A sale moves units to `committed`, `committed` cannot be adjusted, and an app write to `available` moves `on_hand` by the same delta. So `on_hand` differs between stores until fulfilment, by design.

Accounting identity: `seen[S]` changes only by an accepted read (`agreed` moves by the same difference) or a confirmed own write (`agreed` does not move). So `agreed = baseline + real changes in A + real changes in B`, as of each store's last accepted read. Order of observation cannot matter, and a false read cancels at the next good read. A permanent error needs a wrong baseline, a wrong belief about an own write, or one physical event entered twice.

`target = agreed` in MIRROR, `max(0, agreed)` in CLAMP. `targetMode` is chosen at switch-on from T5's result.

### 4.1 Constants

First guesses, stored in `PairAutomation.limits`, to be tuned from the trial.

debounce 250 ms; settle 2 s; re-read 5 s; own-write look-back 5 min; stale tries 3; lease 120 s; key window 23 h; proof margin 60 s; retry 1 s doubling to 5 min; refusal wait min(2 s, 1 s x 2^refusedRun); `ADJUST_QUANTITIES_FAILED` resent with the same key 2.5 and 5 min after the first such answer, then a new op, and the side blocked after two such ops in a row; large `abs(d) >= max(20, 50% of abs(seen))`; large wait 60 s; both-sides window 15 min; rate window 10 min; decrease limit `max(5, 5% n, min(25, 20% n))`; increase limit `max(200, 20% n)`; pair stop `max(200, 20% n)` edit-labelled keys from one side per window; key edit limit 60 per window; recovery window 10 min; would-write retry 60 s, doubling to 5 min for a product job; seed retry 5 min; owner-action window 10 min; Sync now cap 6 h; first-copy window at most 6 h after its feed finishes; stuck write on the dashboard at 15 min and in Needs a look at 1 h. `n` is the ACTIVE keys in the pair.

### 4.2 Steps

**Receipt.** `webhooks.inventory.levels.update.tsx` keeps HMAC (per store under WPMA), topic list, body cap and insert-then-200. It stores `gid://shopify/InventoryItem/<inventory_item_id>` as the item (`resourceId`) and `gid://shopify/Location/<location_id>` as `locationGid`, taking both ids from `admin_graphql_api_id` when the body has it, so an id above 2^53 is not rounded by `JSON.parse` (the doc samples are above it; whether real ids are is unknown). The documented sample is `"admin_graphql_api_id": "gid://shopify/InventoryLevel/24826418?inventory_item_id=271878346596884015"` with `"location_id": 24826418`. It stores `updated_at` as `signedUpdatedAt`. It discards `available` on purpose: a stale 98 after 97 must never look like a restock. Today's route stores the bare number and dispatch builds the item GID (`sync-engine.server.ts:1056`); nothing builds a location GID.

**Dispatch** (intake loop, section 6). One transaction per batch of 25, `FOR UPDATE SKIP LOCKED`. Find the side by `(shopDomain, itemGid, locationGid)` where `retiredAt` is null, scoped to the shop's current `ShopConnection.workspaceId`.
- None: if the item belongs to a `VariantMapping` and the location is mapped, upsert that product's dirty row so the pass opens the key (4.4); otherwise event IGNORED, outcome UNMAPPED. Nothing is lost, because a link reads live.
- Otherwise: `signalSeq += 1`; `lastSignal = WEBHOOK`; `signalUpdatedAt = max(old, signedUpdatedAt)`; `wakeAt = least(wakeAt, now + 250 ms)`; event PROCESSED, outcome STOCK_SIGNAL.
- `inventory_items/update`: the same for every side of that item, with no time value, and every such delivery for an item of a `VariantMapping` also upserts the product's dirty row on that side (section 6), because tracked, requires_shipping and weight have no other signal; a pass then also opens a missing key (4.4).
- `products/update` whose stock hash moved: the same for every side of that product's variants, with no time value. Docs confirm this topic fires when a product is ordered, and do not confirm that `inventory_levels/update` fires for a sale.

**Claim.** Short transaction: keys with state ACTIVE, `wakeAt <= now`, lease free, pair in run mode for that key (section 9), lowest `agreed` first then oldest `wakeAt`, up to 25, `FOR UPDATE SKIP LOCKED`. Claim also takes RETIRED keys with an open op, for RESOLVE only. Set `leaseOwner`, `leaseUntil = now + 120 s`. `wakeAt` stays set, so a crash leaves the key claimable. Later transactions by the lease holder renew the lease. Each key is one claim; reads are shared.

**Settle earlier writes.** For each side with `openOpId`, run RESOLVE (4.3). A side whose op stays open is neither read nor written this pass.

**Read.** For each side that is dirty (`signalSeq > readSeq`), has no open op, is not held or blocked, has `now >= readNotBefore`, and whose shop is not in backoff: capture `e = epoch`, `q = signalSeq` before the call. Group by `(shop, locationGid)` and read up to 100 items per call with `SyncPilotStockRead`. Classification: node null GONE; `tracked` false UNTRACKED; level null or `isActive` false NOT_STOCKED; `location.isActive` false LOCATION_INACTIVE; otherwise `v` = available, `c` = committed, `t` = available quantity's `updatedAt`, else the level's. A transport failure sets shop backoff and changes nothing.

**Observe.** One transaction per side, key row locked first, then the sides, by id.
1. If the lease is not mine, `epoch != e`, or `openOpId` is set: discard the read. The side stays dirty. Stop.
2. `readAt = now`. Non-value (GONE, UNTRACKED, NOT_STOCKED, LOCATION_INACTIVE): `status` = that, `needsAnchor = true`, `readSeq = q`, log SKIPPED. Stop. Never treated as zero. GONE also tells the product layer.
3. `lastRead = v`. Stale check, in whole seconds: if `t` is older than `lastWriteCreatedAt` or `signalUpdatedAt`, and `staleTries < 3`: `staleTries += 1`, `needRead = true`, `readNotBefore = max(readNotBefore, now + 5 s)`. Stop. When tries run out, accept the read, set `staleTries = 0` and clear both times: their relation is undocumented and must not cause an endless retry. Otherwise `staleTries = 0`, `signalUpdatedAt = null`. Before that, whatever `staleTries`: a read with `t` older than `lastWriteCreatedAt` and `v != seen`, while `lastWriteAt` is within the own-write look-back, is the app's own write not yet visible: `needRead = true`, `readNotBefore = max(readNotBefore, now + 5 s)`. Stop. Counted, it would undo the write and write the other store for nothing, and under read lag longer than the tries and the second look (about 20 s) the stores swap writes and end apart. The look-back bounds the wait; with the stale check off (`staleTries` 0) this is off too.
4. Anchor, if `needsAnchor`:
   - `dv = v - seen`, or `dv = v - (seen + heldDelta)` when `heldDelta` is set (Reject, 4.5). If `dv != 0` and `c - seenCommitted = -dv`: `agreed += dv`, a real order since the side came back or since the hold, logged OBSERVED_ORDER.
   - If O is also non-value, or `O.bothOutUntil` is in the future: if `v < agreed` then `agreed = v`; log BOTH_INVALID; `bothOutUntil = now + 15 min`. When `v` differs from the old `agreed`, open STOCK_BOTH_INVALID with this side's number and the old `agreed`, so a person can check them (section 9); one row per key per event, so when the other side comes back while that row is OPEN, its number is added to the row instead of a new one. Only scripted scenarios and the `trackingBoth` profile cover this. This trigger is status-based on purpose: do not copy the model's, which also fires on `needsAnchor` (`pool.mjs:279`).
   - `seen = v`, `seenCommitted = c`, `heldDelta = null`, `putBack = false`, `needsAnchor = false`, `needRead = false`, `forceAccept = false`, `status = OK`, `readSeq = q`, log ANCHOR. Stop. The write step then brings this store to `agreed`, and whatever a person typed there is overwritten and logged.
5. `d = v - seen`. If `d = 0`: `seenCommitted = c`, `readSeq = q`; if `needRead`, `writeNotBefore = now + min(2 s, 1 s x 2^refusedRun)`; clear `needRead`, `lookedAt`, `forceAccept`, `putBack`, `largeSince` and `largeDelta`. Stop. Clearing `forceAccept` here means an Accept applies only to the next read that finds a difference. `lastLargeAt` and `lastLargeDelta` are kept, because the both-sides check reads them for 15 minutes.
6. Second look: if `v = lastWriteFrom`, `lastWriteAt` is within 5 min, and `lookedAt != v`: `lookedAt = v`, `needRead = true`, `readNotBefore = max(readNotBefore, now + 5 s)`. Stop. A second identical read is believed. `lookedAt = null`.
7. Put back first: when this side's `putBack` is set ("Put them back", 4.5), a change that is not an order (`c - seenCommitted != -d`) skips the rest: `heldDelta = d + (c - seenCommitted)`, `needsAnchor = true`, `readSeq = q`, signal, log REJECTED. Stop. The anchor then counts the orders, clears `putBack` and puts the store back (4.5 Reject). An order clears `putBack` and goes on. Key edit limit: if not an order and this key has over 60 such changes on this side in 10 minutes (`editCount`, counted since `editWindowStart` while that is under 10 minutes old): `status = HELD_RUNAWAY`, `heldDelta = d + (c - seenCommitted)`, `readSeq = q`, open conflict STOCK_HELD. Stop. `heldDelta` is always the edit part of the held change, so orders taken during a large wait are counted at Reject.
8. Size rules (below) answer ACCEPT, DELAY (`needRead = true`, stop), HOLD (`status = HELD_LARGE`, `heldDelta = d + (c - seenCommitted)`, `readSeq = q`, conflict STOCK_HELD, stop) or STOP (`stockStop = MANY_SMALL_EDITS`, `stockStopSide = S`, stop). In OBSERVING, a hold from step 7 or 8 and a STOP are logged as HELD with the note "would hold" or "would stop", and the read goes on to step 9, so the shadow ledger follows the stores and nothing waits for a person.
9. Accept: `prev = seenCommitted`, `seenCommitted = c`, `agreed += d`, `seen = v`, `readSeq = q`, `needRead = false`. If `c - prev != -d`: `lastEditAt = now`; if `editWindowStart` is null or older than 10 min, `editWindowStart = now` and `editCount = 1`, otherwise `editCount += 1`. `readNotBefore = max(readNotBefore, now + 2 s)`, `signalSeq += 1`, `lastSignal = VERIFY` (a verifying read here). `O.signalSeq += 1`, `O.lastSignal = VERIFY`, `wakeAt = least(wakeAt, now + 2 s)` (one read of the other store, which also finds silent changes). Log OBSERVED_ORDER or OBSERVED_EDIT with before, after, delta, `agreed` after and `source` = the side's `lastSignal`. If `agreed < 0`: set `oversold`, log OVERSOLD. Clear it when `agreed >= 0`.

**Re-baseline.** A key with `rebaselineFrom` set skips steps 4 to 9. Once both sides have passed steps 1 to 3 in one pass, one transaction locks the key and both sides and sets `seen[S] = v[S]` and `seenCommitted[S] = c[S]` on both, `agreed = v[rebaselineFrom]`, `needsAnchor = false`, `heldDelta = null` and `putBack = false` on both, `rebaselineFrom = null`, and logs REBASELINE. The write step then moves the other store. If only one side was read, or a side reads as a non-value, the key waits for a later pass.

Size rules:

```
sizeVerdict(S, d, isOrder):
  if forceAccept: clear it, largeSince and largeDelta; ACCEPT
  if outside recovery and keys on S with lastEditAt within 10 min >= max(200, 20% n): STOP
  large = abs(d) >= max(20, 50% of abs(seen))
  if not large or isOrder: clear largeSince, largeDelta; ACCEPT
  if largeSince is null: largeSince = now; largeDelta = d; readNotBefore >= now + 60 s; DELAY
  largeDelta = d
  if now - largeSince < 60 s: readNotBefore >= largeSince + 60 s; DELAY
  od = O.largeDelta, else O.lastLargeDelta if O.lastLargeAt within 15 min, else null
  if od is not null and sign(od) = sign(d): HOLD
  count = keys whose side S has, in direction sign(d): largeSince set, or HELD_LARGE, or lastLargeAt within 10 min
  limit = d > 0 ? max(200, 20% n) : max(5, 5% n, min(25, 20% n))
  if count >= limit: HOLD
  clear largeSince, largeDelta; lastLargeAt = now; lastLargeDelta = d; ACCEPT
```

A large move in the same direction on both sides holds, equal or not, and the hold screen offers Set both first. One +500 restock passes after 60 s with no person. A bad import holds before the first change spreads, because all of its keys wait together.

**Write,** for each side that is writable: `status = OK`, no `needsAnchor`, no `openOpId`, shop not in backoff, no `needRead`, `now >= writeNotBefore`, `seen != target`, not (dirty and `now >= readNotBefore`), the key has no `rebaselineFrom`, and not (`target < 0` while O is dirty, has no open op and `status = OK`). That last rule stops a store going negative on a number missing an unread restock.
1. One transaction re-checks every condition above, and: lease is mine, pair in writing mode for this key (section 9), gates open, and `turnedOnBy` still an ACTIVE OWNER, as `assertApprover` checks. Without writing mode, or with a gate closed, no op is inserted: log WOULD_WRITE unless this side's last WOULD_WRITE event has the same `toQty`, set `writeNotBefore = now + 60 s`, and stop. Otherwise `delta = target - seen`. Insert `StockOp` with a new UUID, `workspaceId`, `fromQty = seen`, `toQty = target`, `requestJson` as text (exact variables, below), status SENT, `origin` = the trigger it runs under (AUTOMATIC or OWNER), `firstSentAt = now`. `openOpId = id`, `epoch += 1`, renew lease.
2. Call `SyncPilotStockApply` with the parsed `requestJson` and key = op id. Never rebuild the input. A timeout here is safe: the op is durable.
3. RECORD, guarded by `status = SENT`, not by the lease, because a late answer is a fact:

| Answer | Action |
|---|---|
| Group returned, no `userErrors`, cached or not | APPLIED; store `groupGid`, `groupCreatedAt`; `seen = toQty`; clear `openOpId`; `epoch += 1`; `readNotBefore = max(readNotBefore, now + 2 s)`; `refusedRun = 0`; `writeNotBefore = null`; `lastWrite*`; `signalSeq += 1`, `lastSignal = VERIFY` (verifying read); log APPLIED |
| `CHANGE_FROM_QUANTITY_STALE`, `IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED` | REFUSED; clear `openOpId`; `epoch += 1`; `needRead = true`; `refusedRun += 1`; `readNotBefore = null`; `signalSeq += 1`; wake now. `seen` does not move, so the amount stays owed |
| `IDEMPOTENCY_CONCURRENT_REQUEST` | Stays SENT; `concurrentSince` if empty; same key after backoff |
| `THROTTLED`, HTTP 429 | Stays SENT; same key after `Retry-After`; no store-health penalty |
| `SERVICE_UNAVAILABLE` | Stays SENT; same key after backoff |
| `ADJUST_QUANTITIES_FAILED` | `failedAnswers += 1`. Stays SENT, and the same key is resent 2.5 and 5 minutes after the first such answer (`nextAttemptAt`), because a same-key retry after a failed attempt may answer with an error. The third such answer, or `IDEMPOTENCY_PREVIOUS_ATTEMPT_FAILED` after one, makes it REFUSED, and the next write is a new op. When the side's previous op also ended REFUSED after such an answer, the side becomes `BLOCKED_ADJUST_QUANTITIES_FAILED` instead, with a Needs a look row and Retry (4.5), so a failure that never clears stops after two ops |
| Timeout, transport failure, 5xx, unreadable body, top-level GraphQL errors, no group and no errors | Stays SENT; same key after backoff; store-health failure |
| `INVALID_INVENTORY_ITEM`, `INVALID_LOCATION` | REFUSED; clear; signal; the read classifies the side |
| `INVALID_QUANTITY_NEGATIVE` | Not in the 2026-10 `inventoryAdjustQuantities` enum (section 8); kept as a guard only. REFUSED; set `targetMode = CLAMP` for the pair; dashboard row |
| `NON_MUTABLE_INVENTORY_ITEM`, `INVALID_QUANTITY_TOO_HIGH`, `INVALID_QUANTITY_TOO_LOW`, `INVALID_REASON`, `INVALID_REFERENCE_DOCUMENT`, `INVALID_AVAILABLE_DOCUMENT`, `IDEMPOTENCY_KEY_PARAMETER_MISMATCH`, any unlisted code | FAILED; log FAILED; clear; `status = BLOCKED_<code>`; Needs a look row with Retry (4.5). Never a loop |
| 401, 403 | Stays SENT; the existing scope and uninstall path stops the pair |

In MIRROR, a FAILED write whose `toQty < 0` shows "Switch this pair to CLAMP" on its row. Do not reuse `mutationErrors`: its regex turns `INVALID_QUANTITY_NEGATIVE` into STALE_QUANTITY and the idempotency codes into INVALID_INPUT.

Variables, stored as text because `jsonb` reorders keys and the docs warn that parameter order can affect the fingerprint: `{ input: { name: "available", reason: "correction", referenceDocumentUri: "gid://syncpilot/StockOp/<op id>", changes: [{ delta, changeFromQuantity, inventoryItemId, locationId }] }, idempotencyKey: "<op id>" }`. `changeFromQuantity` is `fromQty`. One change per call: partial failure of a multi-item call is not documented. Never delta 0. No `ledgerDocumentUri`.

**Finish.** Release the lease. `wakeAt` = earliest of: open op, its `nextAttemptAt` (no earlier than shop backoff); dirty side, `max(readNotBefore, shop backoff)`; write due, `max(writeNotBefore, shop backoff)`, which after a WOULD_WRITE is at least 60 s away; `needRead`, the same; otherwise null. Held and blocked sides do not wake the key. At most one writer per side is enforced by the partial unique index on `StockOp`.

### 4.3 RESOLVE an earlier write on side S

- Under 23 h since `firstSentAt`: before `nextAttemptAt`, with the shop in backoff, or with gates closed, leave it. Otherwise resend with the stored text and the same key, then RECORD. Applied earlier gives the cached success. Never arrived executes now or is refused. Still running answers CONCURRENT.
- 23 h or more: a read, allowed with gates closed, once the shop is out of backoff. A non-value closes the op as ASSUMED_NOT_APPLIED and sets `needsAnchor`; the anchor then takes `seen` from the next good read, as after any return of a side. Otherwise:
  - `t < firstSentAt - 60 s`: nothing moved since before the send, so not applied. ASSUMED_NOT_APPLIED.
  - `v = toQty` and `t <= firstSentAt + 60 s`: ASSUMED_APPLIED, `seen = toQty`.
  - Anything else: op AMBIGUOUS, `status = BLOCKED_AMBIGUOUS`, conflict STOCK_AMBIGUOUS with the inventory history link. No write to this side until a person answers landed or not, or chooses Set both. Never guess. The other side keeps flowing, because `agreed` follows it and only this side's write is held.
- Each ASSUMED_* outcome clears `openOpId`, sets `epoch += 1` and signals the side.
- Stuck in progress (`concurrentSince`): keeps waiting, same key. Dashboard at 15 minutes. Needs a look (STOCK_STUCK) at 1 hour, offering Landed and Set both. "Did not land" is offered only once a same-key resend stops answering `IDEMPOTENCY_CONCURRENT_REQUEST`, or past 23 h, because answering it while Shopify still runs the request can double a write. At 23 h the rule above applies.

### 4.4 First number

Product layer contract (section 5): a created item carries no `inventoryQuantities`, `tracked` is explicit. Untracked items get no key and show NOT_TRACKED.

A linked variant pair with no live key at a mapped location gets one as soon as both sides are tracked. It is found by a pass, a product sweep, or an `inventory_items/update` for an item that has a `VariantMapping`. If a person tracked only one side and the app's own write tracked the other, open the key SEEDING with `seedSide` = the side tracked first and `seedKnownOther` = the other side's live number, so the other side is written to the seed side's number. If people tracked both sides before the key opened, use "Both sides already exist" below: equal numbers need no choice; otherwise HELD_BASELINE. If one side is tracked while the tracking write is refused, Needs a look shows it as FIELD_REJECTED on `tracked` (5.4 Rejected values); while that write is held by a guard, the hold's own row shows it.

Keys open in state SEEDING with `wakeAt = now`. `seedSide` (X) and `seedKnownOther` say how the seed treats the other side Y:
- Created by the app with no quantities (5.2 g, 5.4 Variants step 2): X = the store it was copied from, `seedKnownOther = 0`. Only items the app itself created with no quantities use 0.
- A manual link, where the owner picked the winner (5.1 item 4), and a side the app's own write tracked (above): X = the winner, or the side tracked first; `seedKnownOther` = Y's live number when the key opens.
- Both sides already exist and no side won: a variant re-created by a person (X = the side that stayed), a newly mapped location where only one side has an active level (X = that side), variants paired by option values, tracking turned on by people in both stores, a newly mapped location where both hold stock (X null). `seedKnownOther` is null.

Seed, in the stock loop, for SEEDING and SEED_BLOCKED keys with `wakeAt <= now`, under the same lease and run mode as Claim: capture both `signalSeq`, read both sides.
- X not a value: SEED_BLOCKED, `wakeAt = now + 5 min`.
- Y level null or inactive, in writing mode with gates open (section 9): `SyncPilotStockActivate` at the mapped location only, no quantities, then re-read. Its idempotency key is a new UUID per attempt, because a stable key answers from its first record within 24 h; the re-read shows the result. Otherwise wait, `wakeAt = now + 60 s`. In OBSERVING the seed transaction below runs as it does when ON, and an activation always waits, because OBSERVING never writes.
- X null (no side won): a side whose level is null or inactive is activated as Y would be; any other non-value on either side is SEED_BLOCKED, `wakeAt = now + 5 min`.
- One transaction, ending with state ACTIVE, `readSeq` = the captured values, `wakeAt = now` and the lease released:
  - `seedKnownOther` is a number: `agreed = vX`, `seen[X] = vX`, `seen[Y] = seedKnownOther`. If `vY != seedKnownOther`, signal Y: any difference is a real change and is counted. The normal write then takes Y to `agreed`.
  - `seedKnownOther` is null: `seen[S] = v[S]` on both. `vX = vY`: `agreed` = that number. X is set and Y reads 0 or the same number as X: `agreed = vX`, and the write takes Y to it. Otherwise `status = HELD_BASELINE` on both sides, `agreed` stays unset, and Needs a look shows both numbers with Use A's, Use B's and Set both.
- There is no silent default, because a stale or zero number on one side must not wipe the other, and baselines skip the stops.
- Publishing (package 4). Every transaction that writes `seen` or `agreed` sets `StockKey.settledAt = now` when it is null and both sides' `seen` then equal `target`: the seed, RECORD APPLIED, an ASSUMED_APPLIED close, Landed, the anchor, Re-baseline and Set both. For a copy that is usually when the first write to Y lands, because the seed leaves `seen[Y] = 0`. A key is done when it has `settledAt`, is RETIRED or SEED_BLOCKED, or has a side that is held, blocked or not a value. Each transaction that makes a key done checks the link's other keys; when every key of a link in a copy round is done, the same transaction queues `PRODUCT_PUBLISH` (5.2 h) as an upsert with key `publish:<linkId>:<copyRound>`, so it runs once per copy and no crash falls between the two; re-arm requeues one that was cancelled (section 6). A product with no tracked key is queued at 5.2 g. A key that is done without settling does not hold the product back: publish, because that variant shows sold out; Needs a look shows the held, blocked and SEED_BLOCKED ones, a SEED_BLOCKED key as "Variant X is not stocked at the mapped location in store A. Stock it there and press Retry."

Worked: A 100, sells 3 before any row exists (signals IGNORED), B created at 0, row SEEDING, A sells 1 more, seed reads 96, write B 0 to 96. End 96/96.

Location map changes need the pair PAUSED. Adding a `LocationMapping` opens keys under the rules above, and the screen shows how many. Removing one retires its keys first. Resume runs recovery.

### 4.5 Person actions

Owner only, audited, through `requireOwner` and the CSRF check from WPSA, and workspace scoped (section 9).
- **Accept**: `status = OK`, `forceAccept = true`, `heldDelta = null`, `putBack = false`, `editCount = 0`, `editWindowStart = null`, signal. Applies the current difference, even after "Put them back" on that side.
- **Reject**: `status = OK`, `needsAnchor = true`, signal; `heldDelta` stays set until the anchor. At that anchor, when `heldDelta` is set, Observe 4 tests the movement since the hold, `dv = v - (seen + heldDelta)`, instead of `v - seen`: if `dv != 0` and `c - seenCommitted = -dv`, `agreed += dv`, logged OBSERVED_ORDER. The anchor then clears `heldDelta`, and the store is put back to `agreed`. Any other movement on the held store since the hold is overwritten; the confirmation shows its size and the inventory history link. Bulk form on a mass hold.
- **Set both to N**: `agreed = N`, log MANUAL. Clears holds with `needsAnchor`. Clears `heldDelta`. On a hold where both stores moved the same way, the hold screen offers Set both first, with the number both stores show. On a side with an open op: on BLOCKED_AMBIGUOUS, which is past the key window so nothing can land later, Set both also closes the op as ASSUMED_NOT_APPLIED with `needsAnchor`, and the anchor takes `seen` from the store, as 4.3 does for a non-value; on STOCK_STUCK the op stays open, because Shopify may still run it, and that side is written once RESOLVE closes the op.
- **Leave it**, on STOCK_BOTH_INVALID: resolves the row and changes no number.
- **Landed / did not land**, on an ambiguous or stuck op: closes it as ASSUMED_*, `seen` per the answer. 4.3 says when "Did not land" may be offered.
- **Re-baseline (winner)**, on one key, or on every live key of the pair when Resume meets `needsRebaseline` (4.7): sets both sides' `status = OK`, sets `rebaselineFrom` = the winner and signals both sides; Observe's re-baseline step then takes `seen[S] = live[S]` and `agreed = live[winner]`. On the pair, `needsRebaseline` clears once every key has its `rebaselineFrom` set, and a key with a `seedSide` and no `settledAt` takes that side as the winner whatever the owner picks, because its other store may still show 0 for a first write that never landed. "Use A's" and "Use B's" on a HELD_BASELINE key are this action with that store as the winner.
- **Retry**, on a BLOCKED_<code> side: `status = OK`, `refusedRun = 0`, signal, and the key's manual window (section 9). If the same code returns, it blocks again. On a SEED_BLOCKED key: `wakeAt = now`, and the key's manual window.
- **Check now** on a key: signal both sides, and the key's manual window.
- **Switch this pair to CLAMP**, on the row of a FAILED write whose `toQty < 0` in MIRROR: `targetMode = CLAMP`, signal every side.
- **Sync now**: section 9.
- **Clear a stock stop**, shown on the status line with the count and a sample of keys with both stores' numbers. Owner only, audited. "These are real": `stockStop = null`, `stockStopSide = null`, `recoveryUntil = now + 10 min`, signal every side; the held differences are then read and counted, and the pair stop cannot fire again inside the window. "Put them back": `stockStop = null`, `stockStopSide = null`, `putBack = true` on every live side of the stop's side, `recoveryUntil = now + 10 min`, signal every side. Each such side's next read rejects a change that is not an order, with `heldDelta` = its edit part, `d + (c - seenCommitted)` (Observe 7); the anchor then counts its orders and puts that store back to `agreed`. The mark is consumed by that side's first read, however long a pause, a Manual state or an outage keeps it unread. Changes accepted before the stop fired have already crossed, and stay. A change typed in that store after the choice and before that read is put back too (15.3).

With AUTOMATIC off, or while paused by the owner, Accept, Reject, Set both, Retry, Check now, Landed / did not land and Re-baseline set `StockKey.manualUntil = now + 10 min` on their own keys; keys that a job carrying trigger owner opens get the same window (section 6). Claim treats a key as in run mode, trigger owner, while a window covers it (section 9). Every signal an action raises sets `lastSignal = OWNER`.

### 4.6 Sweeps

All sweeps only set signals. Only a leased read moves the ledger, so a stale sweep costs at most one no-op read.
- **Verifying reads**, built into Observe's Accept step and RECORD.
- **Rolling sweep**: every minute per store, the `ceil(n/30)` keys with oldest `sweptAt`, batched by location. Full cycle 30 minutes. `available != seen` with no open op, or a status change: signal, `lastSignal = SWEEP`.
- **Changed sweep**: every 5 minutes per store, `SyncPilotChangedProducts` with `updated_at` after the last pass minus 10 minutes, map to keys, read, signal differences. Two sweeps share that query: this stock changed sweep, which signals keys, and 5.6's product changed sweep every 15 minutes, which writes dirty rows. T3 tunes this one.
- **Recovery**: worker start with a heartbeat gap over 5 minutes, or resume: `recoveryUntil = now + 10 min`, signal every side (`lastSignal = RECOVERY`), lowest stock first.
- **Budget**: sweeps stop while `currentlyAvailable` is under half of `maximumAvailable`. Estimate only: 5,000 keys, 1 location, about 2 calls a minute per store. Above about 20,000 keys the sweep's calls grow and the budget rule slows it, so a full cycle can take longer than 30 minutes. A bulk read is added only if the preview's count is above that and the trial's measured rates show the sweep falling behind (section 16, question 9).
- **Nightly integrity, never auto-fixes**: `agreed` equals the `agreedAfter` of the key's latest event that sets it outright (CHECKPOINT, SEED, MANUAL, REBASELINE or BOTH_INVALID, each logging `agreedAfter`) plus the deltas of the OBSERVED_ORDER and OBSERVED_EDIT events after it; a clean key with no open op has `seen[A] = seen[B] = target`; no SENT op over 23 h with gates open; no key due and unclaimed for 10 minutes while its pair is in run mode for it with no `stockStop` and no `needsRebaseline`. A key that waits only because its pair is paused, manual or stopped is not a mismatch. A mismatch holds the key (`status = LEDGER_INCONSISTENT` on its sides) and shows in Needs a look with Re-baseline.

Sweeps cannot find an error present equally in both stores. Only a physical count entered by a person fixes that.

### 4.7 Other failures

- Store unreachable: shop backoff means one failing call per interval. `seen` and `readAt` say what was last known. The dashboard says "B not read since 14:02", and the status line says so from 15 minutes. Recovery is one read: `d` is the whole net change, however long the outage. Example, model: B down 3 hours, A sold 15, B sold 7: 78/78/78.
- App down: the same on start. 6 hours, A sold 30, B sold 20, A restocked 50, webhooks lost: A 120, B 80, write both to 100.
- Worker crash between any two steps: the row is the outbox. `seen != target` plus `wakeAt` is the pending work. A stalled worker's read is discarded by lease and epoch, and its late send uses the same key.
- Uninstall, disconnect, scope change: `pauseWriteAuthority`, `revokeInstallation` and `disconnectStore` also pause the pair. A pair in OBSERVING or ON becomes PAUSED with `pausedFrom` = that status, `pausedAt` set and every `manualUntil` cleared, as Pause does; an already PAUSED pair keeps its `pausedFrom` and takes the newer reason; an OFF pair stays OFF. `pauseReason` is SCOPE for a scope change and UNINSTALL for an uninstall or a disconnect. Rows and numbers stay under the revoked pair. In the `confirmPairing` transaction: if a REVOKED `StorePair` has the same two shops, adopt it. The new `StorePair` keeps the old orientation whoever initiated, so sides stay fixed for life. Set `workspaceId` to the new workspace on `PairAutomation`, `ProductMapping`, `VariantMapping`, `LocationMapping`, `StockKey`, `StockOp`, `StockEvent`, `DirtyResource`, `SkuClaim`, `GuardCounter`, `FirstCopyRun`, `ProductArchive`, `SyncConflict`, and every `SyncJob` of the new operations that has not SUCCEEDED, so open holds keep their Needs a look rows and re-arm finds its jobs; and `storePairId` on `StockKey` and `PairAutomation`. A PAUSED `PairAutomation` gets `needsRebaseline = true`; `turnedOnBy`, `deleteAtoB` and `deleteBtoA` are cleared, and so is `deleteGatesOpenAtSeen` on every DELETE_WAIT and DELETING link, so those deletes end DELETE_HELD whatever approvals are given before Resume; a RUNNING `FirstCopyRun` becomes PARTIAL. If a REVOKED pair holds either shop with a different partner: set `retiredAt` on its sides, RETIRED on its keys, UNLINKED or ABANDONED with `holdReason` TURNED_OFF on its live links as Turn off does (section 9), and OFF on its `PairAutomation`, so pairing those two shops again later starts with Start. The owner then resumes: Resume asks how the stock numbers stand (section 9), needs no new preview, and sets `turnedOnBy` to the owner who resumes. The default, "Count changes in both stores", clears `needsRebaseline` with no winner, and recovery then counts both stores' changes from the kept ledger, as after any outage. "Use store A's numbers" and "Use store B's numbers" apply Re-baseline (4.5) and drop the other store's changes made while the stores were apart; the screen says so. Delete approvals are given again with "Approve a delete direction" (section 9). Today `confirmPairing` sets `sourceShop: request.initiatingShop` (`control-plane.server.ts:460`), and `docs/RUNBOOK.md:33` says reinstalling does not restore pairing.
- The owner who turned it on loses the role: `endFormerOwnerAuthority` (`installation.server.ts:171-215`) also pauses, as the first bullet does, with `pauseReason` OWNER_ENDED, any pair whose `turnedOnBy` is that person, clears any `deleteAtoB` or `deleteBtoA` they recorded, and audits it. Status line: "Stopped: the owner who turned this on no longer owns that store." Resume by an active owner sets `turnedOnBy` to them.
- Database restore: every write since the backup looks real. `scripts/restore-encrypted.ts` is a drill and never touches the app database, so this is a runbook step: `npm run stock:after-restore` pauses every pair as the first bullet does, with `pauseReason` RESTORE, and sets `needsRebaseline`. Resume refuses until the owner picks a store per pair ("Count changes in both stores" is not offered, because the restored ledger counts twice), and then applies Re-baseline (4.5) to every live key. A restore is caught only by the runbook step. A shop-level high-water mark in an app-owned metafield would detect one, and is not in this design.

## 5. Product and delete algorithm

Every read and write names one shop. A value read from one store may be written to the other, a token never.

### 5.1 Identity

1. **Link**: `ProductMapping` by `(shop, GID)` on both sides plus `linkKey` (UUID). One row per pair for life, including after delete. Rows are read through `sidesOf` (section 4). SKU is never identity, so renaming one is a normal synced field.
2. **Marker**: `$app sync_id = linkKey`, written only on products the app creates, because touching origin products would move `updatedAt` on each. It bridges the moments when the target GID is unknown and makes creates retry-safe. It is not durable: on uninstall Shopify deletes app-owned definitions and retains values only temporarily. GIDs in the database stay the identity. Omitting `namespace` in `customId` uses the app-reserved namespace (`UniqueMetafieldValueInput`). If `$app` with `type "id"` fails contract test T7, fall back to `single_line_text_field` with `capabilities.unique_values`, so a second create is still refused.
3. **SKU guard**: SKUs never create a link. Before any copy, the app looks for the product's SKUs in the other store, so a copy never duplicates a product that is already there. Exact, case-sensitive string compare. `productVariants(query: "sku:X")` can be fuzzy, so compare results in code. A blank SKU never matches. Rows of the copying link itself, its `retiredGids` included, never count, so Keep it and Restore are not deferred by the product they replace.
4. **Manual link** on `/app/mappings`. The owner picks which store's values win, for product fields and for stock. `saveMapping` gets a per-link path that does not need a global pause or snapshots of everything, and stores rows in pair orientation; it runs the link transaction below, and product and variant rows always take it. When a row of the pair already holds either product and is UNLINKED, ABANDONED, or HELD or EXCLUDED with one GID (EXCLUDED for its kind excepted), the path reuses that row: it sets both GIDs, clears `holdReason` and runs the link transaction on it. A row in any other state refuses, naming its state. So "Stop syncing this product" can be undone by linking again, and Link by hand works on a held product. `deleteMapping` is "Stop syncing this product": in one transaction the link becomes UNLINKED and keeps the row, its `VariantMapping` rows become REMOVED, every key retires with its sides' `retiredAt`, and the link's PENDING and RETRY jobs are cancelled. A variant row it removes becomes REMOVED, with its keys retired. The existing `saveMapping` still saves location rows; it stores them in pair orientation too and refuses a location that a row already maps in either orientation. A location row is deleted only after its keys are retired, with the pair paused (4.4).

Sources checked before any copy: live SKU search on the other store (can lag), the `VariantSnapshot` SKU index, `SkuClaim`, and a live read of the other store's unlinked dirty rows (does not lag).

| Found | Action |
|---|---|
| Nothing | Copy |
| One or more unlinked products in the other store carry one of the SKUs | Hold SKU_AMBIGUOUS, nothing copied. Needs a look offers Link by hand and Copy anyway |
| SKU on a twin in DELETE_WAIT or DELETING | Defer |
| Same store, in a product whose link started on this store (a merchant's Duplicate) | Copy, warn DUPLICATE_SKU |
| Same store, in a product whose link started on the other store | Hold DUPLICATE_SKU_CROSS |
| A `SkuClaim` for the SKU by a link copying from the other store | Hold SKU_AMBIGUOUS. A claim by a link copying from this store is a Duplicate and does not hold |

**Manual link transaction** (item 4, and links that exist before the upgrade, section 7). Read both products live, each with its own store's token. Take equal values as the base for both sides. For each field that differs, the losing side's base is its own value and the winning side's base is the losing side's value, so the next pass sees a change on the winner's side only and writes the winner's value; the transaction logs each such field once as AUTO_OVERWRITE, resolution OWNER_LINK, with both values. Tags take one shared base the same way. Variants pair by option values, and each paired row's variant fields take `baseA` and `baseB` by the same rule (package 5 adds this part, with the variant field forms); any left over go to the variant step (5.4). Images pair by content stamp. Keys open per 4.4, X = the winner. On a row that already has `LinkSide`, `VariantMapping` or `MediaLink` rows (a row reused by item 4, or a row Turn off left, 5.2 step 2), the transaction updates them, rebinding them to the current GIDs and replacing their bases, and inserts only what is missing.

Variants: `VariantMapping` GID pair, keyed by option values when created. Images: `MediaLink` GID pair; a cross-store URL never identifies an image. A handle is not identity, and `identifier.handle` is never used because it upserts into whichever product holds it.

### 5.2 First copy

1. **Checks** (read only, no switch). With each store's own token: `SyncPilotPreflight`, `SyncPilotSwitchOnLocations`, `SyncPilotPublications`, `SyncPilotPairIdDefinition`. `SyncPilotSwitchOnLocations` also upserts `LocationSnapshot` rows for both stores, as the import's locations phase does, so the map page works before any import (today `saveMapping` refuses a location with no snapshot, `control-plane.server.ts:973`). Refuse in plain words if the pair is not VERIFIED, a scope is missing, currencies differ, the definition is missing (the project owner then fixes the TOML, section 8), or the worker is silent.
2. **Origin.** A link of this pair holds a product when it carries that product's GID, whatever its state: a copy the app made, a link made by hand (including links that existed before the upgrade), an EXCLUDED link, or a row left by Turn off (section 9). It also holds the product whose `$app sync_id` is its `linkKey`: `SWITCH_ON_PREVIEW` looks up, with `SyncPilotProductByPairId`, the copy of every link that holds one GID and has `copySentAt` set, because a create whose response was lost can have landed. A product with an OPEN SKU_AMBIGUOUS, DUPLICATE_SKU_CROSS or ORPHAN_MARKER row is held by that row and stays in Needs a look. A row Turn off left whose own origin-side product is gone does not hold its other product, which counts as one that no link holds. The origin is `PairAutomation.originSide` when that is set, which a second Start (step 4) and a Start after Turn off keep. Otherwise it is the store with products that no link holds; if neither store has any, the owner picks the origin, which then only breaks ties. Start refuses in plain words while the other store has products that no link holds: "Store B has 3 products. SyncPilot copies into an empty store only. Delete them, or link each one by hand on Mappings, then try again." Links made by hand, and UNLINKED rows with `holdReason` TURNED_OFF whose two products both still exist, are listed with the fields and stock that differ and the winner the owner picked or picks now (5.1 item 4). For links that existed before the upgrade and for those UNLINKED rows, the link transaction (5.1) runs at Start, on their existing rows.
3. **Preview** (no writes). Needs at least one mapped location. When no location is mapped and each store has exactly one active location that fulfils online orders and is not a fulfillment service (`fulfillsOnlineOrders` and `isFulfillmentService` in step 1's live `SyncPilotSwitchOnLocations` result; `LocationSnapshot` stores neither), the switch-on page offers to map those two with one owner click, through the existing `saveMapping`; nothing is mapped without that click. A fulfillment service updates its own stock levels, so it would be an outside writer (A3) and is never offered. `saveMapping` refuses while an old `SyncPolicy` of the pair is enabled, and the page then says to pause it first. `executeCatalogImport` on both stores with a new `skipStock` option, which skips the inventory phase and the `inventorySnapshot.deleteMany` in the import's closing transaction (`catalog.server.ts:68, 372, 447`). Stock figures come from `SyncPilotStockRead`, 100 items per call: at the mapped locations on the origin and on both sides of links made by hand and of UNLINKED rows Turn off left, and at each active location left out of the map. Product figures come from `SyncPilotPreviewProducts`, which pages the origin's products for what the import does not read: gift card, combined listing, components, selling plans, variant count, options linked to metafields, video or 3D media, and the sales channels each product is on. Both run in a read-only job `SWITCH_ON_PREVIEW` (lane 1) that runs after both imports finish and writes the `SyncPreview`, with `expiresAt` set to the database time plus 60 minutes. Reads need no switch. Saved as one `SyncPreview` holding counts and samples, not a change list, because the 1,000-change cap and an exact hash cannot hold a busy store. The row has `policyId` empty and status SWITCH_ON, which the old lists filter out. `assertSafePreview` does not apply to it. It uses the last completed import, so an import in flight cannot block it. It shows:
   - what will be copied, how many go live, and how many are "copied, not on sale" (h);
   - exclusions with reasons (gift cards, parent bundles, combined listings, selling-plan-only, over 250 variants), and products whose options are linked to metafields, copied as plain options;
   - videos and 3D as "not copied"; blank and repeated SKUs as warnings;
   - mapped locations and the stock that will be seeded there; active locations of each store left out of the map, their stock in units and variants, and the warning that a sale taken from one is not mirrored;
   - chosen publications per store, from the sales channels only (`catalogType: APP`, the catalogs `resourcePublicationsV2` returns by default). Pre-selected: each publication whose `catalog.title` is unique in its store and names exactly one publication in the other store, so a copy goes on sale where its original is (step h). A publication with no catalog, or with no such counterpart, is shown unticked and disabled, with the reason. The owner can untick any before Start. The choice is stored as `publicationMap` = `{"A": [ids], "B": [ids]}`;
   - for links made by hand, the keys that differ and how many would go to zero;
   - estimated duration, and the counts of products, variants and keys; above about 20,000 keys, that a full stock sweep can take longer than 30 minutes (4.6);
   - the delete approval for deletes that reach the copy store, labelled with both shop domains and which one is the origin, with what it does not check (open orders on the twin); the approval for deletes that reach the origin is given later, on the dashboard (section 9);
   - two statements the owner ticks on the Start form: "Nothing else changes stock or products in either store: no other sync app, ERP or POS integration", and "If both stores sell the last unit within seconds, both orders can go through. SyncPilot flags it, and a person resolves it" (15.1). The ticks are audited with who and when;
   - "To remove copies later, Turn off first. While the pair is on or paused, deleting a copy deletes the original once deletes are on."
4. **Start**, one owner action, `requireOwner`, serializable, modelled on `grantAutomaticConsent`. Needs a preview whose `expiresAt` is still ahead, with counts within 5% of now, both statements of step 3 ticked on the Start form, and `SYNC_WRITE_ENABLED` and `INVENTORY_WRITE_ENABLED` exactly `"true"`. `AUTOMATIC_SYNC_ENABLED` is not needed for this owner-started copy. If it is off the state afterwards is Manual and the dashboard says so. Start calls `revokeStandingConsents` and disables every `SyncPolicy` of the pair, so the old automation cannot run beside the new. From OBSERVING, Start moves to ON and takes baselines again: every ACTIVE key with a `seedSide` gets Re-baseline with that side as the winner (4.5), and every other ACTIVE key returns to SEEDING with `seedKnownOther` null and `wakeAt = now`, and seeds again (4.4). On a pair that is ON with `trialTag` set, Start is stage 9's second Start: it needs a fresh preview of what remains, runs step 1's checks, keeps `originSide`, clears `trialTag` and opens a new `FirstCopyRun` with its own allowance, whose feed returns the EXCLUDED(TRIAL) links to QUEUED (step 5). Start is refused while the pair is PAUSED, on an ON pair without `trialTag`, and while an earlier `FirstCopyRun` of the pair is RUNNING. Writes `PairAutomation` (including `originSide`, and `targetMode` from T5) and a `FirstCopyRun`, queues `FIRST_COPY_FEED`. An optional `trialTag` limits the copy and new products to products with that tag (section 14).
5. **Feed.** Pages the origin's snapshots and gives each product one link, so identity is durable before any write: state QUEUED, or EXCLUDED with reason TRIAL when `trialTag` is set and the product lacks the tag, with `firstCopyRunId` = this run. A product with no link gets a new `ProductMapping` with a fresh `linkKey`. Rows Turn off left (`holdReason` TURNED_OFF, section 9) are reused with `copyRound + 1` and `holdReason`, `copySentAt` and `copyStartedAt` cleared: an UNLINKED one whose copy is gone, with the old copy GID moved to `retiredGids`, and an ABANDONED one, whose copy step e adopts if it landed. The feed also walks those rows directly, so a row whose product came from the other store is reused too. Other products that already have a link are skipped. The feed of a second Start (step 4) also returns every EXCLUDED(TRIAL) link of the pair to QUEUED, whichever store its product came from, with `firstCopyRunId` = the new run. Every reused or returned row copies from its own `originSide`. Keeps at most 10 `PRODUCT_COPY` jobs queued in lane 2, key `copy:<linkId>:<copyRound>`, and re-arms itself. Its cursor is kept in `FirstCopyRun.counts`, and `counts.feedDoneAt` is set once it has paged everything. Link state is the checkpoint. Waits while the target received over 800 catalog deliveries in the last 60 seconds, because the app's own echoes share that store's budget.
6. **`PRODUCT_COPY`**, one product, every step safe to repeat. Its payload names the side it copies from: "origin" below is that side and "target" the other, which for Keep it and Restore is the store that deleted the product:
   - a. Re-read gates, lease, pause, owner.
   - b. Live read of the origin with its own token: `SyncPilotProductCore`, `SyncPilotProductVariants` and `SyncPilotProductMedia` (all pages). Never from a snapshot or a webhook body. Gone: if step e finds the copy, the link takes the target GID, the round's COPY intent becomes APPLIED, and the link enters the delete flow with the origin side gone (until package 7: DELETE_HELD). Otherwise ABANDONED. A kind the preview excludes (step 3): EXCLUDED with the reason, nothing sent.
   - c. SKU guard before create (5.1), unless the payload carries Copy anyway for this round (section 6).
   - d. Short transaction before any call: state COPYING, `copyStartedAt`, `SkuClaim` rows, and the round's `WriteIntent` (kind COPY) for the target, holding the exact normalised values about to be sent. A retry, a resend at e, and a later round for the same target while that intent is still PENDING (a send whose outcome is unknown) reuse it, so a resend carries the values that may already have landed; otherwise the round makes a new one from step b's read. A pass never resolves a COPY intent.
   - e. Uncertainty check. If a send of this round happened less than 2 minutes ago (`copySentAt`), the job reschedules itself to 2 minutes after it, because a create that timed out can still land, and starts again at a; it never sleeps. Then `productByIdentifier(customId: linkKey)` on the target. Found: adopt, go to g. Not found and the link holds a target GID in its own column (never `retiredGids`): a person deleted the copy, delete flow (until package 7: DELETE_HELD). Not found and a `products/delete` for an unknown GID arrived on the target since `copyStartedAt`, and not before a Copy again (section 6): hold COPY_MAYBE_DELETED. Otherwise send.
   - f. `SyncPilotProductSet` with `identifier { customId: { key: "sync_id", value: linkKey } }` and input: `metafields [$app sync_id = linkKey]` (must equal the custom ID or METAFIELD_MISMATCH), title, descriptionHtml, vendor, productType, tags, status, handle, seo, category, productOptions, files, variants. **No `inventoryQuantities`.**
     - `files`: images only, `originalSource` = `image.url` read in b, alt, IMAGE, `filename` = `spm-<linkKey first 8>-<position>.<ext>`, where `<ext>` comes from the path of `image.url` without the query string. `MediaImage.image` is null until READY, so an image not READY is left out of `files`, and the first pass after READY treats it as new.
     - `variants`: optionValues, position, price, compareAtPrice, sku, barcodes (value, and type when present), taxable, inventoryPolicy, file, `inventoryItem { tracked, requiresShipping, measurement, cost, countryCodeOfOrigin, harmonizedSystemCode }`. A variant's `file` is the same object as its `files` entry.
     - `synchronous: false` above 100 variants or above 20 images, both first guesses for T15, then poll `SyncPilotProductOperation`, read `userErrors` and do not assume terminal status names, because the client aborts at 25 seconds. The response's page sizes are variables set to the product's real counts (section 6).
     - HANDLE_NOT_UNIQUE: if a linked product holds the handle, send without one and let Shopify add a suffix; if an unlinked one holds it, hold HANDLE_TAKEN. Copy with a new handle sends none.
     - Just before the call, one short transaction runs Every mutation step 1 (5.4) for this copy, checks that the link is still COPYING with this `copyRound`, and sets `copySentAt`, so a pause or a lost owner during step e's wait stops the create.
   - g. Bases, in one short fenced transaction, which changes nothing unless the link is still COPYING with this `copyRound`. **Response present:** target base = the response's values for the fields it selects; fields the response does not select (barcodes, `mediaLinkId`) take the sent value as this side's base; origin base = the sent record. **Adopted or asynchronous:** read the target; per field, equal to sent ignoring whitespace takes the read value; otherwise keep the sent value as this side's base, so the next pass sees a change here and carries it, and log READ_BACK_DIFFERS. A person's edit during the copy is never absorbed into the base. Same transaction: the COPY intent APPLIED; save the target GID; the shared tag base; `VariantMapping` rows paired by option values; `MediaLink` rows paired by the filename token in `image.url` when READY, falling back to position plus width and height, and holding MEDIA_PAIRING on a mismatch; release claims; state ACTIVE; `saveProduct` and `saveVariant` with a fresh stamp; `StockKey` rows SEEDING (4.4); audit PRODUCT_COPIED. Rows the link already has (`LinkSide`, `VariantMapping`, `MediaLink`) are rebound to the new GIDs with their bases replaced, never inserted twice (5.1).
   - h. `PRODUCT_PUBLISH`, queued by the stock loop once every key of the link is done (4.4 Publishing): read the origin with `SyncPilotProductPublications`. Publish with `SyncPilotPublish` only to chosen publications whose same-named publication (`catalog.title`) holds the origin product, and not where `SyncPilotProductPublications` on the target shows it is already there. A product on none stays unpublished and counts in the preview as "copied, not on sale".
   - i. `MEDIA_FOLLOWUP`: poll `SyncPilotMediaStatus` with backoff for up to 30 minutes without occupying the worker. READY: confirm pairing, store the content stamp. FAILED: `MediaLink` FAILED with Shopify's code, per-image retry on the dashboard. Neither after 30 minutes: FAILED with code TIMEOUT and a MEDIA_FAILED row, whose Retry starts a new poll. The product stays ACTIVE.
7. Failure is per product. "Retry failed" requeues with `copyRound + 1`. A retry repeats steps a to e and reuses a PENDING COPY intent as step d says. If step b finds the origin gone, b's rule applies and nothing is resent.
8. End: the run ends when its feed has paged everything (`counts.feedDoneAt`), no link is QUEUED or COPYING, no `PRODUCT_PUBLISH` of the run is pending, and every key it created is done (4.4 Publishing); Needs a look shows each held, blocked or SEED_BLOCKED one. A key that is ACTIVE with its first write to Y still due holds the run open, so in Manual state the run's window stays open until that write lands, for at most 6 hours after `feedDoneAt`. At that cap the run ends PARTIAL, and a key still waiting writes at the next Sync now. Turn off (section 9) and pairing again (4.7) end a RUNNING run as PARTIAL. Then COMPLETED or PARTIAL, an immediate 5.6 full sweep and a signal on every key, and state On or Manual.

`bulkOperationRunMutation` is not used. It avoids rate limits, but the worker could not re-read pause, owner and switches before each row. Speed, estimated from documented costs and never measured: on Standard's 100 points a second, about 0.5 to 1 product a second, so 1,000 products in 20 to 35 minutes, plus 8 to 17 minutes per 5,000 tracked variants for activate and first number.

### 5.3 New products after Start

Trigger: a dirty row for a GID with no link, from any delivery or sweep. While a `FirstCopyRun` is RUNNING, an unlinked origin product that is in the run's snapshot waits for the feed instead of starting NEW_PRODUCT, and the hourly sweep treats it the same way. In OBSERVING an unknown GID runs steps 1 to 6 as reads only and writes nothing: it logs WOULD_COPY, or WOULD_EXCLUDE with the reason, and writes no link, claim or guard unit.

`NEW_PRODUCT`, in order, nothing written:
1. Read live with `SyncPilotNewProductClassify`. Gone: drop. A product is never created from a delivery body.
2. Marker, unless the payload carries Treat as new for this GID (section 6). Present: find the link by `linkKey`. Link waiting for this side's GID: attach it with a fenced update (`WHERE gid IS NULL`), no copy back. Link holds this GID: drop. Link ABANDONED or DELETED: the app's own stray. The link takes the stray's GID on its side (an older GID there moves to `retiredGids`) and enters 5.5 stage 1 with `deletedSide` = the other side, as a delete seen now. Stage 3 then decides from live reads: a product that still exists on the other side makes the link ACTIVE with the stray as its copy; otherwise the stray is deleted as a twin, under the grace, the last copy, the guard, the switch and the approval of the direction whose store loses it (until package 7: hold ORPHAN_MARKER). No link, or a link holding a different live GID: hold ORPHAN_MARKER, whose Treat as new copies the product as a new one, and whose Leave it gives the GID an EXCLUDED link with reason LEFT_ALONE, so its deliveries are ignored.
3. In-flight gate. If an unresolved copy into this store started before this product's `createdAt + 60 s`, requeue in 5 s. Copies started later do not extend the wait.
4. Settle until `createdAt + 30 s`, so one copy covers a person still adding variants.
5. Exclusions and `trialTag`: link state EXCLUDED with the reason.
6. SKU guard (5.1).
7. Guard: reserve one "new product" unit.
8. Short transaction: insert link (COPYING, origin this store, this GID, fresh `linkKey`) and `SkuClaim` rows.
9. `PRODUCT_COPY` in lane 0.

A bounce needs both the marker and the gate to fail. In the first model, 200 runs with 40% crashes around the mutation and echoes first: zero extra products with either alone; 152 extra products across 89 runs with neither. Nothing else creates a product: a pass never creates one on a side where it went missing.

### 5.4 Updates

**Pass** (`PRODUCT_PASS`). Gates and lease. A pass acts only on an ACTIVE link that has `LinkSide` rows (section 7). Any other link ends it with no effect, except that a DELETE_WAIT or DELETING link with no live `PRODUCT_DELETE` gets one (section 6). Resolve PENDING intents. Read every dirty side. Older than this side's `lastWriteUpdatedAt` (the `updatedAt` in the last mutation's response): requeue in 5 s, at most 3 times; after the third, accept the read and log it, as Observe 3 does. Gone: delete flow (until package 7: DELETE_HELD). No difference from base: advance `lastReadUpdatedAt` and stop, which is the echo path. Otherwise read the other side live, decide, reserve guard units, write, save snapshots. No transaction stays open across a Shopify call.

**Fence.** A pass captures `LinkSide.baseVersion` of both sides when it reads. Every fenced transaction updates `LinkSide` where `baseVersion` equals the captured value and increments it. Zero rows updated means another job moved the base, so the pass stops and requeues.

Write order per side: new variants; new images; variant fields; product fields and tags; alt text, image removal, image order, variant-image links (once READY); variant removal. Adds run before removals because a product must keep one variant. Work is state-based, so a failure part way leaves earlier steps recorded and the next pass computes what remains.

**Every mutation:**
1. Short transaction: re-check fence, link state, writing mode for the job's trigger (section 9, which covers pause and OBSERVING), switches, owner (`turnedOnBy`, as `assertApprover` checks), guard. Insert `WriteIntent` PENDING with side, fields, sent values, previous base. Insert AUTO_OVERWRITE rows here, with `details.intentId` and `resolvedAt` set at insert, so a lost response cannot lose the log.
2. Mutation, no transaction open.
3. Short fenced transaction: written side's base = the response's value where the response selects that field, otherwise the sent value; the other side's base = its own value as read in this pass; `lastWriteUpdatedAt`; intent APPLIED; overwrite rows `landed = true`; audit SYNC_RESOURCE_APPLIED with field, before, after. A response that differs from what was sent logs READ_BACK_DIFFERS and is not an error. No read-back. Tags follow their own row below.

Uncertain outcome: job RETRY, not HELD, intent stays PENDING. The next pass reads that side. Per field: live equals sent ignoring whitespace: landed, move both bases. Live equals previous base: NOT_APPLIED, overwrite row `landed = false`. Neither: a person's change or a normaliser, nobody can tell. Bases stay, so the value is carried to the other store and an idempotent normaliser settles after one extra write. Mark the overwrite row unknown. The intent is then closed, APPLIED if any field landed and NOT_APPLIED otherwise, and never resolved again, so a later edit back to the sent value is still a change.

**Base.** One `LinkSide` per link per side. Each side stores its own value in its own form, because Shopify can store a different form (handle suffix, trimmed HTML). "Changed" always means this side's live value against this side's base, never store against store. Tags are the one shared base (`ProductMapping.tagBase`).

| Group | Fields | Write |
|---|---|---|
| Product | title, vendor, productType, descriptionHtml (full text, the both-deleted last copy needs it) | `productUpdate` |
| Product | handle, exact, with `redirectNewHandle: true`. May differ after a collision; a taken handle is a rejected value | `productUpdate` |
| Product | status: an ordinary field, UNLISTED included. Archive, draft and unlisted propagate and count in the guard | `productUpdate` |
| Product | seoTitle, seoDescription (null equals empty), categoryId | `productUpdate` |
| Product | tags: each tag is its own field, with one tag base shared by both sides. `merged` = shared base + added on either side - removed on either side. After `tagsAdd`/`tagsRemove` the shared base becomes `merged` (the tags this pass read, plus what it added, minus what it removed), never the tag list in the response, so a tag a person added at that moment still shows as a change. Nothing overwritten, nothing logged | `tagsAdd`, `tagsRemove` |
| Product | options and each paired variant's option values, compared only to find a structure difference; mediaOrder | Structure and Images, below |
| Variant (`baseA`, `baseB`) | sku, barcodes (a sorted set of value and type, written in the source store's order, type sent when present), price and compareAtPrice (money normaliser), taxable, inventoryPolicy, requiresShipping, weight, tracked, mediaLinkId | `productVariantsBulkUpdate`, `allowPartialUpdates: false`, changed fields only, `barcodes` not the deprecated `barcode`, sku, tracked, requiresShipping and weight through `inventoryItem` |
| Image (`MediaLink`) | gidA, gidB, altA, altB, stampA, stampB (width, height, file size, stored at READY only) | `fileUpdate` |

Not synced after creation: `templateSuffix`, publications, metafields, translations, collections, and the inventory item's cost, country of origin and HS code (copied at creation, 5.2 f). Over 5 barcodes on a variant, which is this app's page size (Shopify allows 20): barcodes are not synced for it and a warning shows. Stock numbers are never here. While `INVENTORY_WRITE_ENABLED` is off, a pass leaves `tracked` out of a variant update, logs WOULD_WRITE for it and leaves its dirty row unprocessed, as for a held kind (section 11), so the rest of the product still syncs.

**Decision**, single-value field:
- Neither side differs from its base: nothing, even if the two forms differ.
- One side differs: that side's value is written to the other.
- Both differ with equal values: the same edit. Bases move, no write, no log.
- Both differ with different values: newest wins, the loser is overwritten, one `SyncConflict`: status RESOLVED, `resolvedAt` set at insert, code AUTO_OVERWRITE, resolution AUTO_NEWEST, field, `sourceValue` = A's, `targetValue` = B's, details {both bases, both times, clock kind, winner, link, variant, intentId, landed}.

**Newest change.** Shopify's `updatedAt`, read in this pass, decides: `ProductVariant.updatedAt` for variant fields, `Product.updatedAt` for everything else. It is approximate, because a sale or any other edit moves it too, so every such overwrite is logged with clock kind APPROXIMATE. Equal times: the origin side wins, and the log says tie. Ties use `PairAutomation.originSide` only; `ProductMapping.originSide` is never a tie-break. Arrival order decides nothing. `X-Shopify-Triggered-At` is not used, because the HMAC does not cover headers. Tell the owner "newest wins" is a logged best effort (section 15). Next Gen Events are not adopted: they need a second intake, the time is an unsigned header, and handle, productType and SEO triggers were not confirmed. They could be added later as a better time source.

**Variants.** Rows keyed by GID pair. Each pass:
1. Re-created: a row's GID is missing on S and S has an unlinked variant with the row's SKU when that SKU is not blank, or else with the row's option values. Rebind the row to the new variant and inventory item; a DELETE_HELD row is rebound the same way, returns to ACTIVE, and its Needs a look entry closes. Retire its keys and open new ones as two existing variants (4.4, "Both sides already exist"): `seen[S] = live[S]`; if the re-created side reads 0 or the same number as the side that stayed, `agreed` = the side that stayed; otherwise HELD_BASELINE with both numbers.
2. Unlinked variant on S. The other side has an unlinked variant with the same option values: pair them; fields with no base count as both changed and newest wins; keys open as "Both sides already exist" with no winner. Otherwise `SyncPilotVariantsCreate` with optionValues by name, all fields, explicit tracked, no quantities, intent first, new keys SEEDING. A value the other side lacks is created by the call: `productVariantsBulkCreate` links an existing value of that name or creates a new one, and every variant must name a value for every existing option (https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/productVariantsBulkCreate). VARIANT_ALREADY_EXISTS, VARIANT_ALREADY_EXISTS_CHANGE_OPTION_VALUE, or option names that differ: STRUCTURE_HOLD.
3. Row present on both: fields as above.
4. Row missing on one side only: removal wins even if the other side edited it. Last values go to `VariantMapping.lastCopy`, plus an AUTO_OVERWRITE row if it was edited. `SyncPilotVariantsDelete` after adds, under the guard and the delete switch. State REMOVED, row kept, keys retired. With the delete switch off or the direction unapproved, the row becomes DELETE_HELD and keeps its keys, which run with the removed side GONE. A pass skips a DELETE_HELD row, except for step 1's rebind and step 5. No switch or approval releases it: only "Delete now", which needs both gates open and runs this step again from a fresh read, or "Keep it", which retires the row's live keys first, re-creates the variant in the store that removed it as step 2 creates one, rebinds the row, opens keys SEEDING from the other side and returns the row to ACTIVE (5.5 stage 3). A held row that becomes REMOVED retires its keys.
5. Missing on both: REMOVED.

**Structure.** Options are not synced as changes of their own. After the variant step, a pass compares the two sides: option names in order; for each option, the values that have variants (`hasVariants` true), in order; and each paired variant's option values. Values with no variants are ignored, because Shopify keeps a value after its last variant is deleted, with `hasVariants: false` (https://shopify.dev/docs/apps/build/product-merchandising/products-and-collections/update-data). Variants of DELETE_HELD rows are left out of the compare, so a held removal of a value's last variant is not a structure difference. A new variant with a new value needs nothing more (step 2). Any other difference raises STRUCTURE_HOLD with "Use store A's" and "Use store B's": an option or value renamed, an option added to or removed from an existing product, option or value order changed, a variant moved to another value. An option linked to a metafield is copied as a plain option and compared by its value names only; a value that a targeted mutation then refuses holds like any refusal. While the hold is open, that product's variant adds, removals and option values wait, and its other fields keep syncing. A pass that finds no structure difference closes an OPEN STRUCTURE_HOLD on the link, resolution AUTO, so a hold a person fixes by hand ends. Variant order is not synced and may differ between the stores.

"Use store A's" sends store B a complete option and variant list through `SyncPilotStructureRewrite` (`productSet` with `identifier.id`), in store A's structure, with B's variant ids for every variant matched through `VariantMapping`. Variants only B has are left out, so they are removed, and `productSet` removes any variant its list omits, so the rewrite always needs `PRODUCT_DELETE_ENABLED` and the approval of the direction whose store loses variants (deletes in A reaching B, for "Use store A's"). The button is refused in plain words while either is off, or while the pair has no writing mode for trigger owner, and the hold stays; until deletes are on, a person makes the options match by hand and the next pass closes the hold. The choice queues the link's `PRODUCT_PASS` carrying trigger owner and the choice. That pass reads B's variants immediately before the call and goes through Every mutation, which reserves one variant-removal guard unit per variant it drops; if a gate has closed since the click, the pass ends with the hold open and does not reschedule. `files` and each variant's `file` are left out, so images are untouched (T7). New variants get keys SEEDING, removed ones retire theirs. A DELETE_HELD row whose variant the rewrite removes becomes REMOVED; one whose variant it re-creates is rebound by step 1. "Use store B's" is the same with the stores swapped. The same hold covers CANNOT_DELETE_LAST_VARIANT (each store removed the variant the other kept) and any structure a targeted mutation refuses. The rewrite is not modelled and has its own tests (sections 13 and 14).

**Images.** Only images sync. Video, external video and 3D rows are SKIPPED, listed, never added or removed.
- On S with no row: a new image. An unpaired image on the other side with the same stamp: pair. Otherwise read `image.url` just before use (the original source URL is short-lived), intent, `productUpdate(media:)` one image per call; the new GID is the response's last 5 media by position (`media(last: 5)`) minus the before-list, so a product with 50 or more images still finds it. ADDING until READY. On IMAGE_DOWNLOAD_FAILURE, fall back to a staged upload (`SyncPilotStagedUpload`) from bytes fetched from Shopify's CDN.
- Row ACTIVE or ADDING and gone from one side: `fileUpdate referencesToRemove` on the other (`productDeleteMedia` is deprecated). REMOVED, row kept. Removal beats an alt edit, the old alt and URL go in an AUTO_OVERWRITE row. Gone from both: REMOVED.
- On both: alt per the decision rule. Stamp changed on one side at READY: `fileUpdate originalSource` on the other. A stamp read before READY is never compared, or re-encoding looks like a replacement.
- Order: relative order of rows on both sides against `mediaOrder`. Changed on one side: `SyncPilotReorderMedia` after READY. It runs asynchronously and its response holds only a job, so save the sent order as that side's `mediaOrder` base and store `LinkSide.mediaJobId`. Until `SyncPilotJobStatus` says done, a pass does not compare media order on that side. `newPosition` is zero-based. Changed on both sides: the origin side's order wins, logged as an overwrite.
- Variant image: `mediaLinkId` per the decision rule, `productVariantDetachMedia` then `productVariantAppendMedia`, READY only.
- An unknown image with `createdAt` before the link's copy commit or the intent, or within 2 minutes after an add-image intent on this product, is the app's own, never a person's addition: pair it, or mark it SKIPPED and flag it. A failed pairing cannot copy images back and double them.
- `fileUpdate` refusals NON_READY_STATE, FILE_LOCKED and MEDIA_CANNOT_BE_MODIFIED are temporary: retry with backoff, never FIELD_REJECTED. INVALID_FAILED_MEDIA_STATE: remove that FAILED image, which the app added, with `SyncPilotFileDelete`.

**Rejected values.** A multi-field write Shopify refuses is split into single fields once, so one bad value does not block the rest. The bad one (handle taken, invalid barcode): base not moved, `LinkSide.rejected {field, value hash, message}`, OPEN SyncConflict FIELD_REJECTED. Skipped until either side's value changes. A refusal on a product or variant that a `nodes` read shows gone is not a rejected value: it starts 5.5 stage 1 (until package 7: DELETE_HELD) or the variant removal step.

**Own writes.** A delivery is only a signal. An own write moves that side's base, so the echo's read finds no difference and the pass stops with no write on the other store. It costs one read. An echo during steps 2 and 3 waits, because the claim skips a link that has a running job (section 6). In the model one edit gives 0.98 writes, and nothing after the echo and two sweeps. Docs do not confirm own writes produce deliveries; the design works either way.

**Loop stop.** Over 30 write rounds in 10 minutes, or one field flipping value 3 times, counted from the link's `WriteIntent` rows of the last 10 minutes: link HELD, LOOP_SUSPECTED (usually another app fighting, such as a repricer). Other links continue. Needs a look offers "Resume this product".

### 5.5 Deletes

Stages. Every stage can stop it, and the app decides from live reads, never from the delivery alone.
1. **Seen.** A pass or sweep reads S with `SyncPilotProductExists`: `nodes` returns null, no errors, and `shop.myshopifyDomain` equals S's domain. A mismatch stops that store: under one app per store, a credential bug would otherwise read as a mass delete. A 401, 403, throttle or partial error is not "gone". `products/delete` bodies are only `{id}`, so this read is the proof. Link DELETE_WAIT, `deletedSide = S`, `deleteDueAt = now + grace` (default 10 minutes, owner may set 5 minutes to 24 hours, never zero), and `deleteGatesOpenAtSeen` = whether `PRODUCT_DELETE_ENABLED` and the direction's approval are both on now. `ProductArchive` row from both bases. The guard counts it now. In OBSERVING a gone product logs WOULD_DELETE and changes no link state, archive row or guard unit.
2. **Waiting.** Dashboard shows a countdown and "Keep it"; a delete seen with a gate closed shows "Waits for Delete now" instead of a countdown (stage 3). Edits to the twin are not synced. The twin stays on sale, its stock keys keep running with the deleted side GONE. "Keep it" restores into the store that deleted it, in one audited transaction: the link's PENDING or RETRY `PRODUCT_DELETE` job is cancelled; the deleted side's GID moves to `retiredGids`; the link becomes QUEUED holding only the twin's GID, with `copyRound + 1` and `copySentAt`, `copyStartedAt`, `deleteDueAt`, `deletedSide` and `deleteGatesOpenAtSeen` cleared; its live keys retire with their sides; the archive row becomes KEPT; and `PRODUCT_COPY` is queued from the twin's side, carrying trigger owner. Step e then finds no copy and no GID in that store's column, so it creates one, and step g rebinds the link's rows to the new GIDs and opens keys SEEDING with `seedSide` = the twin's side.
3. **Due.** `PRODUCT_DELETE`, lane 0. It acts only on the state it was queued for: DELETE_WAIT with the `deleteDueAt` of its key, DELETING, or DELETE_HELD for a Delete now job. Any other state ends it with no call, so a Keep it, a Stop syncing or a Turn off that came first wins. A DELETING link goes straight to stage 5's decision by `nodes`. Read S again: it exists after all, back to ACTIVE, archive CANCELLED, logged. Read twin T in full: core, all variants, all media, levels at all locations (`SyncPilotItemLevels`), publications. T gone too: archive status BOTH_GONE, no call, then stage 6 (link DELETED). Re-read the gates, including the direction's approval.
   Held unless `PRODUCT_DELETE_ENABLED` and the direction's approval were both on when the delete was seen (`deleteGatesOpenAtSeen`) and are both on now: link state DELETE_HELD, no job, no retry, no dead letter. Only these two gates hold a delete; with SYNC off, AUTOMATIC off or no writing mode, the job waits like any other job (section 6). Turning the switch on or giving the approval never releases a held delete. Needs a look lists each held delete with "Delete now" (needs both gates open now; it runs stage 3 again from a fresh read without the seen-time condition, and counts in the guard again) and "Keep it" (stage 2). A variant removal held the same way is a DELETE_HELD variant row (5.4 Variants step 4), with the same two choices.
4. **Last copy, before any write.** Save to the archive: T's full copy, including each image's URL, alt and position; S's last base; when; and the fields T changed since base. No saved product data means no delete. Image bytes are not stored. Whether Shopify's CDN URLs survive a delete is not documented; T9 decides whether bytes are needed later.
5. **Apply.** One short transaction runs Every mutation step 1 (5.4), checks stage 3's state condition again, and sets state DELETING with the intent. Then `SyncPilotProductDelete` (`synchronous: false` for large products, poll). Uncertain outcome or "Product does not exist": decide by `nodes`, not the message, since that UserError has no code. Gone: archive APPLIED, then stage 6. Still there: back to stage 3.
6. **Tombstone.** State DELETED. Row kept with both GIDs, variants and images REMOVED, snapshots removed, keys retired, audit PRODUCT_DELETED.

A deleted product cannot return: copies are built only from a live read of an existing product; a tombstone keeps the GIDs, so any later delivery for them is IGNORED with outcome TOMBSTONE; a pass never creates; `PRODUCT_COPY` re-reads the origin right before creating, on every attempt (5.2 step 7); a sweep only sees products that exist. A person re-creating one by hand gets a new GID and is a new product. If its SKU sits on a twin in DELETE_WAIT, classification waits.

A product edited on one side while deleted on the other: delete wins, whichever came first. It is the client's rule, and the alternative brings a deleted product back. The last copy holds the edit, and the wait shows "Edited in store B after it was deleted in store A. Deleted in N minutes. Keep it?". This is the one rule that loses live data automatically, so it is listed for the owner.

Other cases: deleted in both, archive has bases only. Delete seen during a copy: the copy resolves first. Echo of the app's own delete: ignored. Uninstall during the wait: authority ends and pending deletes are suspended. Pairing again clears both approvals and `deleteGatesOpenAtSeen` (4.7), so after Resume they go to DELETE_HELD, even if a direction is approved again first, and Needs a look lists them. Archive is not delete: status is reversible, counts in the guard, needs no archive row.

**Deleted products page.** Lists archive rows in status APPLIED or BOTH_GONE: title, image URLs, variants, prices, SKUs, last known stock, which store, when, what was edited. It has no recreate button, because copies are built only from a live read of an existing product. A person who wants a product back creates it by hand in one store from this last copy; it is a new product with a new GID, and 5.3 copies it to the other store. It does not return to collections, translations or metafields. An image whose URL no longer loads shows as "image no longer available". The old tombstone stays. Archive expires after 1 year.

### 5.6 Product sweeps

`CATALOG_SWEEP`, lane 1, feeds the same dirty table and guard. Both sweeps mark only ACTIVE links dirty; a GID of a link in any other state is known and ignored.
- Every 15 minutes per store: `SyncPilotChangedProducts`, `updated_at` after the last sweep minus 10 minutes; dirty where `updatedAt` differs from `lastReadUpdatedAt`.
- Hourly, and on resume, after an outage, on "Sync now": `SyncPilotProductSweepPage` over the whole store (250 ids per call, about 40 calls for 10,000 products). Unknown GID: new-product path, with 5.3's wait during a first copy. Different `updatedAt`: dirty. A link GID absent: dirty, the pass confirms with `nodes`. This is what finds a lost delete.
- An edit that fires no delivery and does not move `updatedAt` is not found by any sweep, and stays different until that product next changes. T13 measures which edits those are. If any matter, a compare for those fields only is added then, with "Sync this product" as its action.

## 6. Jobs and webhook handling

This replaces `WEBHOOK_REFRESH`: one delivery no longer costs a whole-store import and a whole-catalog compare.

**Routes.**
- `webhooks.products.update.tsx`: keeps verification, dedupe and insert-then-200. Stores `updated_at` as `signedUpdatedAt`, `catalogHash` and `stockHash`. `catalogHash` is one short hash over title, body_html, vendor, product_type, handle, status, tags (sorted), category, options, media (ids and alt), and per variant price, compare_at_price, sku, barcode and barcodes, taxable, inventory_policy, position, option1-3 and image_id. `stockHash` is over `id:inventory_quantity`. Both exclude `updated_at`, `old_inventory_quantity` and other volatile fields. The body is still not stored. A parse problem leaves both hashes empty, which only costs one read. Put hashing in `app/domain/catalog-hash.ts`, pure.
- `webhooks.inventory.levels.update.tsx`: section 4.2.
- New `webhooks.inventory.items.update.tsx`, topic `INVENTORY_ITEMS_UPDATE`. The body carries sku, tracked, requires_shipping, weight_value, weight_unit, updated_at. It signals stock for that item and upserts the product's dirty row on that side, because tracked, requires_shipping and weight have no other signal. Add the route to the "signed by the other app" route list (WPMA) and to the route lists in `tests/e2e/http.spec.ts`.
- `rate-limit.server.ts:21-26` and `:124`: stock topics get their own bucket `webhook:stock` of 1,200 a minute, separate from `webhook:catalog`, so a catalog storm or first-copy echoes cannot 429 a sale's signal. `INVENTORY_ITEMS_UPDATE` joins the limited topics in the stock bucket. `tests/rate-limit.test.ts` and `tests/integration/access-limits.test.ts` assert the shared bucket today and must change.

**Intake**, replacing `dispatchInbox` at `sync-engine.server.ts:973-1027`. Same `SKIP LOCKED` transaction and status trail. Uninstalled shop: IGNORED. Pair OFF or no pair: IGNORED, outcome NOT_SYNCING, with no read and no job. So an unpaired store no longer imports on every delivery, and the invisible refresh jobs disappear. Every lookup is scoped to the shop's current `ShopConnection.workspaceId`. Stock topics: section 4.2. Product topics, link found by `(shop, GID)`, including `retiredGids`:
- Link DELETED, UNLINKED, EXCLUDED or ABANDONED: IGNORED with the reason.
- Link with no `LinkSide` (made before the upgrade and not linked yet, section 7): IGNORED, outcome NOT_LINKED.
- Hashes: a delivery whose signed `updated_at` is at or after this side's `lastDeliveryUpdatedAt` is compared with the stored hashes, then stores its own `catalogHash`, `stockHash` and time in `LinkSide`. An older delivery is compared the same way and stores nothing.
- Catalog hash equal to this side's `lastCatalogHash` and stock hash different from `lastStockHash`: a sale. PROCESSED, outcome NO_CATALOG_CHANGE, stock signal, no product call. In the model 19,926 of 19,937 sales were dropped with no call.
- Anything else, including a side with no stored hash yet: upsert one `DirtyResource (shop, PRODUCT, gid)`, `version + 1`, `nextRunAt = min(firstSeen + 60 s, now + 5 s)`. Over 100 variants the payload is incomplete, so there is no skip and the wait may reach 5 minutes.
- `products/delete`: dirty row, `nextRunAt = now`. Unknown GID: recorded for the COPY_MAYBE_DELETED check.

Link states QUEUED and COPYING, and FAILED or HELD with a null GID: the dirty row waits for the copy to resolve.

**Scheduler.** Due dirty rows become one `PRODUCT_PASS` per link, key `pass:<linkId>:<version>`, or `NEW_PRODUCT` (from package 4; until then a dirty row for a GID with no link waits, unscheduled). A job is created only when `version > queuedVersion`, and `queuedVersion` is then set to `version`. The worker captures the version before reading and sets `processedVersion` to it afterwards, so a delivery arriving mid-pass causes another pass and is never lost. The scheduler stays off until package 3.

**Worker.** `scripts/worker.ts` runs two async loops in one process, so a long import cannot block a sale and there is no new service:
- Intake and stock loop: intake, scheduler, seed, claim and work keys (up to 4 at a time per shop), sweeps, recovery. Sleeps to the next `wakeAt`, at most 1 s. It writes the heartbeat, and reads other workers' heartbeats before its first write.
- Job loop: `runWorkerOnce` without the dispatch step, one job at a time. Maintenance and alerts stay in this loop.
- Each shop gets its own promise chain, because one hung call holds 25 s.
- Intake retries a failed batch one event at a time.
- Locks are taken key first, then sides, by id.
- `finally` awaits both loops before disconnecting.
- Token refresh is single-flight per shop, because the two loops now share shops. WPSA2 adds a per-store Postgres advisory lock to `refreshWhenDue` (`shopify-client.server.ts:70` at HEAD, called from `offlineExecutor` at `:129`), and WPMA keeps it. Package 1 adds an in-process promise per shop, so concurrent calls in one process share one refresh. If that lock is not in the code when package 1 starts, package 1 adds a lease instead: an update of `ShopStockHealth.refreshLeaseUntil` to now + 20 s where it is null or past; a loser waits 1 s, reads the session again, and refreshes only if it is still due.

The start log gains the automatic and delete switches. Start with one worker: the budget map at `shopify-client.server.ts:25` is per process. A second worker stays safe through leases, but its budget is not shared until measured.

**Jobs.** `SyncJob` gains `lane` (0 live, 1 sweep, 2 first copy) and `linkId`. Claim: `ORDER BY lane, availableAt, createdAt`. The at-most-one-running-per-sourceShop rule stays only for `CATALOG_IMPORT`. The partial unique index on `linkId WHERE status = 'RUNNING'` makes passes, copies and deletes of one link strictly serial, so A-to-B and B-to-A cannot race.
- The claim SQL adds `AND NOT EXISTS (SELECT 1 FROM "SyncJob" r WHERE r."linkId" = j."linkId" AND r.status = 'RUNNING')`, so a job for a running link is skipped. The index stays as the backstop, and a unique violation on the claim counts as nothing claimed. Today `claimJob` (`sync-engine.server.ts:1191`) takes the head of the queue, and `runWorkerOnce` (`:1334`) calls it before its `try`.
- A job with a `linkId`, one of the new operations in `WRITE_OPERATIONS`, or `CATALOG_SWEEP`, is claimed only while it is in run mode for its trigger (section 9, its pair joined by `workspaceId`); otherwise the row stays PENDING and uses no attempt. `APPLY_PREVIEW` and `AUTO_PREVIEW` are claimed as today, and only while the pair's `PairAutomation` is OFF or absent (the old path, section 12). While `SYNC_WRITE_ENABLED` is off, no product job is claimed on an ON pair, because each one ends in a write; its dirty rows wait. In run mode without writing mode, or with a narrower switch closed, the job stops right before the mutation and records WOULD_WRITE once per job and version, on its `SyncAttempt` row (`errorCode` WOULD_WRITE, `details` what it would write), where Activity reads it, as it reads WOULD_COPY, WOULD_EXCLUDE and WOULD_DELETE. While the pair is ON it then reschedules with `availableAt` 60 s later, doubling to the 5-minute retry cap, and `maxAttempts + 1`; in OBSERVING it ends there. A closed gate never dead-letters. A product or variant delete goes to DELETE_HELD (5.5) only while `PRODUCT_DELETE_ENABLED` or the direction's approval is off; with any other gate closed it stops and reschedules like any job. Today a gate refusal is a non-retryable `SyncError` (`app/domain/sync.ts:103-113, 215-223`), which `failJob` (`sync-engine.server.ts:1243`) dead-letters at once.
- Keys carry a round: `copy:<linkId>:<copyRound>` (`ProductMapping.copyRound`, +1 for Keep it, Restore, Retry failed, Copy anyway, Copy again, Copy with a new handle and a row reused after Turn off), `publish:<linkId>:<copyRound>` and `delete:<linkId>:<deleteDueAt epoch>`. Every other owner action that re-runs a job also queues it under a new key, never one that already ended: Delete now uses `delete:<linkId>:now:<audit id>`, and a pass or `NEW_PRODUCT` that an owner action queues adds `:owner:<audit id>` to its key. The payload carries the action's answer: Copy anyway skips the SKU guard for that copy round, or for that GID in `NEW_PRODUCT`, Copy again ignores `products/delete` deliveries from before the action, Copy with a new handle sends no handle, and Treat as new skips 5.3 step 2 for that GID. Keep it and Restore reuse the link. Requeueing a CANCELLED or DEAD_LETTER row updates it to PENDING with `maxAttempts = attempts + 5`, as `retryJob` does, and never inserts. `SyncJob.idempotencyKey` is unique (`schema.prisma:220`), and today's upserts use `update: {}` (`sync-engine.server.ts:1002-1015, 1114-1126`), so a reused key would be a silent no-op. Resume and recovery re-arm from state: QUEUED or COPYING links with no live job get `PRODUCT_COPY`; every DELETE_WAIT link with no live job gets `PRODUCT_DELETE` at `max(now, deleteDueAt)`, and every DELETING link with no live job gets it now, whatever the gates, and stage 3 then holds the delete unless both gates were open when it was seen and are open now (5.5); a RUNNING `FirstCopyRun` without `counts.feedDoneAt` and with no live feed gets `FIRST_COPY_FEED`, which continues from its cursor; a `MediaLink` in ADDING with no live `MEDIA_FOLLOWUP` gets one; a CANCELLED `PRODUCT_PUBLISH` row is requeued; dirty rows whose queued job is gone reset `queuedVersion`.
- A job carries `trigger: "owner"` and `ownerAt` in its payload when an owner action queues it (`ownerAt` = the action's database time), when a job carrying trigger owner queues it (the same `ownerAt`), or when the scheduler, the feed or the stock loop queues it while a pair window covers it (section 9): Sync now (`ownerAt` = `lastManual.startedAt`) or a RUNNING `FirstCopyRun` (its `startedAt`). Every other job carries trigger automatic. A job carrying trigger owner is its own window until it ends (section 9), so work an owner starts, a first copy's feed, copies, publishes and media polls included, runs to its end with AUTOMATIC off. Keys that such a job opens get the owner-action window (4.5).

| Operation | Purpose | On crash |
|---|---|---|
| `FIRST_COPY_FEED` | Links and pacing | Retry, from the cursor in `FirstCopyRun.counts` |
| `SWITCH_ON_PREVIEW` | Stock and product figures and counts for the switch-on preview, read only | Retry |
| `PRODUCT_COPY` | One create | Retry, from step a, reusing a PENDING COPY intent (step d) |
| `NEW_PRODUCT` | Classify an unknown product | Retry |
| `PRODUCT_PASS` | One link's fields, variants, images | Retry, resolves PENDING first |
| `PRODUCT_PUBLISH` | Publish one product after its keys settle | Retry |
| `PRODUCT_DELETE` | Stages 3 to 6 | Retry, decides by `nodes` |
| `MEDIA_FOLLOWUP` | Poll media | Retry |
| `CATALOG_SWEEP` | Changed and full | Retry |

`WEBHOOK_REFRESH` is removed (`sync-engine.server.ts:1010, 1277, 1321, 1395`, `tests/integration/engine.test.ts:1654`). The `*_webhook_signal_fields` migration settles the refresh work left queued (section 7), because an unknown operation throws (`sync-engine.server.ts:1400`). `RECONCILE`'s pending plan goes away. `AUTO_PREVIEW`, `APPLY_PREVIEW` and `approvePreview` leave the normal path and refuse any pair whose automation is not OFF, or a one-way plan would undo a sale.

One shared list replaces the hard-coded APPLY_PREVIEW lists at `sync-engine.server.ts:1142, 1249`, `installation.server.ts:88`, `control-plane.server.ts:1626` and `automatic-sync.server.ts:491`: `WRITE_OPERATIONS` = `PRODUCT_COPY`, `PRODUCT_PASS`, `PRODUCT_PUBLISH`, `PRODUCT_DELETE`, `NEW_PRODUCT` and `FIRST_COPY_FEED`, the new state-based ones, with `RECOVER_RETRY`; `APPLY_PREVIEW` with `RECOVER_HOLD`; and `AUTO_PREVIEW`, recovered as today. A new write operation left out would be treated like a read and not cancelled on scope change. `invalidatePlans` (`control-plane.server.ts:794`) keeps cancelling only `APPLY_PREVIEW` and `AUTO_PREVIEW`, so a mapping change never cancels the new operations, which re-check link state themselves. `retryJob` accepts the new operations, CANCELLED rows of them included, because they re-check state. The policy pause's cancel at `control-plane.server.ts:1336-1344` cancels by policy and is not one of these lists.

THROTTLED and 429 must not use up attempts, because 1, 2, 4, 8 s backoff dead-letters in about 15 s: reschedule from `Retry-After` or `throttleStatus` with `maxAttempts + 1`, and never lower `attempts`, because the claim inserts the `(jobId, attempt)` row of `SyncAttempt`. Dead-lettered work keeps its dirty row and retries after 15 minutes or at the next delivery or sweep. A daily variant-creation 429 is a pause with a visible "continues tomorrow". Docs disagree on that limit (50,000 and 1,000 a day, or 500,000 and 10,000), so treat any such 429 as a pause.

`shopifyRequest` gains `lane: "stock" | "catalog"`, keeps `currentlyAvailable`, `maximumAvailable` and `restoreRate` per shop, and makes the catalog lane wait while `currentlyAvailable` minus the document's requested cost is under 30% of maximum, so the stock lane always has room. A call needs its whole requested cost available before it runs, and `SyncPilotProductSet` requests a large fixed cost even for one variant (estimated about 670 points, to be measured by T15), so its response's page sizes are variables set to the product's real counts.

**Fixes this absorbs from WP04.** `cancelJob`, `disconnectStore`, `revokeInstallation` and the fenced `failJob` return close their snapshot, attempt and run. `requirePaused` ignores read-only jobs, and also refuses unless `PairAutomation` is OFF or PAUSED. `importedState` uses the last completed import. `CatalogSnapshot` is purged, keeping the last 3 per shop. `VARIANTS_QUERY` and `RESOURCES_QUERY` move from `barcode` to `barcodes`.

## 7. Data model and migrations

Forward only, additive, four migrations after the sign-in work and any migration WPSA2 or WPMA adds, in this order. Package 1 adds the first three, package 7 the fourth. Prisma cannot express partial indexes or CHECKs, so they go in `migration.sql` by hand, as `AutomaticConsent_one_active_policy` does. Test each upgrade from a database at `e80aefd` holding rows; its schema is the same as `d64587f`'s. No column is dropped: unused columns stay until a reviewed cleanup. `gen_random_uuid()` is available (compose runs PostgreSQL 17). A time compared with database times takes the database-clock default `@default(dbgenerated("timezone('UTC'::text, clock_timestamp())"))`, never `@default(now())`, which the simulated clock of section 13 cannot move.

**`*_webhook_signal_fields`**
```prisma
// WebhookEvent gains
locationGid     String?
signedUpdatedAt DateTime?
catalogHash     String?
stockHash       String?
outcome         String?
// WebhookEvent.receivedAt (schema.prisma:190) changes its default to the database clock
```
```sql
ALTER TABLE "WebhookEvent" ALTER COLUMN "receivedAt" SET DEFAULT timezone('UTC'::text, clock_timestamp());
-- Settle refresh work the old path left queued; afterwards an unknown operation would dead-letter it.
UPDATE "CatalogSnapshot" s SET "status" = 'FAILED', "lastError" = 'SUPERSEDED'
  WHERE s."status" = 'RUNNING' AND EXISTS (SELECT 1 FROM "SyncJob" j WHERE j."operation" = 'WEBHOOK_REFRESH'
    AND j."status" IN ('PENDING','RETRY','RUNNING','PROCESSING') AND j."payload"->>'snapshotId' = s."id");
UPDATE "WebhookEvent" e SET "status" = 'IGNORED', "outcome" = 'SUPERSEDED', "processedAt" = timezone('UTC'::text, clock_timestamp())
  WHERE e."status" = 'DISPATCHED' AND EXISTS (SELECT 1 FROM "SyncJob" j WHERE j."operation" = 'WEBHOOK_REFRESH'
    AND j."eventId" = e."id" AND j."status" IN ('PENDING','RETRY','RUNNING','PROCESSING'));
UPDATE "SyncJob" SET "status" = 'CANCELLED', "lastError" = 'SUPERSEDED', "leaseUntil" = NULL, "leaseOwner" = NULL
  WHERE "operation" = 'WEBHOOK_REFRESH' AND "status" IN ('PENDING','RETRY','RUNNING','PROCESSING');
```
The three updates run in this order, because the first two find their rows through the jobs the third cancels. A refresh job keeps its `snapshotId` in `payload` (`sync-engine.server.ts:1275-1288`).

**`*_stock_lane`**
```prisma
model PairAutomation {
  id              String    @id @default(cuid())
  workspaceId     String
  storePairId     String    @unique
  status          String    @default("OFF")    // OFF OBSERVING ON PAUSED
  pausedFrom      String?                      // OBSERVING or ON: where Resume returns
  pauseReason     String?                      // OWNER SCOPE UNINSTALL OWNER_ENDED RESTORE
  stockStop       String?                      // MANY_SMALL_EDITS
  stockStopSide   String?                      // A or B: the side whose edits set the stop (4.5)
  needsRebaseline Boolean   @default(false)
  originSide      String?                      // A or B: the first copy's origin, and the only tie-break side
  targetMode      String    @default("MIRROR") // MIRROR or CLAMP, chosen at switch-on from T5
  deleteAtoB      Json?                        // {by, at}: deletes in A reach B
  deleteBtoA      Json?
  limits          Json
  publicationMap  Json      @default("{}")     // {"A": [publication ids], "B": [...]}: the chosen ones (5.2 step 3)
  holds           Json      @default("{}")     // guard holds and allowances per kind:side
  trialTag        String?
  graceMinutes    Int       @default(10)
  previewId       String?
  turnedOnBy      String?                      // shop:userId, re-checked as assertApprover does
  turnedOnAt      DateTime?
  pausedAt        DateTime?
  recoveryUntil   DateTime?
  manualUntil     DateTime?                    // the pair's manual window (section 9)
  lastManual      Json?                        // {startedAt, finishedAt, changed, failed, waiting}
  sweepState      Json      @default("{}")
  createdAt       DateTime  @default(now())
  updatedAt       DateTime  @updatedAt
  @@index([status])
}

model StockKey {
  id                String    @id @default(cuid())
  workspaceId       String
  storePairId       String
  variantMappingId  String
  locationMappingId String
  state             String    @default("SEEDING") // SEEDING SEED_BLOCKED ACTIVE RETIRED
  seedSide          String?                       // X in 4.4; null when no side wins
  seedKnownOther    Int?                          // 4.4: a number, or null to take Y's number at seed
  agreed            Int?
  oversold          Boolean   @default(false)
  rebaselineFrom    String?                       // A or B while a re-baseline waits (4.5)
  manualUntil       DateTime?                     // this key's owner window (4.5)
  settledAt         DateTime?                     // first time both sides' seen equalled target (4.4 Publishing)
  wakeAt            DateTime?
  leaseOwner        String?
  leaseUntil        DateTime?
  createdAt         DateTime  @default(now())
  updatedAt         DateTime  @updatedAt
  sides             StockKeySide[]
  @@index([variantMappingId, locationMappingId])
  @@index([storePairId, state])
}

model StockKeySide {
  id                 String    @id @default(cuid())
  stockKeyId         String
  side               String    // A or B
  shopDomain         String
  itemGid            String
  locationGid        String
  retiredAt          DateTime?
  seen               Int?
  seenCommitted      Int       @default(0)
  lastRead           Int?
  status             String    @default("OK") // OK UNTRACKED NOT_STOCKED LOCATION_INACTIVE GONE HELD_LARGE HELD_RUNAWAY HELD_BASELINE LEDGER_INCONSISTENT BLOCKED_<code>
  needsAnchor        Boolean   @default(false)
  needRead           Boolean   @default(false)
  forceAccept        Boolean   @default(false)
  epoch              Int       @default(0)
  openOpId           String?
  signalSeq          BigInt    @default(0)
  readSeq            BigInt    @default(0)
  lastSignal         String?   // WEBHOOK SWEEP VERIFY RECOVERY OWNER: who last raised signalSeq
  signalUpdatedAt    DateTime?
  readAt             DateTime?
  readNotBefore      DateTime?
  writeNotBefore     DateTime?
  sweptAt            DateTime?
  refusedRun         Int       @default(0)
  staleTries         Int       @default(0)
  lookedAt           Int?
  largeSince         DateTime?
  largeDelta         Int?
  lastLargeAt        DateTime?
  lastLargeDelta     Int?
  heldDelta          Int?      // the edit part of a held change, kept until the anchor after a Reject (4.2 Observe 7, 4.5)
  putBack            Boolean   @default(false) // "Put them back": the side's next read rejects a non-order change (4.5)
  lastEditAt         DateTime? // last edit-labelled change, for the many-small-edits stop
  editWindowStart    DateTime?
  editCount          Int       @default(0)
  lastWriteFrom      Int?
  lastWriteAt        DateTime?
  lastWriteCreatedAt DateTime?
  bothOutUntil       DateTime?
  stockKey           StockKey  @relation(fields: [stockKeyId], references: [id], onDelete: Cascade)
  @@unique([stockKeyId, side])
  @@index([shopDomain, sweptAt])
  @@index([shopDomain, lastEditAt])
}

model StockOp {
  id              String    @id                  // UUID: also the idempotency key
  workspaceId     String
  stockKeyId      String
  side            String
  shopDomain      String
  fromQty         Int
  toQty           Int
  delta           Int
  requestJson     String                         // text, resent byte for byte
  status          String                         // SENT APPLIED REFUSED FAILED AMBIGUOUS ASSUMED_APPLIED ASSUMED_NOT_APPLIED
  origin          String    @default("AUTOMATIC") // AUTOMATIC or OWNER: the trigger the write ran under
  firstSentAt     DateTime
  lastSentAt      DateTime?
  nextAttemptAt   DateTime?
  attempts        Int       @default(1)
  failedAnswers   Int       @default(0)            // ADJUST_QUANTITIES_FAILED answers so far (4.2 RECORD)
  concurrentSince DateTime?
  groupGid        String?
  groupCreatedAt  DateTime?
  lastErrorCode   String?
  resolvedAt      DateTime?
  resolvedBy      String?
  @@index([stockKeyId, status])
  @@index([workspaceId, resolvedAt])
}

model StockEvent {   // the client's stock log; echoes write nothing, so volume follows real changes
  id          String   @id @default(cuid())
  workspaceId String
  stockKeyId  String
  at          DateTime @default(dbgenerated("timezone('UTC'::text, clock_timestamp())"))
  kind        String   // SEED ANCHOR OBSERVED_ORDER OBSERVED_EDIT APPLIED REFUSED FAILED OVERSOLD AMBIGUOUS HELD ACCEPTED REJECTED MANUAL REBASELINE SKIPPED BOTH_INVALID WOULD_WRITE CHECKPOINT
  side        String?
  storeBefore Int?
  storeAfter  Int?
  delta       Int?
  agreedAfter Int?
  source      String?  // the side's lastSignal, or MANUAL for a person's action
  opId        String?
  actor       String?
  note        String?
  @@index([stockKeyId, at])
  @@index([workspaceId, at])
}

model ShopStockHealth {
  shopDomain        String    @id
  failures          Int       @default(0)
  nextTryAt         DateTime?
  state             String    @default("OK") // OK BACKOFF AUTH_LOST
  lastOkAt          DateTime?
  lastFailedAt      DateTime?
  refreshLeaseUntil DateTime? // used only if WPSA2's refresh lock is absent (section 6)
}
```
```sql
CREATE UNIQUE INDEX "StockKeySide_live_level" ON "StockKeySide"("shopDomain","itemGid","locationGid") WHERE "retiredAt" IS NULL;
CREATE UNIQUE INDEX "StockKey_live" ON "StockKey"("variantMappingId","locationMappingId") WHERE "state" <> 'RETIRED';
CREATE INDEX "StockKey_due" ON "StockKey"("agreed","wakeAt") WHERE "wakeAt" IS NOT NULL;
CREATE UNIQUE INDEX "StockOp_one_open" ON "StockOp"("stockKeyId","side") WHERE "status" IN ('SENT','AMBIGUOUS');
```
`StockKey_live` lets a retired key and its replacement share one `VariantMapping` and `LocationMapping` pair, which re-created variants and Keep it need while RETIRED keys are kept for 90 days. `StockKey_due` has no state filter, because SEEDING, SEED_BLOCKED, ACTIVE and RETIRED keys with an open op all wake.

**`*_product_links`**
```prisma
// ProductMapping: rows this design writes have source columns = side A. Older rows and rows from the old saveMapping can be reversed: read every row through sidesOf (section 4).
sourceProductGid String?  // now nullable
targetProductGid String?  // now nullable
linkKey          String   @unique   // backfill gen_random_uuid()::text
state            String   @default("ACTIVE") // QUEUED COPYING ACTIVE FAILED DELETE_WAIT DELETING DELETED DELETE_HELD UNLINKED EXCLUDED ABANDONED HELD
originSide       String?  // the store this link's product came from (5.1 table); never a tie-break
createdBy        String   @default("MANUAL") // FIRST_COPY NEW_PRODUCT MANUAL; Keep it and Restore reuse the link
copyRound        Int      @default(0)        // +1 for every new copy round on the link (section 6 keys)
tagBase          Json?                       // the one tag base shared by both sides (5.4)
copyStartedAt    DateTime?
copySentAt       DateTime?
holdReason       String?                     // why HELD or EXCLUDED (TRIAL and LEFT_ALONE included); TURNED_OFF on rows Turn off made UNLINKED or ABANDONED; cleared when a row is reused
lastError        String?
deleteDueAt      DateTime?
deletedSide      String?
deleteGatesOpenAtSeen Boolean?               // both delete gates open when the delete was seen (5.5 stage 1)
retiredGids      Json?
firstCopyRunId   String?

// VariantMapping gains. Backfill productMappingId by joining VariantSnapshot.productGid; rows that do not resolve stay null and show on Mappings.
productMappingId String?
state            String   @default("ACTIVE") // ACTIVE REMOVED DELETE_HELD (5.4 Variants step 4)
baseA            Json?
baseB            Json?
lastCopy         Json?
@@index([sourceShopDomain, sourceInventoryGid])
@@index([targetShopDomain, targetInventoryGid])
@@index([productMappingId])

// SyncJob gains
lane   Int     @default(1)
linkId String?
@@index([status, lane, availableAt])

model LinkSide {
  id                    String    @id @default(cuid())
  productMappingId      String
  side                  String
  shopDomain            String
  base                  Json?                  // this side's values in its own form, mediaOrder included
  baseVersion           Int       @default(0)  // the fence (5.4)
  lastReadUpdatedAt     DateTime?
  lastWriteUpdatedAt    DateTime?
  lastDeliveryUpdatedAt DateTime?              // newest signed updated_at stored for this side
  lastCatalogHash       String?
  lastStockHash         String?
  mediaJobId            String?                // a productReorderMedia job not yet done (5.4)
  rejected              Json      @default("{}")
  @@unique([productMappingId, side])
}

model MediaLink {
  id               String    @id @default(cuid())
  productMappingId String
  gidA             String?
  gidB             String?
  state            String    @default("ACTIVE") // ACTIVE ADDING REMOVED FAILED SKIPPED
  altA             String?
  altB             String?
  stampA           Json?
  stampB           Json?
  mediaType        String?
  lastErrorCode    String?                     // Shopify's code, or TIMEOUT after 30 minutes in ADDING (5.2 step 6 i)
  @@unique([productMappingId, gidA])
  @@unique([productMappingId, gidB])
}

model WriteIntent {
  id               String    @id @default(cuid())
  productMappingId String
  side             String
  shopDomain       String
  kind             String    // COPY FIELDS VARIANTS STRUCTURE MEDIA DELETE
  sent             Json
  previousBase     Json?
  jobId            String?
  operationId      String?
  status           String    @default("PENDING") // PENDING APPLIED NOT_APPLIED
  startedAt        DateTime  @default(dbgenerated("timezone('UTC'::text, clock_timestamp())"))
  resolvedAt       DateTime?
  @@index([productMappingId, status])
}

model DirtyResource {
  id               String   @id @default(cuid())
  workspaceId      String
  shopDomain       String
  kind             String   @default("PRODUCT")
  gid              String
  productMappingId String?
  version          BigInt   @default(0)
  processedVersion BigInt   @default(0)
  queuedVersion    BigInt   @default(0)
  firstSeenAt      DateTime
  lastSeenAt       DateTime
  nextRunAt        DateTime
  source           String   @default("WEBHOOK")
  @@unique([shopDomain, kind, gid])
  @@index([nextRunAt])
}

model SkuClaim {
  workspaceId      String
  sku              String
  productMappingId String
  originShop       String   // the store the claiming link copies from (5.1 table)
  createdAt        DateTime @default(now())
  @@id([workspaceId, sku, productMappingId])
  @@index([workspaceId, sku])
}

model GuardCounter {
  workspaceId String
  kind        String
  side        String
  bucketStart DateTime
  count       Int      @default(0)
  @@id([workspaceId, kind, side, bucketStart])
}

model FirstCopyRun {
  id          String    @id @default(cuid())
  workspaceId String
  originShop  String
  targetShop  String
  previewId   String?
  status      String    @default("RUNNING") // RUNNING COMPLETED PARTIAL
  counts      Json      @default("{}")      // figures, and the feed's cursor and feedDoneAt (5.2 steps 5 and 8)
  startedBy   String
  startedAt   DateTime  @default(dbgenerated("timezone('UTC'::text, clock_timestamp())"))
  finishedAt  DateTime?
  lastError   String?
}
```
```sql
ALTER TABLE "ProductMapping" ADD CONSTRAINT "ProductMapping_gids_set" CHECK (("sourceProductGid" IS NOT NULL OR "targetProductGid" IS NOT NULL) AND ("state" NOT IN ('ACTIVE','DELETE_WAIT','DELETING','DELETE_HELD','DELETED','UNLINKED') OR ("sourceProductGid" IS NOT NULL AND "targetProductGid" IS NOT NULL)));
CREATE UNIQUE INDEX "SyncJob_one_running_link" ON "SyncJob"("linkId") WHERE "status" = 'RUNNING' AND "linkId" IS NOT NULL;
CREATE INDEX "SyncConflict_code" ON "SyncConflict"("workspaceId","code","createdAt");
```
The CHECK lets QUEUED, COPYING, FAILED, HELD, EXCLUDED and ABANDONED rows hold one GID, which 5.2 and 5.3 reach, and asks for both GIDs everywhere else. The existing unique indexes `ProductMapping_source_target_unique` and `ProductMapping_target_source_unique` (`schema.prisma:137-138`) stay; a null GID never collides in them.

Rows that exist before the upgrade keep state ACTIVE, so the old path still sees them. A link with no `LinkSide` is not linked yet: intake answers IGNORED, outcome NOT_LINKED, and `PRODUCT_PASS` refuses it. Start and Watch only list such links with the count of fields that differ; the owner picks the winner per 5.1 item 4, and the link transaction then writes `LinkSide` and opens keys SEEDING (4.4).

`mappings()`, which sync reads, filters to ACTIVE. `getMappings`, which the Mappings page reads, lists every state with its name. `SyncConflict` gets no column. New codes: AUTO_OVERWRITE (status RESOLVED, `resolvedAt` set at insert), READ_BACK_DIFFERS and DUPLICATE_SKU (both inserted RESOLVED, as information only, and shown in Activity), FIELD_REJECTED, SKU_AMBIGUOUS, DUPLICATE_SKU_CROSS, HANDLE_TAKEN, STRUCTURE_HOLD, MEDIA_FAILED, MEDIA_PAIRING, LOOP_SUSPECTED, ORPHAN_MARKER, COPY_MAYBE_DELETED, STOCK_HELD, STOCK_AMBIGUOUS, STOCK_STUCK, STOCK_BOTH_INVALID. Needs a look also reads these states directly, with no `SyncConflict` row: side statuses HELD_BASELINE, BLOCKED_* and LEDGER_INCONSISTENT; key state SEED_BLOCKED and the `oversold` flag; link states FAILED, EXCLUDED and DELETE_HELD; `VariantMapping` rows in DELETE_HELD; a set `stockStop`; entries in `PairAutomation.holds`. `sourceValue` is side A, `targetValue` side B. RESOLVED rows are not counted as needing attention by `getOverview`.

**`*_product_archive`**
```prisma
model ProductArchive {
  id               String    @id @default(cuid())
  workspaceId      String
  productMappingId String
  linkKey          String
  deletedFromShop  String
  survivorShop     String?
  seenAt           DateTime
  dueAt            DateTime?
  appliedAt        DateTime?
  status           String    @default("WAITING") // WAITING SAVED APPLIED KEPT BOTH_GONE HELD (the link is DELETE_HELD) CANCELLED (the product existed after all, or Turn off dropped the delete)
  lastCopy         Json?     // text fields, variants, and each image's URL, alt and position
  otherSideBase    Json?
  editedSinceBase  Json?
  @@index([workspaceId, seenAt])
}
```
Read only through workspace-scoped actions (section 9). No image bytes are stored (5.5 stage 4).

Relations: `LinkSide`, `MediaLink`, `WriteIntent` and `VariantMapping.productMappingId` reference `ProductMapping` with `onDelete: Cascade`. `StockKey` and `PairAutomation` hold plain ids like `StockPool` does, because Workspace relations are `onDelete: Restrict` and erasure deletes them explicitly.

**Privacy and retention.** Add every new table by hand to the explicit list in `privacy.server.ts:168-196`, before the mapping deletes, because Workspace relations use `onDelete: Restrict`. They hold product data and no customer data. Each is emptied one way:
- By workspace: `PairAutomation`, `StockKey`, `StockOp`, `StockEvent`, `DirtyResource`, `SkuClaim`, `GuardCounter`, `FirstCopyRun`, `ProductArchive`.
- By shop: `ShopStockHealth`.
- By cascade: `StockKeySide` from `StockKey`; `LinkSide`, `MediaLink` and `WriteIntent` from `ProductMapping`.

A test walks `Prisma.dmmf.datamodel.models` and fails on any model it does not expect to be emptied. Erasure runs in one 30 s Serializable transaction today, so `StockEvent` and closed `StockOp` rows are deleted in batches of 1,000 before it, tested with 100,000 events.

Mechanical rows are purged regardless of the retention opt-in, because they are not history. A new SYNC_PURGE maintenance stage deletes them in batches of 1,000: `WriteIntent` 7 days after resolving, `DirtyResource` at `processedVersion` for 7 days, `GuardCounter` after 2 days, `CatalogSnapshot` keeping the last 3 per shop, `WebhookEvent` PROCESSED and IGNORED rows after 30 days, jobs of the new operations after 30 days, `ProductArchive` after 1 year. Under the existing retention setting: `StockEvent` keep at least 90 days and write a CHECKPOINT row first, so the sum check still works; closed `StockOp` 30 days, never under 48 hours and never open ops; RETIRED keys 90 days, and only when no op is open; AUTO_OVERWRITE rows follow RESOLVED conflicts, by the `resolvedAt` set at insert; SWITCH_ON `SyncPreview` rows join the existing preview purge once past expiry. `ProductArchive` is excluded from history retention. Update the wording in `app/routes/privacy.tsx` to match.

## 8. Shopify operations and scopes

All operations are in Appendix A. `C:\Users\trust\AppData\Local\Temp\claude\fe8ed4b0306e6d3d\6c2a2297-f2ff-4fa8-b179-a2b2fe36c121\scratchpad\as-design\wpas-check\wpas-ops.graphql` holds the set before version 2; Appendix A supersedes it. Every operation passed the dev MCP validator against 2026-10 on 2026-11-08: all 46 were run again after the checks of version 2, and the round 2 checks' new or changed ones (`SyncPilotSwitchOnLocations`, `SyncPilotPublications`, `SyncPilotPreviewProducts`, `SyncPilotStructureRewrite`) the same day. Appendix A now holds 47, after `SyncPilotDefinePairId` was dropped. That is parsing only; none has run on a store. Add them to `app/domain/sync-operations.ts`, and update `docs/SHOPIFY_CONTRACTS.md`.

Why these:
- `inventoryAdjustQuantities`, not `inventorySetQuantities`: docs reserve set for a source of truth, and set lists `INVALID_QUANTITY_NEGATIVE` while adjust's enum has no negative code and a doc sample goes from 1 by -4. A delta cannot erase a sale. The existing `INVENTORY_SET` stays only in the old preview path.
- `quantityAfterChange` is null in doc samples, so never read a number from the response.
- `productUpdate` and `productVariantsBulkUpdate` for fields: they never replace lists. `productSet` only to create, and for the deliberate "Use store A's" or "Use store B's" structure rewrite, which sends every variant id from a read just before. Never `metafields` on an update.
- `productSet`, `productUpdate` and `productDelete` are not documented as idempotent, so certainty comes from the custom ID and reads.
- `reason` is always `correction`, because the cause is unknown. Each store's inventory history fills with these lines.
- `productReorderMedia` runs asynchronously and returns only a job, polled with `job(id:)` (https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/productReorderMedia).

**Scope line, for the project owner to set in each store's TOML and in `.env.example`, `docker-compose.production.yml` and the deploy examples:**
```
read_products,write_products,read_inventory,write_inventory,read_locations,write_files,read_publications,write_publications
```
- `write_files`: `fileUpdate` to remove an image or edit alt, and `fileDelete` for a FAILED image the app added (the `fileDelete` page: "Requires write_files access scope"). Whether `productSet.files` also needs it is contract test T9.
- `read_publications`, `write_publications`: `publications` and `publishablePublish`. Could be dropped only if every target publication has `autoPublish` on and `productSet` honours it, which is unconfirmed.
- Stock needs no new scope. Not needed: `read_orders`, protected customer data, `write_locations`, `read_files`, `read_users`.
- The validator's `read_markets_home` on Location is an either-or with `read_locations` and `read_inventory`.

A scope change needs each store's approval and pauses authority by design, so bundle it once.

**TOML, for the project owner, in each store's app (WPMA's `deploy/shopify.app.store.toml.example` gets the same):**
```toml
[[webhooks.subscriptions]]
topics = ["inventory_items/update"]
uri = "/webhooks/inventory/items/update"

[product.metafields.app.sync_id]
name = "SyncPilot link id"
type = "id"
```
`id` types are unique automatically. Look the definition up by owner type, namespace and key, never by a stored definition ID, because IDs change across a reinstall. The app never creates the definition itself, so no write runs outside writing mode: if it is missing, 5.2 step 1 refuses Watch only and Start, and the project owner fixes the TOML. T7's fallback type is set there too, because TOML supports `capabilities.unique_values`.

**Exact limits to respect.** One query may request at most 1000 points, so nested connections are split: `variants` pages near 50, `media` 50, levels read separately, 100 item ids per stock read. 2048 variants per product and 3 options; the rate-limit page says array inputs max 250, so products over 250 variants are excluded until tested. A variant accepts up to 20 barcodes. `productsCount` and `productVariantsCount` stop at 10,000 unless called with `limit: null` (https://shopify.dev/docs/api/admin-graphql/2026-10/queries/productsCount). Image limits: 20 MB, 4472 x 4472, 20 MP, aspect 100:1 to 1:100, PNG, GIF, JPEG, WEBP, HEIC. Webhooks: 1 s to connect, 5 s overall, 8 retries over 4 hours, up to a day late, no order, first 100 variants in the body.

## 9. Operator controls and dashboard

All actions are owner only (`requireOwner`, CSRF from WPSA) and workspace scoped: `requireWorkspace(actor)` first, then every id is looked up with that `workspaceId`, as `resolveConflict` does today. Tables with no workspace column are reached only through a parent row that has one. Actions need the Shopify account owner of either store in the pair; on the real stores that is the client. Staff roles stay postponed.

**Turning on, once, `/app/automatic-sync`, rebuilt in place.** Steps: store and scope checks; origin, with the refusal while the other store has products that no link holds (5.2 step 2); location map (link to the existing page, which works before any import, 5.2 step 1, or the one-click proposal of 5.2 step 3); publications, pre-selected by name (5.2 step 3); preview; links made by hand and their winners; the delete confirmation for deletes that reach the copy store (from package 7); limits with defaults; `targetMode` from T5's result; optional trial tag; the two statements to tick (5.2 step 3); Watch only or Start. There is no expiry, no lifetime budget, no per-change approval. New links do not stop it. `assertApprover`'s check runs against `turnedOnBy` before every write.

**Watch only**, a button on `/app/automatic-sync` after the store checks and the location map, offered only while the pair is OFF: status OBSERVING, needs no switch. In OBSERVING an unknown GID runs 5.3 steps 1 to 6 as reads only and writes nothing: it logs WOULD_COPY, or WOULD_EXCLUDE with the reason, and writes no link, claim or guard unit. Start moves OBSERVING to ON and takes baselines again (5.2 step 4). Pause records `pausedFrom`; Resume returns to it.

Delete approval: two separate confirmations, each naming both shop domains and which one is the origin, never side letters alone, because side A is whichever store started pairing (`control-plane.server.ts:460`) and need not be the client's Store A: "deleting in <origin> deletes in <copy store>" and "deleting in <copy store> deletes in <origin>". Recommended: each from an owner signed in to the store that would lose products. The client asked for deletes to cross both ways. The project owner approved deletes from the client's Store A (the store with products, the origin) to Store B on 2026-11-07; deletes that reach the origin wait for the project owner's explicit confirmation at go-live, and no question goes to the client (section 16, question 7). So the switch-on page offers only the first confirmation, and the dashboard offers the second with the note that the project owner confirms it at go-live (section 14). In the app both directions start unapproved. A direction without approval sends its deletes to DELETE_HELD (5.5). **Approve a delete direction**: owner only, audited, available after switch-on as well as during it. **Withdraw a delete direction**: owner only, audited, clears that approval; stage 3's re-read then holds that direction's waiting deletes as DELETE_HELD, and its variant removals are held the same way. Turn off clears both approvals.

**Modes.** OBSERVING: reads run, passes stop right before the mutation and record WOULD_WRITE in Activity; an unknown GID logs WOULD_COPY or WOULD_EXCLUDE; bases do not move. For stock, Observe runs in full as a shadow ledger and nothing is sent: the write step logs each distinct would-be move once (4.2 Write), seeds run without activating (4.4), and holds and stops are logged, not applied (4.2 Observe 8). It gives real delivery rates per topic and spec 6.6's "start dry-run". At turn-on the baseline is taken again (5.2 step 4), not weeks of shadow numbers.

**Run mode and writing mode.** A stock key or a job (section 6) is claimed only in run mode: the first matching row below gives its lane reads or more for it. That is OBSERVING, every ON row whose lane does not say "No claims" (switches off and a store unreachable included), and the manual row for the keys and jobs a window covers. A write also needs writing mode: status ON with `AUTOMATIC_SYNC_ENABLED` on (trigger automatic), or, with status ON or paused by the owner, a window that covers the key or job (trigger owner). Paused by the owner means PAUSED with `pauseReason` OWNER and `pausedFrom` ON; a pair paused from OBSERVING has no writing mode. A window is the pair's `manualUntil` (Sync now), a key's `manualUntil` (4.5), a RUNNING `FirstCopyRun` on an ON pair, for at most 6 hours after its feed finishes (5.2 step 8), or, for a job, the job itself when it carries trigger owner (section 6). Pause clears every `manualUntil`, and while the pair is paused a job carrying trigger owner runs only when its `ownerAt` is after `pausedAt`, so nothing started before a Pause writes during it. A write also needs the switches its kind needs (section 10). OBSERVING never writes. In run mode without writing mode, work stops right before the mutation and logs WOULD_WRITE (4.2 Write, section 6 Jobs).

Rows are checked top to bottom; the first that matches decides the lanes and the status line. One rule comes before every row: while `stockStop` or `needsRebaseline` is set, no stock key is claimed or seeded, owner windows included, and only the stop's choices (4.5) or Resume's re-baseline clear them.

| `PairAutomation` | Switches | Stock lane | Product lane | Dashboard |
|---|---|---|---|---|
| OFF | any | Off | Off | "Off" |
| Not OFF, worker heartbeat older than 2 minutes | any | Nothing runs | Nothing runs | "Not syncing: the worker has stopped" |
| OBSERVING | any | Reads, logs each distinct would-be move once | Reads, stops before each mutation and logs WOULD_WRITE; an unknown GID logs WOULD_COPY or WOULD_EXCLUDE | "Watching only" |
| ON, `stockStop` set or `needsRebaseline` | any | No claims | As the next matching row gives it, except kinds held in `holds` | "Stopped: ..." with its choices |
| ON | SYNC off, or INVENTORY off | Reads, logs only | SYNC off: no product job is claimed, dirty rows wait. INVENTORY off: runs; a tracking change is left out of its write and waits like a held kind (section 11) | "Writes are off on the server" |
| ON, a store unreachable | all three on | The other store's reads run; writes to it wait | Work touching that store waits | "Waiting for store B, last read 14:02" |
| ON, a guard hold open | all three on | Runs | Runs, except the held kind | "On, except prices from store A: held, see below" |
| ON | all three on | Runs, trigger automatic | Runs, trigger automatic | "On, syncing both ways", with ", deletes off" while `PRODUCT_DELETE_ENABLED` or a direction's approval is missing |
| ON, or paused by the owner | AUTOMATIC off or paused, and a window open (above) | Keys a window covers run, trigger owner | Jobs carrying trigger owner run | "Manual sync running"; when paused, "..., automatic stays paused" |
| ON | AUTOMATIC off, no window | No claims, signals wait | Dirty rows wait, no automatic job is scheduled or claimed | "Manual only: Automatic is off on the server" |
| PAUSED | any | No claims, signals wait | Dirty rows wait, no job is claimed | "Paused by you", or the reason |

**Pause and Resume.** Pause takes effect before the next mutation, because gates are re-read there. A mutation already sent finishes and is recorded. Queued work is not cancelled, consent is not revoked. Pause, from OBSERVING or ON only, records `pausedFrom`, `pauseReason` OWNER and `pausedAt`, and clears `manualUntil` on the pair and on every key of the pair. Resume returns to `pausedFrom`, refuses while it is empty, needs no new preview, and sets `turnedOnBy` to the owner who resumes. While `needsRebaseline` is set, Resume first asks how the stock numbers stand (4.7): after pairing again, "Count changes in both stores" is the default, and "Use store A's numbers" or "Use store B's numbers" applies Re-baseline to every live key (4.5); after a restore only those two are offered. Then the recovery window runs. Pause also covers delivery-driven and sweep work, unlike today's pause, which ignores jobs with an empty policy. Pause alone skips `proveLive`, since it can only reduce what runs; the session, same-origin, rate limit, `requireOwner` and audit checks still apply. During a pause, change stock in one store only: a person who types the same fix into both stores during a pause is counted twice, and Set both corrects it. Help says so.

**Manual sync, the client's option.** "Sync now": `manualUntil = now + 6 h` (a cap, starting value), signal every stock side, run the hourly-style product sweep and then passes, writes included, no plan to approve, under the stops. Needs `SYNC_WRITE_ENABLED`, and `INVENTORY_WRITE_ENABLED` for stock. Works with AUTOMATIC off, and while paused by the owner (run mode, above), in which case automatic stays paused. Refused while OFF or OBSERVING, under any other pause, and while `needsRebaseline`. Under a stock stop it runs products only, and stock waits for the stop's choice. The window closes when the sweep has finished, no stock side is dirty or has a write due, and no job carrying trigger owner is pending, or at the cap. The dashboard then shows "Last manual sync: finished at T, N changed, M failed" or "not finished, K waiting", from `PairAutomation.lastManual`. "Sync this product": one pass plus its keys, each key with its own 10-minute window and the pass carrying trigger owner; it never opens the pair's window. While a `FirstCopyRun` is RUNNING on an ON pair, the lane treats the pair's manual window as open. The old import, dry run and approve flow leaves the normal path.

**Turn off**, owner only, audited, pair must be PAUSED. Refused while any `StockOp` of the pair is SENT or AMBIGUOUS, any product job of the pair is RUNNING, or any link is DELETING: the screen shows how many, offers Landed and Did not land where 4.3 allows them, and past 23 h also on an op whose store cannot be read, and otherwise says to resume until they settle, because a paused or OFF pair never resolves them. In one transaction:
- Links in QUEUED, COPYING, ACTIVE, FAILED, HELD, DELETE_WAIT and DELETE_HELD, and EXCLUDED with reason TRIAL, become UNLINKED when they hold both GIDs and ABANDONED when they hold one, both with `holdReason` TURNED_OFF, so they differ from links a person stopped by hand. UNLINKED, ABANDONED and DELETED rows, and rows EXCLUDED for their kind, keep their state and reason.
- Every key is RETIRED with its sides' `retiredAt`. Pending deletes are dropped and logged, and their archive rows become CANCELLED.
- Every PENDING or RETRY job of the pair except `SWITCH_ON_PREVIEW` is cancelled, and every dirty row is marked processed. OPEN `SyncConflict` rows of the pair are resolved with reason TURNED_OFF. A RUNNING `FirstCopyRun` becomes PARTIAL.
- `needsRebaseline`, `stockStop`, `stockStopSide`, every side's `putBack`, `recoveryUntil`, `manualUntil`, `holds`, `trialTag`, `turnedOnBy` and both delete approvals are cleared. `PairAutomation.status = OFF`, and `originSide` is kept.

It writes nothing to either store. Afterwards a person may delete copies by hand and nothing follows. A later Start relinks or reuses these rows (5.2 steps 2 and 5) and asks for the delete approvals again. Help and the switch-on screen say: "To remove copies, Turn off first. While the pair is on or paused, deleting a copy deletes the original once deletes are on."

**Dashboard `/app`.**
- Status line, one of the table above, or "Copying: 412 of 1,300 products, about 25 minutes left", or "Stopped: 64 products were deleted in store A within an hour. Nothing was deleted in store B". After a run: "First copy finished: 1,250 of 1,300 copied, 50 failed, 12 excluded", with Retry failed, shown until no link is FAILED.
- Buttons: Pause or Resume, Sync now, Turn off. While a stock stop or a product guard hold is open, its choices: for stock "These are real" and "Put them back" (4.5); for products the section 11 choices (Let these through, Undo, Restore, Ignore, Leave it stopped). While a first copy has FAILED links: Retry failed. After switch-on: Approve a delete direction, for each direction not yet approved, and Withdraw a delete direction.
- Health: last change synced each way, waiting count, worker heartbeat, stores connected, "B not read since" when unreachable, last sweeps. Deployment switches shown read-only: "Writes", "Stock writes", "Automatic", "Deletes", "set on the server".
- Today: copied, updated, deleted, overwritten, failed, by direction.
- Needs a look: OPEN `SyncConflict` rows, plus open entries in `PairAutomation.holds`, a set `stockStop`, keys with `oversold`, SEED_BLOCKED keys, BLOCKED_*, HELD_BASELINE and LEDGER_INCONSISTENT sides, FAILED, EXCLUDED and DELETE_HELD links, and DELETE_HELD variant rows, each in plain words with its actions (table below). Each action changes the link, key or side first and resolves the row, if there is one, in the same transaction; `resolveConflict` is not reused, because today it only marks a row RESOLVED with KEEP_TARGET or RETRY (`control-plane.server.ts:1688-1733`).
- Waiting to delete: product, store, countdown, Keep it.
- Overwritten values: field, both values, both times, winner, landed. From AUTO_OVERWRITE rows. The times are Shopify's `updatedAt`, so the winner is a best effort.
- Recent errors: failed and dead-lettered jobs, stock sides in BLOCKED_*, shops in BACKOFF or AUTH_LOST, each with its action.

| Code or state | Words | Actions |
|---|---|---|
| HELD_LARGE, HELD_RUNAWAY | Large change held | Set both (first when both stores moved the same way), Accept, Reject, in bulk |
| HELD_BASELINE | The stores show different numbers for a newly linked item | Use A's, Use B's, Set both |
| `stockStop` | Stock stopped | These are real, Put them back (4.5) |
| Guard hold in `holds` | Changes of one kind held | Section 11 choices |
| BLOCKED_AMBIGUOUS, STOCK_STUCK | Write unresolved, with the inventory history link | Landed, Did not land (when 4.3 allows it), Set both |
| BLOCKED_<code> | Write refused | Retry (4.5); on a FAILED write below zero in MIRROR, also Switch this pair to CLAMP |
| `oversold` | Sold more than in stock | Set both, with the number |
| SEED_BLOCKED | Not stocked at the mapped location | Retry, after stocking it (4.5) |
| LEDGER_INCONSISTENT | Stock record does not add up | Re-baseline |
| STOCK_BOTH_INVALID | Both stores came back from unreadable with different numbers; the lower stands | Set both, with both numbers; Leave it (4.5) |
| SKU_AMBIGUOUS, DUPLICATE_SKU_CROSS | Same SKU already in the other store, or in several places | Copy anyway, Link by hand |
| HANDLE_TAKEN | Handle used by another product | Copy with a new handle |
| COPY_MAYBE_DELETED | The copy may have been deleted | Copy again, Leave it (ABANDONED) |
| MEDIA_PAIRING, MEDIA_FAILED | Images did not pair, or failed | Pair by position, Skip; Retry |
| STRUCTURE_HOLD | Variants or options differ | Use store A's, Use store B's (refused while deletes are off, 5.4 Structure); closes by itself once the stores match |
| FIELD_REJECTED | Value refused | Try again (clears `rejected`), Skip |
| ORPHAN_MARKER | A copy with no link | Treat as new, Leave it (5.3 step 2) |
| LOOP_SUSPECTED | Looks like a loop | Resume this product |
| FAILED link | Copy failed | Retry |
| EXCLUDED | Not copied, and why | Information only |
| DELETE_HELD link or variant row | Delete or variant removal waiting for the switch or the approval | Delete now, Keep it (5.5, 5.4 Variants step 4) |

**Pages.** Activity: jobs, attempts, webhook receipts, new operation names, plain outcomes (NO_CATALOG_CHANGE, NOT_LINKED, TOMBSTONE, WOULD_WRITE, WOULD_COPY, WOULD_EXCLUDE), the information-only READ_BACK_DIFFERS and DUPLICATE_SKU rows, `StockEvent` rows of kind REFUSED, FAILED, AMBIGUOUS and HELD, filter by product; webhook and import jobs get the workspace id so they show. Conflicts renamed Needs a look, with an Overwritten tab; the existing rendering at `app.conflicts.tsx:148-149` shows the values. Mappings: links in every state, side-by-side values per product, "Stop syncing this product". Inventory: per level `agreed`, each store's `seen`, state, last read, last write, drift (`seen - target`), `StockEvent` log; never shows 0 for untracked. New page: Deleted products. Products stays, for import and browsing. Hidden from navigation, not removed: Sync Rules, Stock pools, Reconciliation (its runs merge into Activity); `tests/app-shell.test.ts` fixes the navigation and changes with it, and the stock pools link at `app.help.tsx:113` goes. The Approve button and "Conflicts & approvals" copy go. Rewrite these texts to the new flow: `app.mappings.tsx:74` ("Preview a policy to review the changes it would produce"), the "variants second" part of `:239`, and `app.products.tsx:174` ("separate reviewed plan"). The attestation at `app.mappings.tsx:394` ("I did not rely on SKU alone") stays, because SKUs never link products. `app.help.tsx:64-80` (Bounded automatic sync) and `:92-108` (Inventory authority, which still says one source store owns stock and the destination shows it less a safety buffer) are rewritten for two-way mirroring with no buffer; the no-zero-oversell statement at `app.help.tsx:109` stays. New pages keep the store binding only through the `components/ui` Link and Form: a raw `img` or anchor is not checked, the staff test runs every `app.*.tsx` loader, forms are capped at 64 KiB, and thumbnails spend the user read budget.

**Alerts.** Stock stops, store outages and stuck writes show on the dashboard. External delivery keeps its existing job alerts only (`evaluateAlerts` in `notifications.server.ts` counts `SyncJob` rows) and gets no new kinds in this design; section 16 says when that is decided again.

**Buffer.** `savePolicy` and the old rules page do not apply to two-way pairs. Any non-zero buffer is refused there. `SyncPolicy.direction`, `allowNegative`, `inventoryAuthority` and `inventoryMode` are not read by the new paths.

## 10. How the write switches gate each write

`shopifyRequest` takes `{ write, inventory, trigger: "automatic" | "owner", kind: "delete" }` and refuses before any network call. One predicate `writeGates(env)` checks exact `"true"` for all four switches and replaces the logic of the two `assertWriteGates` (`guards.ts:63`, `sync.ts:215`); the DomainError 409 and SyncError wrappers stay for their callers, because action pages show a clean message only for errors that carry a status. Today `AUTOMATIC_SYNC_ENABLED` is checked only through a `consentId` in a job payload, and the gate runs only when the caller passes `write` (`shopify-client.server.ts:151`), so a new writer would bypass it silently. `shopifyRequest` derives gates from the document: `WRITE_GATES[operationName]` gives each document its gates, some of them from its variables, and a document starting with `mutation` that has no entry is refused at run time, whatever the caller passed. Caller options can add a gate, never remove one. `trigger` is required with a write, and a missing one counts as automatic. INVENTORY is needed for `SyncPilotVariantsUpdate` and `SyncPilotStructureRewrite` when any variable carries `inventoryItem.tracked`. The old path keeps its three mutations, each with an entry: `SyncPilotProductUpdate` and `SyncPilotVariantUpdate` need SYNC, and `SyncPilotInventorySet` SYNC and INVENTORY (`sync-operations.ts:59-78`); `APPLY_PREVIEW` passes trigger owner and `AUTO_PREVIEW` trigger automatic. Every row below also re-checks writing mode (section 9) in its fenced transaction. A static test fails if `inventoryAdjustQuantities` or `inventoryActivate` appears without `@idempotent`, because the validator accepts it missing while the runtime refuses it. Add `PRODUCT_DELETE_ENABLED=false` to `.env.example`, and `${PRODUCT_DELETE_ENABLED:-false}` to `docker-compose.production.yml` and the deploy examples (section 16, question 14).

| Write | Document | SYNC | INVENTORY | AUTOMATIC | DELETE | Also re-checked in the fenced transaction |
|---|---|---|---|---|---|---|
| Stock move, automatic | `SyncPilotStockApply` | yes | yes | yes | | Writing mode (section 9), pair VERIFIED, both shops CONNECTED, owner active, key not held |
| Stock move, owner-started (first copy, Sync now, Set both, Reject, Accept, Retry, Check now, Landed, Re-baseline) | `SyncPilotStockApply` | yes | yes | | | Same, with a pair or key `manualUntil` or a `FirstCopyRun` open |
| Activate, mapped location only | `SyncPilotStockActivate` | yes | yes | if automatic | | Location in the map |
| Create | `SyncPilotProductSet` (`identifier.customId`) | yes | | if automatic | | Link COPYING with this `copyRound`, guard reserved |
| Structure rewrite, "Use store A's" or "Use store B's" | `SyncPilotStructureRewrite` (`identifier.id`) | yes | yes when a variant carries `tracked` | owner action | yes, always: the list removes any variant it omits | Link ACTIVE, owner action, approval of the direction whose store loses variants, guard reserved |
| Fields, tags, variants, media, image order | `SyncPilotProductFields`, `SyncPilotTagsAdd`, `SyncPilotTagsRemove`, `SyncPilotVariantsCreate`, `SyncPilotVariantsUpdate`, `SyncPilotFileReferences`, `SyncPilotFileDelete`, `SyncPilotReorderMedia`, `SyncPilotVariantMediaAttach`, `SyncPilotVariantMediaDetach` | yes | | if automatic | | Link ACTIVE, not held, guard reserved |
| Tracking change | `SyncPilotVariantsUpdate` with `inventoryItem.tracked` | yes | yes | if automatic | | Same |
| Publish | `SyncPilotPublish` | yes | | if automatic | | Publication in `publicationMap` |
| Variant removal | `SyncPilotVariantsDelete` | yes | | if automatic | yes | Guard reserved, direction approved |
| Product delete | `SyncPilotProductDelete` | yes | | if automatic | yes | Stages passed, last copy saved, direction approved |
| Image fallback in a pass | `SyncPilotStagedUpload` | yes | | if automatic | | Link ACTIVE |

Reads need no switch. A switch that flips mid-settle leaves the op open with the same key: `shopifyRequest` throws before the network, and the op sends when gates reopen. This is for stock ops only. A product or variant delete goes to DELETE_HELD (5.5), and never sends on its own, only while `PRODUCT_DELETE_ENABLED` or the direction's approval is off; with another gate closed it stops before the mutation and reschedules like other product jobs (section 6). Writes never leave with a switch off. An open op can age past the key window while switches are off or the pair is paused: the read-only rule in 4.3 handles it when the key is next claimed. The worker logs all switches at start. The UI shows them read-only.

## 11. Safeguards for deletes and large changes

The stops replace per-change approval. Automatic work continues until a change is abnormally large for its kind, then only that kind stops, and the owner decides once for the whole event. Spec line 425's "safe audited policy and thresholds" is the basis.

**Stock.** Section 4.2. Nothing held has touched `agreed` or the other store. Unrelated keys keep flowing, except on a pair stop.

| Stop | Trigger | Scope | Evidence |
|---|---|---|---|
| Large change wait | Edit-labelled, `abs(d) >= max(20, 50%)` | Key waits 60 s, keeps re-reading | Restock +5000 passes after 62.9 s. A single accidental zero also passes, see section 15 |
| Many large decreases | `max(5, 5% n, min(25, 20% n))` in 10 min | Those keys held | 60 of 200 zeros: 0 spread |
| Many large increases | `max(200, 20% n)` in 10 min | Those keys held | 40 of 200 shipment passes |
| Both sides move large | Same direction within 15 min, equal or not | Key held; Set both offered first | 100 to 50 typed in both stores up to 59 s apart: held in 10 of 10 |
| Key edit limit | 60 edit-labelled in 10 min | Key held | Second sync tool stops at 38 |
| Many small edits | `max(200, 20% n)` keys in 10 min, outside recovery | Stock on this pair stops until the owner clears it (4.5) | Orders never count |

**Products.** `GuardCounter` holds 5-minute buckets. Before a write, a short transaction sums the rolling window and reserves units. Over the limit it records the hold, audits it and refuses, so several workers cannot overshoot. Deletes reserve when first seen. Holds live per kind and side in `PairAutomation.holds`. A held kind inside a pass is skipped and the rest runs, and that pass leaves its link's dirty rows unprocessed (`processedVersion` stays below `version`), so dirty rows wait and nothing is lost. Let these through and Undo queue a pass, carrying trigger owner and the choice, for every link whose dirty row on the held side was left that way; Restore applies Keep it's transaction (5.5 stage 2) to each of those links. Defaults, per direction, `n` active links, stored at switch-on, owner may change them. These are judgment calls with no client data behind them.

| Kind | Limit | Window |
|---|---|---|
| Product deletes | `max(5, 2% n)`, and `max(15, 5% n)` | 60 min, and 24 h. The second catches 15 an hour for a day |
| Variant removals | `max(25, 5% of active variants)` | 60 min |
| Image removals | `max(50, 5% of active images)` | 60 min |
| New products copied | `max(50, 10% n)` | 60 min |
| Products with changed fields | `max(100, 20% n)` | 15 min |
| Prices changed | `max(100, 20% of active variants)` | 15 min |
| Products with a suspicious price: to zero, down 50% or more, up 200% or more. A price with a compare-at price set in the same edit is not suspicious | `max(10, 5% n)` products | 60 min |
| Status moved away from ACTIVE, to UNLISTED included | `max(10, 5% n)` | 60 min |
| Automatic overwrites | `max(20, 2% n)` | 60 min |
| Wiped store: `productsCount(limit: null)`, EXACT precision only, more than `max(10, 10% n)` below active links | Each sweep | Stops everything from that side |
| One link: over 30 write rounds, or a field flipping 3 times | 10 min | That link |

Exempt: the first copy, whose allowance is the previewed count plus 5%, and copies an owner started with Keep it or Restore.

Owner's choices on a stop, shown as buttons on the dashboard (section 9): Let these through (one allowance, count shown plus 10%, valid 60 minutes, audited); Undo for edits (the other store wins for held links: each pass rebases the held kind with the other store as the winner, as 5.1 does, and writes it back); Restore for deletes (Keep it for each held link, recreating from the twin in the store that deleted them, which fully rescues an accidental bulk delete because the twins still exist); Ignore for new products (EXCLUDED); Leave it stopped.

**What stops a mass or mistaken delete, together.** Two live reads with S's own token and a shop-domain check; grace; a rolling limit counting pending deletes, in two windows; the wiped-store check; approval per direction; the switch, and a held delete that never releases on its own (5.5); last copy first.

Known false stop: after a long worker outage a backlog can exceed a window, because counts use processing time. The owner lets it through once. Accepted, because the alternative is trusting a burst after an outage.

## 12. Packages absorbed, and what stays unused

| Package | Status under this design |
|---|---|
| WP04 | Absorbed whole: coalescing, targeted refresh, echo handling, `importedState`, snapshot growth, storm tests, checks before work, cancel paths, `requirePaused`, unpaired refresh visibility. The clock-skew item is already fixed. The "rules editor delay and debounce" gap stays constants, not a UI |
| WP03 | Absorbs claim priority, retry and throttle rules for new operations, lease recovery list, cancel paths. Items about resuming partly applied plans and approval windows apply only to the old plan path and are left |
| WP05 | Takes the currency guard, handle collisions, duplicate SKU. Plan hashes, lifecycle holds and the rest belong to the unused plan path and are left |
| WP06 | Superseded. The unit of work is one product or level. "Sync this product" covers selective sync |
| WP08 | Takes the exact SKU check, as a guard only, and link states. Linking by SKU, the workbench and CSV stay postponed |
| WP09 | Superseded. "No silent overwrite" becomes a logged overwrite. The ledger items concern unused tables |
| WP10 | Inventory rows come from keys, including NOT_TRACKED and drift. Reports and wizards were not asked for |
| WP13 | Absorbs creation, variant add and remove, media, deletion. Other option changes raise STRUCTURE_HOLD instead of syncing. Metafields and collections out of scope. `f8a83f2` adapters are reference only, judged against an older plan |
| WP12, WP14 | Postponed by the project owner. Hide the stock pool link |
| WP02 | Prerequisite in part: client error classification. Check what the working tree already did |
| WP11, WP15 | Only: operational purges, `stock:after-restore`, and updating `DECISIONS`, `RUNBOOK` (lines 30-32 about STALE_QUANTITY and not replaying must change for this lane), `SHOPIFY_CONTRACTS`, `SECURITY`, Help and `app/routes/privacy.tsx` |
| WPSA, WPSA2, WPMA | Prerequisites. WPSA is committed (`e80aefd`). WPSA2 adds the per-store refresh lock. WPMA makes one change in `offlineExecutor`, and new writers inherit per-store credentials |

WPMA must leave ready:
- `shopifyRequest` stays the only path to Shopify, with credentials chosen by shop.
- `authenticate.webhook` keeps its signature.
- The "signed by the other app" test is driven by a route list.
- A shop missing from the app list raises a classified error before any network call.
- Refresh stays single-flight per store.
- The TOML example carries the final scope line, `inventory_items/update` and the `sync_id` definition.
- Pairing orientation stays in one place, so 4.7 can keep it fixed when a pair is formed again.
- An old app's uninstall or redact delivery must not delete the new app's session row.

Left unused, not removed:
- Stock pools (`stock-ledger.server.ts`, `app/domain/stock-ledger.ts`, `app.stock-pools.tsx`, four models): its allocation rule refuses both stores holding the same 100.
- Bounded consent (`automatic-sync.server.ts`, `app/domain/automation.ts`, 23 integration tests): `PairAutomation` is a new table rather than a reshape, so old rows cannot look valid. The owner grant, switch checks and audit pattern are copied. The `AUTOMATIC_SYNC` maintenance stage finds nothing to do, because Start revokes standing consents (5.2 step 4), and the grant form is removed from the route. Remove the code in a later cleanup.
- Exact-plan approval and `buildSyncPreview`, kept for pairs with automation OFF.
- Field-by-field policy editor, staff roles (`WorkspaceMember` OWNER rows are load-bearing, keep the table), external alert delivery beyond its existing job alerts, history retention, backup CLI, `CatalogOperation`, Redis.
- Not candidates for removal: two-owner pairing, compliance webhooks, privacy erasure, rate limits.

Build order, one commit per package on the local branch when the lead says so, no push, writes off until section 14 says otherwise. The Package map near the top lists each package's sections, migrations, operations and tests.
1. Migrations `*_webhook_signal_fields`, `*_stock_lane`, `*_product_links`. Intake, inbox fields, new route, budgets, write gate, second loop, single-flight refresh, job claims, `WEBHOOK_REFRESH` removed, simulated time, keys for manual links (the stock half of the link transaction, 4.4) and 5.1 item 4's stock half. Intake writes dirty rows, and stores the catalog and stock hashes on `LinkSide` rows; until package 3 writes those, tests insert them. The scheduler stays off until 3.
2. Stock writes, person actions, the stock half of OBSERVING, Pause, Resume, Sync now and Turn off as services, old path refuses pairs with automation on, sweeps, two-store fake, stock tests, the contract script with its stock cases. The first-copy scenario and profile move to 4, and the stock scenarios marked package 5 move to 5.
3. Manual link transaction with `LinkSide` rows, scheduler on, pass, product field and tag writes, newest by `updatedAt`, overwrite log, product guard, the product half of OBSERVING, storm tests. A gone product goes to DELETE_HELD, and a test asserts no product or variant delete mutation until 7.
4. First copy with its variant pairing, `MediaLink` pairing and `MEDIA_FOLLOWUP`, new products, marker, publish, switch-on page with Watch only and Start but without delete approvals. A stray goes to ORPHAN_MARKER until 7.
5. Variant fields including price, variant bases in the link transaction, variant add and remove, the structure compare with STRUCTURE_HOLD and "Use store A's" and "Use store B's", keys for re-created variants and for tracking turned on later.
6. Images, including image order with its job poll.
7. Migration `*_product_archive`. Deletes, strays, the text last copy, Deleted products page, delete approvals on the switch-on page and the dashboard, Withdraw a delete direction, the DELETE_HELD actions for links and variant rows.
8. Dashboard and Needs a look completion, docs.

## 13. Tests that must exist

Pure core, so most logic is testable without a database: `app/domain/stock-sync.ts` (`classifyRead`, `applyRead`, `sizeVerdict`, `planWrite`, `applyWriteResult`, `resolveExpired`, `seedKey`), `app/domain/stock-codes.ts`, `app/domain/product-merge.ts` (`decideField`, `mergeTags`, `decideVariants`, `compareStructure`, `decideImages`), `app/domain/catalog-hash.ts` (hashes), `app/domain/guard-limits.ts`.

**Simulated time.** In the disposable test database, `pg_catalog.clock_timestamp()` and `pg_catalog.now()` are replaced as `withMachineClockSkewed` does (`tests/integration/clock-skew.ts`), but add an offset read from a one-row table `test_clock`, so `advance(ms)` moves the clock with no reconnect. New SQL uses `clock_timestamp()` or a now parameter from `databaseNow`, never `CURRENT_TIMESTAMP`. Columns compared in new code use database defaults, not `@default(now())`. The harness drives exported single steps `runIntakeOnce`, `runStockOnce` and `runWorkerOnce`, and no test sleeps. Today the helper moves the clock by one fixed offset per describe block and reconnects to do it, and `vitest.config.ts` sets `testTimeout: 30_000`.

**Stateful two-store fake.** `tests/integration/two-store/fake-shopify.ts`, a port of the Shopify side of `stock/world.mjs` and `product/world.mjs`, with the suites beside it in `tests/integration/two-store/`, because `scripts/test-integration.mjs` runs only `tests/integration` and the database suites elsewhere skip without `TEST_DATABASE_URL`. Plugged in at the `vi.mock` of `shopifyRequest` used by `tests/integration/engine.test.ts:42-45`. Runs against real PostgreSQL. It keeps per-store levels with available, committed, timestamps and history; idempotency records with 24-hour expiry; compare-and-swap; products with custom IDs and handles; deliveries with delay, duplicate, redelivery under a new id, loss, reorder, late arrival and route failure; lost requests and responses, late landing, stalled requests, read lag, outages, crash points. Switchable assumptions: no echo, replay answers STALE, negatives refused, normalising store, an upsert that replaces variants (T7).

**Invariants as assertions:** i1 to i5, i6 to i10 from section 3. A world run reports them the way the simulator does.

**Named stock scenarios against real code.** Expected end state from `results\final\stock-scenarios.txt`; rows that cut 2 changes from `as-design\critic\requirements\out\scen-noonce.txt`; rows marked new have no model run and follow the text.

| Scenario | End |
|---|---|
| A sells 10 from 100 | 90/90, 1 write |
| Simultaneous sale | 98/98, 2 writes |
| Last unit in both, then restock 5 in A | -1/-1 and OVERSOLD, then 4/4 |
| Same, negatives refused (CLAMP from the start) | 0/0 with debt, then 4/4 |
| Both typed 80 from 100, 0.5 s apart; and 3 s apart | 60/60 (known limit); 80/80 |
| Both typed 97 from 100 | 94/94 (known limit) |
| Fix same shelf a minute apart, both 80 | 80/80, 1 write |
| ERP restates 100 after B sold 5 | 100/100 (known limit) |
| Both written 50 by a bulk tool | Held on both sides; Set both 50 gives 50/50 |
| Both typed 50 from 100, 2 s apart | Held on both sides, Set both offered first |
| A typed 50 from 100 and accepted after 60 s; a minute later a person in B, on a page loaded before the app's write, enters the same correction, which lands as -50 (new) | B held, not counted twice; Set both offered first |
| Second sync tool, one sale | Held RUNAWAY at 38 |
| Equalised by hand during a pause: A sold 10, a person types 90 into B | 80/80 where the person meant 90 (known limit; Set both corrects it) |
| Hand edit racing a write, A -10, B typed 150 | 140/140 |
| B set to 0 from 40 or from 500 | 0/0 after 60 s (known limit) |
| Restock +500, +5000 | 540/540, 5040/5040, after 60 s |
| Order of 60 from 100 | 40/40, under 5 s |
| A untracked, B sells 30, A back at 100; and mirrored | 70/70 |
| Quiet key, tracking back at 0 | 100/100 |
| Tracking off on both, A back typed 50 | 50/50, one STOCK_BOTH_INVALID row holding both numbers |
| Back on A, sale before the app looks | 68/68 |
| First copy: A 75 sells 5, create lands late (package 4) | 70/70 |
| Untracked at copy, tracking turned on in A at 40 (new, package 5) | 40/40 |
| B set to 40 on 6 keys and held; B sells 3 and A sells 2 of one key while held; Reject (new) | that key 95/95 |
| B set to 40 on 6 keys, all at 100; an online order of 2 lands on one key during the 60 s wait; held; Reject (new) | that key 98/98, the order counts |
| B set to 40 from 100 on 6 keys and held; Accept; then one key reads untracked, comes back, and sells 3 before the app looks (new) | that key 37/37, the 3 orders count |
| A has 25; a person re-creates the variant in B and types 25 (new, package 5) | 25/25 |
| A BLOCKED_<code> side, Retry (new) | The write lands once; the same code blocks again |
| Every write to one level answers `ADJUST_QUANTITIES_FAILED` (new) | The same key is resent at 2.5 and 5 min, then one new op; after it, BLOCKED_ADJUST_QUANTITIES_FAILED with Retry, and no further op |
| A write to B goes AMBIGUOUS after a 40 h outage; Set both 50; and the same on a STUCK op (new) | 50/50, the op closed ASSUMED_NOT_APPLIED; on the STUCK op it stays open and B is written once it resolves |
| Restore with no runbook | 80/80, truth 90 (known limit, proves the runbook is needed) |
| 60 of 100 zeroed in A | 0 reach B, 60 held, Reject restores all |
| 40 of 200 +20 | 40 of 40, unrelated sale crosses |
| 60 of 200 zeroed in B | 0 copied, unrelated sale crosses |
| 20 of 30 zeroed; 20 of 30 +20 | 0 copied; 20 of 20 |
| Flash sale, 3 orders on 100 keys | 100 right, no stop |
| A stock stop, "These are real"; and "Put them back" with an order during the stop (new) | Counted; put back with the order counted, no new stop at once |
| A stock stop on B; "Put them back" pressed while paused; Resume 30 minutes later (new) | B's edits are put back, its orders count, nothing reaches A |
| A 100, B 100; B uninstalled for 6 h while A sells 10 and B sells 5; pair again, Resume with "Count changes in both stores" (new) | 85/85 |
| B down 3 h; app down 6 h; 8 h with all webhooks lost | 78/78; 100/100; 87/87 |
| Write landed, response lost; request lost; response lost twice; throttled | One application |
| Stuck in progress 6 h | Key waits, other direction flows, conflict at 1 h, final exact |
| Outage 40 h with a write in flight: untouched; `v = to`; neither | Not applied; applied; held for a person |
| Stale delivery, duplicate delivery, delivery a day late | At most one no-op read |
| No webhooks at all | Correct within one sweep cycle |
| Reads lagging 2, 20, 90 s | Final correct, no hold |

**Named product scenarios,** from `results\final\product-scenarios.txt` unless marked new: one edit, one write, nothing after the echo; three sales, no write and no read after the first; both edit a title, the older side then sells: the sale moves that side's `updatedAt`, so its older value wins, one log row, APPROXIMATE (known limit; the file's result, newer wins, came from the time source cut 9 removes); same-second tie goes to the origin; person types just after the write, the edit crosses; delete on A with an edit on B during the wait, last copy keeps the edit; delete with duplicated deliveries up to 2 h late, no return; delete on both, no call, BOTH_GONE; first copy with a lost response and a person deleting the copy, not re-created; 64 of 200 deleted, 0 in B before a person; store wiped, same; same SKU on both with a late delivery, no extra identity; normalising store, 0 of 30 origin rewrites; response lost with a person's edit, carried not overwritten. New: sales on products not yet copied during a first copy, each copied once, by the feed, and none counts under the new-product guard; a create's barcodes and variant image are not written back to the origin; a tag a person adds between the app's read and its `tagsAdd` crosses at the next pass; a read during a media reorder job writes nothing to the other store; a write whose response is lost meets a person's edit, its intent closes, and when a person later types the sent value it crosses (package 3); a price hold released by Let these through gives every held link a pass (package 3); a price changed on one side crosses, a price changed on both is decided by `ProductVariant.updatedAt` and logged, and a suspicious price holds (package 5); a manual link's winning price crosses to the losing store (package 5); with INVENTORY off, one edit that turns tracking on and changes the title: the title crosses and the tracking change waits (package 5). Also unit tests, which the model does not cover: the structure compare (a variant added with a new value crosses; a rename, a new option, or an option or value reorder holds; a held removal of a value's last variant does not, and a variant a person re-creates rebinds its DELETE_HELD row; a pass that finds the stores matching closes the hold), the "Use store A's" and "Use store B's" rewrites (every matched variant keeps its id, inventory item and stock; only what the chosen store lacks is removed; images are untouched; refused at the button while `PRODUCT_DELETE_ENABLED` or the direction's approval is off), image order and variant-image links.

**Crash enumeration on real code.** Kill the worker at each effect boundary for the 5 stock scripts and 6 product scripts, with 3 write outcomes: single crashes in the integration run, pairs behind `TEST_FULL=1`. The stock scripts come with package 2, and each product script with the package that builds its path: fields and tags in 3, copy and new product in 4, images in 6, deletes in 7. The simulator's 68,800 and 11,880 runs had 0 wrong before the cuts (section 3); real SQL may differ.

**Random worlds.** Seeded, 10 per profile in the integration run, 200 behind `TEST_FULL=1`, the full `PROFILE_WORLDS` counts behind `TEST_FULL=2`. Stops on. The stock profiles run from package 2, the product field profiles from 3, the first-copy profiles from 4 and the delete profiles from 7.

**Sabotage must fail.** Each of these, behind a test-only flag, must turn the suite red: credit before confirm; new key per send; key from the numbers; read while a write is open; no epoch and lease check; delivered numbers as data; no sweep (stock items, package 2); send before intent; base from a read-back; overwrite log after the write (product items, package 3).

**Others.**
- `tests/integration/webhook-routes.test.ts` (package 1): catalog and stock hashes, signed time, no body stored, separate budgets, the new route (also in the route lists of `tests/e2e/http.spec.ts`), and, once WPMA is in the tree, signed by the other app under WPMA. Post the documented `inventory_levels/update` sample body verbatim and assert STOCK_SIGNAL, not UNMAPPED. An `inventory_items/update` for a tracked variant that has a key also marks its product dirty.
- Gates: every mutation refused with each relevant switch off, at `shopifyRequest`, including the automatic and delete cases; a mutation called without options is refused; caller options cannot remove a gate (package 1). `@idempotent` on both inventory mutations; a flip mid-settle; an op past 23 h with the switches off is resolved by the read (package 2). A scope pause during Sync now with a pass mid-run, and a Pause during a 6-hour Sync now window: no mutation is sent after the pause (package 3). Pause during a first copy: nothing fails, and copies continue on resume; Pause during PRODUCT_COPY step e's wait: no `productSet` is sent (package 4). With deletes off, a structure rewrite is refused at the button and a create is not (package 5). A delete seen with the delete switch off, or with the direction unapproved, does not run when the switch opens or the approval is given, and neither does a variant removal held the same way; a delete job cancelled by a scope change while deletes are off, then Resume, then deletes turned on: nothing is deleted until Delete now; a scope pause during the grace, then Resume before the due time: the delete runs at the due time; a delete seen with both gates open, then SYNC off at the due time: it waits and runs when SYNC returns, and never goes DELETE_HELD; uninstall during the grace, pair again, approve the direction, then Resume: the link ends DELETE_HELD; Withdraw a delete direction: that direction's waiting deletes end DELETE_HELD (package 7).
- Credentials: each read and write uses its own shop, on both sides of every path, in each package that adds a read or a write.
- Claim: run-mode claims and the running-link clause, on jobs the test inserts (package 1); a long import does not delay a stock key, and `StockOp_one_open` (package 2); per-link serial under two workers, and a queued pass behind a running pass of the same link does not stop other links' jobs; a product job stopped at a closed switch reschedules on its backoff and logs WOULD_WRITE once (package 3).
- Old path: it refuses pairs with automation on, and an approved plan on an OFF pair still applies (packages 1 and 2). Start revokes standing consents and disables the pair's policies (package 4).
- Uninstall, disconnect, scope change set PAUSED and write nothing further; on an OFF pair they leave it OFF, and on a paused pair they keep `pausedFrom` (package 2).
- Pairing again (package 2, copies package 4): disconnect and pair again from either store, then resume: same links, no unique violation, one link answers each delivery; Resume needs no new preview, and writes run under the owner who resumed; an OPEN hold of each code survives, shows in Needs a look and its action works; a QUEUED copy completes after Resume; "Count changes in both stores" counts both stores' sales, and a winner leaves each key without `settledAt` to its `seedSide`. Pair with a third store: old keys retired, old links TURNED_OFF.
- A reversed manual link: each GID is read with its own shop, the winner and delete approvals follow the store, and no delete flow starts (packages 3 and 7).
- A former owner signs in: the pair is PAUSED, the status says why, and nothing further is written (package 2).
- Tenant: an owner in another workspace gets 404 on every new action, for a key, link, variant row, op, conflict and archive id.
- Manual sync (packages 2 and 3): Sync now with AUTOMATIC off, while paused by the owner, and under a stock stop; Sync now refused on a pair paused from OBSERVING; Sync this product moves only its own keys, and runs on a product with no key; the manual window closes when the work is done and shows the result; an owner action with AUTOMATIC off moves its key; while paused by the owner under a stock stop, an owner window moves no stock. With AUTOMATIC off, each owner product action runs its job: Retry failed, Copy anyway (package 4), "Use store A's" (package 5), Keep it and Delete now (package 7).
- First copy with AUTOMATIC off (package 4): the run stays open until each copy's first stock write has landed, and each product is published once; a variant of a copy deleted before its first stock write lets the run end and the product publish; the transaction that settles a product's last key queues its publish; a cancelled feed continues from its cursor after Resume; Turn off ends a RUNNING run as PARTIAL.
- Retry on a SEED_BLOCKED key after the item is stocked at the mapped location: the key seeds (package 2).
- Watch only: offered only while OFF; an unknown product logs WOULD_COPY, or WOULD_EXCLUDE for an excluded kind, and writes no link; Start from OBSERVING re-baselines keys that have a `seedSide` and re-seeds the rest (package 4); a stock change logs one WOULD_WRITE and sends nothing, holds and stops are logged as "would hold" or "would stop" and the read goes on, and a seed never activates (package 2); a gone product logs WOULD_DELETE and changes no state (package 7).
- Switch-on choices (package 4): Start, and a second Start, are refused unless both statements are ticked on the Start form, and each tick is audited with who and when. Publications are pre-selected by matching `catalog.title`, one with no catalog or no unique counterpart is disabled, and a copy is never published to one the owner unticked. The one-click location proposal appears only when no location is mapped and each store has exactly one active location that fulfils online orders and is not a fulfillment service, and nothing is mapped until it is clicked. Above 20,000 keys the preview shows the slow-sweep note. The preview lists each excluded kind. Start is refused on an ON pair without `trialTag` and while a run is RUNNING. `PRODUCT_COPY` step b turns a reused row of an excluded kind into EXCLUDED.
- Turn off: refused while a stock op is SENT or AMBIGUOUS, a product job is RUNNING or a link is DELETING (package 2). A link stopped by hand stays stopped after Turn off and Start; trial, Turn off, Start again: the untagged products of both stores are copied, and a copy whose create response was lost is adopted, not refused (package 4). Turn off, then delete copies: the origin is untouched, also with a dirty row and a waiting delete pending at Turn off, and with an asynchronous copy finishing after it (package 7).
- Keep it (package 7): Keep it after a first copy, Keep it from B into A, and Restore of a held bulk delete each end with both products present and no delete sent, also when Keep it is pressed 2 minutes into the grace and its copy is deferred or in RETRY at the due time. Keep it and Delete now on a DELETE_HELD variant row; a held row missing on both sides becomes REMOVED and retires its keys. A scope change during a new-product copy, then resume: the copy completes (package 4).
- Owner actions that re-run a job (Delete now, Copy anyway, Copy again, Copy with a new handle, Treat as new) each run once under a new key, and the re-run does not hold again on the same check (packages 4 and 7).
- Stop syncing this product on a link that has keys, then Resume: a sale in A writes nothing to B, and linking the product again reuses the row (packages 2 and 3). A location already mapped in either orientation is refused (package 1).
- ORPHAN_MARKER: Treat as new copies the product once, and Leave it stops the row coming back (package 4); the stray of an ABANDONED link enters the delete flow (package 7).
- An image that stays in ADDING for 30 minutes becomes FAILED with TIMEOUT, and a disconnect during a media poll leaves no row in ADDING after Resume (package 6).
- Nightly integrity: a pair paused overnight with sales in both stores raises no LEDGER_INCONSISTENT, and a key after a Set both adds up (package 2).
- Whole catalog after a trial: a second Start over EXCLUDED(TRIAL) links, with its own `FirstCopyRun`, allowance, status line and Retry failed; the trial's copies, and a product held SKU_AMBIGUOUS by NEW_PRODUCT, do not trigger the empty-store refusal (package 4).
- Token refresh: eight concurrent calls at expiry make one token request (package 1).
- Privacy erasure covers every new table, by workspace, by shop or by cascade, and the `Prisma.dmmf` walk fails on any model it does not expect; erasure with 100,000 stock events; retention and SYNC_PURGE (package 1, `ProductArchive` package 7); CHECKPOINT then integrity check (package 2).
- Migration: upgrade from `e80aefd` with rows; backfills; the CHECK accepts every transition in 5.2, 5.3, 5.5's Keep it and section 9's Turn off; queued `WEBHOOK_REFRESH` work is settled; a database with manual links: after the upgrade nothing writes until Start (package 1), and Start links them (package 4).
- A `skipStock` import leaves `InventorySnapshot` untouched (package 4).
- Batching: reads for 25 keys at one location make one call; a mixed-outcome batch; a read failure changes nothing (package 2).
- UI (package 8): switch-on, and switch-on from a fresh pair with an empty store end to end; Watch only; Needs a look; each stop's choices clear it, and it does not fire again at once; Overwritten; Deleted products; phone width; in the existing browser suite with `tests/e2e/shopify-stub.mjs`.
- Webhook storm: 5,000 deliveries for 500 products end in at most one pass per link version, no import (packages 1 and 3).

Done means typecheck, lint, unit, database (clean on several runs), build and HTTP all pass. Do not claim production readiness.

## 14. Rollout, dev stores first

Each stage needs the project owner's explicit approval. Deploying, turning on switches, pairing and installing are asked each time. The dev stores (Quickstart, Rankup) stay unpaired with switches off until the project owner says otherwise. Dev stores that already hold products need clearing or links made by hand before stages 3 to 5, because Start copies into an empty store only.

1. **Code only.** Build order in section 12, local PostgreSQL, fake stores. Nothing deployed.
2. **WPMA cutover on the dev stores.** Two apps, one per dev store, before anything else runs on them, so every later stage runs under the final app layout and no open op or idempotency key crosses a change of app.
3. **Dev stores, read only.** The project owner sets scopes and TOML, deploys, pairs the dev stores. Switches off, Watch only. Watch deliveries, webhook coverage, read costs, would-be writes. Answers T2, T3, T12, T13, T15.
4. **Contract tests, one test product, writes on for the run.** `scripts/devstore-contract.ts`, which packages 2 to 7 build case by case (package map), refuses unless `shop.plan.partnerDevelopment` is true on the named shop, and uses only products it created. Run in the order below. Stop on T1.
5. **Dev stores, automatic.** All three switches on the staging deployment, deletes off. Small first copy, sales and restocks by hand on both, a crash and a pause. Measure lag and tune limits.
6. **Deletes on dev stores.** `PRODUCT_DELETE_ENABLED`. Single delete each way, mass delete, restore, Keep it, and a delete held while the switch was off.
7. **Real stores, read only.** The project owner has Partner Support's answer. Nothing is asked of the client: the decisions in section 16 stand, and the two statements the client ticks at Start are the written acceptance. Install through each store's link, pair, Watch only for one day. With one store empty there are no links, so the only real rates are deliveries per topic from the full store; limits stay at their defaults until the trial.
8. **Small trial.** The client, as the Shopify account owner, presses Start on the preview, with `trialTag` on a few products and the approval for deletes that reach the copy store; then the first number. The approval for deletes that reach the origin is given on the dashboard only after the project owner confirms it (section 9). The client watches for a set period. Before stage 9, external alerts are decided again (section 16, question 22).
9. **Whole catalog** is a second Start. The owner clears the tag on `/app/automatic-sync`, which takes a fresh preview of what remains. One owner action then opens a new `FirstCopyRun` over the EXCLUDED(TRIAL) links: they return to QUEUED, the allowance is the previewed count plus 5%, and the status line, Retry failed and the manual window work as in 5.2. Until that action the tag stays in force. The second Start keeps the first run's origin, and the trial's copies do not trigger the empty-store refusal, because links hold them (5.2 steps 2 and 4). Deletes stay off until the run ends.

Rollback at any stage: Pause, or turn a switch off. Nothing else is needed, and nothing is lost: signals wait, and resume catches up. A first copy already made stays. To remove copies, Turn off first (section 9). While the pair is on or paused, deleting a copy deletes the original once deletes are on.

**Contract tests, in this order. Each can change the design.**

| # | Test | If it fails |
|---|---|---|
| T1 | Same-key resend after a success returns success even though the number has moved | Stop. In the model 5,256 of 6,000 worlds end wrong. Stock writes stay off until a new recovery rule exists. A value check is not a safe fix, because a lost request plus one same-size sale hides a real sale |
| T2 | Own adjustments, creates, updates and deletes produce deliveries; which and how many | The design works either way. Sets expected volume against the 1,200 budget |
| T3 | `inventory_levels/update` fires for sale, cancel, refund restock, return, hand edit, transfer, draft hold; and when only `committed` changes; and which location an online order moves on a store with two locations, one unmapped | Holes wait for a sweep. Consider shortening the stock changed sweep (4.6). An order that moves an unmapped location is not mirrored: the preview and Help say so (question 1) |
| T4 | Read-after-write lag at 0, 100 ms, 1 s, 5 s, 30 s | Set the settle and guards from it |
| T5 | Adjust from 0 by -1 under DENY and CONTINUE; `on_hand` below zero; storefront | Record the code returned, add it to the RECORD table (4.2), then CLAMP |
| T6 | `productSet` with no `inventoryQuantities`: which levels exist, and `inventoryActivate` at a mapped location; default of tracked | No level: always activate |
| T7 | `customId` in `$app` with `type "id"`: marker written, retry updates, second create refused; admin Duplicate copies it or not; writing it moves `updatedAt` or not. Send the same `productSet` again, with no variant ids, after the copy has settled and one sale: the product, variant, inventory item and MediaImage GIDs and `available` must not change. The "Use store A's" and "Use store B's" rewrites through `identifier.id`: matched variants keep their ids, inventory items and `available`, and images stay when `files` is left out | Fall back to a unique `single_line_text_field`. If variants or media are replaced: a resend omits `files` and the variant `file`, and a link whose copy was resent is rebased from a read, with no removal or new-image decisions, for 10 minutes after `copySentAt`. If the rewrite replaces matched variants, both rewrites stay off and the hold is resolved by hand |
| T8 | Round trips: descriptionHtml, tags, handle, SEO, prices, alt; does the mutation response show the stored form | Response not the stored form: base from a settled read, and accept one extra write per normalised field |
| T9 | Another store's `image.url` as `originalSource`, including draft products; one MediaImage per source, attached to the variant; filename token in `image.url`; media order; `write_files` for `productSet.files`; media finishing fires `products/update`; whether the CDN URL still loads after the product is deleted | Staged upload from bytes; position pairing with a hold. If CDN URLs stop loading after a delete, a product deleted from both stores can be recreated by hand with text only, and storing image bytes in the last copy is decided then |
| T10 | `productSet` defaults: status, publishing, Default Title shape | Send or check explicitly |
| T11 | `committed` label for online, POS and draft orders, transfers. A changelog dated August 5, 2026 moved draft and transfer holds to `committed` | POS orders over the large threshold wait 60 s |
| T12 | Delivered `updated_at`, `level.updatedAt`, `quantities.updatedAt`, `group.createdAt`: do they move together, on app writes and sales; precision | Turn the stale check off: the cost is only delay |
| T13 | Which edits fire `products/update` and move `updatedAt`: SEO, weight, tracked, requiresShipping, alt | Such an edit stays different until the product next changes. If any matter, add a compare for those fields only, with "Sync this product" as its action |
| T14 | `productDelete` side-effect deliveries, and with open orders on the product | State it on the approval screen |
| T15 | `requestedQueryCost` of every read and every mutation response at its page size, with `Shopify-GraphQL-Cost-Debug=1`; the asynchronous thresholds of 100 variants and 20 images | Lower page sizes and thresholds |
| T16 | Tracking off and on: stored number; adjusting an untracked item | Sets the return rule's zero case |
| T17 | Over 250 variants; gift cards, bundles, combined listings, selling plans; options linked to metafields | Stay excluded; linked options are copied as plain options, which the preview states |
| T18 | Admin hand edit: absolute or delta, and with a stale page | Explains what a person sees |

## 15. What cannot be guaranteed

1. **Overselling the last unit cannot be prevented.** Both stores show the same full number. Two checkouts can sell the last unit inside the delay between stores: about 2 to 5 s in the model on assumed delays, never measured. An outage widens that to everything sold on each side since it began. The app then shows a negative number in both admins and records it as oversold. A person must resolve the unfillable order. The owner accepts this by ticking its statement on the Start form (5.2 step 3), and the app must never claim otherwise.
2. **Equal does not mean right.** Once a wrong number is in both stores, they agree and no sweep can see it. Only a physical count entered by a person fixes it.
3. **Every change is believed.** A bad import below the limits, a typo, a single accidental zero after its 60 s wait, or an ERP restating an old number spreads to both stores. A second sync tool is stopped only by the key edit limit. The audited statement on the Start form is the only defence against outside writers. Reject overwrites any non-order change made on the held store during the hold, and "Put them back" overwrites one typed in that store before its next read.
4. **A hand edit is a change, not an absolute number.** Typing 150 while a sale is in flight can leave 140. "Set both to N" is the exact tool. The same correction typed into both stores within about 2 s counts twice; the same large correction typed into both holds for a person, who should pick Set both. A person equalising by hand during a pause counts twice; Help says to change stock in one store only during a pause.
5. **A busy SKU drifts during a burst.** At 3 sales a second per store the model averaged 36 units apart, worst 544, and ended correct.
6. **A person's edit between the app's read and write is overwritten and not logged,** on product fields, about 1 to 2 seconds. It cannot be closed, because `productUpdate` has no compare-and-swap. A late-landing write can do the same. It is rare and silent. Stock does not have this problem.
7. **"Newest wins" is a logged best effort.** It uses Shopify's `updatedAt`, which a sale or any other edit also moves, so the side that sold last can look newest. In the model it named the wrong winner in 10% of both-edited fields on the bothEdits profile, 15% on clean and 21% on harsh. Every overwrite is logged with both values, so a person can re-enter the loser.
8. **Option changes wait for a click.** A rename, a new option on an existing product, or an option or value reorder holds until someone presses "Use store A's" or "Use store B's", and until then a new variant using the renamed value waits too. Until deletes are on, the rewrite is refused and a person makes the options match by hand; once they are on, a variant a person adds in the rewritten store between the app's read and its call is removed. Variant order may differ between the stores.
9. **Some edits never cross on their own.** An edit that fires no delivery and does not move `updatedAt` stays different until that product next changes (T13).
10. **A delete cannot be undone.** A product a person recreates by hand from the last copy gets a new GID, and loses collections, metafields, translations and URL history, and its images if Shopify's CDN URLs do not survive the delete (T9). A live edit on the twin is removed from the store, kept only in the last copy. Open orders on the twin are not checked.
11. **Stuck or unresolvable writes need a person, or time.** A request stuck at Shopify keeps that side's changes waiting, for hours in the worst case. An outage over 23 hours with a write in flight can hold a key until someone answers.
12. **A database restore double-counts unless the runbook is followed.**
13. **`on_hand` and inventory reports will differ between stores.** History in both fills with "correction" lines from the other store's sales, which distorts inventory value and adjustment reports. Stock at unmapped locations is not mirrored, so store totals can differ, and a sale taken from an unmapped location never crosses.
14. **Tracking returns are approximate.** Whatever a person typed on a returning side is overwritten when the other side stayed valid. The model ends wrong in 69 of 6,000 worlds with no other faults, 954 with them.
15. **Nobody is told outside the dashboard.** A stop or an unreachable store shows only on the dashboard until someone opens it (section 16, question 22).
16. **A second store with products that no link holds blocks Start (5.2 step 2).** A product created by hand in one store with a SKU the other already has holds instead of linking.
17. **Nothing here has run on Shopify.** If T1 fails, crash recovery does not hold. Limits are guesses until the trial gives real rates. Batching, rate limits, SQL isolation and the two paths together are unproven. First-copy speed and scale are estimates. Webhooks can be late or lost, so "both stores show the same number" is eventual: seconds normally, minutes on lost webhooks, hours in an outage.

## 16. Open questions, decided

On 2026-11-08 the project owner decided that no question goes to the client and that the lead picks the best path. Each row below is a decision: the client's own words where they exist, otherwise the choice that keeps every requirement and fails safe. Nothing here waits for an answer, and package 1 can start. The in-app steps that only the client can take, as the Shopify account owner, stay: installing each app, approving its scopes, the delete approvals and the two ticks at Start.

Decided for the client's stores:

| # | Question | Decision, and why |
|---|---|---|
| 1 | Locations: which hold stock, which fulfil online orders, and one number per location or a total? | One number per mapped location, one to one, never a total (A2). Shopify keeps stock per location, so a total cannot be written back without an allocation rule; with one location per store the two are the same. When each store has exactly one active location that fulfils online orders, the switch-on page offers to map those two in one click (5.2 step 3); otherwise the owner maps them on the existing page. A location left out is shown with its stock and is not mirrored |
| 2 | Do both stores sell one shared physical stock? | Yes, from the client's own words (A1). If the client ever says otherwise, Turn off; separate stocks are not built |
| 3 | Does anything else write stock or products (ERP, POS integration, Flow, another app)? | Assumed no. The owner ticks a statement saying so on the Start form (5.2 step 3). If it is wrong, an outside writer's changes spread to both stores; only the key edit limit stops a second sync tool (15.3) |
| 4 | Are negative numbers acceptable as the honest record of an oversell? | Mirrored negative, as Shopify itself records an oversell. CLAMP if T5 shows Shopify refuses it; "Switch this pair to CLAMP" stays as an owner action |
| 5 | Accept in writing that overselling the last unit cannot be ruled out? | The switch-on page states it, and Start needs the owner's audited tick on it (5.2 step 3, 15.1). That tick is the written acceptance. Help states it too |
| 6 | Is the first list's "B does not sync back" reversed? | Yes, by the project owner's instruction of 2026-11-07 and the client's later answers on stock and deletes. The safety is in the rollout: Watch only first, then a small trial (section 14) |
| 7 | Deletes: B to A? Delete beats a live edit? Grace period? | Both ways, as the client asked. Delete beats a live edit, after a 10-minute grace with Keep it and a last copy. Each direction needs its approval in the app, and deletes that reach the origin also wait for the project owner's confirmation at go-live, so that approval is offered only on the dashboard (section 9). A direction without approval goes to DELETE_HELD |
| 8 | Is the second store empty? | Yes, as the client said. Start refuses while it has products that no link holds (5.2 step 2); the owner then links them by hand or deletes them. Linking by SKU returns to scope only if a real store needs it |
| 9 | Catalog size? | Not needed in advance. Paged copy and sweeps, products over 250 variants excluded and listed, and the preview counts products, variants and keys before every Start. Above about 20,000 keys the preview says a full stock sweep can take longer than 30 minutes; the trial's measured rates decide whether a bulk read is built before stage 9 (section 14) |
| 10 | Which publications should copies go on? | The same channels as the original. Each publication whose `catalog.title` also names a publication in the other store is pre-selected, and a copy goes only to chosen ones that hold its original (5.2 steps 3 and h). The owner can untick any before Start |
| 11 | Should gift cards, bundles and combined listings sync? | Excluded and listed |
| 12 | Should metafields sync? | No. The client's list names products, descriptions, images, variants, SKUs and prices |
| 13 | Who will press Retry and Sync now day to day? A staff account can only view | Only the Shopify account owner of either store can act |

For the project owner:

| # | Decision | Default in this brief |
|---|---|---|
| 14 | Fourth switch `PRODUCT_DELETE_ENABLED` | Yes, off by default |
| 15 | Delete approval by the owner of the store that loses products | Recommended |
| 16 | Status and tracking follow both ways | Yes. Spec 373 asks for approval, so the preview states it |
| 17 | Limits in sections 4.1 and 11 | As listed, tuned from the trial |
| 18 | Same-second ties go to the origin store | Yes |
| 19 | The lost edit window stays | Accepted, stated in Help |
| 20 | Ask Shopify Partner Support about two custom apps through one backend | Before any real store |
| 21 | Hiding a product from a sales channel in one store does not hide it in the other; status changes do cross. Variant-level publishing is not copied. Accept? | Copies follow the origin's publications once, at creation |
| 22 | External alerts for a stop, an unreachable store or a stuck write | Not built in this design. Decided again before stage 9 (whole catalog); at minimum someone checks the dashboard daily |

## Appendix A: operations, validated against Admin GraphQL 2026-10

Parsing only. None has run on a store. Page sizes are starting values, to be confirmed by T15. Literals show input shapes.

```graphql
# ---- stock lane ----
query SyncPilotStockRead($itemIds: [ID!]!, $locationId: ID!) {
  nodes(ids: $itemIds) {
    id
    ... on InventoryItem {
      tracked
      updatedAt
      inventoryLevel(locationId: $locationId, includeInactive: true) {
        id
        isActive
        updatedAt
        location { id isActive }
        quantities(names: ["available", "committed"]) { name quantity updatedAt }
      }
    }
  }
}

mutation SyncPilotStockApply($input: InventoryAdjustQuantitiesInput!, $idempotencyKey: String!) {
  inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup {
      id
      createdAt
      reason
      referenceDocumentUri
      changes(quantityNames: ["available"]) { name delta quantityAfterChange }
    }
    userErrors { code field message }
  }
}

mutation SyncPilotStockActivate($inventoryItemId: ID!, $locationId: ID!, $idempotencyKey: String!) {
  inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId) @idempotent(key: $idempotencyKey) {
    inventoryLevel { id isActive updatedAt quantities(names: ["available"]) { name quantity } }
    userErrors { field message }
  }
}

query SyncPilotStockHistoryLink($id: ID!) {
  inventoryItem(id: $id) { id sku tracked inventoryHistoryUrl duplicateSkuCount }
}

# ---- switch-on ----
query SyncPilotPreflight {
  shop {
    id
    myshopifyDomain
    currencyCode
    plan { partnerDevelopment shopifyPlus publicDisplayName }
    resourceLimits { locationLimit maxProductOptions maxProductVariants }
  }
  productVariantsCount(limit: null) { count precision }
  productsCount(limit: null) { count precision }
  currentAppInstallation { accessScopes { handle } }
}

# Named apart from the import's LOCATIONS_QUERY (`SyncPilotLocations`, sync-operations.ts:27-34), which stays as it is.
query SyncPilotSwitchOnLocations($after: String) {
  locations(first: 100, after: $after, includeInactive: true, includeLegacy: true) {
    nodes { id name isActive activatable deactivatable fulfillsOnlineOrders hasActiveInventory shipsInventory isFulfillmentService }
    pageInfo { hasNextPage endCursor }
  }
}

# Sales channels only: the catalogs resourcePublicationsV2 returns by default.
query SyncPilotPublications($after: String) {
  publications(first: 50, after: $after, catalogType: APP) {
    nodes {
      id
      supportsFuturePublishing
      autoPublish
      catalog { id title ... on AppCatalog { apps(first: 1) { nodes { id title handle } } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}

query SyncPilotPairIdDefinition {
  metafieldDefinition(identifier: { ownerType: PRODUCT, namespace: "$app", key: "sync_id" }) {
    id
    namespace
    key
    type { name }
    capabilities { uniqueValues { enabled } }
  }
}

# The preview's product figures that the import does not read (5.2 step 3). Page size 20 keeps the request under 1000 points; T15 confirms.
query SyncPilotPreviewProducts($after: String) {
  products(first: 20, after: $after, sortKey: ID) {
    nodes {
      id
      isGiftCard
      combinedListingRole
      hasVariantsThatRequiresComponents
      requiresSellingPlan
      variantsCount { count precision }
      options { linkedMetafield { namespace key } }
      otherMedia: media(first: 1, query: "media_type:VIDEO OR media_type:EXTERNAL_VIDEO OR media_type:MODEL_3D") { nodes { id mediaContentType } }
      resourcePublicationsV2(first: 10, onlyPublished: true) { nodes { publication { id } } }
    }
    pageInfo { hasNextPage endCursor }
  }
}

# ---- product reads ----
query SyncPilotProductCore($id: ID!) {
  shop { myshopifyDomain }
  product(id: $id) {
    id
    title
    handle
    status
    descriptionHtml
    vendor
    productType
    tags
    templateSuffix
    createdAt
    updatedAt
    publishedAt
    isGiftCard
    combinedListingRole
    hasVariantsThatRequiresComponents
    requiresSellingPlan
    hasOnlyDefaultVariant
    variantsCount { count precision }
    mediaCount { count precision }
    seo { title description }
    category { id }
    options { id name position linkedMetafield { namespace key } optionValues { id name hasVariants } }
    marker: metafield(namespace: "$app", key: "sync_id") { value }
  }
}

query SyncPilotProductVariants($id: ID!, $first: Int!, $after: String) {
  product(id: $id) {
    id
    variants(first: $first, after: $after) {
      nodes {
        id
        title
        sku
        barcodes(first: 5) { nodes { value type } pageInfo { hasNextPage } }
        price
        compareAtPrice
        taxable
        inventoryPolicy
        position
        updatedAt
        requiresComponents
        selectedOptions { name value optionValue { id } }
        media(first: 1) { nodes { id } }
        inventoryItem { id tracked requiresShipping updatedAt unitCost { amount } countryCodeOfOrigin harmonizedSystemCode measurement { weight { value unit } } }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}

query SyncPilotProductMedia($id: ID!, $first: Int!, $after: String) {
  product(id: $id) {
    id
    media(first: $first, after: $after, sortKey: POSITION) {
      nodes {
        id
        alt
        mediaContentType
        status
        mediaErrors { code details message }
        ... on MediaImage {
          createdAt
          updatedAt
          fileStatus
          fileErrors { code details message }
          image { url width height altText }
          mimeType
          originalSource { fileSize }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}

query SyncPilotMediaStatus($ids: [ID!]!) {
  nodes(ids: $ids) {
    id
    ... on MediaImage {
      alt
      status
      fileStatus
      mediaErrors { code details message }
      fileErrors { code details message }
      image { url width height }
      originalSource { fileSize }
    }
  }
}

query SyncPilotProductExists($ids: [ID!]!) {
  shop { myshopifyDomain }
  nodes(ids: $ids) {
    id
    ... on Product { title status updatedAt }
  }
}

query SyncPilotProductByPairId($identifier: ProductIdentifierInput!) {
  productByIdentifier(identifier: $identifier) { id handle updatedAt }
}

query SyncPilotNewProductClassify($id: ID!) {
  product(id: $id) {
    id
    createdAt
    updatedAt
    handle
    title
    status
    isGiftCard
    combinedListingRole
    hasVariantsThatRequiresComponents
    requiresSellingPlan
    variantsCount { count precision }
    marker: metafield(namespace: "$app", key: "sync_id") { value }
    variants(first: 50) { nodes { id sku selectedOptions { name value } } pageInfo { hasNextPage endCursor } }
  }
}

query SyncPilotVariantsBySku($query: String!, $after: String) {
  productVariants(first: 100, after: $after, query: $query) {
    nodes { id sku product { id handle } inventoryItem { id tracked } }
    pageInfo { hasNextPage endCursor }
  }
}

query SyncPilotChangedProducts($after: String, $query: String!) {
  products(first: 100, after: $after, query: $query, sortKey: UPDATED_AT) {
    nodes { id handle status updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}

query SyncPilotProductSweepPage($after: String) {
  shop { myshopifyDomain }
  productsCount(limit: null) { count precision }
  products(first: 250, after: $after, sortKey: ID) {
    nodes { id updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}

query SyncPilotProductPublications($id: ID!) {
  product(id: $id) {
    id
    status
    resourcePublicationsV2(first: 20, onlyPublished: true) {
      nodes { publication { id catalog { title } } isPublished publishDate }
    }
  }
}

query SyncPilotProductOperation($id: ID!) {
  productOperation(id: $id) {
    __typename
    status
    product { id handle updatedAt descriptionHtml }
    ... on ProductSetOperation { id userErrors { code field message } }
    ... on ProductDeleteOperation { id deletedProductId userErrors { field message } }
  }
}

query SyncPilotItemLevels($id: ID!, $after: String) {
  inventoryItem(id: $id) {
    id
    sku
    tracked
    trackedEditable { locked reason }
    inventoryLevels(first: 50, after: $after, includeInactive: true) {
      nodes {
        id
        isActive
        updatedAt
        location { id isActive }
        quantities(names: ["available", "on_hand", "committed"]) { name quantity updatedAt }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
}

# productReorderMedia returns only a job; a pass skips the media order compare on that side until done.
query SyncPilotJobStatus($id: ID!) {
  job(id: $id) { id done }
}

# ---- product writes: a response is the base only for the fields it selects ----
# Page sizes in the response are variables set to the product's real counts (section 6).
mutation SyncPilotProductSet($input: ProductSetInput!, $identifier: ProductSetIdentifiers, $synchronous: Boolean!, $variantsFirst: Int!, $mediaFirst: Int!) {
  productSet(input: $input, identifier: $identifier, synchronous: $synchronous) {
    product {
      id
      title
      handle
      status
      descriptionHtml
      vendor
      productType
      tags
      updatedAt
      seo { title description }
      category { id }
      options { id name position optionValues { id name } }
      media(first: $mediaFirst, sortKey: POSITION) { nodes { id alt status mediaContentType } }
      variants(first: $variantsFirst) {
        nodes {
          id
          sku
          price
          compareAtPrice
          taxable
          inventoryPolicy
          position
          updatedAt
          selectedOptions { name value optionValue { id } }
          inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
    productSetOperation { id status userErrors { code field message } }
    userErrors { code field message }
  }
}

# "Use store A's" or "Use store B's" only (5.4 Structure). Its own name, so WRITE_GATES gives it the delete gate: the list removes any variant it omits.
mutation SyncPilotStructureRewrite($input: ProductSetInput!, $identifier: ProductSetIdentifiers!, $synchronous: Boolean!, $variantsFirst: Int!) {
  productSet(input: $input, identifier: $identifier, synchronous: $synchronous) {
    product {
      id
      updatedAt
      options { id name position optionValues { id name hasVariants } }
      variants(first: $variantsFirst) {
        nodes { id sku position updatedAt selectedOptions { name value optionValue { id } } inventoryItem { id tracked } }
        pageInfo { hasNextPage endCursor }
      }
    }
    productSetOperation { id status userErrors { code field message } }
    userErrors { code field message }
  }
}

# media(last: 5) finds a new image on a product that already has 50 or more.
mutation SyncPilotProductFields($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
  productUpdate(product: $product, media: $media) {
    product {
      id
      title
      handle
      status
      descriptionHtml
      vendor
      productType
      tags
      updatedAt
      seo { title description }
      category { id }
      media(last: 5, sortKey: POSITION) { nodes { id alt status mediaContentType } }
    }
    userErrors { field message }
  }
}

mutation SyncPilotVariantsUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: false) {
    product { id updatedAt }
    productVariants {
      id
      sku
      price
      compareAtPrice
      taxable
      inventoryPolicy
      updatedAt
      barcodes(first: 5) { nodes { value type } }
      selectedOptions { name value optionValue { id } }
      inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
    }
    userErrors { code field message }
  }
}

mutation SyncPilotVariantsCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
  productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
    product { id updatedAt }
    productVariants {
      id
      sku
      price
      compareAtPrice
      taxable
      inventoryPolicy
      updatedAt
      barcodes(first: 5) { nodes { value type } }
      selectedOptions { name value optionValue { id } }
      inventoryItem { id tracked requiresShipping measurement { weight { value unit } } }
    }
    userErrors { code field message }
  }
}

mutation SyncPilotVariantsDelete($productId: ID!, $variantsIds: [ID!]!) {
  productVariantsBulkDelete(productId: $productId, variantsIds: $variantsIds) {
    product { id updatedAt }
    userErrors { code field message }
  }
}

mutation SyncPilotFileReferences($files: [FileUpdateInput!]!) {
  fileUpdate(files: $files) {
    files { id fileStatus alt }
    userErrors { code field message }
  }
}

# Only for a FAILED image the app added (INVALID_FAILED_MEDIA_STATE, 5.4).
mutation SyncPilotFileDelete($fileIds: [ID!]!) {
  fileDelete(fileIds: $fileIds) {
    deletedFileIds
    userErrors { code field message }
  }
}

mutation SyncPilotReorderMedia($id: ID!, $moves: [MoveInput!]!) {
  productReorderMedia(id: $id, moves: $moves) {
    job { id done }
    mediaUserErrors { code field message }
  }
}

mutation SyncPilotVariantMediaAttach($productId: ID!, $variantMedia: [ProductVariantAppendMediaInput!]!) {
  productVariantAppendMedia(productId: $productId, variantMedia: $variantMedia) {
    productVariants { id }
    userErrors { code field message }
  }
}

mutation SyncPilotVariantMediaDetach($productId: ID!, $variantMedia: [ProductVariantDetachMediaInput!]!) {
  productVariantDetachMedia(productId: $productId, variantMedia: $variantMedia) {
    productVariants { id }
    userErrors { code field message }
  }
}

mutation SyncPilotPublish($id: ID!, $input: [PublicationInput!]!) {
  publishablePublish(id: $id, input: $input) {
    publishable { ... on Product { id status } }
    userErrors { field message }
  }
}

mutation SyncPilotProductDelete($input: ProductDeleteInput!, $synchronous: Boolean) {
  productDelete(input: $input, synchronous: $synchronous) {
    deletedProductId
    productDeleteOperation { id status deletedProductId userErrors { field message } }
    userErrors { field message }
  }
}

mutation SyncPilotStagedUpload($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}

mutation SyncPilotTagsAdd($id: ID!, $tags: [String!]!) {
  tagsAdd(id: $id, tags: $tags) {
    node { id ... on Product { tags updatedAt } }
    userErrors { field message }
  }
}

mutation SyncPilotTagsRemove($id: ID!, $tags: [String!]!) {
  tagsRemove(id: $id, tags: $tags) {
    node { id ... on Product { tags updatedAt } }
    userErrors { field message }
  }
}

# ---- input shapes, validated as literals ----
# Shape of a create: pair id in the app-reserved namespace, no inventoryQuantities, tracked explicit,
# filename token per image, the variant's file the same object as its files entry, cost copied once.
mutation LiteralProductSetCreate {
  productSet(
    synchronous: true
    identifier: { customId: { key: "sync_id", value: "9f6c1a0e-1111-4222-8333-444455556666" } }
    input: {
      title: "Winter hat"
      descriptionHtml: "<p>x</p>"
      vendor: "Acme"
      productType: "Hats"
      tags: ["a"]
      status: ACTIVE
      handle: "winter-hat"
      category: "gid://shopify/TaxonomyCategory/aa-1"
      seo: { title: "t", description: "d" }
      metafields: [{ namespace: "$app", key: "sync_id", type: "id", value: "9f6c1a0e-1111-4222-8333-444455556666" }]
      productOptions: [{ name: "Color", position: 1, values: [{ name: "Grey" }] }]
      files: [{ originalSource: "https://cdn.shopify.com/s/files/1/x.jpg", contentType: IMAGE, alt: "a", filename: "spm-9f6c1a0e-1.jpg", duplicateResolutionMode: APPEND_UUID }]
      variants: [
        {
          optionValues: [{ optionName: "Color", name: "Grey" }]
          position: 1
          sku: "SKU-1"
          barcodes: [{ value: "0123456789012", type: EAN }]
          price: "11.99"
          compareAtPrice: "20.00"
          taxable: true
          inventoryPolicy: DENY
          file: { originalSource: "https://cdn.shopify.com/s/files/1/x.jpg", contentType: IMAGE, alt: "a", filename: "spm-9f6c1a0e-1.jpg", duplicateResolutionMode: APPEND_UUID }
          inventoryItem: { tracked: true, requiresShipping: true, cost: "4.50", countryCodeOfOrigin: CA, harmonizedSystemCode: "650500", measurement: { weight: { unit: GRAMS, value: 10 } } }
        }
      ]
    }
  ) {
    product { id handle status updatedAt }
    productSetOperation { id status }
    userErrors { code field message }
  }
}

mutation LiteralStockAdjust($key: String!) {
  inventoryAdjustQuantities(
    input: {
      name: "available"
      reason: "correction"
      referenceDocumentUri: "gid://syncpilot/StockOp/9f6c1a0e-1111-4222-8333-444455556666"
      changes: [{ delta: -10, changeFromQuantity: 100, inventoryItemId: "gid://shopify/InventoryItem/1", locationId: "gid://shopify/Location/1" }]
    }
  ) @idempotent(key: $key) {
    inventoryAdjustmentGroup { id createdAt }
    userErrors { code field message }
  }
}

mutation LiteralVariantAdd {
  productVariantsBulkCreate(
    productId: "gid://shopify/Product/1"
    strategy: DEFAULT
    variants: [{ price: "10.00", optionValues: [{ optionName: "Color", name: "Red" }], barcodes: [{ value: "0123456789012", type: EAN }], taxable: true, inventoryPolicy: DENY, inventoryItem: { sku: "X", tracked: true } }]
  ) {
    productVariants { id sku inventoryItem { id tracked } selectedOptions { name value } }
    userErrors { code field message }
  }
}

mutation LiteralFileRefs {
  fileUpdate(files: [
    { id: "gid://shopify/MediaImage/1", alt: "new alt" },
    { id: "gid://shopify/MediaImage/2", referencesToRemove: ["gid://shopify/Product/1"] },
    { id: "gid://shopify/MediaImage/3", originalSource: "https://cdn.shopify.com/s/files/1/x.jpg" }
  ]) {
    files { id fileStatus alt }
    userErrors { code field message }
  }
}

mutation LiteralProductFieldsWithMedia {
  productUpdate(
    product: { id: "gid://shopify/Product/1", title: "t", descriptionHtml: "<p>x</p>", vendor: "v", productType: "p", handle: "h", redirectNewHandle: true, status: ACTIVE, seo: { title: "s", description: "d" }, category: "gid://shopify/TaxonomyCategory/aa-1" }
    media: [{ originalSource: "https://cdn.shopify.com/x.jpg", alt: "a", mediaContentType: IMAGE }]
  ) {
    product { id updatedAt media(last: 5, sortKey: POSITION) { nodes { id status } } }
    userErrors { field message }
  }
}

mutation LiteralProductStatusUnlisted {
  productUpdate(product: { id: "gid://shopify/Product/1", status: UNLISTED }) {
    product { id status updatedAt }
    userErrors { field message }
  }
}

mutation LiteralVariantFields {
  productVariantsBulkUpdate(
    productId: "gid://shopify/Product/1"
    allowPartialUpdates: false
    variants: [{ id: "gid://shopify/ProductVariant/1", price: "10.00", compareAtPrice: "12.00", barcodes: [{ value: "0123456789012", type: EAN }], taxable: true, inventoryPolicy: DENY, inventoryItem: { sku: "X", tracked: true, requiresShipping: true, measurement: { weight: { unit: GRAMS, value: 10 } } } }]
  ) {
    productVariants { id }
    userErrors { code field message }
  }
}

mutation LiteralStagedImage {
  stagedUploadsCreate(input: [{ resource: IMAGE, filename: "x.jpg", mimeType: "image/jpeg", httpMethod: PUT, fileSize: "1000" }]) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}
```

## Changelog

Version 2, 2026-11-08, from version 1 (1,896 lines, base `d64587f`). Item IDs are the review's: B1 to B6 blockers, M1 to M37 majors, m1 to m43 minors.

**Base and line references.** The base is now HEAD `e80aefd`. References were checked there: `installation.server.ts:85` is now `:88`, `control-plane.server.ts:791` and `:1623` are now `:794` and `:1626`, `shopify-client.server.ts:24` is now `:25`, `app.conflicts.tsx:145-146` is now `:148-149`; the currency guard is cited as `sync.ts:392-401` and the help section as `app.help.tsx:64-80`. The schema is unchanged between the two commits.

**The lead's eleven cuts, all applied.**
1. Image byte archive: cut, with its table, fetch and caps, its hold, the image route, the "who deleted" query and field, and version 1's owner question on keeping image bytes. The last copy keeps text and image URLs; T9 decides later whether bytes are needed. Staged upload stays as T9's fallback.
2. Count-once rule: cut, with its step, fields, event kind, person action, dashboard rows, constant, version 1's owner question on it and its section 15 item. A large move the same way on both sides now holds, equal or not, and the hold screen offers Set both first. `lastEditAt` stays, because the many-small-edits stop counts it.
3. Store-agree stop: cut, with its step, field, stop kind, constant and section 11 row. A database restore relies on the runbook step.
4. Weekly and on-demand deep compare: cut, with its Needs a look rows. T13 decides whether a narrow compare is needed later.
5. Option and reorder automation: cut, with its five mutations, the variant-order field and the option intent kind. Variant add and remove stay, and image order on a one-side change stays. Every other option difference raises STRUCTURE_HOLD with "Use store A's" and "Use store B's" (5.4 Structure).
6. Resume-screen choice: cut. Help says to change stock in one store only during a pause.
7. New external alert kinds: cut for now. Section 16 question 22 records that this is decided again before the whole-catalog stage, with a daily dashboard check as the minimum.
8. The no-compare fallback after two refusals: cut, with its op field, constant, literal, spec-conflict row and version 1's owner question on it.
9. Field clock: cut, with the per-field hashes, the 60 s wait for a current clock and the options and media hash clocks. Newest wins by `ProductVariant.updatedAt` for variant fields and `Product.updatedAt` otherwise, always logged APPROXIMATE. One catalog hash and the stock hash stay. On the same seeds the clock had 260 of 4,223 wrong winners on bothEdits, 262 of 2,052 on clean, 354 of 2,058 on lostDeliveries and 361 of 1,966 on harsh, against 418, 305, 330 and 428 now (3.2), with no new breach. Image order changed on both sides falls to the origin.
10. Auto-link by SKU and the baseline rule: cut, with the switch-on rule, its field, the link-source value, the both-have-products path, version 1's client question on which differing number stands, and the SKU spec-conflict row. Start refuses in plain words when the other store has products that no link holds (5.2 step 2; the checks below widened it from "not linked by hand"). The SKU lookup is a guard that holds. Manual links, with the owner picking the winner, stay. Question 8 records that this returns to scope if the second store is not empty. HELD_BASELINE stays for keys where both sides already hold numbers and no side won (4.4).
11. The bulk export and its status query: cut, until question 9's answer says otherwise.

**Blockers.** B1 to B6 applied. B3's clear now has one stop kind, because cut 3 removed the other. B2's dirty-row rule also requires a mapped location, so a sale at an unmapped location starts no pass.

**Majors.**
- Applied as written: M2 to M10, M14 to M16, M18 to M25, M27, M29, M30, M32, M35, M36, M37. M28's order replaces section 12's, adjusted for cuts 1, 5, 9 and 10.
- M1: applied, except item g (the Resume list and its read job), moot by cut 6.
- M11: applied. Its deep-compare row is moot by cut 4 and its archive-images code by cut 1; the baseline-choice code is read as the HELD_BASELINE state, with the other states the page reads directly (section 7).
- M12: applied, merged with M21's CHECK: Turn off makes links holding one GID ABANDONED, because UNLINKED needs both.
- M13: moot by cut 3. Its preferred text is what the cut needs, and it is applied in 4.7, 11 and 15.
- M17: applied for media order; the variant-reorder half is moot by cut 5.
- M26: applied. The bulk-export row is moot by cut 11; the staged-upload row covers the image fallback and a recreate, because cut 1 removed uploads from stored bytes.
- M31: applied, adapted to WPSA2, whose brief already adds a per-store advisory lock to `refreshWhenDue`. Package 1 adds the in-process promise, and builds the lease on `ShopStockHealth.refreshLeaseUntil` only if that lock is absent.
- M33: applied. The image-route part is moot by cut 1.
- M34: the half about the rule cut 2 removes is moot. The other half, clearing `forceAccept` when `d = 0` (Observe 5), does not depend on that rule and is applied.

**Minors.**
- Applied as written: m1 to m4, m10 to m13, m15 to m20, m23 to m25, m27, m29, m31 to m33, m35, m37 to m43.
- m5: the first option: cost, country of origin and HS code are sent at creation and read once.
- m6: replaced by cut 10's refusal.
- m7: the first option: the WPMA cutover is stage 2, before any other dev-store stage, and T19 is dropped.
- m8: applied, except the SKU attestation at `app.mappings.tsx:394`, which stays because under cut 10 SKUs never link products; only the "variants second" part of `:239` changes.
- m9: moot by cut 7, which does what m9 proposed.
- m14: applied for 5.2 f; the archive half is moot by cut 1.
- m21: mostly moot by cut 5. The rest is applied: `linkedMetafield` is read, the preview says linked options are copied as plain options, and T17 checks it.
- m22: moot by cut 2.
- m26: applied, except its item on the store-agree step, moot by cut 3.
- m28: the image-bytes part is moot by cut 1; batched deletes before erasure and the 100,000-event test are applied.
- m30, m34, m36: applied, but the review gave the critic's statements, sentence and one-line fixes only in summary, so they were written here from the schema and code at `e80aefd` (section 7's three UPDATE statements; section 9's sentence on new pages; section 7's mapping states, fence, `queuedVersion`, `StockOp.origin`, `StockKeySide.lastSignal`, tie source, Mappings page states and `SkuClaim` key).

**Section 7 and Appendix A list.** Applied, except the Resume read job (cut 6). Appendix A now has 46 operations, after the checks below removed `SyncPilotStockOpProof`; all 46 were parsed again by the dev MCP validator against 2026-10 on 2026-11-08, and none has run on a store. `as-design\wpas-check\wpas-ops.graphql` lies outside the brief's folder and was not updated; Appendix A supersedes it.

**Added so a fix can be built; not in the review.** `StockKey.rebaselineFrom` and Observe's re-baseline step, for the pair-wide re-baseline that 4.7 and B5 require. `PairAutomation.lastManual`, for M1's "Last manual sync" line. `ProductMapping.tagBase`, for M36's shared tag base. The seed rules for a null `seedKnownOther` (4.4), which join B2, M27, M35 and cut 10 in one step. `StockKey_due` without a state filter, because M4 and m40 wake SEED_BLOCKED and RETIRED keys. How the manual link makes the winner's values cross (5.1), which M27 names and no text defined. `INVENTORY_ITEMS_UPDATE` in the stock webhook bucket. New named scenarios for B3, M5, M35 and cut 5's rewrite.

**Not applied.** No item was left out. The simulator was not re-run on version 2: section 3 marks the figures the cuts change and says which runs predate the cuts and the review's fixes.

**Two checks of version 2, 2026-11-08.** Two independent checks of this text raised 46 items. Each was verified against this text, the errata and version 1. All 46 were real and are fixed; none was rejected. Where two items named one gap, one fix covers both. Item numbers are the order the checks gave them, not the `item` field of `v2-check1-problems.json`: items 1 to 12 here are its items 35 to 46, and item n from 13 on is its item n - 12.
- Start's refusal and the second Start (items 1, 18). A link of the pair holds a product whatever the link's state. Start refuses only while the other store has products that no link holds, so the trial's copies and Turn off's rows do not block it. `originSide` is set at Start and kept by a second Start and a Start after Turn off. Start on an ON pair with `trialTag` set is stage 9's second Start; Start is refused while PAUSED. The feed gives untagged products EXCLUDED(TRIAL) links, and a second Start's feed returns them to QUEUED, from either store (5.2 steps 2, 4, 5; A5; 9; 14 stage 9; 15.16; question 8; 13).
- Held deletes (items 2, 26). New `ProductMapping.deleteGatesOpenAtSeen`. Stage 3 holds a delete unless both gates were open when it was seen and are open now; Delete now skips the seen-time condition. Re-arm queues `PRODUCT_DELETE` for every past-due DELETE_WAIT and DELETING link whatever the gates, so a lost job ends in DELETE_HELD, not in a silent wait. Stage 2 shows "Waits for Delete now" for such a delete. A section 13 Gates test (5.5, 6, 7, 13).
- Rows left by Turn off (items 3, 19). Turn off marks its UNLINKED and ABANDONED rows with `holdReason` TURNED_OFF, so they differ from links a person stopped by hand. The feed reuses the ABANDONED ones, and the UNLINKED ones whose copy is gone, with `copyRound + 1`; UNLINKED ones whose two products exist are listed and relinked at Start (step 2), not in the feed. Test: trial, Turn off, Start again (9, 5.2, 6, 7, 13).
- Accept (item 4). Accept clears `heldDelta`, and the anchor clears `forceAccept`. A stock row (4.5, Observe 4, 13).
- End of a first copy and publishing (items 5, 35). New `StockKey.settledAt`, set by the seed transaction or RECORD APPLIED the first time both sides show `target`. Publishing waits until every key of the copy has it or is SEED_BLOCKED for over 10 minutes, with job key `publish:<linkId>:<copyRound>`, requeued on re-arm. The run ends only when every key it created has settled, is SEED_BLOCKED, or has a side held or blocked (4.4, 5.2 step 8, 6, 7, 13).
- Run mode (items 6, 16). Section 9 defines run mode and writing mode; Claim cites it. Without writing mode the stock write step logs WOULD_WRITE and waits 60 s, and a job reschedules when ON and ends when OBSERVING. In OBSERVING, Observe runs as a shadow ledger, seeds run without activating, and holds and stops are logged, not applied. Start from OBSERVING re-baselines keys that have a `seedSide` and re-seeds the rest. A RUNNING `FirstCopyRun` counts as a window only on an ON pair (4.1, 4.2, 4.4, 5.2 step 4, 6, 9).
- Held variant removal (items 7, 13). `VariantMapping.state` gains DELETE_HELD. A pass skips such a row, no switch or approval releases it, and Needs a look reads it directly with Delete now and Keep it (5.4, 5.5, 7, 9). A state replaces item 7's proposed conflict code, because only a state also stops the next pass from deleting the variant.
- Simulator figures (item 8, and 15.14 in item 42). 2.2, 2.3, 3.1, 3.2 and 15.14 now take every figure from `results\final-no-count-once`: 27 wrong worlds at most 4 units off, 1,633 held, tracking errors 69, 954 and 166, i4 0 and 175, held 19 and 12. 3.1 says that run still has cut 8's fallback.
- A stop under an owner pause (item 9). One rule before every row of the section 9 table: no stock key is claimed or seeded while `stockStop` or `needsRebaseline` is set, owner windows included. A test (13).
- Watch only (item 10). An unknown GID runs 5.3 steps 1 to 6 as reads only and logs WOULD_COPY or WOULD_EXCLUDE (5.3, 9, Activity, 13).
- Turn off with open stock ops (items 11, 27). Refused while any is SENT or AMBIGUOUS (9, 13).
- The cut 8 mention left in 2.4 is removed (item 12).
- "The large fields" (item 14). Observe 5 and `sizeVerdict` clear only `largeSince` and `largeDelta`; `lastLargeAt` and `lastLargeDelta` stay for the both-sides check. A stock row (4.2, 13).
- "Put them back" (item 15). New `PairAutomation.stockStopSide` and `putBackUntil`. STOP records the side, and Observe 7 rejects each non-order change on that side while the window is open; changes accepted before the stop are said to stay (4.1, 4.2, 4.5, 7).
- Package map and build order (items 17, 21, 22, 23, 24, 25, 33, 39, 40). Package 1 keeps only `SyncPilotStockRead` and `classifyRead` from Read, and takes run mode, job claims, the THROTTLED rule, the lanes, `WRITE_OPERATIONS`, the WP04 fixes, privacy and SYNC_PURGE, and the simulated clock. Package 2 takes the stock half of OBSERVING, location map changes, `SyncPilotChangedProducts` and `SyncPilotStockHistoryLink`; 4.4 Publishing goes to package 4 and `ProductArchive` to 7. Package 3 names 5.6, Sync this product and its jobs, and creates no NEW_PRODUCT job before package 4. Package 7 names `PRODUCT_DELETE` and takes `SyncPilotItemLevels`. Image pairing by stamp is package 6. Section 13's Claim, Gates and Migration bullets and two stock rows carry their package. Intake's hash path is tested on inserted `LinkSide` rows until package 3 writes them.
- Pairing again (item 20). The owner resumes, with no new preview; Resume sets `turnedOnBy`; delete approvals are given again; 5.5 says suspended deletes come back at Resume as DELETE_HELD (4.7, 5.5, 9).
- RESOLVE (item 28). Closed gates leave an op alone only under 23 h; past 23 h a non-value closes it as ASSUMED_NOT_APPLIED and anchors (4.3, 10).
- "Use store B's" (item 29). Described as the mirror of A's, and named in 3.4, 8, 10, 13, T7 and package 5.
- Codes and kinds (item 30). StockEvent kind BOTH_INVALID; OPEN code STOCK_BOTH_INVALID with a Needs a look row; a refused tracking write shows as FIELD_REJECTED on `tracked`; READ_BACK_DIFFERS and DUPLICATE_SKU are inserted RESOLVED and shown in Activity (4.2, 4.4, 7, 9).
- Owner actions (item 31). Retry on a SEED_BLOCKED key; Check now opens the key's window; Switch this pair to CLAMP is an owner action; "Sync now" named as section 9 names it (4.5, 9, 10).
- Counters (item 32). `editWindowStart` starts again after 10 minutes; new `StockOp.failedAnswers`; the loop stop counts the link's `WriteIntent` rows; Write 1 checks `turnedOnBy` as `assertApprover` does (4.2, 5.4, 7).
- A seed with no winner (item 34). A null or inactive level is activated; any other non-value is SEED_BLOCKED (4.4).
- BOTH_GONE (item 36) is an archive status, followed by stage 6 (5.5).
- Pass and re-created variants (item 37). After 3 stale tries the read is accepted; a re-created variant matches by SKU when it is not blank, or else by option values (5.4).
- Sweeps (item 38). 4.6 names both changed sweeps, T3 tunes the stock one, and 5.2 step 8 runs a 5.6 full sweep and signals every key.
- Unused parts (item 41). `SyncPilotStockOpProof`, `StockKeySide.statusDetail`, `MediaLink.originSide` and the `createdBy` value RESTORE are dropped; an image removal writes `removedBySide` and `removedAt`; Keep it and Restore reuse the link (6, 7, Appendix A).
- Stale marks (item 42). The 3.2 row measured on the SKU auto-link path and section 13's crash figures say they predate the cuts.
- Recreated images (item 43). On IMAGE_DOWNLOAD_FAILURE, a code the dev MCP lists in 2026-10's `MediaErrorCode`, a recreate falls back to a staged upload (5.5).
- Wording (items 44, 45, 46). Section 9 says who approved which delete direction and that both start unapproved in the app; "this package" became "this design" or "any of the eight packages" in all five places; section 8 and this changelog give one validation date, because all 46 operations passed the dev MCP validator against 2026-10 again on 2026-11-08.

Added so these fixes can be built, and not named by the checks: the `publish:` job key and its re-arm; `PRODUCT_COPY` step b's EXCLUDED rule, so a row the feed reuses never sends an excluded kind; the would-write retry of 60 s and the put-back window in 4.1; a DELETE_HELD variant row missing on both sides becomes REMOVED; new section 13 rows and tests for the fixes above. None of these rules was modelled; the simulator was not re-run.

**No client questions, 2026-11-08.** The project owner decided that no question goes to the client and that the lead picks the best path. Section 16's client rows are now decisions, and none waits for an answer, so package 1 no longer waits for the client. The lead's choices:
- Locations (question 1): one number per mapped location, one to one, never a total. The two unique indexes on `LocationMapping` already refuse a location mapped twice. New: a one-click proposal to map the two online-order locations when each store has exactly one (5.2 step 3, section 9, section 13 Switch-on choices).
- Shared stock and two-way (questions 2 and 6): settled by the client's own words and the project owner's instruction (A1, 2.5).
- Oversell and outside writers (questions 3 and 5): the checklist and the statement became two ticks on the Start form, audited, which Start and a second Start require. They are the written acceptance (5.2 steps 3 and 4, 14 stage 7, 15.1).
- Deletes (question 7): both ways. B to A waits only for the project owner's confirmation at go-live (section 9).
- Catalog size (question 9): the preview counts products, variants and keys and warns above about 20,000 keys; the trial's rates decide the bulk read (A10, 4.6, 5.2 step 3).
- Publications (question 10): pre-selected by matching `catalog.title`, so copies go on sale where their originals are; the owner can untick (5.2 step 3, section 9).
- Stage 7 no longer needs the client's written answers; it still needs Partner Support's answer (section 14).
None of this was modelled. The location proposal and the publication pre-selection use fields `SyncPilotLocations` and `SyncPilotPublications` already read, so Appendix A is unchanged.

**Round 2 checks, 2026-11-08.** Four checks of this text raised 97 items: A for the fixes, B for lifecycles, C for write gates, D for package builds. Each was verified against this text, version 1, the errata, `v2-check1-problems.json` and the code at `e80aefd`, with Shopify facts from the dev MCP (Admin 2026-10). All 97 are real, and none was rejected. Items that named one gap share one fix, and a bullet says so where the fix differs from an item's proposal. No figure is stale: none of these behaviours is in the simulator, and the one rule it does model, closing an intent that is neither sent nor old, now matches it.
- Held changes and Reject (A1). `heldDelta` is always the edit part, `d + (c - seenCommitted)`, at HOLD and HELD_RUNAWAY as at the put-back, so orders taken during the large wait count at Reject. A stock row (4.2 Observe 7 and 8, 7, 13).
- Put them back (A4). The 10-minute clock becomes a mark: `StockKeySide.putBack` on every live side of the stop's side, consumed by that side's next read however long it stays unread, and cleared by an Accept on that key. `PairAutomation.putBackUntil` and the put-back window are dropped, and 15.3 says a change typed in that store before the read is put back too. A stock row (4.1, 4.2, 4.5, 7, 13, 15).
- End of a first copy and publishing (A2, B3, A29, D18, and A5 and C10 in part). Any transaction that leaves both sides' `seen` at `target` sets `settledAt`. A key is done when settled, RETIRED or SEED_BLOCKED, or with a side held, blocked or not a value. The transaction that makes a link's last key done queues `PRODUCT_PUBLISH` as an upsert, so no crash falls between them; the 10-minute wait past a SEED_BLOCKED key is dropped, so no new timestamp is needed. The run ends after its feed has paged everything and no publish is pending, its window lasts at most 6 hours after the feed finishes, and Turn off and pairing again end it PARTIAL. Start compares `SyncPreview.expiresAt`, set from the database clock (4.1, 4.4, 5.2 steps 3, 4 and 8, 6, 7, 9, 13).
- The feed (B11, D19). The feed keeps its cursor and `feedDoneAt` in `FirstCopyRun.counts`, and re-arm restores a cancelled feed. `retryJob` accepts CANCELLED rows of the new operations. `WRITE_OPERATIONS` is listed by name, `NEW_PRODUCT` and `FIRST_COPY_FEED` included, so neither runs while paused (5.2 step 5, 6, 7).
- Trigger owner (A5, B16, C10). A job carries trigger owner and `ownerAt` when an owner action queues it, when a trigger-owner job queues it, or when the scheduler, feed or stock loop queues it under a pair window, and such a job is its own window. So a first copy's chain, Sync now's passes and every product owner action run with AUTOMATIC off, and keys such a job opens get the owner-action window. This is one rule in place of a window per action (4.5, 6, 9, 13).
- Pause and windows (B4, B17, C8, A23). Pause, and every system pause, clears `manualUntil` on the pair and its keys, and while paused only windows opened, and jobs whose `ownerAt` is, after `pausedAt` count. "Paused by the owner" needs `pausedFrom` ON, so a pair paused from OBSERVING never writes. 5.4 Every mutation step 1 checks writing mode for the job's trigger instead of its own pause clause, every section 10 row re-checks writing mode, and the last table row is "PAUSED, any: no claims" (4.5, 4.7, 5.4, 9, 10, 13).
- OBSERVING (A23, C17). A gone product logs WOULD_DELETE and changes no state. Would-be outcomes are stored on the job's `SyncAttempt` row (5.5, 6, 13).
- Stale jobs after Turn off, Stop syncing and Keep it (A3, B1, C2, C3). `PRODUCT_DELETE` acts only on the state it was queued for; passes and both product sweeps act only on ACTIVE links; step g and stage 5 commit only while the link is still in the job's state. Turn off is refused while a product job is RUNNING or a link is DELETING, and cancels the pair's PENDING and RETRY jobs; Stop syncing and Keep it cancel the link's delete job. The SKU guard ignores the copying link's own rows (5.1, 5.2 g, 5.4 Pass, 5.5, 5.6, 9, 13).
- Keep it, Restore and reused rows (B2, C1, D12, A9, A27). Keep it and Restore run one transaction: cancel the delete job, move the deleted GID to `retiredGids`, make the link QUEUED with only the twin's GID, add 1 to `copyRound`, clear the copy and delete fields, retire the keys, mark the archive KEPT and queue a copy from the twin's side. `PRODUCT_COPY`'s payload names the side it copies from, and step e's "a person deleted the copy" reads the link's own GID column, never `retiredGids`. A round reuses a COPY intent only while it is PENDING for the same store, step g sets it APPLIED, and a pass never resolves one. Step g and the link transaction rebind existing `LinkSide`, `VariantMapping` and `MediaLink` rows. The feed clears `copySentAt`, `copyStartedAt` and `holdReason` on a reused row, and the preview reads stock for UNLINKED rows Turn off left (5.1, 5.2, 5.5 stage 2, 11).
- Turn off (A7, A8, A10, A26, B12, B24). Turn off changes only live links; UNLINKED, ABANDONED, DELETED and kind-EXCLUDED rows keep their state. It clears `needsRebaseline`, the stop, the put-back marks, the windows, `holds`, `trialTag`, `turnedOnBy` and both approvals, resolves open conflict rows, retires sides with their keys and marks dirty rows processed. Past 23 h it offers Landed and Did not land on an op whose store cannot be read; A26's uninstall case already recovers by pairing again. The feed also walks Turn off's rows directly, so a product from the other store is copied. Start counts a product as held when its marker is a link's `linkKey`, looked up with `SyncPilotProductByPairId` for each one-GID link with `copySentAt`, and a row whose origin product is gone no longer holds its other product (5.2 steps 2 and 5, 9, 13).
- Pause reasons (B13). Only OBSERVING or ON pauses; an already paused pair keeps `pausedFrom` and takes the newer reason; an OFF pair stays OFF; Resume refuses an empty `pausedFrom` (4.7, 9).
- Pairing again (B5, B14, C7, D9). `PairAutomation.workspaceId`, `SyncConflict` and the unfinished jobs of the new operations move with the rest. `deleteGatesOpenAtSeen` is cleared on waiting and deleting links, so they end DELETE_HELD whatever is approved before Resume. Resume defaults to "Count changes in both stores", which recovers both stores' changes from the kept ledger; a winner stays possible, says what it drops, and never applies to an unsettled key that has a `seedSide`. The third-store step turns the old pair off as Turn off does (4.5, 4.7, 5.5, 9, 13).
- Set both on an open op (B15, C18). On BLOCKED_AMBIGUOUS it closes the op ASSUMED_NOT_APPLIED with `needsAnchor`; on STOCK_STUCK the op stays open (4.5, 13).
- `ADJUST_QUANTITIES_FAILED` (A12). Resent with the same key at 2.5 and 5 minutes, then a new op; a second such op in a row blocks the side, with Retry (4.1, 4.2, 13).
- Nightly integrity (A6, D22). "Due and unclaimed" counts only keys in run mode with no stop and no re-baseline. The sum restarts at the latest event that sets `agreed` outright and adds only the observed deltas (4.6, 13).
- Both invalid (A15). One STOCK_BOTH_INVALID row per key and event, and Leave it is defined (4.2, 4.5, 9, 13).
- Held variant rows and structure (A11, A14, B21, D7). Step 1 rebinds a DELETE_HELD row to a re-created variant; the structure compare leaves DELETE_HELD rows out; a pass that finds no difference closes the hold; Keep it retires the row's keys first, and a held row that becomes REMOVED retires its keys (5.4, 13).
- Structure rewrite gates (C5, C6, D5, D6). New operation `SyncPilotStructureRewrite` for `identifier.id`, so `WRITE_GATES` gives it SYNC and `PRODUCT_DELETE_ENABLED` always and INVENTORY when a variant carries `tracked`, and caller options can only add a gate. The rewrite also needs the approval of the direction whose store loses variants, is refused at the button while either is off, runs as a trigger-owner pass through Every mutation with one removal unit per dropped variant, and never waits for a switch. Until deletes are on, a person fixes the hold by hand; 15.8 says so and states the read-to-call window (5.4, 8, 10, 13, 15, Appendix A).
- Delete gates and timing (B7, B8, C11). Only `PRODUCT_DELETE_ENABLED` and the direction's approval send a delete to DELETE_HELD; any other closed gate makes it wait. Re-arm queues every DELETE_WAIT link at `max(now, deleteDueAt)`, and a pass on a waiting link re-arms its job (5.4, 5.5, 6, 10, 13).
- Delete directions (B18, C4). The confirmations name both shop domains and the origin, not side letters. The switch-on page offers only the approval for deletes that reach the copy store; the other is on the dashboard and is given after the project owner confirms it at go-live (stage 8). New owner action Withdraw a delete direction, and Turn off clears both. The fifth switch C4 proposed was not added: the project owner's confirmation is a rollout step, and both delete gates stay (5.2, 9, 12, 14, 16).
- Owner re-run keys (B9). Every owner action that re-runs a job uses a new key and carries its answer, so Delete now, Copy anyway, Copy again, Copy with a new handle and Treat as new each run once and do not hold again on the same check (5.2, 5.3, 6).
- Guard release (B10). A pass that skips a held kind leaves its dirty rows unprocessed; Let these through and Undo queue a pass for each such link, and Restore applies Keep it to each (11, 13).
- Lost-response intents (B22). An intent resolved as neither sent nor old is closed, as the model does, and never resolved again (5.4, 13).
- Media (A24, B6). An image still ADDING after 30 minutes becomes FAILED with TIMEOUT, re-arm restores a cancelled poll, and an ADDING row whose image is gone is handled as an ACTIVE one. `MediaLink.removedBySide` and `removedAt`, which nothing read, are dropped (5.2 step 6 i, 5.4, 6, 7, 13).
- Manual links (A18, B19, D1, D8). The per-link path takes every product and variant row and reuses a stopped, abandoned or one-GID held row for either product. `deleteMapping` is Stop syncing: UNLINKED, variant rows REMOVED, keys and sides retired, link jobs cancelled. Location rows are stored in pair orientation, and a location mapped in either orientation is refused, which corrects A2. The link transaction sets variant bases (package 5). Packages 1 and 3 build 5.1 item 4 (Package map, 1, 5.1, 12, 13).
- Strays and ORPHAN_MARKER (B20, C16). The stray of an ABANDONED or DELETED link takes that link and enters stage 1, so stage 3 keeps it as the copy or deletes it under every delete gate. Treat as new skips the marker step, and "Remove through the delete gates" is replaced by Leave it, an EXCLUDED link with reason LEFT_ALONE (5.3, 7, 9).
- Recreate (D11). The Recreate button is dropped instead of being given the path D11 proposed: copies stay built only from a live read of an existing product, and the Deleted products page shows the last copy for a person to recreate by hand, which 5.3 then copies to the other store. `createdBy` RECREATE, archive status RECREATED, `recreatedLinkId` and the recreate rows of sections 10 and 11 go, and the 2026-11-08 staged-upload fallback for a recreate (round 1 item 43) with them (5.5, 7, 10, 11, 14, 15).
- Archive states (B23). The page lists only APPLIED and BOTH_GONE rows. New status CANCELLED covers "exists after all" and a delete Turn off drops. A DELETING link resumes at stage 5's decision by `nodes`, so the app's own delete ends APPLIED, not BOTH_GONE (5.5, 7, 9).
- Old path (C12, D3, D4). `APPLY_PREVIEW` and `AUTO_PREVIEW` are claimed as today on OFF pairs, the three old mutations get `WRITE_GATES` entries, `APPLY_PREVIEW` passes trigger owner, and `invalidatePlans` keeps cancelling only the old plan jobs (6, 10, 13, package 1).
- Copy timing (C9). Step f runs Every mutation step 1 and the COPYING check in the transaction that sets `copySentAt`, and step e's 2-minute wait is a reschedule (5.2 step 6, 13).
- Closed switches (A22, C19). No product job is claimed while SYNC is off on an ON pair; a stopped job reschedules from 60 s, doubling to 5 minutes, and logs WOULD_WRITE once; with INVENTORY off a pass leaves `tracked` out and syncs the rest (4.1, 5.4, 6, 9, 13).
- Preview sources (D10). New read `SyncPilotPreviewProducts` gives the exclusions, linked options, non-image media and sales channels, and the preview also reads stock at unmapped active locations (5.2 step 3, Appendix A).
- Switch-on details (A17, A19, A28, B25, C13). The one-click location offer comes from step 1's live result, leaves out fulfillment services, which update their own levels, and says to pause an old policy first. `SyncPilotPublications` reads sales channels only (`catalogType: APP`); a title must be unique on both sides, others show disabled; `publicationMap` is `{"A": [...], "B": [...]}`. A product held by an open NEW_PRODUCT conflict does not trigger the empty-store refusal. Watch only is offered only from OFF, and Start is refused on an ON pair without `trialTag` and while a run is RUNNING (5.2, 7, 9, 13, Appendix A).
- Pair id definition (C14). `SyncPilotDefinePairId` is dropped instead of being exempted from writing mode as C14 proposed, so no write runs outside writing mode; a missing definition is fixed in the TOML, which supports `capabilities.unique_values` for T7's fallback (5.2, 8, 10, Appendix A).
- Package map and tests (A16, A21, D2, D13, D14, D15, D16, D17, D20). `SyncPilotProductVariants` moves to package 1. `scripts/devstore-contract.ts` is built case by case from package 2. Product crash scripts, sabotage and random-world profiles are assigned to packages 3, 4, 6 and 7. Every section 13 bullet carries its package; the `@idempotent` check and the CHECKPOINT test move to package 2; the WPMA case runs once WPMA is in the tree; each guard kind is tested where it is first written; price scenarios join package 5. Copy steps b and e say "until package 7: DELETE_HELD", and section 12 item 3 says "product or variant delete". The rules the round 1 fixer added now have tests, and the tenant bullet names the variant row id (Package map, 12, 13).
- Wording (A13, A20, A25, C15, C20, D21, D23). The round 1 block states its item offset; question 3, 15.3 and A7 agree; the test row uses 6 keys; the fourth switch is documented without a condition; Help's Inventory authority section is rewritten too; 4.2 says every `inventory_items/update` marks the product dirty; the switch-on locations query is `SyncPilotSwitchOnLocations`, apart from the import's `SyncPilotLocations`.

Added so these fixes can be built, and not named by the checks: `ownerAt` in job payloads; keys a trigger-owner job opens get the owner-action window; Turn off is refused while a link is DELETING; no product job is claimed while SYNC is off; the `catalogType: APP` filter; Leave it on ORPHAN_MARKER; the split of the two delete approvals between the switch-on page and the dashboard; "Still there: back to stage 3" in stage 5; the per-link path for every product and variant row. Appendix A now holds 47 operations, 39 named and 8 literals; the four new or changed ones passed the dev MCP validator against 2026-10 on 2026-11-08. None of this was modelled, and the simulator was not re-run.

