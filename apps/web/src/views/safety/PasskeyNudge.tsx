/**
 * "A second passkey" (design safety-10 to 14). Adding one is the existing way of adding a passkey (lib/passkey-add.ts),
 * with its approval, its review and its signature. Two steps the drawings do not have are kept from the account page:
 * the passkey in hand approves the new one, and the change is read before it is signed.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";
import { useNarrow } from "../../lib/media.ts";
import { dateTime } from "../../lib/network.ts";
import { approveSecond, makeSecond, signSecond, type AddDeps, type AddState } from "../../lib/passkey-add.ts";
import { holdingOf, putOff, readPutOff, shouldNudge } from "../../lib/passkey-nudge.ts";
import { shortId } from "../../lib/passkeys.ts";
import { Facts, Notice, Pill } from "../../ui/components.tsx";
import { Orb } from "../../ui/Orb.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import "./safety.css";

interface Acts { onAdd: () => void; onApprove: () => void; onSign: () => void; onAccount: () => void; onLater: () => void }

function Count({ count }: { count: 1 | 2 }) {
  const size = useNarrow() ? 112 : 136;
  return (
    <div className="safety-orb">
      <Orb look="silver" size={size} spin live />
      <p aria-hidden="true"><strong>{count}</strong><small>{count === 1 ? "passkey" : "passkeys"}</small></p>
    </div>
  );
}

export function PasskeyNudgeView({ state, onAdd, onApprove, onSign, onAccount, onLater }: Acts & { state: AddState }) {
  const busy = state.at === "waiting" || state.at === "confirming";
  // The keyboard starts on the main act, also when a step brings a new one.
  useEffect(() => { document.querySelector<HTMLElement>(".money-sheet [data-autofocus]")?.focus(); }, [state.at]);
  return (
    <Sheet title="A second passkey" onClose={onLater} stay={busy}>
      {state.at === "done" ? (
        <>
          <Count count={2} />
          <p className="safety-line" role="status">Lose one, the other still opens your account.</p>
          <Pill kind="pri" data-autofocus onClick={onLater}>Done</Pill>
        </>
      ) : state.at === "review" ? (
        <>
          <p className="safety-line">{state.review.operation.summary}</p>
          <div className="safety-facts"><Facts items={[
            ["Change", "Add a passkey"],
            ["Passkey added", shortId(state.review.intent.target.credentialId)],
            ["Signed by", shortId(state.review.intent.signer.credentialId)],
            ["Network", "Stellar testnet"],
            ["Sign before", dateTime(state.review.operation.expiresAt)],
          ]} /></div>
          {state.problem && <Notice tone="warn">{state.problem}</Notice>}
          <Pill kind="pri" data-autofocus onClick={onSign}>Sign and add it</Pill>
          <button type="button" className="safety-later" onClick={onLater}>Not now</button>
        </>
      ) : (
        <>
          <Count count={1} />
          <p className="safety-line">If you lose your only passkey and your device didn&apos;t sync it, nobody can restore your access.</p>
          <div className="safety-facts"><Facts items={[["Make it on", "Another device or security key"]]} /></div>
          {state.at === "ask" && (
            <>
              <Pill kind="pri" data-autofocus onClick={onAdd}>Add a passkey</Pill>
              <button type="button" className="safety-later" onClick={onLater}>Later</button>
            </>
          )}
          {busy && (
            <>
              {/* Nothing to press meanwhile: the keyboard rests on what is being waited for. */}
              <div tabIndex={-1} data-autofocus><Notice>{state.at === "waiting" ? "Follow your device's prompt." : "Sent. Waiting for the network to confirm it."}</Notice></div>
              <Pill kind="sur" disabled>{state.at === "waiting" ? "Waiting for your device" : "Waiting for the network"}</Pill>
            </>
          )}
          {state.at === "approve" && (
            <>
              <Notice>{state.problem ?? "Made. Now use the passkey you already have to approve it. Only approve one you made yourself."}</Notice>
              <Pill kind="pri" data-autofocus onClick={onApprove}>Approve with your passkey</Pill>
              <button type="button" className="safety-later" onClick={onLater}>Not now</button>
            </>
          )}
          {(state.at === "failed" || state.at === "same") && (
            <>
              <Notice tone="warn">{state.at === "same" ? "That device already holds your passkey. Use another one." : "Not made. You still have one passkey."}</Notice>
              <Pill kind="pri" data-autofocus onClick={onAdd}>Try again</Pill>
            </>
          )}
          {state.at === "unfinished" && (
            <>
              <Notice tone="warn">{state.unknown ? "We don't know yet whether it was added. Your account page shows it. Nothing is sent again." : "Not added yet. You still have one passkey on your account. You can finish it on your account page."}</Notice>
              <Pill kind="pri" data-autofocus onClick={onAccount}>Open your account</Pill>
            </>
          )}
        </>
      )}
    </Sheet>
  );
}

export function PasskeyNudge({ userId, groups, deps }: { userId: string; groups: number | null; deps?: AddDeps }) {
  const account = useResource("account", (signal) => api("account", { signal }), 60000);
  const balances = useResource("balances", (signal) => api("myBalances", { signal }), 60000);
  const [closed, setClosed] = useState(false);
  const [state, setState] = useState<AddState>({ at: "ask" });
  const working = useRef(false);
  if (closed || groups === null || !account.data || !balances.data) return null;
  const holding = holdingOf(balances.data.account, groups);
  // Once begun it stays until it is closed, even though the account now lists a second passkey.
  if (state.at === "ask" && !shouldNudge(account.data, holding, readPutOff(userId))) return null;
  const later = () => { putOff(userId, holding); setClosed(true); };
  const toAccount = () => { later(); location.hash = "#/account"; };
  /** One thing at a time: a second press while the first is out does nothing. */
  const once = (during: AddState | null, work: () => Promise<AddState | null>) => {
    if (working.current) return;
    working.current = true;
    if (during) setState(during);
    void work().then((next) => (next ? setState(next) : toAccount())).finally(() => { working.current = false; });
  };
  return (
    <PasskeyNudgeView state={state} onLater={later} onAccount={toAccount}
      onAdd={() => once({ at: "waiting" }, () => makeSecond(deps))}
      onApprove={() => state.at === "approve" && once({ at: "waiting" }, () => approveSecond(state.made, deps))}
      onSign={() => state.at === "review" && once(null, () => signSecond(state.review, deps, () => setState({ at: "confirming" })))} />
  );
}
