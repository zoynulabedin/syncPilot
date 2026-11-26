import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { requireActor } from "../services/authorization.server";
import { getWorkspace } from "../services/control-plane.server";
import { getLinks } from "../services/dashboard.server";
import {
  actionFailure,
  pageLoader,
  readActionForm,
} from "../components/actions.server";
import { runOwnerAction } from "../components/owner-actions.server";
import { ActionButton } from "../components/needs-a-look";
import { Pagination, QueryFields } from "../components/list-navigation";
import {
  EmptyState,
  Field,
  Form,
  Gid,
  Notice,
  Page,
  ReadOnly,
  Section,
  Status,
  Table,
} from "../components/ui";

/**
 * Synced products (WPAS-v2 section 9, Mappings): every link of the pair in every
 * state, each store's last synced values side by side, Sync this product and Stop
 * syncing this product.
 */
export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) => {
  const actor = requireActor(await authenticate.admin(request));
  const { workspaceId } = await getWorkspace(actor);
  if (!workspaceId) return { paired: false as const };
  return {
    paired: true as const,
    ...(await getLinks(actor, new URL(request.url).searchParams)),
  };
});

export async function action({ request }: ActionFunctionArgs) {
  const actor = requireActor(await authenticate.admin(request));
  const form = await readActionForm(request);
  try {
    return (
      (await runOwnerAction(actor, form)) ?? { error: "Choose a valid action." }
    );
  } catch (error) {
    return actionFailure(error);
  }
}

export default function SyncedProducts() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  if (!data.paired)
    return (
      <Page title="Synced products">
        <Section title="Pair your stores first">
          <EmptyState
            title="No synced products yet"
            href="/app/stores"
            label="Connect stores"
          />
        </Section>
      </Page>
    );
  return (
    <Page
      title="Synced products"
      subtitle={`Every product link between ${data.pair.A} and ${data.pair.B}, in every state.`}
    >
      <Notice data={result} />
      <ReadOnly canManage={data.canManage} />
      <Section
        title={`${data.pages.total} links`}
        description="Values are each store's last synced values. Stop syncing leaves both products as they are."
      >
        <Form method="get" className="sp-search">
          <QueryFields exclude={["state", "page"]} />
          <Field name="state" label="State">
            <select id="state" name="state" defaultValue={data.state}>
              <option value="">All states</option>
              {data.states.map((item) => (
                <option key={item.state} value={item.state}>
                  {item.state.replaceAll("_", " ").toLowerCase()} ({item.count})
                </option>
              ))}
            </select>
          </Field>
          <button type="submit" className="sp-button sp-button-secondary">
            Apply filter
          </button>
        </Form>
        {data.rows.length ? (
          <Table
            headings={["Product", "State", data.pair.A, data.pair.B, "Choices"]}
          >
            {data.rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <strong>{row.title}</strong>
                  {row.values.length > 0 && (
                    <details className="sp-details">
                      <summary>Values side by side</summary>
                      <Table headings={["Field", data.pair.A, data.pair.B]}>
                        {row.values.map((value) => (
                          <tr key={value.field}>
                            <td>{value.field}</td>
                            <td className="sp-gid">{value.A ?? "—"}</td>
                            <td className="sp-gid">{value.B ?? "—"}</td>
                          </tr>
                        ))}
                      </Table>
                    </details>
                  )}
                </td>
                <td>
                  <Status value={row.state} />
                  {row.reason && (
                    <div className="sp-muted">
                      {row.reason.replaceAll("_", " ").toLowerCase()}
                    </div>
                  )}
                </td>
                <td>
                  <Gid value={row.gidA} />
                </td>
                <td>
                  <Gid value={row.gidB} />
                </td>
                <td>
                  <div className="sp-stack">
                    {row.syncing && (
                      <ActionButton
                        canManage={data.canManage}
                        action={{
                          intent: "product-sync",
                          label: "Sync this product",
                          fields: { linkId: row.id },
                        }}
                      />
                    )}
                    {row.stoppable && (
                      <ActionButton
                        canManage={data.canManage}
                        action={{
                          intent: "product-stop",
                          label: "Stop syncing this product",
                          fields: { linkId: row.id },
                          danger: true,
                          confirm:
                            "Stop syncing this product? Both stores keep it as it is, and nothing about it syncs any more.",
                        }}
                      />
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState title="No links in this view">
            Start on Automatic sync creates a link for every product it copies.
          </EmptyState>
        )}
        <Pagination info={data.pages} param="page" label="links" />
      </Section>
    </Page>
  );
}
