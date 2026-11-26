import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { requireActor } from "../services/authorization.server";
import { databaseNow } from "../services/database-clock.server";
import { getOverview } from "../services/control-plane.server";
import { getDashboard } from "../services/dashboard.server";
import {
  actionFailure,
  pageLoader,
  readActionForm,
} from "../components/actions.server";
import { runOwnerAction } from "../components/owner-actions.server";
import { NeedsALookTable, type LookRow } from "../components/needs-a-look";
import {
  EmptyState,
  Form,
  Link,
  Metric,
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
 * The dashboard (WPAS-v2 section 9): the pair's status line, the owner's controls,
 * Needs a look, waiting deletes, today's work by direction, health and recent errors.
 * Before pairing it shows how to start.
 */
export const loader = pageLoader(async ({ request }: LoaderFunctionArgs) => {
  const actor = requireActor(await authenticate.admin(request));
  const overview = await getOverview(actor);
  const now = (await databaseNow()).getTime();
  const dashboard = overview.workspace ? await getDashboard(actor) : null;
  return {
    ...overview,
    copy: dashboard?.copy ?? null,
    workerHealthy: overview.heartbeats.some(
      (heartbeat) =>
        heartbeat.status === "RUNNING" &&
        now - new Date(heartbeat.seenAt).getTime() < 120_000,
    ),
    dashboard,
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

type Dashboard = NonNullable<
  ReturnType<typeof useLoaderData<typeof loader>>["dashboard"]
>;

function Controls({ data }: { data: Dashboard }) {
  const { automation, canManage, pair } = data;
  if (!automation || automation.status === "OFF")
    return (
      <div className="sp-actions">
        <Link className="sp-button" to="/app/automatic-sync">
          Turn on automatic sync
        </Link>
      </div>
    );
  const paused = automation.status === "PAUSED";
  const ownerPaused =
    paused &&
    automation.pauseReason === "OWNER" &&
    automation.pausedFrom === "ON";
  return (
    <>
      <div className="sp-actions">
        {!paused && (
          <Form method="post">
            <Submit intent="pause" secondary disabled={!canManage}>
              Pause
            </Submit>
          </Form>
        )}
        {(automation.status === "ON" || ownerPaused) && (
          <Form method="post">
            <Submit intent="sync-now" disabled={!canManage}>
              Sync now
            </Submit>
          </Form>
        )}
        {paused && !automation.needsRebaseline && (
          <Form method="post">
            <Submit intent="resume" disabled={!canManage}>
              Resume
            </Submit>
          </Form>
        )}
        {paused && (
          <Form
            method="post"
            onSubmit={(event) => {
              if (
                !window.confirm(
                  "Turn off stops syncing and forgets the stock record. Nothing is changed in either store. Continue?",
                )
              )
                event.preventDefault();
            }}
          >
            <Submit intent="turn-off" danger disabled={!canManage}>
              Turn off
            </Submit>
          </Form>
        )}
      </div>
      {paused && automation.needsRebaseline && (
        <Form method="post">
          <fieldset className="sp-fieldset">
            <legend>Before resuming: how do the stock numbers stand?</legend>
            {automation.pauseReason !== "RESTORE" && (
              <label className="sp-checkbox">
                <input
                  type="radio"
                  name="stockNumbers"
                  value="COUNT_BOTH"
                  defaultChecked
                />
                <span>
                  Count changes in both stores: sales and edits made while apart
                  are each counted once
                </span>
              </label>
            )}
            {(["A", "B"] as const).map((side) => (
              <label className="sp-checkbox" key={side}>
                <input
                  type="radio"
                  name="stockNumbers"
                  value={side}
                  required
                  defaultChecked={
                    automation.pauseReason === "RESTORE" && side === "A"
                  }
                />
                <span>
                  Use {pair[side]}&apos;s numbers: the other store&apos;s
                  changes since are dropped
                </span>
              </label>
            ))}
          </fieldset>
          <Submit intent="resume" disabled={!canManage}>
            Resume
          </Submit>
        </Form>
      )}
      {paused && (
        <p className="sp-muted">
          To remove copies, Turn off first. While the pair is on or paused,
          deleting a copy deletes the original once deletes are on. During a
          pause, change stock in one store only.
        </p>
      )}
    </>
  );
}

function OpenWrites({ data }: { data: Dashboard }) {
  if (!data.openWrites.length) return null;
  return (
    <>
      <h3>Stock writes Turn off waits for</h3>
      <p className="sp-muted">
        Resume until they settle, or answer where an answer is offered.
      </p>
      <Table headings={["Item", "Write", "Sent", "Answer"]}>
        {data.openWrites.map((op) => (
          <tr key={op.id}>
            <td>
              <div className="sp-stack">
                <span>{op.label}</span>
                <span className="sp-gid">{op.shop}</span>
              </div>
            </td>
            <td>
              {op.fromQty} → {op.toQty} <Status value={op.status} />
            </td>
            <td>
              <Time value={op.firstSentAt} />
            </td>
            <td>
              <div className="sp-actions">
                {(
                  [
                    ["stock-landed", "Landed", op.landed],
                    ["stock-not-landed", "Did not land", op.notLanded],
                  ] as const
                )
                  .filter(([, , offered]) => offered)
                  .map(([intent, label]) => (
                    <Form method="post" key={intent}>
                      <input type="hidden" name="keyId" value={op.keyId} />
                      <input type="hidden" name="side" value={op.side} />
                      <Submit
                        intent={intent}
                        secondary
                        disabled={!data.canManage}
                      >
                        {label}
                      </Submit>
                    </Form>
                  ))}
                {!op.landed && <span className="sp-muted">Still running</span>}
              </div>
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}

const utcTime = (value: string | Date) =>
  new Date(value).toISOString().slice(11, 16);

function PairDashboard({ data }: { data: Dashboard }) {
  const { status, automation, copy, health, today, pair } = data;
  const unreachable = health.stores.filter((store) => store.state !== "OK");
  return (
    <>
      <ReadOnly canManage={data.canManage} />
      <Section
        title="Status"
        description={`${pair.A} ↔ ${pair.B}`}
        aside={<Link to="/app/automatic-sync">Automatic sync →</Link>}
      >
        <s-banner tone={status.tone}>
          <span data-status-row={status.row}>{status.line}</span>
        </s-banner>
        {copy && (status.row !== "COPYING" || copy.retryFailed) && (
          <p>{copy.line}</p>
        )}
        {copy?.retryFailed && (
          <Form method="post">
            <Submit intent="retry-failed" disabled={!data.canManage}>
              Retry failed
            </Submit>
          </Form>
        )}
        {automation?.lastManual && (
          <p className="sp-muted">{automation.lastManual}</p>
        )}
        <Controls data={data} />
        <OpenWrites data={data} />
        {automation && automation.status !== "OFF" && (
          <>
            <p className="sp-muted">
              Deletes in {pair.A} reach {pair.B}:{" "}
              {automation.deleteAtoB ? "approved" : "not approved"}. Deletes in{" "}
              {pair.B} reach {pair.A}:{" "}
              {automation.deleteBtoA ? "approved" : "not approved"}.
            </p>
            {/* Section 9: approve or withdraw each direction, as on Deleted products. */}
            <div className="sp-actions">
              {(
                [
                  ["A_TO_B", pair.A, pair.B, automation.deleteAtoB],
                  ["B_TO_A", pair.B, pair.A, automation.deleteBtoA],
                ] as const
              ).map(([direction, from, to, approved]) => (
                <Form method="post" key={direction}>
                  <input type="hidden" name="direction" value={direction} />
                  {approved ? (
                    <Submit
                      intent="delete-withdraw"
                      secondary
                      disabled={!data.canManage}
                    >
                      Withdraw: deletes in {from} reach {to}
                    </Submit>
                  ) : (
                    <Submit intent="delete-approve" disabled={!data.canManage}>
                      Approve: deletes in {from} reach {to}
                    </Submit>
                  )}
                </Form>
              ))}
            </div>
          </>
        )}
      </Section>
      <Section
        title="Needs a look"
        description={
          data.needsALook.total
            ? `${data.needsALook.total} items wait for a person.`
            : "Nothing waits for a person."
        }
        aside={<Link to="/app/conflicts">All, and overwritten values →</Link>}
      >
        {data.needsALook.rows.length ? (
          <NeedsALookTable
            rows={data.needsALook.rows as LookRow[]}
            canManage={data.canManage}
          />
        ) : (
          <p className="sp-muted">
            Stops, held changes, refused writes and products that could not be
            copied appear here, each with its choices.
          </p>
        )}
      </Section>
      {data.waitingToDelete.length > 0 && (
        <Section
          title="Waiting to delete"
          description="Each delete waits out its grace period first."
        >
          <Table headings={["Product", "Deleted in", "Deletes in", "Due", ""]}>
            {data.waitingToDelete.map((item) => (
              <tr key={item.linkId}>
                <td>{item.title}</td>
                <td className="sp-gid">{item.deletedIn ?? "—"}</td>
                <td className="sp-gid">{item.deletesIn ?? "—"}</td>
                <td>
                  <Time value={item.dueAt} />
                </td>
                <td>
                  {item.canKeep && (
                    <Form method="post">
                      <input type="hidden" name="linkId" value={item.linkId} />
                      <Submit intent="keep-it" secondary disabled={!data.canManage}>
                        Keep it
                      </Submit>
                    </Form>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        </Section>
      )}
      <Section title="Today" description="Since midnight, Bangladesh time.">
        <Table
          headings={[
            "Direction",
            "Copied",
            "Updated",
            "Stock moves",
            "Deleted",
            "Overwritten",
            "Failed",
          ]}
        >
          {today.directions.map((row) => (
            <tr key={row.label}>
              <td className="sp-gid">{row.label}</td>
              <td>{row.copied}</td>
              <td>{row.updated}</td>
              <td>{row.stock}</td>
              <td>{row.deleted}</td>
              <td>{row.overwritten}</td>
              <td>{row.failed}</td>
            </tr>
          ))}
        </Table>
        {today.failedProductJobs > 0 && (
          <p className="sp-muted">
            {today.failedProductJobs} product jobs failed today; see Recent
            errors.
          </p>
        )}
      </Section>
      <Section title="Health">
        <div className="sp-metrics">
          <Metric
            label="Worker"
            value={health.worker.fresh ? "Running" : "Stopped"}
            detail={
              health.worker.seenAt
                ? `Last heartbeat ${utcTime(health.worker.seenAt)} UTC`
                : "No heartbeat yet"
            }
          />
          <Metric
            label="Waiting"
            value={health.waiting.products + health.waiting.stock}
            detail={`${health.waiting.products} products, ${health.waiting.stock} stock items`}
          />
        </div>
        <Table
          headings={[
            "Store",
            "Connection",
            "Reads",
            "Last change synced in",
            "Last sweeps",
          ]}
        >
          {health.stores.map((store) => (
            <tr key={store.shop}>
              <td className="sp-gid">{store.shop}</td>
              <td>
                <Status value={store.connected} />
              </td>
              <td>
                <Status value={store.state} />
                {store.state !== "OK" && (
                  <div className="sp-muted">
                    Not read since <Time value={store.lastOkAt} />
                  </div>
                )}
              </td>
              <td>
                <Time value={store.lastWriteAt} />
              </td>
              <td>
                <div className="sp-stack">
                  <span>
                    Stock: <Time value={store.sweeps.stock} />
                  </span>
                  <span>
                    Products: <Time value={store.sweeps.products} />
                  </span>
                </div>
              </td>
            </tr>
          ))}
        </Table>
        <p className="sp-muted">
          Set on the server:{" "}
          {data.switches
            .map((gate) => `${gate.label} ${gate.on ? "on" : "off"}`)
            .join(", ")}
          . SyncPilot cannot change them.
        </p>
      </Section>
      <Section
        title="Recent errors"
        aside={<Link to="/app/activity">Activity →</Link>}
      >
        {data.recentErrors.length || unreachable.length ? (
          <Table headings={["What", "Details", "When", "Choice"]}>
            {unreachable.map((store) => (
              <tr key={store.shop}>
                <td>
                  <span className="sp-gid">{store.shop}</span>
                </td>
                <td>
                  {store.state === "AUTH_LOST"
                    ? "SyncPilot lost its access to this store. Open SyncPilot from that store's Shopify admin to reconnect it."
                    : "Shopify did not answer. SyncPilot waits and tries again by itself."}
                </td>
                <td>
                  <Time value={store.lastOkAt} />
                </td>
                <td>—</td>
              </tr>
            ))}
            {data.recentErrors.map((job) => (
              <tr key={job.id}>
                <td>
                  <Link to={`/app/activity?job=${job.id}`}>
                    {job.operation.replaceAll("_", " ").toLowerCase()}
                  </Link>{" "}
                  <Status value={job.status} />
                </td>
                <td>{job.lastError ?? "—"}</td>
                <td>
                  <Time value={job.updatedAt} />
                </td>
                <td>
                  <Form method="post">
                    <input type="hidden" name="id" value={job.id} />
                    <Submit
                      intent="job-retry"
                      secondary
                      disabled={!data.canManage}
                    >
                      Retry
                    </Submit>
                  </Form>
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <p className="sp-muted">No recent errors.</p>
        )}
      </Section>
    </>
  );
}

export default function Overview() {
  const result = useActionData<typeof action>();
  const { shop, workspace, stores, counts, workerHealthy, dashboard } =
    useLoaderData<typeof loader>();
  return (
    <Page
      title="SyncPilot"
      subtitle={`Two-way product and stock sync for ${shop}`}
    >
      <Notice data={result} />
      {dashboard ? (
        <PairDashboard data={dashboard} />
      ) : (
        <>
          <div className="sp-metrics">
            <Metric
              label="Connected stores"
              value={stores.length}
              detail={workspace ? "Verified workspace" : "Pairing required"}
              href="/app/stores"
            />
            <Metric
              label="Imported products"
              value={counts.products}
              detail={`${counts.variants} variants`}
              href="/app/products"
            />
            <Metric
              label="Worker"
              value={workerHealthy ? "Online" : "No signal"}
              detail={
                workerHealthy
                  ? "Heartbeat received recently"
                  : "Start the worker process"
              }
            />
          </div>
          <Section title="Connect a second store">
            <EmptyState
              title="Connect a second authorized store"
              href="/app/stores"
              label="Set up store pairing"
            >
              Each store owner approves the connection in their own Shopify
              installation.
            </EmptyState>
          </Section>
          <Section
            title="Get ready to synchronize"
            description="Nothing is written to either store until an owner presses Start."
          >
            <ol className="sp-steps">
              <li>
                <div>
                  <strong>Verify both installations</strong>
                  <p className="sp-muted">
                    Install SyncPilot in both stores and complete pairing.
                  </p>
                </div>
              </li>
              <li>
                <div>
                  <strong>Map the locations</strong>
                  <p className="sp-muted">
                    Each mapped location pair shares one stock number.
                  </p>
                </div>
              </li>
              <li>
                <div>
                  <strong>Preview, then Watch only or Start</strong>
                  <p className="sp-muted">
                    Automatic sync shows what the first copy would do before
                    anything is written.
                  </p>
                </div>
              </li>
            </ol>
          </Section>
        </>
      )}
    </Page>
  );
}
