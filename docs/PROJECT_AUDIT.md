# SyncPilot project audit

Date: 2026-11-26. Project: `D:\Clients-projects\syncPilot` (Windows 11). Branch: `feat/complete-syncpilot`, local commits, not pushed or deployed. The audit of 2026-11-03 is kept at the end.

## Implemented versus release evidence

| Area | Current state | Evidence and remaining gate |
| --- | --- | --- |
| Standalone dashboard and sign-in | Implemented (`e80aefd`, `0568ca0`) | Database and browser tests; never tried on a dev store |
| One app per store | Implemented (`7c14d71`) | Unit and database tests; the dev-store cutover (design stage 2) has not happened |
| Pairing, roles, tenant scope | Implemented | Real PostgreSQL tests; the new owner actions look every id up within the signed-in store's workspace |
| Webhook intake | Implemented (package 1) | Signed-route and storm tests on PostgreSQL; no real delivery observed |
| Two-way stock | Implemented (package 2), switches off | Two-store fake on PostgreSQL: named scenarios, crash enumeration, random worlds, sabotage. T1 not run on a store, so crash recovery is unproven |
| Two-way products | Implemented (packages 3 and 4), switches off | Product scenarios, the storm test and the first-copy worlds on the fake; no store run |
| Variants, images, deletes | Packages 5, 6, 7, building in parallel | Not merged when this was written |
| Dashboard and Needs a look | Implemented (package 8) | Route and render tests with the services mocked, readers and new choices on PostgreSQL, the browser test at 375 px; no store run |
| Old exact-plan path | Kept for pairs whose automation is OFF; refuses pairs with automation on | Its earlier tests |
| Stock pools, bounded automatic consent | Unused, hidden | Left in place for a later cleanup |
| Request limits, time-zone guard | Implemented | Unit and PostgreSQL tests |
| Backups | Tooling present | Drill not re-run with the new migrations |
| Staging, production | Not deployed | Each stage needs the project owner's approval |

No live Shopify product or inventory mutation has been executed by the two-way sync. Schema validation of the GraphQL documents is not live-store acceptance. No production-ready claim is made.

## What only a real store can prove

The contract tests T1 to T18 of design section 14, starting with T1; real webhook delivery and delays; the cost of every read at its page size; the standalone sign-in's grants; and the client's real catalog size and rates, which set the limits.

## Audit of 2026-11-03 (superseded where it disagrees)

On 2026-11-01 the original working tree's modified Compose file, web config, master specification and nested `syncPilot` directory were preserved, with a patch saved outside the repository. The implementation branch was merged into main as `d619e59`; the template's SQLite migration it brought in was removed on 2026-11-03, and a database that ran deploy in that window needs the RUNBOOK P3009 recovery. The nested `syncPilot` gitlink is untracked and ignored. Verification on 2026-11-03: typecheck, lint, build, 122 unit, 62 integration and 4 HTTP tests passed; the drill and Docker build were not run. Those counts are superseded by IMPLEMENTATION_STATUS.md.
