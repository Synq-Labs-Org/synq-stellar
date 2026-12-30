/**
 * The way out with no proof and no Sync server: a finished call, one for each sealed amount, that anyone can send. This
 * screen is served by Sync, so it is for before it is needed.
 */
import { useState } from "react";
import { useExitNote, type Private } from "../../../lib/private/hooks.ts";
import type { ActionView } from "../../../lib/private/types.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { Note, Press, Rows, Tick } from "../parts/Bits.tsx";
import { Move, type End } from "../parts/Move.tsx";
import { ADDRESS } from "../../../ui/PayFields.tsx";
import { useAddressCheck } from "../parts/address.ts";
import { useAccount } from "../parts/use.ts";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, shortAddress } from "../format.ts";
import { go, PRIVATE } from "../route.ts";
import { Failed } from "./Failed.tsx";
import "../private-moves.css";

const SCRIPT = "scripts/try/private-way-out.ts";
/** What is copied, and what the script in the repository reads. */
export const callText = (call: NonNullable<ActionView["call"]>): string => JSON.stringify({ contract: call.contract, fn: call.fn, args: call.args });
const endOf = (name: string, sub: string, seen: End["seen"] = "anyone"): End => ({ art: <Orb look="halo" size={90} />, name, sub, dir: "out", seen });

export function WayOut({ wallet }: { wallet: Private }) {
  const { action, notes, start, dismiss } = useExitNote(wallet);
  const [other, setOther] = useState<string | null>(null);
  const typed = useAddressCheck(other);
  const [picked, setPicked] = useState<number | null>(null);
  const [busy, run] = useOnce();
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const account = useAccount();
  const own = action?.to === undefined ? other === null : action.to === account.address;
  const end = own ? endOf("Your account", "Public") : endOf("Another address", shortAddress(action?.to ?? other ?? "") || "Public");
  const close = () => { setCopied(null); setPicked(null); void dismiss(); };

  if (action?.step === "FAILED") return <Failed error={action.error} end={{ ...end, seen: "none" }} onFix={close} onClose={close} />;
  if (action?.step === "DONE") {
    return (
      <Move end={end} title="Paid out" line={`${amountWords(action.amount, action.asset)} reached ${own ? "your account" : shortAddress(action.to ?? "")}.`} step="done"
        actions={<Press onClick={() => { close(); go(PRIVATE); }}>Done</Press>}><Tick /></Move>
    );
  }
  if (action?.step === "EXPORTED" && action.call) {
    const text = callText(action.call);
    const copy = () => {
      void Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => setCopied("yes"), () => setCopied("no"));
    };
    return (
      <Move end={end} title="Signed" line="Send it with any Stellar account that can pay the fee." step="signed"
        actions={<>
          <Press onClick={copy}>{copied === "yes" ? "Copied" : "Copy"}</Press>
          <Press kind="plain" onClick={() => { close(); }}>I've kept it</Press>
        </>}>
        <Rows items={[["Pays", amountWords(action.amount, action.asset)], ["Only to", shortAddress(action.to ?? "")]]} />
        <textarea className="pv-blob" readOnly rows={5} aria-label="The signed call" value={text} onFocus={(e) => e.target.select()} />
        {copied === "no" && <Note warn>This browser didn't copy it. Select the text and copy it yourself.</Note>}
        <Note warn>Send it soon. After 128 more changes in the pool it stops working, and you sign again.</Note>
        <Note>To send it without Sync, use <code>{SCRIPT}</code> from the repository.</Note>
      </Move>
    );
  }
  if (action) {
    return <Move end={end} title="Signing" line="On this device." step="signing" busy actions={<Press onClick={() => go(PRIVATE)}>Close</Press>} />;
  }

  const sorted = [...notes].sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
  if (!sorted.length) {
    const unread = wallet.snapshot.syncedAt === null;
    return (
      <Move title="Leave without Sync" line={unread ? "Your money is not read yet…" : "There is no private money to take out."}
        actions={<Press kind="ghost" onClick={() => go(PRIVATE)}>Back</Press>} />
    );
  }
  const note = sorted.find((n) => n.position === picked) ?? sorted[0]!;
  const to = other ?? account.address ?? "";
  const ready = other === null ? ADDRESS.test(to) : typed.good;
  return (
    <Move end={end} title="Leave without Sync" line="No proof, no Sync server." step="amount"
      actions={<>
        <Press disabled={busy || !ready} onClick={() => run(() => start({ position: note.position, to, mine: true }))}>Sign on this device</Press>
        <Press kind="plain" onClick={() => go(PRIVATE)}>Back</Press>
      </>}>
      {other === null ? (
        <button type="button" className="pv-to" onClick={() => setOther("")}>
          <small>Pay to</small><span>{account.address ? `Your account · ${shortAddress(account.address)}` : "Your account"}</span><em>Change</em>
        </button>
      ) : (
        <>
          <label className="pv-to">
            <small>Pay to</small>
            <input type="text" value={other} autoFocus autoComplete="off" spellCheck={false} autoCapitalize="characters" placeholder="Address starting with G or C"
              aria-invalid={!!typed.said || undefined} onBlur={typed.onBlur} onChange={(e) => setOther(e.target.value.trim().toUpperCase())} />
          </label>
          <button type="button" className="pv-inline" onClick={() => setOther(null)}>Use your account</button>
          {typed.said && <Note warn>{typed.said}</Note>}
        </>
      )}
      {sorted.length > 1 && (
        <fieldset className="pv-choices">
          <legend>Which money. One message for each, {sorted.length} in all.</legend>
          {sorted.map((n) => (
            <label key={n.position}>
              <input type="radio" name="pv-note" checked={n.position === note.position} onChange={() => setPicked(n.position)} />
              <span><b>{amountWords(n.amount, n.asset)}</b></span>
            </label>
          ))}
        </fieldset>
      )}
      {sorted.length === 1 && <Rows items={[["Comes out", amountWords(note.amount, note.asset)], ["Messages to send", "1"]]} />}
      <Note warn>Public: the amount and the address. Whoever paid you this can see when it's spent.</Note>
      <Note>Sync serves this screen, so sign before you need it.</Note>
    </Move>
  );
}
