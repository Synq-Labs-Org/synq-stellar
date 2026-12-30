/**
 * Old data has to be woken before a step can go through (docs/EXITS.md, "Archived entries"). The member sees what it
 * costs and from where, and pays it or closes. The step itself is then approved by itself, as before.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { formatAtoms } from "../../lib/amount.ts";
import { offerWake, payWake, type Offer, type WakeDeps, type WakeState } from "../../lib/wake-flow.ts";
import { Facts, Notice, Pill } from "../../ui/components.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import "./safety.css";

const figure = (offer: Offer): string => `${formatAtoms(offer.atoms, 7)} ${offer.asset}`;

export function WakeView({ state, onPay, onCheck, onClose }: { state: WakeState; onPay: () => void; onCheck: () => void; onClose: () => void }) {
  const offer = state.at === "ready" || state.at === "waiting" ? state.offer : null;
  // The keyboard starts on the main act, also when a step brings a new one.
  useEffect(() => { document.querySelector<HTMLElement>(".money-sheet [data-autofocus]")?.focus(); }, [state.at]);
  return (
    <Sheet title="Wake old data" onClose={onClose} stay={state.at === "waiting"}>
      {/* While it is on its way there is nothing to press: the keyboard rests here. */}
      <p tabIndex={state.at === "waiting" ? -1 : undefined} data-autofocus={state.at === "waiting" || undefined}>Some old records are asleep. Waking them costs a small network fee.</p>
      {state.at === "loading" && <p className="muted" role="status" tabIndex={-1} data-autofocus>Reading what it costs…</p>}
      {offer && (
        <>
          <div className="safety-facts"><Facts items={[
            ["Cost now", figure(offer)],
            ["Paid from", offer.from === "account" ? "Your account" : "Your linked wallet"],
            ["Never more than", offer.asset === "XLM" ? "1.5 XLM" : "1 USDC"],
          ]} /></div>
          {state.at === "ready" && state.rose && <Notice tone="warn">The cost went up. Nothing was paid. Look at the new figure before you go on.</Notice>}
          {state.at === "ready" && state.problem && <Notice tone="warn">{state.problem}</Notice>}
          <Pill kind="pri" data-autofocus disabled={state.at === "waiting"} onClick={onPay}>{state.at === "waiting" ? "Waiting for the network…" : "Pay and continue"}</Pill>
        </>
      )}
      {state.at === "short" && (
        <>
          <Notice tone="warn">You need {formatAtoms(state.missing, 7)} XLM more. Add it to your account, then check again.</Notice>
          <p className="muted">Or somebody you know on Sync can send you the little that is missing.</p>
          {/* A link of our own: a Pill that is a link passes on neither the press nor the focus mark. */}
          <a className="pill pill-pri" href="#/wallet" data-autofocus onClick={onClose}>Add money</a>
          <Pill kind="sur" onClick={onCheck}>Check again</Pill>
        </>
      )}
      {state.at === "uncertain" && (
        <>
          <Notice tone="warn">We don&apos;t know yet whether it went through. Nothing more is paid until the network answers.</Notice>
          <Pill kind="sur" data-autofocus onClick={onCheck}>Check again</Pill>
        </>
      )}
      {(state.at === "done" || state.at === "awake") && (
        <>
          <Notice>{state.at === "done" ? "Awake." : "It is already awake. There is nothing to pay."} Now approve your step again.</Notice>
          <Pill kind="pri" data-autofocus onClick={onClose}>Continue</Pill>
        </>
      )}
      {state.at === "failed" && (
        <>
          <Notice tone="error">{state.why}</Notice>
          <Pill kind="sur" data-autofocus onClick={onCheck}>Try again</Pill>
        </>
      )}
    </Sheet>
  );
}

export function WakeSheet({ operationId, onClose, deps }: { operationId: string; onClose: () => void; deps?: WakeDeps }) {
  const [state, setState] = useState<WakeState>({ at: "loading" });
  const busy = useRef(false);
  /** One thing at a time: a second press while the first is out does nothing. */
  const once = useCallback(async (work: () => Promise<WakeState>) => {
    if (busy.current) return;
    busy.current = true;
    try {
      setState(await work());
    } finally {
      busy.current = false;
    }
  }, []);
  const load = useCallback(() => void once(() => { setState({ at: "loading" }); return offerWake(operationId, deps); }), [once, operationId, deps]);
  useEffect(load, [load]);
  const pay = () => {
    if (state.at !== "ready") return;
    const { offer } = state;
    void once(() => payWake(operationId, offer, deps, () => setState({ at: "waiting", offer })));
  };
  return <WakeView state={state} onPay={pay} onCheck={load} onClose={onClose} />;
}
