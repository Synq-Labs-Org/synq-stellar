/** The foot of the security page: close the account, or, while the week runs, keep it. Nothing where closing is off. */
import { useState } from "react";
import { api, ApiFailure } from "../../lib/api.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";
import { Failure } from "../../ui/components.tsx";
import { CloseDialog } from "./CloseDialog.tsx";
import * as say from "./words.ts";
import "./closing.css";

export function CloseAccount() {
  const status = useResource("closing", (signal) => api("closingStatus", { signal }));
  const [asking, setAsking] = useState(false);
  const [kept, setKept] = useState(false);
  const keeping = useAction();
  const online = useOnline();
  const data = status.data;

  const keep = () => void keeping.run("keep-account", async (key) => {
    status.set(await api("keepAccount", { body: {}, key }));
    setKept(true);
  });
  const lost = !!keeping.error && !(keeping.error instanceof ApiFailure && keeping.error.refused);

  if (!data) {
    // A server without the service says nothing about it.
    if (status.error instanceof ApiFailure && status.error.code === "CAPABILITY_UNAVAILABLE") return null;
    return (
      <section className="close-account" aria-label={say.TITLE}>
        {status.loading
          ? <p className="muted" role="status">Reading…</p>
          : <><p role="alert">{say.UNKNOWN_STATUS}</p><button type="button" onClick={status.reload}>Try again</button></>}
      </section>
    );
  }
  if (!data.enabled && !data.closure) return null;

  return (
    <section className="close-account" aria-label={say.TITLE}>
      {data.closure ? <>
        <h2>{say.closesOn(data.closure.closesAt)}</h2>
        <p>{say.WAITING} {data.closure.eraseMessages ? say.WILL_ERASE : say.WILL_KEEP}</p>
        {lost ? <p role="alert">{say.UNKNOWN_KEEP}</p> : <Failure error={keeping.error} what="Keeping your account" />}
        {!online && <p role="status">{say.OFFLINE}</p>}
        <button type="button" className="primary" disabled={keeping.busy || !online} onClick={keep}>
          {keeping.busy ? "Keeping…" : "Keep my account"}
        </button>
      </> : <>
        <h2>{say.TITLE}</h2>
        <p className="muted">{say.LEAD}</p>
        {kept && <p role="status">{say.KEPT}</p>}
        {data.refused && !kept && <p role="status">{say.REFUSED_LAST}</p>}
        <button type="button" className="close-open" onClick={() => { setKept(false); keeping.clear(); setAsking(true); }}>{say.TITLE}</button>
      </>}
      {asking && <CloseDialog
        confirmWith={data.confirmWith}
        passkeyTooNew={data.passkeyTooNew}
        onAsked={(next) => { status.set(next); setAsking(false); }}
        onClose={() => { setAsking(false); status.reload(); }}
      />}
    </section>
  );
}
