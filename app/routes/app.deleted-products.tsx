import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { requireActor } from "../services/authorization.server";
import { getWorkspace } from "../services/control-plane.server";
import {
  approveDeleteDirection,
  deleteNow,
  deletedProductsPage,
  keepProduct,
  letDeletesThrough,
  restoreHeldDeletes,
  setDeleteGrace,
  withdrawDeleteDirection,
} from "../services/delete-flow.server";
import {
  actionFailure,
  numberField,
  pageLoader,
  readActionForm,
  textField,
} from "../components/actions.server";
import {
  EmptyState,
  Field,
  Form,
  InlineAction,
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
 * Deleted products (WPAS-v2 5.5 and section 9): the last copy of every product the delete
 * flow removed, for a person to recreate by hand, and the delete controls: the two
 * directions, the grace, the deletes waiting or held with Keep it and Delete now, and the
 * safety limit's choices. There is no recreate button: copies are built only from a live
 * read of an existing product, so a product made again by hand is a new one, which
 * SyncPilot then copies to the other store.
 */
export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) => {
  const actor = requireActor(await authenticate.admin(request));
  const { workspaceId } = await getWorkspace(actor);
  if (!workspaceId)
    return { paired: false as const, canManage: actor.role === "OWNER" };
  const page = Number(new URL(request.url).searchParams.get("page") || "1");
  return deletedProductsPage(actor, Number.isFinite(page) ? page : 1);
});

export async function action({ request }: ActionFunctionArgs) {
  const actor = requireActor(await authenticate.admin(request));
  const form = await readActionForm(request);
  try {
    const intent = textField(form, "intent");
    const id = textField(form, "id");
    switch (intent) {
      case "approve":
        await approveDeleteDirection(actor, { direction: id });
        return {
          success:
            "Approved. Deletes seen from now on in that direction can run; a delete already held still waits for Delete now.",
        };
      case "withdraw":
        await withdrawDeleteDirection(actor, { direction: id });
        return {
          success:
            "Withdrawn. Deletes waiting in that direction will hold for a person instead of running.",
        };
      case "grace":
        await setDeleteGrace(actor, { minutes: numberField(form, "minutes") });
        return { success: "Saved. Deletes seen from now on wait this long." };
      case "keep":
        await keepProduct(actor, { linkId: id });
        return {
          success:
            "Kept. Nothing will be deleted; SyncPilot copies the product back into the store that deleted it.",
        };
      case "deleteNow": {
        const result = await deleteNow(actor, { linkId: id });
        return result.queued
          ? {
              success:
                "Delete started. It runs from a fresh read of both stores.",
            }
          : {
              error:
                "Too many deletes in a short time: deletes from that store are now stopped. Choose Let these through or Restore below.",
            };
      }
      case "restore": {
        const { restored } = await restoreHeldDeletes(actor, { side: id });
        return {
          success: `${restored} products will be copied back into the store that deleted them. Nothing was deleted.`,
        };
      }
      case "letThrough":
        await letDeletesThrough(actor, { side: id });
        return {
          success:
            "Let through for the next hour. The waiting deletes run at their due times.",
        };
      default:
        return { error: "Choose a valid action." };
    }
  } catch (error) {
    return actionFailure(error);
  }
}

/** An image of a deleted product, from its address; it may no longer load. */
function ArchiveImage({
  url,
  alt,
}: {
  url: string | null;
  alt: string | null;
}) {
  const [broken, setBroken] = useState(!url);
  if (broken)
    return <span className="sp-muted">image no longer available</span>;
  return (
    <img
      src={url!}
      alt={alt ?? ""}
      width={64}
      height={64}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
    />
  );
}

const edited = (value: Record<string, unknown> | null) =>
  value ? Object.keys(value).join(", ") : "";

export default function DeletedProducts() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  if (!data.paired)
    return (
      <Page
        title="Deleted products"
        subtitle="The last copy of every product SyncPilot deleted."
      >
        <EmptyState title="Pair both stores first">
          Deleted products appear here once two stores sync with each other.
        </EmptyState>
      </Page>
    );
  const { canManage } = data;
  return (
    <Page
      title="Deleted products"
      subtitle="The last copy of every product SyncPilot deleted, and the deletes still waiting."
    >
      <Notice data={actionData} />
      <ReadOnly canManage={canManage} />
      <Section
        title="Deletes"
        description={`Product deletes are ${data.deletesSwitch ? "on" : "off"} on the server. A delete waits ${data.graceMinutes} minutes, then runs only if its direction was approved when it was seen and still is.`}
      >
        <Table headings={["Direction", "Approval", ""]}>
          {data.directions.map((direction) => (
            <tr key={direction.direction}>
              <td>
                {direction.statement}
                {direction.copyStore === false && (
                  <div className="sp-muted">
                    Deletes that reach the origin: approved here only once the
                    project owner confirms it at go-live.
                  </div>
                )}
              </td>
              <td>
                {direction.approvedBy ? (
                  <>
                    Approved <Time value={direction.approvedAt} />
                  </>
                ) : (
                  <span className="sp-muted">Not approved</span>
                )}
              </td>
              <td>
                {direction.approvedBy ? (
                  <InlineAction
                    intent="withdraw"
                    id={direction.direction}
                    label="Withdraw"
                    disabled={!canManage}
                  />
                ) : (
                  <InlineAction
                    intent="approve"
                    id={direction.direction}
                    label="Approve"
                    disabled={!canManage}
                    confirm={`${direction.statement} It does not check for open orders on the product. Approve?`}
                  />
                )}
              </td>
            </tr>
          ))}
        </Table>
        <Form method="post" className="sp-search">
          <Field
            name="minutes"
            label="Wait before deleting (minutes, 5 to 1440)"
          >
            <input
              id="minutes"
              name="minutes"
              type="number"
              min={5}
              max={1440}
              defaultValue={data.graceMinutes}
            />
          </Field>
          <Submit intent="grace" secondary disabled={!canManage}>
            Save
          </Submit>
        </Form>
        <p className="sp-muted">
          To remove copies, Turn off first. While the pair is on or paused,
          deleting a copy deletes the original once deletes are on.
        </p>
      </Section>
      {data.guard.map((hold) => (
        <Section
          key={hold.side}
          title={`Stopped: ${hold.count} products were deleted in ${hold.shop} in a short time`}
          description="Nothing was deleted in the other store. Choose what happens to them."
        >
          <div className="sp-actions">
            <InlineAction
              intent="restore"
              id={hold.side}
              label="Restore"
              disabled={!canManage}
            />
            <InlineAction
              intent="letThrough"
              id={hold.side}
              label="Let these through"
              danger
              disabled={!canManage}
              confirm="The waiting deletes will run in the other store. Continue?"
            />
          </div>
        </Section>
      ))}
      <Section
        title="Waiting to delete"
        description="Keep it puts the product back in the store that deleted it."
      >
        {data.pending.length ? (
          <Table headings={["Product", "Deleted in", "Deletes in", "When", ""]}>
            {data.pending.map((row) => (
              <tr key={row.linkId}>
                <td>
                  {row.title ?? "Untitled product"}
                  {(row.edited || row.editedAt) && !row.stray && (
                    <div className="sp-muted">
                      Edited in {row.survivorShop} after it was deleted in{" "}
                      {row.deletedFromShop}
                      {row.edited && <>: {edited(row.edited)}</>}
                      {row.editedAt && (
                        <>
                          {" "}
                          (<Time value={row.editedAt} />)
                        </>
                      )}
                      . Keep it?
                    </div>
                  )}
                  {row.lastError && (
                    <div className="sp-muted">{row.lastError}</div>
                  )}
                </td>
                <td>
                  {row.stray ? (
                    <span className="sp-muted">{row.note}</span>
                  ) : (
                    row.deletedFromShop
                  )}
                </td>
                <td>{row.survivorShop}</td>
                <td>
                  {row.state === "DELETE_HELD" ? (
                    <Status value="DELETE_HELD" />
                  ) : row.state === "DELETING" ? (
                    <Status value="DELETING" />
                  ) : row.waitsForDeleteNow && !row.stray ? (
                    "Waits for Delete now"
                  ) : (
                    <Time value={row.dueAt} />
                  )}
                </td>
                <td>
                  {row.state !== "DELETING" && (
                    <div className="sp-actions">
                      {!row.stray && (
                        <InlineAction
                          intent="keep"
                          id={row.linkId}
                          label="Keep it"
                          disabled={!canManage}
                        />
                      )}
                      {row.state === "DELETE_HELD" && (
                        <InlineAction
                          intent="deleteNow"
                          id={row.linkId}
                          label="Delete now"
                          danger
                          disabled={!canManage}
                          confirm={`Delete this product in ${row.survivorShop}?`}
                        />
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState title="Nothing is waiting to delete">
            A product deleted in one store waits here before it is deleted in
            the other.
          </EmptyState>
        )}
      </Section>
      <Section
        title="Last copies"
        description="To bring a product back, create it by hand in one store from this copy; SyncPilot then copies it to the other store. It does not return to collections, translations or metafields."
      >
        {data.deleted.length ? (
          <Table
            headings={[
              "Product",
              "Store",
              "When",
              "Variants",
              "Stock",
              "Images",
            ]}
          >
            {data.deleted.map((row) => (
              <tr key={row.id}>
                <td>
                  <strong>{row.title ?? "Untitled product"}</strong>
                  {row.status === "BOTH_GONE" && (
                    <div className="sp-muted">
                      Deleted in both stores; only the last synced values are
                      kept.
                    </div>
                  )}
                  {row.edited && (
                    <div className="sp-muted">
                      Edited after the delete: {edited(row.edited)}
                    </div>
                  )}
                  <details>
                    <summary>Full last copy</summary>
                    <pre className="sp-code">
                      {JSON.stringify(row.lastCopy, null, 2)}
                    </pre>
                  </details>
                </td>
                <td>
                  Deleted in {row.deletedFromShop}
                  {row.survivorShop && row.status === "APPLIED" && (
                    <div className="sp-muted">then in {row.survivorShop}</div>
                  )}
                </td>
                <td>
                  <Time value={row.appliedAt ?? row.seenAt} />
                </td>
                <td>
                  {row.variants.map((variant, index) => (
                    <div key={index}>
                      {variant.title ?? "Variant"} · {variant.sku || "no SKU"} ·{" "}
                      {variant.price ?? ""}
                    </div>
                  ))}
                </td>
                <td>
                  {row.stock.map((level, index) => (
                    <div key={index}>{level.available ?? "untracked"}</div>
                  ))}
                </td>
                <td>
                  {row.images.map((image) => (
                    <div key={image.position}>
                      <ArchiveImage url={image.url} alt={image.alt} />
                      {image.url && (
                        <div className="sp-muted sp-gid">{image.url}</div>
                      )}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState title="No products have been deleted">
            The last copy of each product SyncPilot deletes is kept here for a
            year.
          </EmptyState>
        )}
      </Section>
    </Page>
  );
}
