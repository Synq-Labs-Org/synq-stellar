/** From the member's own account into the pool, with their passkey. Anyone can see it. */
import { useState } from "react";
import { formatAtoms, grouped } from "../../../lib/amount.ts";
import { usePutIn, type Private } from "../../../lib/private/hooks.ts";
import type { AssetId } from "../../../lib/private/pins.ts";
import { isOver } from "../../../lib/private/types.ts";
import { Orb } from "../../../ui/Orb.tsx";
import { Amount, atomsOf, CoinPick } from "../parts/Amount.tsx";
import { Press, Rows, Tick } from "../parts/Bits.tsx";
import { Move, Sees, type End } from "../parts/Move.tsx";
import { useAccount } from "../parts/use.ts";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, coinName } from "../format.ts";
import { go, PRIVATE } from "../route.ts";
import { failure } from "../words.ts";
import { Failed } from "./Failed.tsx";

export function PutIn({ wallet, atoms }: { wallet: Private; atoms: string | null }) {
  const { action, start, sign, dismiss } = usePutIn(wallet);
  const [asset, setAsset] = useState<AssetId>(1);
  const [text, setText] = useState(atoms ? formatAtoms(atoms, 7) : "");
  const [busy, run] = useOnce();
  const account = useAccount();
  const config = wallet.snapshot.config;
  const end: End = { art: <Orb look="halo" size={90} />, name: "Your account", sub: "Public", dir: "in", seen: "anyone" };
  const close = () => void dismiss();

  /** One press: ask for the request, and sign it as soon as it has been checked. */
  const put = (amount: bigint) => run(async () => {
    await start({ asset, amount });
    if (wallet.client?.snapshot().actions.putIn?.step === "NEEDS_PASSKEY") await sign();
  });

  if (action?.step === "FAILED") return <Failed error={action.error} end={{ ...end, seen: "none" }} onFix={close} onClose={close} />;
  if (action?.step === "DONE") {
    return (
      <Move end={end} title="It's in" line={`${amountWords(action.amount, action.asset)} is in your private money.`}
        actions={<Press onClick={() => { close(); go(PRIVATE); }}>Done</Press>}><Tick /></Move>
    );
  }
  if (action && action.step === "NEEDS_PASSKEY") {
    return (
      <Move end={end} title="Put in" line={action.error ? `${failure(action.error).title}. ${failure(action.error).line}` : `${amountWords(action.amount, action.asset)} from your account.`}
        warn={!!action.error} step="sign"
        actions={<>
          <Press disabled={busy} onClick={() => run(sign)}>Put in with passkey</Press>
          <Press kind="plain" disabled={busy} onClick={close}>Cancel</Press>
        </>}
        foot={<Sees>Anyone can see your account put in {amountWords(action.amount, action.asset)}.</Sees>} />
    );
  }
  if (action && !isOver(action.step) && action.step !== "PREPARING") {
    const troubled = action.error !== null || action.step === "UNANSWERED";
    return (
      <Move end={end} step="going" title={troubled ? "Sent, not confirmed yet" : "On the way"} warn={troubled}
        line={troubled ? "Don't put it in again. We'll keep checking." : "It shows as waiting until the network confirms."}
        actions={<Press onClick={() => go(PRIVATE)}>Done</Press>}>
        <Rows items={[["Put in", amountWords(action.amount, action.asset)], ["State", "Waiting"]]} />
      </Move>
    );
  }
  if (config && !config.payInOn) {
    return <Move end={{ ...end, seen: "none" }} title="Putting in is paused" line="Paying and taking out still work." warn actions={<Press onClick={() => go(PRIVATE)}>Done</Press>} />;
  }

  const amount = atomsOf(text);
  const most = config ? BigInt(config.assets.find((a) => a.id === asset)?.maxPayIn ?? "0") : null;
  const over = amount !== null && most !== null && amount > most;
  const have = asset === 1 ? account.xlm : null;
  const short = amount !== null && have !== null && amount > have;
  const note = over ? `At most ${grouped(most)} ${coinName(asset)} at a time`
    : short ? `Not enough. ${grouped(have)} in your account.`
      : have !== null ? `${grouped(have)} in your account` : undefined;
  const preparing = action?.step === "PREPARING";
  return (
    <Move end={over ? { ...end, seen: "none" } : end} step="amount" warn={over} title={over ? "Above the limit" : "Put in"} line={over ? "Try a smaller amount. Paying still works." : "From your account."}
      actions={over
        ? <><Press onClick={() => setText(formatAtoms(most, 7))}>Put in {grouped(most)} {coinName(asset)}</Press><Press kind="plain" onClick={() => go(PRIVATE)}>Close</Press></>
        : <Press disabled={busy || preparing || amount === null || short} onClick={() => put(amount!)}>{busy || preparing ? "Preparing…" : "Put in with passkey"}</Press>}
      foot={over ? undefined : <Sees>{amount !== null && !short ? `Anyone can see your account put in ${amountWords(amount, asset)}.` : "Anyone can see what your account puts in."}</Sees>}>
      {!over && <CoinPick value={asset} onChange={setAsset} />}
      <Amount value={text} onChange={setText} asset={asset} note={note} bad={over || short} />
    </Move>
  );
}
