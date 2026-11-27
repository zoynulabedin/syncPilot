# Go-live checklist: two-way sync

For the project owner. These are the steps from finished code to the client's real stores, in order. Each stage needs your explicit go-ahead; nothing here happens automatically. The design behind them is `docs/design/WPAS-v2.md` section 14.

Wait until the lead says the code is final (all eight packages merged and the full test suite run) before stage 1.

## 0. Before any real data

- **Rotate the secrets that were pasted into chat earlier:**
  - the database password
  - `SESSION_ENCRYPTION_KEY` (give the hosted server its own key)
  - the Shopify API key and secret
- **Ask Shopify Partner Support** whether two custom-distribution apps (one per store, in different organizations) may sync through one backend. The docs do not say. You need the answer before stage 7, not before the dev stores.

## 1. One app per dev store

For each dev store (Quickstart and Rankup):

1. Create a new app in the Partner Dashboard. Choose Custom distribution for that one store, with "Allow multi-store installs for one Plus organization" cleared.
2. Copy `deploy/shopify.app.store.toml.example` to `shopify.app.<store>.toml`. Fill in that app's client ID and the server's domain (`https://syncpilot.stockway.tech`).

   The example already has the final scopes, the `inventory_items/update` webhook and the `sync_id` metafield definition, and `embedded = false`.
3. Run `shopify app deploy --config <store>`.
4. Give the app an IP allowlist. In the Dev Dashboard, open the app, then **Settings → IP allowlist → Manage**:
   - Enter the server's public IP address. Run the test, turn on **Enforce IP allowlist**, and save.
   - Since 20 November 2026, Shopify refuses to install a custom app on a store outside your organization without one.
   - From 1 January 2027, every app already installed outside your organization needs one too.
   - With enforcement on, the app's tokens work only from the server, so run the contract script in the worker container.
5. Install the app from that store's own install link, and approve its scopes.

The existing `shopify.app.toml` (client ID starting `9e4f`) has `embedded = true` and only five scopes. Do not use it for the two-way sync.

## 2. Server settings (Coolify, project `syncpilot` only)

Set these and leave everything else as it is:

- **`SHOPIFY_APPS`:** one entry per app.

  ```json
  [
    {"clientId": "<quickstart app client id>", "clientSecret": "<its secret>", "shops": ["<quickstart>.myshopify.com"]},
    {"clientId": "<rankup app client id>", "clientSecret": "<its secret>", "shops": ["rankup-ai.myshopify.com"]}
  ]
  ```

  A store that is not listed is refused everywhere.
- **`SCOPES`:** `read_products,write_products,read_inventory,write_inventory,read_locations,write_files,read_publications,write_publications`

  `docker-compose.production.yml` already carries this. Sign-in refuses until each store has approved these scopes, so deploy only after stage 1.
- **The four write switches stay `false`:** `SYNC_WRITE_ENABLED`, `INVENTORY_WRITE_ENABLED`, `AUTOMATIC_SYNC_ENABLED`, `PRODUCT_DELETE_ENABLED`.
- **The database:**
  - The migrate service must use the direct (not pooled) database URL.
  - Web and worker need `connection_limit` of at least 3.
  - The session time zone must be UTC.

Then update the pinned commit to the final commit and deploy. Check that `/health` and `/ready` return 200. Sixteen migrations run on deploy; the last is `20261129070000_product_archive`.

## 3. Dev stores, Watch only

1. Sign in to the dashboard from each dev store.
2. Pair the two dev stores (both owners approve).
3. On the switch-on page (`/app/automatic-sync`), map the locations, then press **Watch only**.

Nothing is written. Watch for a day:
- deliveries arriving;
- the would-be writes it logs;
- read costs.

## 4. Contract tests on one dev store

Run these in the worker container, from a terminal, with that container's environment:

```
SYNC_WRITE_ENABLED=true INVENTORY_WRITE_ENABLED=true AUTOMATIC_SYNC_ENABLED=false \
  npm run contract:devstore -- --shop rankup-ai.myshopify.com --report contract.json
```

How the script behaves:
- It refuses any store that is not a development store, and it refuses before writing anything.
- It creates one draft test product, changes only that product, and stops at once if **T1** fails.
- Add `PRODUCT_DELETE_ENABLED=true` to have it delete its test product at the end (T14). Without that, it tells you which product to delete by hand.
- Add `--copy-cases all` to run the copy cases too.
- Add `--no-prompts` to skip the steps that need a person in the admin.

Send the lead `contract.json`. **If T1 fails, stock writes stay off.** In that case the recovery rule has to be redesigned before going further.

## 5. Dev stores, automatic

1. Turn on `SYNC_WRITE_ENABLED`, `INVENTORY_WRITE_ENABLED` and `AUTOMATIC_SYNC_ENABLED` on the server. Keep `PRODUCT_DELETE_ENABLED` off.
2. On the switch-on page, take a fresh preview, tick the two statements and press **Start** with a few products.
3. Then try these by hand in both stores:
   - sales;
   - restocks;
   - a price edit;
   - a new product;
   - a worker restart;
   - a Pause and Resume.

The stores should show the same numbers within seconds.

## 6. Deletes on dev stores

1. Turn on `PRODUCT_DELETE_ENABLED`.
2. Approve each delete direction on the Deleted products page.
3. Try these:
   - one delete each way;
   - Keep it within the 10-minute grace;
   - Restore;
   - a delete while the switch was off.

## 7. Real stores, Watch only

You need Partner Support's answer first.

1. Repeat stages 1 and 2 for the client's two real stores: one app each, and add them to `SHOPIFY_APPS`.
2. The client installs from each store's own link.
3. Pair the stores, then Watch only for one day.

## 8. Small trial

The client, as the Shopify account owner, does this:
1. Sets a trial tag on a few products.
2. Takes the preview on the switch-on page.
3. Ticks the two statements: the last unit can be oversold, and no other app writes stock.
4. Presses Start.

Watch it for a few days.

## 9. Whole catalog

The owner clears the trial tag on the switch-on page and presses Start again. Deletes stay off until that copy finishes.

## Rollback at any stage

Press Pause, or turn a switch off. Nothing is lost: changes wait and Resume catches up. A copy already made stays. To remove copies, press Turn off first. After a database restore, run `npm run stock:after-restore` before resuming.
