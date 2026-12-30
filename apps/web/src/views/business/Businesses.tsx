/** The businesses the signed-in member has a role in, and where a new one is made. Making one moves no money. */
import { useState, type FormEvent } from "react";
import { invoiceApi } from "../../lib/invoices.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";
import { lineProblem } from "../../lib/plain.ts";
import { Failure, Field, PageHeading, Pill, Section } from "../../ui/components.tsx";
import { BusinessName } from "./parts.tsx";
import "../../styles/business.css";

export function Businesses() {
  const list = useResource("businesses", (signal) => invoiceApi("listBusinesses", { signal }), 15000);
  const action = useAction();
  const online = useOnline();
  const [name, setName] = useState("");
  const problem = name.trim() ? lineProblem(name) : null;
  const businesses = list.data?.businesses ?? [];

  const create = (event: FormEvent) => {
    event.preventDefault();
    const body = { name: name.trim() };
    if (!body.name || lineProblem(body.name)) return;
    void action.run(["createBusiness", body], async (key) => {
      await invoiceApi("createBusiness", { body, key });
      setName("");
      list.reload();
    });
  };

  return (
    <div className="business-page">
      <PageHeading title="Business and invoices" lead="Invoice a customer at your business's own receiving address. Nobody has checked who is behind a business; its name is always marked not verified." />
      <Section title="Your businesses" actions={<button type="button" disabled={list.loading} onClick={list.reload}>Refresh</button>}>
        <Failure error={list.error} what="Your businesses" />
        {!list.data && list.loading && <p className="muted" role="status">Reading your businesses…</p>}
        {!!list.error && <button type="button" onClick={list.reload}>Try again</button>}
        {list.data && businesses.length === 0 && (
          <p className="muted">No businesses yet. A business profile issues invoices; it does not itself hold money. Money is received at the receiving address a wallet controller sets from their own verified account.</p>
        )}
        {businesses.map((b) => (
          <div className="business-row" key={b.id}>
            <a href={`#/business/${b.id}`}>
              <span className="grow">
                <BusinessName name={b.name} />
                <span className="business-meta">Your roles: {b.roles.length ? b.roles.map((r) => r.toLowerCase().replace("_", " ")).join(", ") : "none"}</span>
                <span className="business-meta">{b.receiving ? "Receiving address set" : "No receiving address yet"}</span>
              </span>
            </a>
          </div>
        ))}
      </Section>
      <Section title="New business">
        <form className="send-form" onSubmit={create} noValidate>
          <Field label="Business name" hint="1 to 80 characters. Payers see it marked as not verified.">{(id) => (
            <input id={id} value={name} maxLength={80} dir="auto" autoComplete="off" onChange={(e) => setName(e.target.value)} />
          )}</Field>
          {problem && <p className="bad" role="alert">{problem}</p>}
          <p className="muted">You become its owner, billing editor and wallet controller. No money moves. Creating a business costs nothing on chain.</p>
          <Failure error={action.error} what="Creating the business" />
          <Pill type="submit" kind="pri" disabled={action.busy || !online || !name.trim() || !!problem}>{action.busy ? "Creating…" : "Create business"}</Pill>
        </form>
      </Section>
    </div>
  );
}
