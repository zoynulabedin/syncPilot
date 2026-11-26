import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { pageLoader } from "../components/actions.server";
import { Link, Page, Section } from "../components/ui";

export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
});

/** The limits of WPAS-v2 section 15, which the app must never claim to beat. */
const LIMITS: [string, string][] = [
  [
    "Overselling the last unit cannot be prevented.",
    "Asynchronous copies do not guarantee zero overselling at independent checkouts. Both stores show the same full number, and two checkouts can sell the last unit within the few seconds between stores; an outage widens that to everything sold since it began. Both admins then show a negative number, the item is flagged as oversold, and a person resolves the extra order. You accept this when you tick its statement at Start.",
  ],
  [
    "Equal does not mean right.",
    "Once a wrong number is in both stores they agree, and no check can see it. Only a physical count entered by a person fixes it.",
  ],
  [
    "Every change is believed.",
    "A bad import below the limits, a typo, a single accidental zero after its 60-second wait, or another system restating an old number spreads to both stores. Another sync tool is stopped only by the limit on one item's edits; the statement you tick at Start is the only defence against outside writers. Reject overwrites changes made in the held store during the hold, and Put them back overwrites edits typed there before its next read.",
  ],
  [
    "A hand edit is a change, not an absolute number.",
    "Typing 150 while a sale is in flight can leave 140. Set both is the exact tool. The same correction typed into both stores within about 2 seconds counts twice; the same large correction typed into both is held for you, and Set both is the right answer. Equalising stock by hand during a pause counts twice: change stock in one store only while paused.",
  ],
  [
    "A busy item drifts during a burst.",
    "While many sales a second land on one SKU the stores can differ for a while; they end equal once the burst passes.",
  ],
  [
    "An edit made during a product write can be lost.",
    "A person's edit in the 1 to 2 seconds between SyncPilot reading a product and writing it is overwritten without a log entry, because Shopify offers no check that could prevent it. It is rare. Stock does not have this problem.",
  ],
  [
    "“Newest wins” is a best effort.",
    "It uses Shopify's last-updated time for the whole product, which a sale or any other edit also moves, so the store that sold last can look newest. Every overwrite is logged with both values on the Overwritten tab, so you can re-enter the one that lost.",
  ],
  [
    "Option changes wait for a click.",
    "Renaming an option, adding an option to an existing product, or reordering options or values holds that product until someone makes the options match; a new variant using a renamed value waits too. Until deletes are on, that is done by hand in Shopify. Variant order may differ between the stores.",
  ],
  [
    "Some edits never cross on their own.",
    "An edit that Shopify does not report stays different until that product next changes.",
  ],
  [
    "A delete cannot be undone.",
    "A product recreated by hand from the last copy is a new product to Shopify: it loses collections, metafields, translations, URL history and possibly its images. A live edit on the other copy is removed with it and kept only in the last copy. Open orders on the other copy are not checked.",
  ],
  [
    "Stuck or unresolvable writes need a person, or time.",
    "A request stuck at Shopify keeps that item's changes waiting, for hours in the worst case. After an outage of over 23 hours with a write in flight, the item waits for your answer.",
  ],
  [
    "A database restore double-counts unless the runbook is followed.",
    "After a restore every pair pauses and asks which store's stock numbers stand.",
  ],
  [
    "Inventory reports differ between stores.",
    "Each store's history fills with correction lines for the other store's sales, which distorts inventory value and adjustment reports. Stock at unmapped locations is not mirrored, so store totals can differ, and a sale taken from an unmapped location never crosses.",
  ],
  [
    "Tracking turned off and on is approximate.",
    "Whatever was typed in the store that came back is overwritten when the other store stayed valid.",
  ],
  [
    "Nobody is told outside the dashboard.",
    "A stop or an unreachable store shows only on the dashboard until someone opens it. Check it daily.",
  ],
  [
    "A second store with its own products blocks Start.",
    "Start copies into an empty store only. A product created by hand in one store with a SKU the other already has is held instead of linked.",
  ],
  [
    "Nothing here has run on a real store yet.",
    "The limits are estimates until a trial gives real rates. Webhooks can be late or lost, so “both stores show the same number” is eventual: seconds normally, minutes when notifications are lost, hours during an outage.",
  ],
];

/**
 * Help (WPAS-v2 section 9): the two-way flow, the owner's controls, the stops, and
 * section 15's limits.
 */
export default function Help() {
  return (
    <Page
      title="SyncPilot help"
      subtitle="Two stores, one catalog and one stock number per item, kept the same both ways."
    >
      <Section title="Getting started">
        <ol className="sp-steps">
          <li>
            <div>
              <strong>Install and pair both stores</strong>
              <p>
                Install SyncPilot in each store. Each installation reaches only
                its own store, and pairing shares nothing until both owners
                approve: each in their own installation, then the initiating
                owner confirms the accepted invitation.
              </p>
              <Link to="/app/stores">Open store pairing →</Link>
            </div>
          </li>
          <li>
            <div>
              <strong>Map the locations</strong>
              <p>
                Each mapped pair of locations shares one stock number, one to
                one. A location left unmapped keeps its own stock, and a sale
                taken from it is not mirrored. When each store has exactly one
                location that fulfils online orders, Automatic sync offers to
                map those two in one click.
              </p>
              <Link to="/app/mappings">Open mappings →</Link>
            </div>
          </li>
          <li>
            <div>
              <strong>Preview, then Watch only or Start</strong>
              <p>
                Automatic sync checks both stores and shows what the first copy
                would do: how many products, variants and stock items, which
                sales channels, and what is not copied. Nothing is written until
                you press Start. Watch only reads and logs what it would do, and
                writes nothing.
              </p>
              <Link to="/app/automatic-sync">Open automatic sync →</Link>
            </div>
          </li>
        </ol>
      </Section>
      <Section title="Two-way sync">
        <p>
          Start copies the store that has products into the empty store: titles,
          descriptions, images, variants, SKUs, prices and starting stock. Start
          refuses while the other store has products that no link holds; link
          those by hand on Mappings, or remove them, first. A trial tag copies
          only the products that carry it, and a second Start copies the rest.
        </p>
        <p>
          After the first copy, a change in either store reaches the other. A
          field changed in one store wins. When both stores changed the same
          field, the newer change wins and the other value is kept on the
          Overwritten tab of Needs a look. A new product in either store is
          copied to the other. Status and inventory tracking follow both ways.
        </p>
      </Section>
      <Section title="Stock">
        <p>
          Stock is mirrored, not split: both stores show the same full number at
          each mapped location, and a sale in either store lowers it in both.
          SyncPilot applies each store&apos;s change to the other as an
          adjustment, with a check that the number has not moved meanwhile, so a
          sale that lands at the same moment is never lost. There is no safety
          buffer: a buffer mirrored both ways would walk stock down.
        </p>
        <p>
          A large change waits 60 seconds and is read again. Many large changes
          at once, both stores moving the same item a lot, one item edited over
          and over, or many small edits from one store hold for you on Needs a
          look. Orders never count as edits.
        </p>
      </Section>
      <Section title="Deletes">
        <p>
          A delete crosses only while the server&apos;s delete switch is on and
          the owner has approved that direction; until then it waits on Needs a
          look. A delete waits 10 minutes first, with a last copy of the product
          kept. To remove copies, Turn off first. While the pair is on or
          paused, deleting a copy deletes the original once deletes are on.
        </p>
      </Section>
      <Section title="Your controls">
        <ul className="sp-steps">
          <li>
            <div>
              <strong>Pause and Resume</strong>
              <p>
                Pause stops new writes before the next one; a write already sent
                finishes. Resume catches up on what changed meanwhile. During a
                pause, change stock in one store only: a fix typed into both
                stores is counted twice, and Set both corrects it.
              </p>
            </div>
          </li>
          <li>
            <div>
              <strong>Sync now</strong>
              <p>
                Reads both stores and writes every difference, for up to 6
                hours, even while Automatic is off on the server or you paused.
              </p>
            </div>
          </li>
          <li>
            <div>
              <strong>Turn off</strong>
              <p>
                Pause first. Turn off stops syncing and forgets the stock
                record, and writes nothing to either store. A later Start
                relinks what it can.
              </p>
            </div>
          </li>
          <li>
            <div>
              <strong>Needs a look</strong>
              <p>
                What SyncPilot will not decide alone waits there in plain words,
                with its choices.
              </p>
              <Link to="/app/conflicts">Open Needs a look →</Link>
            </div>
          </li>
        </ul>
      </Section>
      <Section title="Stops">
        <p>
          Automatic work runs until a change is abnormally large for its kind.
          Then only that kind stops, and you decide once for the whole event:
          Let these through (once, for the count shown plus 10%, for an hour);
          Undo for edits (the other store wins); Restore for deletes; Ignore for
          new products; or leave it stopped. For a stock stop: These are real,
          or Put them back. For one stock item: Accept, Reject or Set both.
        </p>
      </Section>
      <Section title="What SyncPilot cannot guarantee">
        <ol className="sp-steps">
          {LIMITS.map(([title, body]) => (
            <li key={title}>
              <div>
                <strong>{title}</strong>
                <p>{body}</p>
              </div>
            </li>
          ))}
        </ol>
      </Section>
      <Section title="Staff access">
        <p>
          After pairing, each store owner can grant their own store&apos;s staff
          access from Settings. Viewers can inspect workspace data. Operators
          can also import catalogs and queue read-only comparisons.
        </p>
        <p>
          Only the Shopify account owner of either store can turn sync on,
          pause, resume, sync now, turn off, or answer anything on Needs a look.
          Owner authority comes from Shopify and cannot be delegated.
        </p>
        <div className="sp-actions">
          <Link to="/app/settings">Open settings →</Link>
        </div>
      </Section>
      <Section title="What is not synced">
        <p>
          Metafields, collections and markets are not synced. Gift cards,
          bundles, combined listings, products sold only with a selling plan and
          products with over 250 variants are not copied, and the preview lists
          them. Videos and 3D models are not copied. Hiding a product from a
          sales channel in one store does not hide it in the other: a copy goes
          on the same channels as its original once, when it is created.
        </p>
        <div className="sp-actions">
          <Link to="/app/activity">Activity</Link>
          <Link to="/app/conflicts">Needs a look</Link>
        </div>
      </Section>
    </Page>
  );
}
