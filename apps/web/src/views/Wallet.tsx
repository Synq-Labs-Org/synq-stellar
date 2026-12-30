/**
 * A member's own money: what they hold, adding to it, what waits for them and what happened. A balance that could not be
 * read is never drawn as nothing, an address is shown only once the server has checked it, and a payment is called paid
 * only where its receipt matches.
 */
import { issuerPowers } from "../lib/coins.ts";
import { useState, type CSSProperties } from "react";
import type { ActivationQuote, Balances, PaymentDto, ReceiveAddress } from "@sync-stellar/schemas";
import { grouped } from "../lib/amount.ts";
import { api, ApiFailure } from "../lib/api.ts";
import { askedFor } from "../lib/asked.ts";
import { isExample } from "../lib/example.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { money, shortAddress, unsettled, type AssetCode } from "../lib/payments.ts";
import { receiptProblem } from "../lib/proof.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Broken, Failure, Notice, Pill, Section } from "../ui/components.tsx";
import { Icon } from "../ui/icons.tsx";
import { OneOrb } from "../ui/OneOrb.tsx";
import { ExampleNotice, PaymentRow } from "../ui/PayParts.tsx";
import { Qr } from "../ui/Qr.tsx";
import { Sheet } from "../ui/Sheet.tsx";
import { RequestCard, RequestRow } from "../ui/RequestCards.tsx";
import { Notices, OtherRequests } from "./Requests.tsx";
import { SwapStart } from "./swaps/Swap.tsx";
import { WalletActivity } from "./WalletActivity.tsx";
import { FromChain } from "./from-chain/FromChain.tsx";
import { ToChain, ToChainRows } from "./to-chain/ToChain.tsx";
import { useToChain } from "./to-chain/useToChain.ts";
import { ChainWaiting } from "./from-chain/ChainWaiting.tsx";
import { useFromChain } from "./from-chain/useFromChain.ts";
import "../styles/round.css";
import "../styles/wallet.css";
import { Lens } from "./private/Lens.tsx";

export const unavailable = (error: unknown): boolean => error instanceof ApiFailure && error.code === "CAPABILITY_UNAVAILABLE";

/** The coin's mark beside a figure; its name is written for whoever does not see it. */
function Coin({ asset, size }: { asset: AssetCode; size: number }) {
  return (
    <>
      <svg className="coin" viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
        <circle cx="16" cy="16" r="16" fill={asset === "USDC" ? "#2775ca" : "#e8e9ed"} />
        {asset === "USDC"
          ? <path d="M12.6 5.9a10.6 10.6 0 0 0 0 20.2M19.4 5.9a10.6 10.6 0 0 1 0 20.2M19.6 12.9c-.5-1.5-1.8-2.2-3.6-2.2-2.1 0-3.500 1-3.500 2.600 0 3.600 7.200 1.900 7.200 5.400 0 1.700-1.500 2.800-3.700 2.800-2 0-3.400-.9-3.800-2.500M16 8.400v2.300M16 21.500v2.200" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
          : <path d="M7.500 19.500 24.500 10M7.500 23 24.500 13.500M9.500 12.500a8.500 8.500 0 0 1 12-1.500M22.500 20a8.500 8.500 0 0 1-12 1.500" fill="none" stroke="#000" strokeWidth="2" strokeLinecap="round" />}
      </svg>
      <span className="asset sr-only">{asset}</span>
    </>
  );
}

function Held({ balances }: { balances: { asset: string; atoms: string }[] | null }) {
  if (balances === null) return <p className="muted">These balances could not be read.</p>;
  return (
    <ul className="balances">
      {balances.map((b) => <li key={b.asset}><span className="asset">{b.asset}</span><strong><Broken text={grouped(b.atoms)} /></strong></li>)}
    </ul>
  );
}

/** USDC over XLM inside the silver orb; a figure too long to fit it is listed under it instead. */
function OwnOrb({ balances }: { balances: { asset: string; atoms: string }[] | null | undefined }) {
  const known = balances ? (["USDC", "XLM"] as const).map((asset) => ({ asset, atoms: balances.find((b) => b.asset === asset)?.atoms ?? null })) : [];
  const longest = Math.max(1, ...known.map((b) => (b.atoms === null ? 9 : grouped(b.atoms).length)));
  const inside = known.length > 0 && longest <= 13;
  // Named only when there is some: the orb keeps its two coins.
  const euros = balances?.find((b) => b.asset === "EURC" && b.atoms !== "0");
  return (
    <>
      <div className="own-orb">
        <OneOrb size={340} />
        {inside && (
          <ul className="balances own-orb-figures" style={{ "--digits": longest } as CSSProperties}>
            {known.map((b) => (
              <li key={b.asset}>
                <strong>{b.atoms === null ? "Not known" : grouped(b.atoms)}</strong>
                <Coin asset={b.asset} size={b.asset === "USDC" ? 22 : 16} />
              </li>
            ))}
          </ul>
        )}
      </div>
      {balances === null && <p className="muted">These balances could not be read.</p>}
      {!inside && !!balances && <Held balances={balances} />}
      {!!euros && (
        <>
          {inside && <Held balances={[euros]} />}
          <p className="muted">{issuerPowers("EURC")} You can <a className="link" href="#/wallet/send">send it</a> from your account.</p>
        </>
      )}
    </>
  );
}

function LinkedBalances({ wallets }: { wallets: Balances["wallets"] }) {
  if (wallets.length === 0) return null;
  return (
    <div className="wallet-wallets">
      {wallets.map((w) => (
        <div key={w.walletId}>
          <h3 className="sub">Linked wallet <code>{shortAddress(w.address)}</code></h3>
          <Held balances={w.balances} />
        </div>
      ))}
    </div>
  );
}

const NOBODY: PeopleLive = { data: null, error: null, loading: false, reload: () => {}, set: () => {}, stream: "live", listen: () => () => {} };

export function Wallet({ people = NOBODY }: { people?: PeopleLive }) {
  const balances = useResource("balances", (signal) => api("myBalances", { signal }), 10000);
  const payments = useResource("payments", (signal) => api("listPayments", { signal }), 5000);
  const receive = useResource("receive", (signal) => api("receiveAddress", { signal }), 20000);
  const activation = useResource("activation", (signal) => api("activationQuote", { signal }), 10000);
  const requests = useResource("requests", (signal) => api("listPaymentRequests", { signal }), 10000);
  const receipts = useResource("receipts", (signal) => api("listReceipts", { query: { limit: "100" }, signal }), 10000);
  const [adding, setAdding] = useState<"address" | "chain" | null>(null);
  const [swapping, setSwapping] = useState(false);
  const off = unavailable(balances.error);
  const account = balances.data?.account;
  const fromChain = useFromChain(balances.data?.account?.address ?? null);
  const list = payments.data?.payments ?? [];
  // A confirmed payment is listed as paid only once its receipt is here and matches.
  const unproven = (p: PaymentDto) => receiptProblem(p, askedFor(p.id), receipts.data?.receipts ?? []);
  const open = list.filter((p) => unsettled(p) || unproven(p) !== null);
  const incoming = (requests.data?.requests ?? []).filter((r) => r.direction === "INCOMING" && ["open", "paying", "attention"].includes(r.state));
  // A payment already shown as the request it pays is not listed twice.
  const asRequest = new Set(incoming.filter((r) => r.state === "paying").map((r) => r.intentId));
  const openRows = open.filter((p) => !asRequest.has(p.id));
  const underway = fromChain.current.kind !== "none";
  const toChain = useToChain(!!balances.data?.account);
  const [sending, setSending] = useState<{ id: string | null } | null>(null);
  const leaving = toChain.departures.some((d) => d.state !== "ARRIVED" && d.state !== "APPROVE");
  const waiting = incoming.length + openRows.length > 0 || underway || leaving;
  const earlier = receive.data?.earlierAddress;

  return (
    <div className="wallet-page home">
      <header className="wallet-top">
        <h1>Wallet</h1>
        <a className="link" href="#/wallet/wallets"><Icon name="link" />Connect a wallet</a>
        <Lens on="wallet" />
      </header>
      <ExampleNotice />
      {earlier && <EarlierAddress address={earlier} />}
      <section className="wallet-hero" aria-labelledby="own-balances">
        <h2 id="own-balances" className="sr-only">Balances</h2>
        {off ? <Notice tone="warn"><strong>Balances and payments are unavailable.</strong> This server does not have them yet.</Notice> : <>
          {!balances.data && balances.loading && <p className="sr-only" role="status">Reading your balances…</p>}
          <Failure error={balances.error} what="Your balances" />
          {!!balances.error && <button type="button" onClick={balances.reload}>Refresh</button>}
          {/* The orb is there before the figures are, so that it can arrive from the Private page and stay. */}
          {(account || (!balances.data && balances.loading)) && <OwnOrb balances={account?.balances} />}
          {account && !account.deployed && <p className="muted">Your account is not created yet. These are the balances of the address it will have.</p>}
          {balances.data && (
            <div className="round-actions">
              <button type="button" className="round first" onClick={() => setAdding("address")}><span><Icon name="plus" size={22} /></span>Add money</button>
              {account && <a className="round" href="#/wallet/send"><span><Icon name="up" size={22} /></span>Send</a>}
              {account && <button type="button" className="round" onClick={() => setSwapping(true)}><span><Icon name="swap" size={22} /></span>Swap</button>}
            </div>
          )}
          {balances.data && <LinkedBalances wallets={balances.data.wallets} />}
          {account && toChain.shown && <button type="button" className="chain-choice" onClick={() => setSending({ id: null })}>Send to another chain<Icon name="right" size={18} /></button>}
          <p className="muted small">Test money. It has no value.</p>
        </>}
      </section>
      {off && <div className="wallet-column"><ReceiveState receive={receive} /></div>}
      <div className="wallet-column">
        {account && !account.deployed && activation.data && activation.data.status !== "ACTIVE" && (
          <ActivationSection quote={activation.data} onChanged={() => { activation.reload(); balances.reload(); receive.reload(); }} />
        )}
        <Notices people={people} />
        {waiting && (
          <section className="home-waiting" aria-labelledby="waiting-title">
            <h2 id="waiting-title">Waiting for you</h2>
            {incoming.filter((r) => r.state === "attention").map((r) => <RequestCard key={r.id} request={r} people={people} onChange={requests.reload} />)}
            {underway && <ChainWaiting current={fromChain.current} onOpen={() => setAdding("chain")} />}
            <ToChainRows state={toChain} onOpen={(id) => setSending({ id })} />
            <ul>
              {incoming.filter((r) => r.state !== "attention").map((r) => <RequestRow key={r.id} request={r} people={people} onChange={requests.reload} />)}
              {openRows.map((p) => <PaymentRow key={p.id} payment={p} unproven={unproven(p)} />)}
            </ul>
          </section>
        )}
        {!off && <>
          <Failure error={payments.error} what="Your payments" />
          {!payments.data && payments.loading && <p className="muted" role="status">Reading your payments…</p>}
        </>}
        <WalletActivity people={people} payments={list} held={new Set(open.map((p) => p.id))} arrivals={fromChain.arrivals} />
        <OtherRequests people={people} requests={requests} />
      </div>
      {adding === "address" && (
        <Sheet title="Add money" onClose={() => setAdding(null)}>
          <ReceiveState receive={receive} />
          {fromChain.shown && <button type="button" className="chain-choice" onClick={() => setAdding("chain")}>From another chain<Icon name="right" size={18} /></button>}
        </Sheet>
      )}
      {adding === "chain" && (
        <Sheet title="From another chain" onClose={() => setAdding(null)} onBack={() => setAdding("address")}>
          <FromChain account={account?.address ?? null} confirmed={!!account && receive.data?.address === account.address} state={fromChain} onClose={() => setAdding(null)} />
        </Sheet>
      )}
      {sending && (
        <Sheet title="To another chain" onClose={() => setSending(null)}>
          <ToChain account={account?.address ?? null} state={toChain} openId={sending.id} onOpen={(id) => setSending({ id })} onClose={() => setSending(null)} />
        </Sheet>
      )}
      {swapping && (
        <Sheet title="Swap" onClose={() => setSwapping(false)}>
          <SwapStart sheet />
        </Sheet>
      )}
    </div>
  );
}

const EarlierAddress = ({ address }: { address: string }) => (
  <Notice tone="warn">You were once shown another address, <code className="address">{address}</code>. It is not this account, so what was sent there does not show here. It is not lost: your passkey still controls it, but no screen moves it yet. Ask whoever runs this server, and do not send anything more to it.</Notice>
);

function ReceiveState({ receive }: { receive: { data: ReceiveAddress | null; error: unknown; loading: boolean; reload: () => void } }) {
  return (
    <>
      {!receive.data && receive.loading && <p className="muted" role="status">Checking your address…</p>}
      {unavailable(receive.error) ? <p>Receiving is not available on this server yet. No address is shown until the server has checked it.</p>
        : <Failure error={receive.error} what="Your address" />}
      {!!receive.error && !unavailable(receive.error) && <button type="button" onClick={receive.reload}>Try again</button>}
      {receive.data && <Receive data={receive.data} />}
    </>
  );
}

function Receive({ data }: { data: ReceiveAddress }) {
  const [copied, setCopied] = useState("");
  const { status, address } = data;
  if (status === "UNAVAILABLE" || !address) {
    return <Notice tone="warn"><strong>No address to receive at just now.</strong> It is shown only once the server has checked it.</Notice>;
  }
  return (
    <div className="receive">
      {isExample() && <p><strong>Example address. Don't send to it.</strong></p>}
      {status === "NOT_DEPLOYED" && <p>Your account is not created yet. The server has checked that this will be its address; what is sent here waits for you. Creating your account, or your first payment, creates it at this same address.</p>}
      {data.earlierAddress && <EarlierAddress address={data.earlierAddress} />}
      <Qr value={address} label={`QR code of your address ${address}`} />
      <code className="address">{address}</code>
      <Pill kind="pri" onClick={() => void (navigator.clipboard?.writeText(address) ?? Promise.reject()).then(
        () => setCopied("Copied."), () => setCopied("Copying is not available here. Select the address instead."))}><Icon name="copy" />Copy address</Pill>
      <p role="status" className="done">{copied}</p>
      <p className="muted">Stellar testnet. {data.assets.join(" or ")} only.</p>
    </div>
  );
}

const SOURCE = { TESTNET_BUDGET: "The test budget pays", GROUP_SPONSOR: "Your group pays", INVITER: "The person who invited you pays" } as const;

export function ActivationSection({ quote, onChanged }: { quote: ActivationQuote; onChanged: () => void }) {
  const action = useAction();
  const [result, setResult] = useState<string | null>(null);
  const { grant } = quote;
  const create = () => void action.run("activate", async (key) => {
    const answer = await api("activateAccount", { body: {}, key });
    setResult(answer.status);
    onChanged();
  });
  return (
    <Section title="Activate your account" card>
      <p>Your account does not exist on chain yet. <strong>Nothing has been spent for you until now</strong>, and signing up cost nothing.</p>
      {quote.status === "UNAVAILABLE" ? <p>Creating accounts is not available just now.</p> : (
        <dl className="facts">
          <div><dt>What it costs</dt><dd>{grant ? `At most ${money({ asset: "XLM", atoms: grant.maxFeeStroops })}` : "Part of the fee of your first payment, shown exactly before you approve"}</dd></div>
          <div><dt>Who pays</dt><dd>{grant ? `${SOURCE[grant.source]}. Nothing is taken from you.` : "You pay, with your first payment."}</dd></div>
        </dl>
      )}
      {quote.status === "NEEDS_PAYER" && quote.payWithFirstPayment && <p>Send XLM or USDC to the address below first. Your first payment from it creates the account.</p>}
      {quote.status === "GRANTED" && <Pill kind="pri" disabled={action.busy} onClick={create}>{action.busy ? "Asking…" : result === "PENDING" || result === "UNKNOWN" ? "Check on it" : "Create my account"}</Pill>}
      <p role="status">{result === "PENDING" ? "It is being created. It is not ready until it reads so here." : result === "UNKNOWN" ? "Its outcome is not known yet. Checking again sends nothing new." : result === "FAILED" ? "It could not be created." : ""}</p>
      <Failure error={action.error} what="Activation" />
    </Section>
  );
}
