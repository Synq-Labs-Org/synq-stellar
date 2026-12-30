/** Out of the pool, to the member's own account or any address. Anyone sees what arrives there. */
import { useState } from "react";
import { grouped } from "../../../lib/amount.ts";
import { useTakeOut, type Private } from "../../../lib/private/hooks.ts";
import type { AssetId } from "../../../lib/private/pins.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { Amount, atomsOf, CoinPick } from "../parts/Amount.tsx";
import { Note, Press } from "../parts/Bits.tsx";
import { Move, Sees, type End } from "../parts/Move.tsx";
import { useAddressCheck } from "../parts/address.ts";
import { useAccount } from "../parts/use.ts";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, shortAddress } from "../format.ts";
import { Failed } from "./Failed.tsx";
import { Underway } from "./Underway.tsx";

export function TakeOut({ wallet }: { wallet: Private }) {
  const { action, start, dismiss } = useTakeOut(wallet);
  const [asset, setAsset] = useState<AssetId>(1);
  const [text, setText] = useState("");
  const [other, setOther] = useState<string | null>(null);
  const [busy, run] = useOnce();
  const account = useAccount();
  const typed = useAddressCheck(other);
  const close = () => void dismiss();
  const own = action?.to === undefined ? other === null : action.to === account.address;
  const end: End = {
    art: <Orb look="halo" size={90} />, name: own ? "Your account" : "Another address",
    sub: own ? "Public" : shortAddress(action?.to ?? other ?? "") || "Public", dir: "out", seen: "anyone",
  };

  if (action?.step === "FAILED") return <Failed error={action.error} end={{ ...end, seen: "none" }} onFix={close} onClose={close} />;
  if (action) {
    const where = own ? "your account" : shortAddress(action.to ?? "");
    return <Underway wallet={wallet} action={action} end={end} who={where} onClose={close}
      done={{ title: "Taken out", line: `${amountWords(action.amount, action.asset)} is in ${where}.`, tick: true }} />;
  }

  const amount = atomsOf(text);
  const held = wallet.snapshot.balances.find((b) => b.asset === asset);
  const available = held?.available ?? null;
  const short = amount !== null && available !== null && amount > available;
  const waiting = short && amount <= available + (held?.pending ?? 0n);
  const ready = amount !== null && !short && (other === null ? account.address !== null : typed.good);
  return (
    <Move end={end} title="Take out" line="To any address."
      actions={<Press disabled={!ready || busy} onClick={() => run(() => start({ asset, amount: amount!, ...(other === null ? {} : { to: other }) }))}>
        {amount === null ? "Take out" : `Take out ${amountWords(amount, asset)}`}
      </Press>}
      foot={<Sees>{amount === null ? "Anyone can see what this address receives." : `Anyone can see this address receive ${amountWords(amount, asset)}.`}</Sees>}>
      {other === null ? (
        <button type="button" className="pv-to" onClick={() => setOther("")}>
          <small>To</small><span>{account.address ? `Your account · ${shortAddress(account.address)}` : "Your account"}</span><em>Change</em>
        </button>
      ) : (
        <>
          <label className="pv-to">
            <small>To</small>
            <input type="text" value={other} autoFocus autoComplete="off" spellCheck={false} autoCapitalize="characters" placeholder="Address starting with G or C"
              aria-invalid={!!typed.said || undefined} onBlur={typed.onBlur} onChange={(e) => setOther(e.target.value.trim().toUpperCase())} />
          </label>
          <button type="button" className="pv-inline" onClick={() => setOther(null)}>Use your account</button>
          {typed.said && <Note warn>{typed.said}</Note>}
        </>
      )}
      <CoinPick value={asset} onChange={setAsset} />
      <Amount value={text} onChange={setText} asset={asset} bad={short}
        note={available === null ? "… private" : waiting ? "Some of it is still on its way." : short ? `Not enough. ${grouped(available)} private.` : `${grouped(available)} private`} />
    </Move>
  );
}
