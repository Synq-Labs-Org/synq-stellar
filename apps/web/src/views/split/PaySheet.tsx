/**
 * Paying one's own part of a bill from the sheet. The payment is the request's own, and the approval is the app's one
 * approval: what is signed is read from the bytes, there as everywhere.
 */
import { useRef, useState } from "react";
import type { PayPaymentRequestBody, PaymentDto } from "@sync-stellar/schemas";
import { askedFor, remember } from "../../lib/asked.ts";
import { api, ApiFailure } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";
import { outcomeOf, wasSent } from "../../lib/payments.ts";
import { assetOf } from "../../lib/requests.ts";
import { amountOnly } from "../../lib/splits.ts";
import { Approve } from "../../ui/Approve.tsx";
import { amountOf, FEE_LIMIT } from "../../ui/PayFields.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { OrbFigure, Rows, Status } from "./parts.tsx";

export interface PayTarget { requestId: string; assetId: string; amount: bigint; personId: string; name: string; title: string }

export function PaySheet({ target, onClose }: { target: PayTarget; onClose: () => void }) {
  const [intent, setIntent] = useState<string | null>(null);
  const [state, setState] = useState<"ready" | "starting" | "failed">("ready");
  const [why, setWhy] = useState("");
  const key = useRef(crypto.randomUUID());
  const busy = useRef(false);
  const asset = assetOf(target.assetId);

  async function start() {
    if (busy.current || !asset) return;
    const most = amountOf(FEE_LIMIT[asset]);
    if ("problem" in most) return;
    busy.current = true;
    setState("starting");
    try {
      const body: PayPaymentRequestBody = { source: { type: "ACCOUNT" }, feeMode: asset, maxFeeAtoms: most.atoms };
      const { intentId } = await api("payPaymentRequest", { params: { id: target.requestId }, body, key: key.current });
      // An approval given before is looked into, never asked for again.
      if (!askedFor(intentId)) {
        remember(intentId, { kind: "PAYMENT", asset, atoms: target.amount.toString(), feeMode: asset, maxFeeAtoms: most.atoms, wallet: null, personId: target.personId, again: { requestId: target.requestId, body } });
      }
      const payment = await api("payment", { params: { id: intentId } });
      if (payment.next.includes("QUOTE")) await api("quotePayment", { params: { id: intentId }, body: {} });
      setIntent(intentId);
      setState("ready");
    } catch (failure) {
      // Only the payment itself moves money, so a start that got no answer is safe to ask for again.
      setWhy(failure instanceof ApiFailure && failure.code === "REQUEST_NOT_OPEN" ? "This part is no longer open." : "");
      setState("failed");
    } finally {
      busy.current = false;
    }
  }

  return (
    <Sheet title="Pay" onClose={onClose} stay={state === "starting"}>
      <div className="split-stack">
        <p className="split-to">To <bdi>{target.name}</bdi></p>
        <OrbFigure amount={amountOnly(target.amount)} unit={asset ?? ""} />
        {intent ? <Paying id={intent} onClose={onClose} /> : (
          <>
            <Rows items={[["For", <bdi>{target.title}</bdi>], ["From", "Your account"], ["Network fee", "Shown before you approve"]]} />
            <p className="split-fine">It can't be undone.</p>
            {state === "failed" && <Status tone="warn">It didn't start. Your money didn't move. {why}</Status>}
            <button type="button" className="pill pill-pri" disabled={state === "starting" || !asset} onClick={() => void start()}>
              {state === "starting" ? "Getting the fee…" : state === "failed" ? "Try again" : `Pay ${amountOnly(target.amount)}`}
            </button>
          </>
        )}
      </div>
    </Sheet>
  );
}

export function PayingState({ outcome, onAgain, onClose }: { outcome: "pending" | "confirmed" | "failed" | "unsure"; onAgain: () => void; onClose: () => void }) {
  return (
    <div className="split-stack">
      {outcome === "pending" && <><Status>Sending. Not paid until the network confirms it.</Status><button type="button" className="pill" disabled>Waiting for the network</button></>}
      {outcome === "confirmed" && <><Status tone="good">Paid.</Status><button type="button" className="pill pill-pri" onClick={onClose}>Done</button></>}
      {outcome === "failed" && <><Status tone="warn">It didn't go through. Your money didn't move.</Status><button type="button" className="pill pill-pri" onClick={onClose}>Close</button></>}
      {outcome === "unsure" && <><Status tone="warn">Sent, not confirmed yet. Don't pay again.</Status><button type="button" className="pill" onClick={onAgain}>Check again</button></>}
    </div>
  );
}

function Paying({ id, onClose }: { id: string; onClose: () => void }) {
  const [handed, setHanded] = useState(false);
  const read = useResource(`payment-${id}`, (signal) => api("payment", { params: { id }, signal }), handed || wasSent(id) ? 3000 : undefined);
  const payment: PaymentDto | null = read.data;
  if (!payment) return read.error ? <PayingState outcome="unsure" onAgain={read.reload} onClose={onClose} /> : <Status>Getting the fee…</Status>;
  const outcome = outcomeOf(payment);
  const given = handed || wasSent(id);
  if (outcome === "asking" && payment.next.includes("SIGN") && !given) return <Approve payment={payment} onDone={() => { setHanded(true); read.reload(); }} />;
  return <PayingState onAgain={read.reload} onClose={onClose}
    outcome={outcome === "confirmed" ? "confirmed" : outcome === "failed" ? "failed" : outcome === "pending" && !read.error ? "pending" : "unsure"} />;
}
