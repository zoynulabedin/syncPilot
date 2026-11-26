import type { RowAction } from "../domain/dashboard";
import { Form, Link, Submit, Table, Time } from "./ui";

/** A row as the loader sends it; dates may arrive as strings. */
export type LookRow = {
  id: string;
  code: string;
  words: string;
  subject: string;
  store: string | null;
  detail: string | null;
  at: string | Date | null;
  actions: RowAction[];
  note?: string;
  link?: { href: string; label: string; external?: boolean };
  held?: { keyId: string; side: string };
};

/** One choice: a post with its fields, a number to type for Set both, or a link. */
export function ActionButton({
  action,
  canManage,
}: {
  action: RowAction;
  canManage: boolean;
}) {
  if (action.href)
    return (
      <Link className="sp-button sp-button-secondary" to={action.href}>
        {action.label}
      </Link>
    );
  return (
    <Form
      method="post"
      className="sp-actions"
      onSubmit={(event) => {
        if (action.confirm && !window.confirm(action.confirm))
          event.preventDefault();
      }}
    >
      {Object.entries(action.fields ?? {}).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {action.quantity !== undefined && (
        <input
          type="number"
          name="quantity"
          step={1}
          required
          defaultValue={action.quantity}
          aria-label={`${action.label}: the number both stores show`}
          style={{ width: "6.5rem" }}
        />
      )}
      <Submit
        intent={action.intent}
        secondary={!action.danger}
        danger={action.danger}
        disabled={!canManage}
      >
        {action.label}
      </Submit>
    </Form>
  );
}

/** Accept all and Reject all, on the held stock changes shown (section 9: "in bulk"). */
function HeldInBulk({
  rows,
  canManage,
}: {
  rows: LookRow[];
  canManage: boolean;
}) {
  const held = rows.filter((row) => row.held).slice(0, 500);
  if (held.length < 2) return null;
  return (
    <Form method="post" className="sp-actions">
      {held.map((row) => (
        <input
          key={row.id}
          type="hidden"
          name="item"
          value={`${row.held!.keyId}:${row.held!.side}`}
        />
      ))}
      <span className="sp-muted">
        {held.length} large stock changes are held.
      </span>
      <Submit intent="stock-accept-all" secondary disabled={!canManage}>
        Accept all {held.length}
      </Submit>
      <Submit intent="stock-reject-all" secondary disabled={!canManage}>
        Reject all {held.length}
      </Submit>
    </Form>
  );
}

/** Needs a look (section 9): each row in plain words, with its choices. */
export function NeedsALookTable({
  rows,
  canManage,
}: {
  rows: LookRow[];
  canManage: boolean;
}) {
  return (
    <>
      <HeldInBulk rows={rows} canManage={canManage} />
      <Table headings={["What", "Item", "Details", "Choices"]}>
        {rows.map((row) => (
          <tr key={row.id} data-code={row.code}>
            <td>
              <strong>{row.words}</strong>
              {row.at && (
                <div className="sp-muted">
                  <Time value={row.at} />
                </div>
              )}
            </td>
            <td>
              <div className="sp-stack">
                <span>{row.subject}</span>
                {row.store && <span className="sp-gid">{row.store}</span>}
              </div>
            </td>
            <td>
              {row.detail && <p>{row.detail}</p>}
              {row.note && <p className="sp-muted">{row.note}</p>}
              {row.link &&
                (row.link.external ? (
                  <a href={row.link.href} target="_blank" rel="noreferrer">
                    {row.link.label} ↗
                  </a>
                ) : (
                  <Link to={row.link.href}>{row.link.label} →</Link>
                ))}
            </td>
            <td>
              {row.actions.length ? (
                <div className="sp-stack">
                  {row.actions.map((action) => (
                    <ActionButton
                      key={`${action.intent}:${JSON.stringify(action.fields ?? {})}`}
                      action={action}
                      canManage={canManage}
                    />
                  ))}
                </div>
              ) : (
                <span className="sp-muted">
                  {row.code === "EXCLUDED" ? "Information only" : "—"}
                </span>
              )}
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}
