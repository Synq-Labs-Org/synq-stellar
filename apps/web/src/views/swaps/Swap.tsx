/**
 * Swapping XLM and USDC, as its own step with its own approval. Nothing is filled in for the member, the amounts on
 * the review come with the price they were checked against, and a swap is never said to be done: its status is, from
 * the server, after the finished transaction was checked.
 */
import { useState, type FormEvent, type ReactNode } from "react";
import type { SwapDto } from "@sync-stellar/schemas";
import { formatAtoms } from "../../lib/amount.ts";
import { api, ApiFailure } from "../../lib/api.ts";
import { useAction, useResource } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { ASSET_CODES, money, outcomeOf, type AssetCode } from "../../lib/payments.ts";
import { rememberSwap, swapReason } from "../../lib/swaps.ts";
import { Failure, Facts, Notice, PageHeading, Pill, Section, StatusTag } from "../../ui/components.tsx";
import { AmountField, amountOf, AssetChoice } from "../../ui/PayFields.tsx";
import { SwapReview } from "./SwapReview.tsx";
import { swapStatus } from "./words.ts";
import "../../styles/wallet.css";

/** A swap costs more than a payment: these only stop a surprising fee. The exact one is shown before approval. */
const FEE_LIMIT: Record<AssetCode, string> = { XLM: "2", USDC: "1" };
const SLIPPAGE = [[50, "0.5%"], [100, "1%"], [200, "2%"]] as const;

/** A refusal in plain words. What the server could not use is named; another route is never tried. */
export function SwapFailure({ error, what }: { error: unknown; what: string }) {
  if (error instanceof ApiFailure && error.field) {
    if (error.code === "CAPABILITY_UNAVAILABLE" || error.code === "READ_UNAVAILABLE") {
      return <Notice tone="warn"><strong>Swaps are unavailable.</strong> {swapReason(error.field)} <code>{error.field}</code></Notice>;
    }
    if (error.code === "NOT_ENOUGH_FUNDS") {
      return (
        <Notice tone="warn">
          <strong>Not enough {error.field}.</strong> The fee is taken before the swap, so you must already hold it, on top of the amount
          when it is the same coin. What you are buying cannot pay it.
        </Notice>
      );
    }
  }
  return <Failure error={error} what={what} />;
}

export function SwapView({ id }: { id: string | null }) {
  return (
    <div className="wallet-page narrow">
      {id ? <SwapReview key={id} id={id} /> : <SwapStart />}
    </div>
  );
}

/** Asking for a quote. `sheet` is the panel over the wallet: the choices few change are folded, and past swaps stay on their own page. */
export function SwapStart({ sheet = false }: { sheet?: boolean }) {
  const availability = useResource("swap-availability", (signal) => api("swapAvailability", { signal }));
  const balances = useResource("balances", (signal) => api("myBalances", { signal }));
  const list = useResource("swaps", (signal) => api("listSwaps", { signal }), 5000);
  const [sell, setSell] = useState<AssetCode>("XLM");
  const [amount, setAmount] = useState("");
  const [slippageBps, setSlippage] = useState(50);
  const [feeAsset, setFeeAsset] = useState<AssetCode>("XLM");
  const [limit, setLimit] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const buy = ASSET_CODES.find((c) => c !== sell)!;
  const held = (coin: AssetCode) => balances.data?.account?.balances?.find((b) => b.asset === coin)?.atoms ?? null;
  const open = list.data?.swaps.find((s) => ["pending", "open"].includes(outcomeOf(s)));
  const on = availability.data?.status === "ENABLED";
  const typed = amountOf(amount);
  const have = held(sell);
  const short = "atoms" in typed && have !== null && (BigInt(typed.atoms) > BigInt(have) || (feeAsset === sell && BigInt(typed.atoms) === BigInt(have)));
  const noFeeCoin = held(feeAsset) === "0";

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const max = amountOf(limit ?? FEE_LIMIT[feeAsset]);
    if ("problem" in typed) return setProblem(typed.problem);
    if ("problem" in max) return setProblem(`Fee limit: ${max.problem}`);
    setProblem(null);
    const body = { sell, amountAtoms: typed.atoms, slippageBps, feeAsset, maxFeeAtoms: max.atoms };
    const swap = await action.run(body, (key) => api("createSwap", { body, key }));
    if (!swap) return;
    rememberSwap(swap.id, body);
    globalThis.location.hash = `#/wallet/swap/${swap.id}`;
  }

  return (
    <>
      {!sheet && <>
        <PageHeading title="Swap" lead="Exchange XLM and USDC in your own account. It is never part of a payment: it has its own quote and its own approval." />
        <a className="link" href="#/wallet">Back to Wallet</a>
      </>}
      {availability.loading && !availability.data && <p className="muted" role="status">Checking whether swaps are available…</p>}
      {availability.data && !on && <Notice tone="warn"><strong>Swaps are unavailable.</strong> {swapReason(availability.data.reason ?? "")} <code>{availability.data.reason}</code></Notice>}
      <SwapFailure error={availability.error} what="Checking whether swaps are available" />
      <Failure error={balances.error} what="Reading your balances" />
      {!sheet && balances.data?.account?.balances && (
        <Facts items={balances.data.account.balances.map((b) => [`You hold ${b.asset}`, money({ asset: b.asset, atoms: b.atoms })] as const)} />
      )}
      {open ? (
        <Notice tone="warn">
          <p><StatusTag status="unknown" label="May still go through" /> A swap is not settled yet. Another one could exchange twice.</p>
          <p><a className="link" href={`#/wallet/swap/${open.id}`}>See that swap</a></p>
        </Notice>
      ) : (
        <form className="send-form" onSubmit={(e) => void submit(e)}>
          <AssetChoice legend="You give" name="sell" value={sell} onChange={setSell} />
          <div className="amount-hero">
            <AmountField label={`Amount of ${sell} to give`} hint={`You receive ${buy}.`} value={amount} onChange={setAmount} placeholder={sheet ? "0" : undefined} />
          </div>
          <Options folded={sheet}>
            <fieldset className="choice">
              <legend>Price movement you accept</legend>
              {SLIPPAGE.map(([bps, label]) => (
                <label key={bps}><input type="radio" name="slippage" checked={slippageBps === bps} onChange={() => setSlippage(bps)} />{label}</label>
              ))}
            </fieldset>
            <AssetChoice legend="Network fee paid in" name="fee" value={feeAsset} onChange={(c) => { setFeeAsset(c); setLimit(null); }} />
            <AmountField label={`Highest fee you accept (${feeAsset})`} hint="The exact fee is shown before you approve." value={limit ?? FEE_LIMIT[feeAsset]} onChange={setLimit} />
          </Options>
          {sheet && <p className="muted small">A quote shows what you get and the fee, before you approve anything.</p>}
          {(short || noFeeCoin) && (
            <Notice tone="warn">
              You do not hold enough {short ? sell : feeAsset} for this. A swap is possible once you do: the fee is taken before the swap, so you must
              already hold it, on top of the amount when it is the same coin.
            </Notice>
          )}
          {problem && <Notice tone="error">{problem}</Notice>}
          <SwapFailure error={action.error} what="Getting a quote" />
          <div className="actions"><Pill type="submit" kind="pri" disabled={!on || action.busy}>{action.busy ? "Getting a quote…" : "Get a quote"}</Pill></div>
        </form>
      )}
      <Failure error={list.error instanceof ApiFailure && list.error.code === "CAPABILITY_UNAVAILABLE" ? null : list.error} what="Reading your swaps" />
      {!sheet && !!list.data?.swaps.length && (
        <Section title="Your swaps">
          {list.data.swaps.map((s) => <SwapRow key={s.id} swap={s} />)}
        </Section>
      )}
    </>
  );
}

const Options = ({ folded, children }: { folded: boolean; children: ReactNode }) =>
  (folded ? <details className="swap-options"><summary>Price movement and fee</summary>{children}</details> : <>{children}</>);

function SwapRow({ swap }: { swap: SwapDto }) {
  const { status, label } = swapStatus(swap);
  return (
    <div className="row">
      <StatusTag status={status} label={label} />
      <span className="grow">
        <a className="link" href={`#/wallet/swap/${swap.id}`}>{money({ asset: swap.sell, atoms: swap.amountAtoms })} to {swap.buy}</a>{" "}
        <span className="muted">{swap.receivedAtoms ? `received ${formatAtoms(swap.receivedAtoms, 7)} ${swap.buy}, ` : ""}{dateTime(swap.createdAt)}</span>
      </span>
    </div>
  );
}
