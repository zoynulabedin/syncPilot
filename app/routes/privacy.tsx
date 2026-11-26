export default function Privacy() {
  return (
    <main
      style={{
        maxWidth: 760,
        margin: "40px auto",
        padding: 24,
        fontFamily: "system-ui",
        lineHeight: 1.6,
      }}
    >
      <h1>SyncPilot data handling</h1>
      <p>
        SyncPilot uses the store identity, authorized staff identity, encrypted
        Shopify sessions, product catalogs, variants, locations, inventory
        quantities and operational records to provide product and inventory
        synchronization. It does not request or store customer or order records.
      </p>
      <p>
        Cross-store access requires pairing approved by both store owners. Store
        owners control workspace access, policies and approvals. Shopify
        credentials stay on the server and are encrypted at rest in application
        sessions.
      </p>
      <h2>History and deletion</h2>
      <p>
        History cleanup is off by default. A workspace owner can enable daily
        cleanup and choose 7–3650 days in Settings. Cleanup deletes eligible
        closed operational and audit records in bounded batches. The stock log
        is kept for at least 90 days, closed stock writes for at least 30, and
        retired stock records for 90. Open conflicts, open stock writes, failed
        or held jobs, current catalog snapshots and credentials remain until
        resolved or the installation is erased.
      </p>
      <p>
        Mechanical sync records are removed whatever that setting says: settled
        change markers and finished write records after 7 days, rate counters
        after 2 days, processed webhook receipts and finished sync jobs after 30
        days, and catalog import runs beyond the last three per store. The last
        copy of a deleted product (its text, variants, prices, stock and image
        addresses, never the images) is kept for 1 year, whatever that setting
        says, and goes with the store on erasure.
      </p>
      <p>
        Shopify privacy deliveries are authenticated. Customer requests record
        only a receipt because SyncPilot stores no customer data. After an
        uninstall, an authenticated shop erasure request removes that store’s
        sessions, catalog and shared workspace records. Other stores’ private
        catalogs and sessions are preserved. A changed or reinstalled connection
        holds erasure for operator review.
      </p>
      <h2>Backups and contact</h2>
      <p>
        Database backups are managed separately by the deployment operator.
        Erased information can remain in restricted backups until their
        configured expiry. Operators must preserve erasure receipts and replay
        erasure requests before reconnecting any restored backup.
      </p>
      <p>
        For access, correction, deletion or backup retention questions, contact
        the store owner or the operator who provided your private SyncPilot
        installation.
      </p>
    </main>
  );
}
