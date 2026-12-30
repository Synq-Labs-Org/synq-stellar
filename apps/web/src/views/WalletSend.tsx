/**
 * One payment a linked wallet signs and pays for. What the wallet is about to be asked is read here first; if it is not
 * exactly what is shown, there is nothing to press.
 */
import { useEffect, useState } from "react";
import type { WalletSendDto } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { grouped } from "../lib/amount.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { useOnline } from "../lib/online.ts";
import { money } from "../lib/payments.ts";
import { readWalletSend, type Expected, type Read } from "../lib/walletSend.ts";
import { connectTestnet, loadWallet, WalletError } from "../lib/walletAdapter.ts";
import { WalletProblem } from "../ui/Approve.tsx";
import { Facts, Failure, Notice, Pill, Section } from "../ui/components.tsx";
import { WhoSees } from "./who-sees/WhoSees.tsx";
import { UNNAMED } from "./who-sees/words.ts";

/** Kept for this tab, so that leaving the page does not invite a second payment. */
export interface OpenSend { id: string; expected: Expected }
const KEY = "sync.walletSend";
export const openSend = (): OpenSend | null => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "null") as OpenSend | null; } catch { return null; }
};
export const keepSend = (send: OpenSend | null): void => {
  try {
    if (send) sessionStorage.setItem(KEY, JSON.stringify(send));
    else sessionStorage.removeItem(KEY);
  } catch { /* the server still refuses a second one while the first may land */ }
};

function read(view: WalletSendDto, expected: Expected): Read | { problem: string } {
  try {
    // A contact's address is the server's to say; every other was chosen here.
    return readWalletSend(view.unsignedXdr!, { ...expected, destination: expected.destination || view.destination });
  } catch {
    return { problem: "What the server built is not the payment shown. Nothing was signed or sent." };
  }
}

export function WalletSend({ send, onClose }: { send: OpenSend; onClose: () => void }) {
  const [settled, setSettled] = useState<WalletSendDto | null>(null);
  /** A signature may be out: nothing here offers a second one. */
  const [handed, setHanded] = useState(false);
  const found = useResource(`wallet-send-${send.id}`, (signal) => api("walletSend", { params: { id: send.id }, signal }), settled ? undefined : 4000);
  const view = settled ?? found.data;
  const action = useAction();
  const online = useOnline();
  useEffect(() => { if (found.data && !found.data.mayStillLand) setSettled(found.data); }, [found.data]);

  const sign = () => void action.run(["sign", send.id], async (key) => {
    const wallet = await loadWallet();
    if (await connectTestnet(wallet) !== view!.source) throw new WalletError("ACCOUNT");
    const signedXdr = await wallet.signTransaction(view!.unsignedXdr!, view!.source);
    setHanded(true);
    try {
      const sent = await api("submitWalletSend", { params: { id: send.id }, body: { signedXdr }, key });
      if (!sent.mayStillLand) setSettled(sent);
    } catch (error) {
      // A refusal says it was not sent; anything else says nothing.
      if (error instanceof ApiFailure && error.refused) setHanded(false);
      throw error;
    } finally {
      found.reload();
    }
  });
  const cancel = () => void action.run(["cancel", send.id], async (key) => {
    await api("cancelWalletSend", { params: { id: send.id }, body: {}, key });
    found.reload();
  });
  const done = () => { keepSend(null); onClose(); };

  const checked = view?.state === "BUILT" && !handed ? read(view, send.expected) : null;
  const paying = view ? money({ asset: view.asset, atoms: view.amountAtoms }) : "";

  return (
    <Section title="Payment from your wallet">
      {!view && found.loading && <p className="muted" role="status">Reading the payment…</p>}
      <Failure error={found.error} what="The payment" />
      <WalletProblem error={action.error} />
      {action.error instanceof ApiFailure && <Failure error={action.error} what="The payment" />}
      {view && (
        <>
          <Facts items={[
            ["From your wallet", <code className="address">{view.source}</code>],
            ["To", <code className="address">{view.destination}</code>],
            ["Amount", `${paying}${view.operation === "CREATE_ACCOUNT" ? ", opening their account" : ""}`],
            ["Network fee, at most", `${grouped(view.maxFeeStroops)} XLM, paid by your wallet`],
          ]} />
          <WhoSees about={{
            kind: "payment", address: view.destination, amount: paying, wallet: true,
            to: view.personId === null ? { type: "ADDRESS" } : { type: "PERSON", name: UNNAMED },
            ...(view.personId === null ? {} : { personId: view.personId }),
            stage: view.state === "CONFIRMED" ? "paid" : !view.mayStillLand ? "ended" : view.state === "BUILT" && !handed ? "before" : "unsure",
          }} />
          {checked && "problem" in checked && <p className="bad" role="alert">{checked.problem}</p>}
          {checked && !("problem" in checked) && (
            <>
              <Notice tone="warn">What you pay becomes theirs. You cannot take it back.</Notice>
              <p className="muted">Sign before {dateTime(view.expiresAt)}. Your wallet signs and pays this one transaction.</p>
              <div className="actions">
                <Pill kind="pri" icon="key" disabled={action.busy || !online} onClick={sign}>{action.busy ? "Waiting for your wallet…" : "Sign in your wallet"}</Pill>
                <button type="button" disabled={action.busy} onClick={cancel}>Cancel</button>
              </div>
            </>
          )}
          {view.state === "CONFIRMED" && <p className="done" role="status">Confirmed. Read back from the ledger.</p>}
          {!view.mayStillLand && view.state !== "CONFIRMED" && (
            <p role="status">
              It did not go through and no longer can. Nothing was paid.
              {view.chargedStroops ? ` The network charged its fee of ${grouped(view.chargedStroops)} XLM.` : ""}
            </p>
          )}
          {view.mayStillLand && (view.state === "CANCELLED"
            ? <p role="status">Cancelled here. A copy your wallet already signed could still go through until {dateTime(view.expiresAt)}.</p>
            : (view.state !== "BUILT" || handed) && <p role="status"><strong>May still go through.</strong> It is not confirmed yet. This refreshes by itself; do not pay this again.</p>)}
          {(view.state !== "BUILT" || handed) && <button type="button" onClick={done}>{view.mayStillLand ? "Leave it" : "Done"}</button>}
        </>
      )}
      {!view && !found.loading && <button type="button" onClick={done}>Close</button>}
    </Section>
  );
}
