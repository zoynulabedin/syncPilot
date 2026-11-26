import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { requireActor } from "../services/authorization.server";
import {
  getSwitchOn,
  mapProposedLocations,
  requestSwitchOnPreview,
  startPair,
  watchOnly,
  type Figures,
} from "../services/switch-on.server";
import {
  actionFailure,
  checked,
  pageLoader,
  readActionForm,
  textField,
} from "../components/actions.server";
import type { PublicationChoice } from "../domain/first-copy";
import {
  EmptyState,
  Form,
  Link,
  Notice,
  Page,
  ReadOnly,
  Section,
  Status,
  Submit,
  Table,
  Time,
} from "../components/ui";

/**
 * Turning on, once (WPAS-v2 section 9): the store checks, the location map, the
 * preview with its publications, links made by hand and their winners, the trial tag,
 * the two statements, the optional approval of deletes that reach the copy store, and
 * Watch only or Start. The approval of deletes that reach the origin is given later, on
 * Deleted products.
 */
export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) =>
  getSwitchOn(requireActor(await authenticate.admin(request))),
);

export async function action({ request }: ActionFunctionArgs) {
  const actor = requireActor(await authenticate.admin(request));
  const form = await readActionForm(request);
  try {
    const intent = textField(form, "intent");
    if (intent === "preview") {
      await requestSwitchOnPreview(actor, {
        trialTag: textField(form, "trialTag") || undefined,
      });
      return {
        success:
          "Checks passed. Both stores are being read; the preview appears here when it is ready.",
      };
    }
    if (intent === "map-locations") {
      await mapProposedLocations(actor);
      return { success: "The two online-order locations are mapped." };
    }
    if (intent === "watch") {
      await watchOnly(actor);
      return {
        success: "Watching only: SyncPilot reads and logs, and writes nothing.",
      };
    }
    if (intent === "start") {
      const winners: Record<string, "A" | "B"> = {};
      for (const [name, value] of form.entries())
        if (name.startsWith("winner:") && (value === "A" || value === "B"))
          winners[name.slice(7)] = value;
      const origin = textField(form, "originSide");
      const mode = textField(form, "targetMode");
      const result = await startPair(actor, {
        previewId: textField(form, "previewId"),
        noOtherWriter: checked(form, "noOtherWriter"),
        oversell: checked(form, "oversell"),
        approveDeletes: checked(form, "approveDeletes"),
        publications: {
          A: form.getAll("publicationA").map(String),
          B: form.getAll("publicationB").map(String),
        },
        winners,
        ...(origin === "A" || origin === "B" ? { originSide: origin } : {}),
        ...(mode === "MIRROR" || mode === "CLAMP" ? { targetMode: mode } : {}),
      });
      const started = result.second
        ? "Started again: the rest of the catalog is being copied."
        : "Started: the first copy is running. The dashboard shows its progress.";
      return {
        success: result.deleteApproval
          ? `${started} Deletes that reach the copy store are approved.`
          : started,
      };
    }
    return { error: "Choose a valid action." };
  } catch (error) {
    return actionFailure(error);
  }
}

function Publications({
  side,
  shop,
  choices,
}: {
  side: "A" | "B";
  shop: string;
  choices: PublicationChoice[];
}) {
  return (
    <fieldset className="sp-fieldset">
      <legend>Sales channels in {shop}</legend>
      {choices.length ? (
        choices.map((choice) => (
          <label className="sp-checkbox" key={choice.id}>
            <input
              type="checkbox"
              name={`publication${side}`}
              value={choice.id}
              defaultChecked={choice.selected}
              disabled={choice.disabled}
            />
            <span>
              {choice.title ?? "No catalog"}
              {choice.reason && (
                <span className="sp-muted"> · {choice.reason}</span>
              )}
            </span>
          </label>
        ))
      ) : (
        <p className="sp-muted">No sales channels.</p>
      )}
    </fieldset>
  );
}

type DeleteOffer = {
  direction: string;
  statement: string;
  approvedBy: string | null;
  approvedAt: string | null;
};

/**
 * The one delete approval switch-on offers (section 9): deletes in the origin reach the
 * copy store. Optional; without it those deletes wait for Delete now.
 */
function DeleteApproval({
  offers,
  origin,
  deletesOn,
}: {
  offers: Record<"A" | "B", DeleteOffer>;
  origin: "A" | "B" | null;
  deletesOn: boolean;
}) {
  const shown = origin ? [offers[origin]] : [offers.A, offers.B];
  const approved = shown.length === 1 && shown[0].approvedBy;
  return (
    <fieldset className="sp-fieldset">
      <legend>Deletes that reach the copy store (optional)</legend>
      {shown.map((offer) => (
        <p key={offer.direction}>
          {!origin && "If you choose this origin: "}
          {offer.statement}
        </p>
      ))}
      <p className="sp-muted">
        A delete waits out a grace period first, and its last copy is kept on
        Deleted products. It does not check for open orders on the product it
        deletes. Product deletes are {deletesOn ? "on" : "off"} on the server.
        Without this approval those deletes wait for Delete now. Deletes that
        reach the origin are approved later, on Deleted products.
      </p>
      {approved ? (
        <p className="sp-muted">Already approved.</p>
      ) : (
        <label className="sp-checkbox">
          <input type="checkbox" name="approveDeletes" />
          <span>Approve these deletes</span>
        </label>
      )}
    </fieldset>
  );
}

function Preview({
  figures,
  pair,
  previewId,
  expiresAt,
  canManage,
  status,
  deleteOffers,
  deletesOn,
}: {
  figures: Figures;
  pair: { A: string; B: string };
  previewId: string;
  expiresAt: string | Date;
  canManage: boolean;
  status: string;
  deleteOffers: Record<"A" | "B", DeleteOffer>;
  deletesOn: boolean;
}) {
  const origin = figures.origin;
  const shop = (side: "A" | "B") => pair[side];
  const exclusions = Object.entries(figures.exclusions);
  return (
    <Section
      title="Preview"
      description={`Read from both stores, nothing written. Valid until the time below; Start needs it fresh.`}
    >
      <p>
        Expires <Time value={expiresAt} />
      </p>
      {figures.refusal && <s-banner tone="critical">{figures.refusal}</s-banner>}
      <ul className="sp-list">
        <li>
          Origin:{" "}
          {origin
            ? `${shop(origin)} (its products are copied into ${shop(origin === "A" ? "B" : "A")})`
            : "neither store has products; choose the origin below"}
        </li>
        <li>
          {figures.copy.products} products will be copied, with{" "}
          {figures.copy.variants} variants and {figures.copy.keys} stock keys;{" "}
          {figures.copy.goLive} go on sale and {figures.copy.notOnSale} are
          copied, not on sale.
          {figures.copy.reused > 0 &&
            ` ${figures.copy.reused} earlier rows are copied again.`}
        </li>
        {figures.trialTag && (
          <li>
            Trial: only products tagged “{figures.trialTag}”;{" "}
            {figures.copy.trialExcluded} others wait for the whole catalog.
          </li>
        )}
        <li>About {figures.minutes} minutes, estimated, never measured.</li>
        {figures.slowSweep && (
          <li>
            Over 20,000 stock keys: a full stock sweep can take longer than 30
            minutes.
          </li>
        )}
        {exclusions.length > 0 && (
          <li>
            Not copied:{" "}
            {exclusions.map(([reason, count]) => `${count} ${reason}`).join(", ")}
          </li>
        )}
        {figures.linkedOptions > 0 && (
          <li>
            {figures.linkedOptions} products have options linked to metafields;
            they are copied as plain options.
          </li>
        )}
        {figures.otherMedia > 0 && (
          <li>{figures.otherMedia} products have videos or 3D models: not copied.</li>
        )}
        {(figures.blankSkus > 0 || figures.repeatedSkus.length > 0) && (
          <li>
            Warnings: {figures.blankSkus} variants without SKU;{" "}
            {figures.repeatedSkus.length} SKUs used more than once.
          </li>
        )}
      </ul>
      <h3>Locations</h3>
      <Table headings={["Mapped location", "Stock seeded", "Variants"]}>
        {figures.locations.mapped.map((location) => (
          <tr key={location.id}>
            <td className="sp-gid">
              {location.A} ↔ {location.B}
            </td>
            <td>{location.units}</td>
            <td>{location.variants}</td>
          </tr>
        ))}
      </Table>
      {(["A", "B"] as const).map((side) =>
        figures.locations.unmapped[side].map((location) => (
          <p className="sp-muted" key={location.id}>
            {location.name} in {shop(side)} is not mapped: {location.units}{" "}
            units on {location.variants} variants. A sale taken from it is not
            mirrored.
          </p>
        )),
      )}
      {figures.manualLinks.length > 0 && (
        <>
          <h3>Links made by hand</h3>
          <p className="sp-muted">
            Pick the store whose values win for each; the other store takes them.
          </p>
        </>
      )}
      {canManage && !figures.refusal && (
        <Form method="post">
          <input type="hidden" name="previewId" value={previewId} />
          <div className="sp-form-grid">
            <Publications
              side="A"
              shop={shop("A")}
              choices={figures.publications.A}
            />
            <Publications
              side="B"
              shop={shop("B")}
              choices={figures.publications.B}
            />
          </div>
          {figures.manualLinks.map((link) => (
            <label className="sp-field" key={link.linkId}>
              <span>
                Link {link.linkId}: {link.fields.length} fields and{" "}
                {link.keysDiffer} stock numbers differ ({link.toZero} would go
                to zero)
              </span>
              <select name={`winner:${link.linkId}`} defaultValue={origin ?? "A"}>
                <option value="A">{shop("A")} wins</option>
                <option value="B">{shop("B")} wins</option>
              </select>
            </label>
          ))}
          {figures.originChoice && (
            <label className="sp-field">
              <span>Origin (breaks ties only)</span>
              <select name="originSide" defaultValue="A">
                <option value="A">{shop("A")}</option>
                <option value="B">{shop("B")}</option>
              </select>
            </label>
          )}
          <label className="sp-field">
            <span>When a store sells more than it has</span>
            <select name="targetMode" defaultValue="MIRROR">
              <option value="MIRROR">Show the negative number in both stores</option>
              <option value="CLAMP">Show 0 and keep the debt</option>
            </select>
          </label>
          <label className="sp-checkbox">
            <input type="checkbox" name="noOtherWriter" required />
            <span>
              Nothing else changes stock or products in either store: no other
              sync app, ERP or POS integration.
            </span>
          </label>
          <label className="sp-checkbox">
            <input type="checkbox" name="oversell" required />
            <span>
              If both stores sell the last unit within seconds, both orders can
              go through. SyncPilot flags it, and a person resolves it.
            </span>
          </label>
          <DeleteApproval
            offers={deleteOffers}
            origin={figures.originChoice ? null : origin}
            deletesOn={deletesOn}
          />
          <p className="sp-muted">
            To remove copies later, Turn off first. While the pair is on or
            paused, deleting a copy deletes the original once deletes are on.
          </p>
          <div className="sp-actions">
            <Submit intent="start">
              {status === "ON" ? "Start the whole catalog" : "Start"}
            </Submit>
          </div>
        </Form>
      )}
    </Section>
  );
}

export default function AutomaticSync() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  if (!data.paired)
    return (
      <Page title="Automatic sync">
        <Section title="Workspace required">
          <EmptyState title="Pair your stores first" href="/app/stores" label="Connect stores">
            Automatic sync is turned on once both store owners have paired the stores.
          </EmptyState>
        </Section>
      </Page>
    );
  const { pair, canManage, status, mapped, preview, preparing, switches } = data;
  return (
    <Page
      title="Automatic sync"
      subtitle="Turn on two-way sync of products and stock between the paired stores, once, from a preview."
      action={
        <Link className="sp-button sp-button-secondary" to="/app/mappings">
          Mappings
        </Link>
      }
    >
      <Notice data={result} />
      <ReadOnly canManage={canManage} />
      <Section title="Status">
        <p>
          <Status value={status} /> {pair.A} ↔ {pair.B}
        </p>
        <p className="sp-muted">
          Set on the server: writes {switches.SYNC ? "on" : "off"}, stock writes{" "}
          {switches.INVENTORY ? "on" : "off"}, automatic{" "}
          {switches.AUTOMATIC ? "on" : "off"}, deletes{" "}
          {switches.DELETE ? "on" : "off"}.
        </p>
        {data.copy && <p>{data.copy.line}</p>}
      </Section>
      <Section
        title="Store checks and locations"
        description="Each store is read with its own permission: scopes, currency, the SyncPilot link definition, sales channels and locations."
      >
        {mapped ? (
          <p>{mapped} mapped locations.</p>
        ) : (
          <>
            <p>
              No location is mapped yet. Map them on{" "}
              <Link to="/app/mappings">Mappings</Link>.
            </p>
            {canManage && (
              <Form method="post">
                <p className="sp-muted">
                  When each store has exactly one active location that fulfils
                  online orders, SyncPilot can map those two now.
                </p>
                <Submit intent="map-locations" secondary>
                  Map the online-order locations
                </Submit>
              </Form>
            )}
          </>
        )}
        {canManage && (
          <Form method="post">
            <label className="sp-field">
              <span>Trial tag (optional): copy only products with this tag</span>
              <input name="trialTag" defaultValue={data.trialTag ?? ""} />
            </label>
            <div className="sp-actions">
              <Submit intent="preview">Check the stores and preview</Submit>
              {status === "OFF" && (
                <Submit intent="watch" secondary>
                  Watch only
                </Submit>
              )}
            </div>
          </Form>
        )}
        {preparing && <p className="sp-muted">The preview is being prepared…</p>}
      </Section>
      {preview ? (
        <Preview
          figures={preview.figures}
          pair={pair}
          previewId={preview.id}
          expiresAt={preview.expiresAt}
          canManage={canManage}
          status={status}
          deleteOffers={data.deleteOffers}
          deletesOn={switches.DELETE}
        />
      ) : (
        <Section title="Preview">
          <EmptyState title="No preview yet">
            Check the stores and preview. Nothing is written until Start.
          </EmptyState>
        </Section>
      )}
    </Page>
  );
}
