import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { requireActor } from "../services/authorization.server";
import { getWorkspace } from "../services/control-plane.server";
import { getStockLevels } from "../services/dashboard.server";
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
  Link,
  Notice,
  Page,
  ReadOnly,
  Section,
  Status,
  Table,
  Time,
} from "../components/ui";

/**
 * Stock levels (WPAS-v2 section 9, Inventory): per mapped level the agreed number,
 * each store's number and state, last read, last write and drift, never 0 for an
 * untracked item, and one item's stock log.
 */
export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) => {
  const actor = requireActor(await authenticate.admin(request));
  const { workspaceId } = await getWorkspace(actor);
  if (!workspaceId) return { paired: false as const };
  return {
    paired: true as const,
    ...(await getStockLevels(actor, new URL(request.url).searchParams)),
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

const number = (value: number | null, status: string) =>
  value === null
    ? status === "UNTRACKED"
      ? "not tracked"
      : "—"
    : String(value);

export default function StockLevels() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  if (!data.paired)
    return (
      <Page title="Stock levels">
        <Section title="Pair your stores first">
          <EmptyState
            title="No stock items yet"
            href="/app/stores"
            label="Connect stores"
          />
        </Section>
      </Page>
    );
  return (
    <Page
      title="Stock levels"
      subtitle="One number per item and mapped location, shown in both stores."
    >
      <Notice data={result} />
      <ReadOnly canManage={data.canManage} />
      {data.logKey && (
        <Section
          title={`Stock log: ${data.logKey.label}`}
          aside={<Link to="?">Close</Link>}
        >
          {data.log.length ? (
            <Table
              headings={[
                "When",
                "What",
                "Store",
                "Store number",
                "Agreed",
                "Source",
              ]}
            >
              {data.log.map((event) => (
                <tr key={event.id}>
                  <td>
                    <Time value={event.at} />
                  </td>
                  <td>
                    {event.kind.replaceAll("_", " ").toLowerCase()}
                    {event.note && <div className="sp-muted">{event.note}</div>}
                  </td>
                  <td className="sp-gid">{event.side ?? "Both"}</td>
                  <td>
                    {event.storeBefore ?? "—"} → {event.storeAfter ?? "—"}
                    {event.delta !== null &&
                      ` (${event.delta > 0 ? "+" : ""}${event.delta})`}
                  </td>
                  <td>{event.agreedAfter ?? "—"}</td>
                  <td>{(event.source ?? "").toLowerCase()}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <p className="sp-muted">Nothing logged for this item yet.</p>
          )}
        </Section>
      )}
      <Section
        title={`${data.pages.total} stock items`}
        description="Drift is a store's number minus the number both should show; it is 0 once a write lands."
      >
        <Form method="get" className="sp-search">
          <QueryFields exclude={["state", "page", "key"]} />
          <Field name="state" label="State">
            <select id="state" name="state" defaultValue={data.state}>
              <option value="">Live items</option>
              <option value="ACTIVE">Syncing</option>
              <option value="SEEDING">Taking their first number</option>
              <option value="SEED_BLOCKED">
                Not stocked at the mapped location
              </option>
              <option value="RETIRED">Retired</option>
            </select>
          </Field>
          <button type="submit" className="sp-button sp-button-secondary">
            Apply filter
          </button>
        </Form>
        {data.rows.length ? (
          <Table
            headings={[
              "Item",
              "Agreed",
              data.pair.A,
              data.pair.B,
              "Last read / write",
              "Choices",
            ]}
          >
            {data.rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <Link to={`?key=${row.id}`}>{row.label}</Link>
                  <div>
                    <Status value={row.state} />
                    {row.oversold && <Status value="OVERSOLD" />}
                  </div>
                </td>
                <td>{row.agreed ?? "—"}</td>
                {row.sides.map((side) => (
                  <td key={side.side}>
                    <strong>{number(side.seen, side.status)}</strong>
                    {side.drift !== null && side.drift !== 0 && (
                      <div className="sp-muted">drift {side.drift}</div>
                    )}
                    {side.status !== "OK" && <Status value={side.status} />}
                  </td>
                ))}
                <td>
                  <div className="sp-stack">
                    {row.sides.map((side) => (
                      <span key={side.side} className="sp-muted">
                        {side.side}: <Time value={side.readAt} /> /{" "}
                        <Time value={side.wroteAt} />
                      </span>
                    ))}
                  </div>
                </td>
                <td>
                  {row.state === "ACTIVE" && (
                    <ActionButton
                      canManage={data.canManage}
                      action={{
                        intent: "stock-check",
                        label: "Check now",
                        fields: { keyId: row.id },
                      }}
                    />
                  )}
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState title="No stock items in this view">
            Start on Automatic sync creates one for every copied variant at each
            mapped location.
          </EmptyState>
        )}
        <Pagination info={data.pages} param="page" label="stock items" />
      </Section>
    </Page>
  );
}
