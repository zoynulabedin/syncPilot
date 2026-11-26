import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { requireActor } from "../services/authorization.server";
import { getWorkspace } from "../services/control-plane.server";
import {
  getNeedsALook,
  getOverwritten,
  getResolved,
} from "../services/dashboard.server";
import {
  actionFailure,
  pageLoader,
  readActionForm,
} from "../components/actions.server";
import { runOwnerAction } from "../components/owner-actions.server";
import { NeedsALookTable, type LookRow } from "../components/needs-a-look";
import { Pagination } from "../components/list-navigation";
import {
  EmptyState,
  Link,
  Notice,
  Page,
  ReadOnly,
  Section,
  Table,
  Time,
} from "../components/ui";

/**
 * Needs a look (WPAS-v2 section 9), at the old Conflicts address: every open row in
 * plain words with its choices, the Overwritten tab, and what was already answered.
 */
const TABS = [
  { tab: "open", label: "Needs a look" },
  { tab: "overwritten", label: "Overwritten" },
  { tab: "resolved", label: "Answered" },
] as const;
type Tab = (typeof TABS)[number]["tab"];

export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) => {
  const actor = requireActor(await authenticate.admin(request));
  const params = new URL(request.url).searchParams;
  const tab: Tab =
    TABS.find((item) => item.tab === params.get("tab"))?.tab ?? "open";
  const { workspaceId } = await getWorkspace(actor);
  if (!workspaceId) return { paired: false as const, tab };
  if (tab === "overwritten")
    return {
      paired: true as const,
      tab,
      overwritten: await getOverwritten(actor, params),
    };
  if (tab === "resolved")
    return {
      paired: true as const,
      tab,
      resolved: await getResolved(actor, params),
    };
  return { paired: true as const, tab, open: await getNeedsALook(actor) };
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

function Tabs({ current }: { current: Tab }) {
  return (
    <nav className="sp-actions" aria-label="Needs a look views">
      {TABS.map((item) => (
        <Link
          key={item.tab}
          to={`?tab=${item.tab}`}
          className={`sp-button ${item.tab === current ? "" : "sp-button-secondary"}`}
          aria-current={item.tab === current ? "page" : undefined}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export default function NeedsALook() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  return (
    <Page
      title="Needs a look"
      subtitle="What SyncPilot will not decide alone, in plain words, with the choices for each."
    >
      <Notice data={result} />
      <Tabs current={data.tab} />
      {!data.paired ? (
        <Section title="Pair your stores first">
          <EmptyState
            title="Nothing to look at yet"
            href="/app/stores"
            label="Connect stores"
          >
            Rows appear here once two stores are paired and syncing.
          </EmptyState>
        </Section>
      ) : "open" in data && data.open ? (
        <>
          <ReadOnly canManage={data.open.canManage} />
          <Section
            title={`${data.open.total} items`}
            description={
              data.open.truncated
                ? "Showing the first 200 of each kind. Answer some to see the rest."
                : "Each choice changes the product, stock item or store first, and answers the row in the same step."
            }
          >
            {data.open.rows.length ? (
              <NeedsALookTable
                rows={data.open.rows as LookRow[]}
                canManage={data.open.canManage}
              />
            ) : (
              <EmptyState title="Nothing needs a look">
                Stops, held changes, refused writes and products that could not
                be copied appear here.
              </EmptyState>
            )}
          </Section>
        </>
      ) : "overwritten" in data && data.overwritten ? (
        <Section
          title="Overwritten values"
          description="When both stores changed the same field, the newer change won and the other was overwritten. The times are Shopify's last-updated times for the whole product, so the winner is a best effort: re-enter a lost value by hand if it mattered."
        >
          {data.overwritten.rows.length ? (
            <Table
              headings={[
                "Product",
                "Field",
                data.overwritten.pair.A,
                data.overwritten.pair.B,
                "Winner",
                "Landed",
                "When",
              ]}
            >
              {data.overwritten.rows.map((row) => (
                <tr key={row.id}>
                  <td>
                    {row.title}
                    <div className="sp-muted">{row.how}</div>
                  </td>
                  <td>{row.field}</td>
                  <td>
                    <span className="sp-gid">{row.valueA}</span>
                    <div className="sp-muted">
                      <Time value={row.timeA} />
                    </div>
                  </td>
                  <td>
                    <span className="sp-gid">{row.valueB}</span>
                    <div className="sp-muted">
                      <Time value={row.timeB} />
                    </div>
                  </td>
                  <td className="sp-gid">{row.winner ?? "—"}</td>
                  <td>{row.landed}</td>
                  <td>
                    <Time value={row.at} />
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <EmptyState title="Nothing was overwritten">
              Every value one store changed alone crossed without a conflict.
            </EmptyState>
          )}
          <Pagination
            info={data.overwritten.pages}
            param="page"
            label="overwritten values"
          />
        </Section>
      ) : "resolved" in data && data.resolved ? (
        <Section
          title="Answered"
          description="Rows already answered, newest first."
        >
          {data.resolved.rows.length ? (
            <Table headings={["What", "Answer", "By", "Raised", "Answered"]}>
              {data.resolved.rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.words}</td>
                  <td>{row.resolution || "—"}</td>
                  <td className="sp-gid">{row.resolvedBy ?? "SyncPilot"}</td>
                  <td>
                    <Time value={row.createdAt} />
                  </td>
                  <td>
                    <Time value={row.resolvedAt} />
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <EmptyState title="Nothing answered yet" />
          )}
          <Pagination
            info={data.resolved.pages}
            param="page"
            label="answered rows"
          />
        </Section>
      ) : null}
    </Page>
  );
}
