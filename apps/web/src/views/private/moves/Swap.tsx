/** One private coin for the other, with Sync's test trader at the fixed test price. */
import { useId, useState } from "react";
import { formatAtoms, grouped } from "../../../lib/amount.ts";
import { useNow } from "../../../lib/hooks.ts";
import { useSwap, type Private } from "../../../lib/private/hooks.ts";
import type { AssetId } from "../../../lib/private/pins.ts";
import { isOver } from "../../../lib/private/types.ts";
import { UsdcMark, XlmMark } from "../../../ui/Coin.tsx";
import { Orb } from "../../../ui/Orb.tsx";
import { atomsOf } from "../parts/Amount.tsx";
import { Note, Press, Rows, Steps } from "../parts/Bits.tsx";
import { Glyph } from "../parts/Glyph.tsx";
import { Move, Sees, type End } from "../parts/Move.tsx";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, coinName } from "../format.ts";
import { go, PRIVATE } from "../route.ts";
import { failure } from "../words.ts";
import { Failed } from "./Failed.tsx";
import { unsure } from "./Underway.tsx";
import "../private-moves.css";

type Price = { testDollarAtoms: string; xlmAtoms: string };
const other = (asset: AssetId): AssetId => (asset === 1 ? 2 : 1);
/** The engine's own sum, to show before the price is asked for. */
export const estimate = (price: Price, give: AssetId, atoms: bigint): bigint =>
  give === 1 ? atoms * BigInt(price.testDollarAtoms) / BigInt(price.xlmAtoms) : atoms * BigInt(price.xlmAtoms) / BigInt(price.testDollarAtoms);

export function priceWords(price: Price): string {
  const dollar = BigInt(price.testDollarAtoms);
  const xlm = BigInt(price.xlmAtoms);
  return `1 test dollar = ${formatAtoms(10_000_000n * xlm / dollar, 7)} XLM`;
}

const Coin = ({ asset }: { asset: AssetId }) => <>{asset === 1 ? <XlmMark size={20} /> : <UsdcMark size={20} />}{coinName(asset)}</>;

export function Swap({ wallet }: { wallet: Private }) {
  const { action, price, quote, confirm, dismiss } = useSwap(wallet);
  const [give, setGive] = useState<AssetId>(1);
  const [text, setText] = useState("");
  const [busy, run] = useOnce();
  const now = useNow(1000);
  const id = useId();
  const end: End = { art: <Orb look="abyss" size={90} />, name: "Test trader", sub: "Run by Sync", dir: "out", seen: "hidden" };
  const close = () => void dismiss();
  const sees = <Sees>Sync's test trader sees both amounts and that you asked.</Sees>;

  if (action?.step === "FAILED") {
    return <Failed error={action.error} end={{ ...end, seen: "none" }} onFix={close} onClose={close} />;
  }
  if (action && action.step === "DONE") {
    return (
      <Move end={{ ...end, dir: "in" }} title="Swapped" line="Both halves landed together." step="done"
        actions={<Press onClick={() => { close(); go(PRIVATE); }}>Done</Press>}>
        <Rows items={[
          ["Gave", amountWords(action.amount, action.asset)],
          ["Got", action.getAsset ? amountWords(action.getAmount ?? 0n, action.getAsset) : "…"],
          ["Test price", price ? priceWords(price.price) : "…"],
        ]} />
      </Move>
    );
  }
  if (action?.step === "NEEDS_CONFIRM") {
    const left = action.quoteDeadline === undefined ? null : Math.max(0, action.quoteDeadline - Math.floor(now / 1000));
    const out = left !== null && left <= 20;
    const said = action.error ? failure(action.error) : null;
    return (
      <Move end={end} title={out ? "The price ran out" : "Swap?"} step={out ? "expired" : "confirm"} warn={out || !!said}
        line={out ? "Nothing was swapped." : said ? `${said.title}. ${said.line}` : "It can't be undone."}
        actions={<>
          {out ? <Press disabled={busy} onClick={() => run(async () => { await dismiss(); await quote({ asset: action.asset, amount: action.amount }); })}>Get a new price</Press>
            : <Press disabled={busy} onClick={() => run(confirm)}>Swap</Press>}
          <Press kind="plain" disabled={busy} onClick={close}>Cancel</Press>
        </>}
        foot={sees}>
        <Rows items={[
          ["You give", amountWords(action.amount, action.asset)],
          ["You get", action.getAsset ? amountWords(action.getAmount ?? 0n, action.getAsset) : "…"],
          ["Test price", price ? priceWords(price.price) : "…"],
        ]} />
        {!out && left !== null && <p className="pv-held" aria-hidden="true">Held for {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</p>}
      </Move>
    );
  }
  if (action && !isOver(action.step)) {
    if (unsure(action)) {
      return (
        <Move end={end} title="Sent, not confirmed yet" line="Don't swap again. We'll keep checking." warn step="unsure"
          actions={<>
            <Press disabled={busy} onClick={() => run(async () => { await wallet.client?.tick(); })}>Check again</Press>
            <Press kind="plain" onClick={() => go(PRIVATE)}>Close</Press>
          </>}>
          <Rows items={[["You give", amountWords(action.amount, action.asset)], ["State", action.error ? failure(action.error).title : "Waiting for the network"]]} />
        </Move>
      );
    }
    if (action.step === "PREPARING" && action.getAsset === undefined) {
      return <Move end={end} title="Getting the price" line="Nothing is swapped yet." step="price" busy />;
    }
    const sending = action.step === "SENDING" || action.step === "CONFIRMING";
    return (
      <Move end={end} busy step={sending ? "sending" : "proof"} title={sending ? "Sending" : "Keep this open"}
        line={sending ? `${amountWords(action.amount, action.asset)} to the test trader.` : action.step === "MERGING" ? "First joining smaller amounts into one." : "Your device is doing the maths."}>
        <Steps names={["Making the proof", "Sending", "Swapped"]} at={sending ? 1 : 0} />
      </Move>
    );
  }
  if (price && !price.on) {
    return <Move end={{ ...end, seen: "none" }} title="Swapping is off" line="Paying and taking out still work." warn
      actions={<Press onClick={() => go(PRIVATE)}>Done</Press>} />;
  }

  const get = other(give);
  const amount = atomsOf(text);
  const held = wallet.snapshot.balances.find((b) => b.asset === give);
  const available = held?.available ?? null;
  const short = amount !== null && available !== null && amount > available;
  const gets = amount !== null && price ? estimate(price.price, give, amount) : null;
  const tiny = gets === 0n;
  const note = available === null ? "… private" : short ? `Not enough. ${grouped(available)} ${coinName(give)} private.` : `${grouped(available)} private`;
  return (
    <Move end={end} title="Swap" step="amount"
      actions={<Press disabled={busy || amount === null || short || available === null || !price || tiny}
        onClick={() => run(() => quote({ asset: give, amount: amount! }))}>Swap</Press>}
      foot={sees}>
      <div className="pv-swap">
        <div className={short ? "pv-side bad" : "pv-side"}>
          <label htmlFor={id}>You give</label>
          <input id={id} inputMode="decimal" autoComplete="off" placeholder="0" maxLength={21} value={text} aria-invalid={short || undefined}
            aria-describedby={`${id}-note`} onChange={(e) => setText(e.target.value.replace(",", "."))} />
          <b><Coin asset={give} /></b>
          <small id={`${id}-note`} role="status">{note}</small>
        </div>
        <button type="button" className="pv-flip" aria-label={`Give ${coinName(get)} instead`} onClick={() => { setGive(get); setText(""); }}><Glyph name="down" /></button>
        <div className="pv-side">
          <span>You get</span>
          <output htmlFor={id}>{gets === null ? "0" : grouped(gets)}</output>
          <b><Coin asset={get} /></b>
        </div>
      </div>
      <Note>{price ? `Test price: ${priceWords(price.price)}. Fixed, not a market rate.` : "Reading the test price…"}</Note>
    </Move>
  );
}
