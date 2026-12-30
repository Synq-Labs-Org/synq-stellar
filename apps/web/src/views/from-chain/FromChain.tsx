/**
 * Adding USDC from another chain to your own account, one step at a time: how much, connect a wallet, approve, send,
 * on its way, arrived. The page reads everything before a wallet is asked to sign, sends the burn once, and says "not
 * known" rather than "failed" when a wallet gives no answer. Money has arrived only when the ledger says so.
 */
import { useCallback, useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import type { ArrivalQuote, ArrivalSourceOffer } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";
import { api } from "../../lib/api.ts";
import {
  connectAccount, discoverWallets, isCall, onArc, readFunds, shortOf, switchToArc, walletRefused, type Eip1193, type FoundWallet, type Funds,
} from "../../lib/evmWallet.ts";
import {
  amountAtoms, approve, burn, canLock, drop, failedOnChain, finish, hashNotTaken, letGo, recordHash, report, showByHand, Stopped, takeCalls, walletIsAsking, type Kept,
} from "../../lib/fromChain.ts";
import { useAction, useNow } from "../../lib/hooks.ts";
import { checkPersonalQuote, PERSONAL_MARGIN_SECONDS, SOURCE } from "../../lib/invoiceArrivals.ts";
import { dateTime } from "../../lib/network.ts";
import { useOnline } from "../../lib/online.ts";
import { shortAddress } from "../../lib/payments.ts";
import { Facts, Failure, Field, Notice, Pill, TxLink } from "../../ui/components.tsx";
import { Orb } from "../../ui/Orb.tsx";
import { WhoSees } from "../who-sees/WhoSees.tsx";
import { ENDED, type Arrival, type FromChainState } from "./useFromChain.ts";
import { REASONS, STOPPED } from "./words.ts";
import "../../styles/business.css";
import "../../styles/from-chain.css";

/** Calls shown to be copied in this visit. After a reload they are not shown again: they may have been sent. */
const shownByHand = new Set<string>();
const TX = /^0x[0-9a-fA-F]{64}$/;
/** Longer than this on its way is said to be late. */
const LATE_MINUTES = 20;

interface Connected {
  provider: Eip1193;
  name: string;
  from: string;
  /** Null while not read. */
  onArc: boolean | null;
  funds: Funds | null;
}

/** The wallet the member picked, and what it says now. It is read again whenever the wallet says it changed. */
function useWallet() {
  const [wallets, setWallets] = useState<FoundWallet[]>([]);
  const [at, setAt] = useState<Connected | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => discoverWallets(setWallets), []);

  const look = useCallback(async (provider: Eip1193, name: string, from: string) => {
    let chain: boolean | null = null, funds: Funds | null = null;
    try {
      chain = await onArc(provider);
      if (chain) funds = await readFunds(provider, from);
    } catch { /* shown as not known */ }
    setAt({ provider, name, from, onArc: chain, funds });
  }, []);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setSaid(null);
    try { await work(); } catch (error) {
      setSaid(walletRefused(error) ? "You declined in your wallet." : (error as { code?: unknown }).code === -32002 ? "Your wallet is already asking. Open it." : "Your wallet did not answer.");
    } finally { setBusy(false); }
  };

  useEffect(() => {
    if (!at) return;
    const { provider, name } = at;
    const chain = () => void look(provider, name, at.from);
    const account = (value: unknown) => {
      const next = Array.isArray(value) && typeof value[0] === "string" ? value[0].toLowerCase() : null;
      if (next) void look(provider, name, next);
      else setAt(null);
    };
    provider.on?.("chainChanged", chain);
    provider.on?.("accountsChanged", account);
    return () => { provider.removeListener?.("chainChanged", chain); provider.removeListener?.("accountsChanged", account); };
  }, [at?.provider, at?.from, look]);

  return {
    wallets, at, said, busy,
    connect: (wallet: FoundWallet) => run(async () => {
      const from = await connectAccount(wallet.provider);
      if (!from) throw new Error("NO_ACCOUNT");
      await look(wallet.provider, wallet.name, from);
    }),
    switchChain: () => run(async () => { if (at) { await switchToArc(at.provider); await look(at.provider, at.name, at.from); } }),
    again: () => run(async () => { if (at) await look(at.provider, at.name, at.from); }),
  };
}
type Wallet = ReturnType<typeof useWallet>;

/** One step: a few words and one thing to do. */
function Step({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="chain-step">
      <div role="status"><h3>{title}</h3></div>
      {children}
    </div>
  );
}

/** The money in its glass body. The glass turns only while the money is moving. */
function Amount({ atoms, moving = false }: { atoms: string | null; moving?: boolean }) {
  const said = atoms === null ? "Not known" : grouped(atoms);
  return (
    <div className="chain-orb">
      <Orb look="silver" size={168} spin={moving} live={moving} />
      <p style={{ "--digits": Math.max(5, said.length) } as CSSProperties}><strong>{said}</strong> <span>USDC</span></p>
    </div>
  );
}

/** `confirmed`: the address the member receives at is this same account. Nothing new is started until it is. */
export function FromChain({ account, confirmed, state }: { account: string | null; confirmed: boolean; state: FromChainState }) {
  const wallet = useWallet();
  const online = useOnline();
  const now = useNow(1000);
  // Held here, so that what stopped a step is still said when the step's screen has given way to the next.
  const step = useStep();
  const { current, sources } = state;

  if (!account) return <p>Your account could not be read, so nothing can be added to it from here just now.</p>;
  if (!canLock()) return <Notice tone="warn">{STOPPED.NO_LOCKS}</Notice>;
  const offline = !online && <Notice tone="warn">You are offline. Nothing is sent from here until you are back.</Notice>;
  if (current.kind === "unreadable") {
    return (
      <Step title="Not known">
        <p>Your transfers could not be read. Do not send from your wallet again until they can.</p>
        {offline}
        <Pill onClick={state.reload}>Try again</Pill>
        <details className="chain-more">
          <summary>A note on this browser is damaged</summary>
          <p>If your wallet shows no transfer to Circle on Arc testnet, you can clear it.</p>
          <button type="button" onClick={() => void letGo(account, null, null).then(state.reload, () => {})}>Clear the note</button>
        </details>
      </Step>
    );
  }
  if (current.kind === "kept") {
    return <>{offline}<Underway key={current.kept.id} account={account} kept={current.kept} server={current.server} state={state} wallet={wallet} step={step} online={online} now={now} /></>;
  }
  if (current.kind === "elsewhere") return <>{offline}<Elsewhere account={account} server={current.server} state={state} online={online} now={now} /></>;
  if (state.loading) return <p className="muted" role="status">Reading…</p>;
  const source = sources[0];
  if (!source) return <><p>Adding from another chain is not available just now.</p><Failure error={state.failed} what="Your transfers" /></>;
  // This page can check calls for one coin on one chain. Anything else is turned away before anything is asked.
  if (source.chainId !== SOURCE.chainId || source.sourceDomain !== SOURCE.domain || source.sourceToken.toLowerCase() !== SOURCE.usdc) {
    return <Notice tone="error"><strong>Do not send anything.</strong> The server offers a chain this page cannot check.</Notice>;
  }
  if (!confirmed) return <p>Your account's address is not confirmed just now, so nothing new can be added to it from here.</p>;
  return <>{offline}<Start account={account} source={source} wallet={wallet} step={step} online={online} now={now} state={state} /></>;
}

function Wallets({ wallet, disabled }: { wallet: Wallet; disabled: boolean }) {
  if (wallet.at) return null;
  return (
    <>
      {wallet.wallets.length === 0 && <p className="muted">No wallet was found in this browser.</p>}
      {wallet.wallets.map((w, i) => (
        <Pill key={w.uuid} kind={i === 0 ? "pri" : "sur"} disabled={disabled || wallet.busy} onClick={() => void wallet.connect(w)}>Connect {w.name}</Pill>
      ))}
      {wallet.said && <Notice tone="warn">{wallet.said}</Notice>}
    </>
  );
}

/** What the connected wallet holds and whether it can send `atoms` now; `ready` is drawn only when it can. */
function Connected({ wallet, atoms, disabled, ready }: { wallet: Wallet; atoms: string; disabled: boolean; ready: ReactNode }) {
  const at = wallet.at;
  if (!at) return null;
  const units = BigInt(atoms) / 10n;
  const short = at.funds ? shortOf(at.funds, units) : null;
  return (
    <>
      <Facts items={[
        [at.name, <code key="a">{shortAddress(at.from)}</code>],
        ["USDC there", at.funds ? grouped(String(at.funds.units * 10n)) : "Not known"],
      ]} />
      {wallet.said && <Notice tone="warn">{wallet.said}</Notice>}
      {at.onArc === false ? (
        <>
          <Notice tone="warn">{STOPPED.WRONG_CHAIN}</Notice>
          <Pill kind="pri" disabled={disabled || wallet.busy} onClick={() => void wallet.switchChain()}>Switch to Arc testnet</Pill>
        </>
      ) : !at.funds ? (
        <>
          <p className="muted">Your wallet could not be read.</p>
          <Pill disabled={wallet.busy} onClick={() => void wallet.again()}>Read it again</Pill>
        </>
      ) : short ? (
        <>
          <Notice tone="warn">{short === "usdc" ? STOPPED.SHORT_USDC : STOPPED.SHORT_GAS}</Notice>
          <Pill disabled={wallet.busy} onClick={() => void wallet.again()}>Read it again</Pill>
        </>
      ) : ready}
    </>
  );
}

function Stop({ stopped }: { stopped: Stopped }) {
  return (
    <Notice tone={stopped.why === "DIFFERS" ? "error" : "warn"}>
      {stopped.why === "DIFFERS" ? <><strong>Do not send anything.</strong> What the server prepared does not match.<ul>{stopped.problems.map((p) => <li key={p}>{p}</li>)}</ul></> : STOPPED[stopped.why]}
    </Notice>
  );
}

/** Runs one wallet or server step, and says what stopped it. */
type Running = ReturnType<typeof useStep>;
function useStep() {
  const [stopped, setStopped] = useState<Stopped | null>(null);
  const action = useAction();
  const run = (name: unknown, work: (key: string) => Promise<unknown>) => {
    setStopped(null);
    return action.run(name, async (key) => {
      try { await work(key); } catch (error) {
        if (error instanceof Stopped) setStopped(error);
        else throw error;
      }
    });
  };
  const clear = () => { setStopped(null); action.clear(); };
  return { busy: action.busy, error: action.error, stopped, run, clear };
}

/** How much, then connect a wallet. Nothing is asked of the server's chain side until the wallet is ready. */
function Start({ account, source, wallet, step, online, now, state }: {
  account: string; source: ArrivalSourceOffer; wallet: Wallet; step: Running; online: boolean; now: number; state: FromChainState;
}) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<{ made: ArrivalQuote; atoms: string; problems: string[] } | null>(null);
  const ask = useAction();
  const atoms = amountAtoms(text);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!atoms || ask.busy || !online) return;
    void ask.run(["quote", atoms], async (key) => {
      const made = await api("quoteArrival", {
        body: { kind: "PERSONAL", sourceDomain: source.sourceDomain, sourceToken: source.sourceToken, amountAtoms: atoms, maxFeeAtoms: "0" }, key,
      });
      setQuote({ made, atoms, problems: made.canBurn ? await checkPersonalQuote(made, { amountAtoms: atoms, account }, Date.now()) : [] });
    });
  };

  if (!quote || !quote.made.canBurn) {
    return (
      <Step title="How much?">
        <form className="send-form chain-form" onSubmit={submit} noValidate>
          <div className="amount-hero">
            <Field label="USDC" hint={`From ${source.sourceName}`}>{(id) => (
              <input id={id} value={text} inputMode="decimal" autoComplete="off" placeholder="0" aria-invalid={text !== "" && !atoms}
                onChange={(e) => { setText(e.target.value.replace(",", ".")); setQuote(null); step.clear(); }} />
            )}</Field>
          </div>
          {text !== "" && !atoms && <p className="bad">Use a number above 0 with at most 6 decimals.</p>}
          {quote && <Notice tone="warn">{REASONS[quote.made.reason ?? ""] ?? "This amount cannot be added from there just now."}</Notice>}
          <Failure error={ask.error} what="Adding from another chain" />
          {step.stopped && <Stop stopped={step.stopped} />}
          <Failure error={step.error} what="Adding from another chain" />
          <Pill kind="pri" type="submit" disabled={!atoms || ask.busy || !online}>{ask.busy ? "Checking…" : "Continue"}</Pill>
        </form>
      </Step>
    );
  }

  if (quote.problems.length) {
    return (
      <Step title="Do not send anything">
        <Stop stopped={new Stopped("DIFFERS", quote.problems)} />
        <button type="button" onClick={() => setQuote(null)}>Back</button>
      </Step>
    );
  }

  const usual = `About ${source.minutes} min once sent`;
  const expired = quote.made.expiresAt! * 1000 <= now + PERSONAL_MARGIN_SECONDS * 1000;
  const facts = (
    <Facts items={[
      ["To", <>your account <code>{shortAddress(account)}</code></>],
      ["From", source.sourceName],
      ["Fee to bridge", "None"],
      ["Takes", usual],
    ]} />
  );
  const byHand = () => void step.run(["hand", quote.made.id], async (key) => {
    const kept = await takeCalls(account, quote.made, quote.atoms, key);
    shownByHand.add(kept.id);
    await showByHand(account, kept.id);
  });
  const start = () => void step.run(["approve", quote.made.id], async (key) => {
    const { provider, from } = wallet.at!;
    const kept = await takeCalls(account, quote.made, quote.atoms, key);
    await approve(provider, account, kept.id, from);
    state.reload();
  });
  return (
    <Step title={wallet.at ? "Approve" : "Connect your wallet"}>
      <Amount atoms={quote.atoms} />
      {facts}
      <WhoSees about={{ kind: "cross", into: "you" }} />
      {expired ? <Notice tone="warn">Time ran out. Nothing was sent.</Notice> : <>
        <Wallets wallet={wallet} disabled={!online} />
        <Connected wallet={wallet} atoms={quote.atoms} disabled={!online} ready={
          <Pill kind="pri" disabled={step.busy || !online} onClick={start}>{step.busy ? "Confirm in your wallet…" : `Approve ${grouped(quote.atoms)} USDC`}</Pill>
        } />
        {step.stopped && <Stop stopped={step.stopped} />}
        <Failure error={step.error} what="Adding from another chain" />
        <details className="chain-more">
          <summary>Use another wallet</summary>
          <p>You copy two calls into your own wallet on Arc testnet and send each once. The calls are shown only once.</p>
          <button type="button" disabled={step.busy || !online} onClick={byHand}>Show the two calls</button>
        </details>
      </>}
      <button type="button" className="link" disabled={step.busy} onClick={() => { setQuote(null); step.clear(); }}>Change the amount</button>
    </Step>
  );
}

/** A transfer this browser holds: approve, send, and everything after. */
function Underway({ account, kept, server, state, wallet, step, online, now }: {
  account: string; kept: Kept; server: Arrival | null; state: FromChainState; wallet: Wallet; step: Running; online: boolean; now: number;
}) {
  const expiresAt = kept.quote.expiresAt;
  const over = expiresAt !== null && now >= expiresAt * 1000;
  const tooLate = expiresAt !== null && now >= (expiresAt - PERSONAL_MARGIN_SECONDS) * 1000;
  const done = () => { step.clear(); void finish(account, kept.id).then(state.reload, () => {}); };
  const cancel = () => { step.clear(); void drop(account, kept.id).then(state.reload, () => {}); };

  // The wallet's own receipt saying it failed is the one thing that lets a sent burn be sent again.
  const provider = wallet.at?.onArc ? wallet.at.provider : null;
  const [failedBurn, setFailedBurn] = useState(false);
  const looking = kept.phase === "sent" && (!server || ["AWAITING_SOURCE", "BRIDGING", "SOURCE_REJECTED"].includes(server.state));
  useEffect(() => {
    if (!looking || !provider) return;
    void failedOnChain(provider, account, kept.id).then((failed) => { if (failed) setFailedBurn(true); }, () => {});
  }, [looking, provider, account, kept.id, server]);

  if (server && ENDED.has(server.state) || server?.state === "RECOVERY_NEEDED") {
    return <Ended server={server} atoms={kept.atoms} onDone={done} />;
  }
  // While a hash is only named, not proven, another may be given: a wallet can speed a transaction up or replace it.
  if (server && (["AWAITING_ATTESTATION", "DESTINATION_PENDING"].includes(server.state) || (server.state === "BRIDGING" && kept.phase !== "sent"))) {
    return <OnItsWay atoms={server.amountAtoms} since={kept.at} minutes={state.sources[0]?.minutes ?? null} now={now} hash={kept.burnHash ?? server.sources.at(-1)?.txHash ?? null} />;
  }

  if (kept.phase === "asking") {
    return (
      <Step title="Preparing">
        <p>Nothing has been sent. If this stays, start again.</p>
        <button type="button" disabled={step.busy} onClick={cancel}>Start again</button>
      </Step>
    );
  }

  if (kept.phase === "calls") {
    const at = wallet.at;
    const approved = kept.approved && (!at || at.from === kept.from);
    const act = (name: string, work: (p: Eip1193, from: string) => Promise<unknown>) => () => void step.run([name, kept.id], async () => {
      await work(wallet.at!.provider, wallet.at!.from);
      await wallet.again();
    });
    const send = act("burn", async (p) => {
      const hash = await burn(p, account, kept.id);
      await report(kept.id, hash);
      state.reload();
    });
    return (
      <Step title={tooLate ? "Time ran out" : approved ? "Send" : "Approve"}>
        <Amount atoms={kept.atoms} />
        {failedBurn && <Notice tone="warn">It failed on Arc testnet. No money left your wallet.</Notice>}
        {tooLate ? <p>Nothing was sent. Start again.</p> : <>
          <p className="muted">{approved ? "Approved. No money has left your wallet yet." : "Approving lets Circle take exactly this amount. It moves no money."}</p>
          {kept.approved && at && at.from !== kept.from && <Notice tone="warn">{STOPPED.WRONG_ACCOUNT} Switch back to <code>{shortAddress(kept.from!)}</code>, or approve from this one.</Notice>}
          {!approved && <WhoSees about={{ kind: "cross", into: "you" }} />}
          <Wallets wallet={wallet} disabled={!online} />
          <Connected wallet={wallet} atoms={kept.atoms} disabled={!online} ready={approved
            ? <Pill kind="pri" disabled={step.busy || !online} onClick={send}>{step.busy ? "Confirm in your wallet…" : `Send ${grouped(kept.atoms)} USDC`}</Pill>
            : <Pill kind="pri" disabled={step.busy || !online} onClick={act("approve", (p, from) => approve(p, account, kept.id, from))}>{step.busy ? "Approving…" : `Approve ${grouped(kept.atoms)} USDC`}</Pill>} />
        </>}
        {step.stopped && <Stop stopped={step.stopped} />}
        <Failure error={step.error} what="Adding from another chain" />
        <button type="button" className="link" disabled={step.busy} onClick={cancel}>{tooLate ? "Start again" : "Cancel, nothing was sent"}</button>
      </Step>
    );
  }

  const hashForm = <HashForm account={account} id={kept.id} calls={kept.calls} wallet={wallet} online={online} onTold={state.reload} />;
  const release = <Release account={account} id={kept.id} expiresAt={expiresAt} over={over} onDone={state.reload} />;

  if (kept.phase === "manual") {
    const calls = kept.calls!;
    const shown = shownByHand.has(kept.id) && !tooLate;
    return (
      <Step title={shown ? "Send from your wallet" : "We don't know if it was sent"}>
        <Amount atoms={kept.atoms} />
        {shown ? <>
          <Notice tone="warn"><strong>Send each once, on Arc testnet (chain {calls.chainId}).</strong> First the approval, then the burn. Sending the burn twice sends the money twice.</Notice>
          {([["1. Approval, to", calls.approve.to], ["1. Approval, data", calls.approve.data], ["2. Burn, to", calls.burn.to], ["2. Burn, data", calls.burn.data]] as const).map(([label, value]) => (
            <Field key={label} label={label}>{(id) => <textarea id={id} className="arrival-call" readOnly rows={value.length > 100 ? 4 : 2} value={value} onFocus={(e) => e.target.select()} />}</Field>
          ))}
          {expiresAt && <p className="muted">Send before {dateTime(new Date((expiresAt - PERSONAL_MARGIN_SECONDS) * 1000).toISOString())}.</p>}
        </> : <p>If you sent the burn, give its hash. Do not send it again.</p>}
        <Wallets wallet={wallet} disabled={!online} />
        {hashForm}
        {release}
      </Step>
    );
  }

  if (kept.phase === "sending") {
    if (walletIsAsking(kept.id, now)) {
      return (
        <Step title="Confirm in your wallet">
          <Amount atoms={kept.atoms} />
          <p>It is waiting for your answer there.</p>
        </Step>
      );
    }
    return (
      <Step title="We don't know if it was sent">
        <Amount atoms={kept.atoms} />
        <p>If your wallet is still asking, answer it there. Otherwise open your wallet's activity on Arc testnet.</p>
        <p>If you see the transaction, give its hash here. Do not send again.</p>
        <Wallets wallet={wallet} disabled={!online} />
        {hashForm}
        {release}
      </Step>
    );
  }

  const rejected = server?.state === "SOURCE_REJECTED" && server.sources.some((s) => s.txHash === kept.burnHash);
  if (rejected) {
    return (
      <Step title="That transaction was not accepted">
        <p>It is not this transfer's burn, or it failed. If your wallet shows another one, give that hash. Do not send again.</p>
        <p className="muted"><code className="address">{kept.burnHash}</code></p>
        <Wallets wallet={wallet} disabled={!online} />
        {hashForm}
        {release}
      </Step>
    );
  }
  return (
    <OnItsWay atoms={kept.atoms} since={kept.at} minutes={state.sources[0]?.minutes ?? null} now={now} hash={kept.burnHash}>
      <details className="chain-more">
        <summary>Sped up or replaced it?</summary>
        <div className="chain-step">
          <p>Give the new hash. Do not send again.</p>
          <Wallets wallet={wallet} disabled={!online} />
          {hashForm}
        </div>
      </details>
    </OnItsWay>
  );
}

function OnItsWay({ atoms, since, minutes, now, hash, children }: {
  atoms: string; since: number; minutes: number | null; now: number; hash: string | null; children?: ReactNode;
}) {
  const late = now - since > LATE_MINUTES * 60_000;
  return (
    <Step title={late ? "Taking longer than usual" : "On its way"}>
      <Amount atoms={atoms} moving />
      <p className="muted">{late ? "It is still being followed. Nothing to do, and do not send again." : minutes === null ? "You can close this." : `Usually about ${minutes} min. You can close this.`}</p>
      {hash && <p className="muted small">Sent: <code className="address">{hash}</code></p>}
      {children}
    </Step>
  );
}

function Ended({ server, atoms, onDone }: { server: Arrival; atoms: string; onDone: () => void }) {
  if (server.state === "CREDITED" || server.state === "PAID_WITHOUT_CREDIT") {
    return (
      <Step title="Arrived">
        <Amount atoms={server.creditedAtoms} />
        {server.state === "PAID_WITHOUT_CREDIT" && <p>It reached your account, but could not be matched to this transfer.</p>}
        {server.creditTxHash && <p><TxLink hash={server.creditTxHash} label="Receipt on the ledger" /></p>}
        <Pill kind="pri" onClick={onDone}>Done</Pill>
      </Step>
    );
  }
  const back = server.state === "RECOVERED";
  return (
    <Step title={back ? "Came back" : "Coming back"}>
      <Amount atoms={back ? server.recoveries.reduce((sum, r) => sum + BigInt(r.atoms), 0n).toString() : atoms} moving={!back} />
      <p>{server.outlook ?? (back ? "The money went back to your account." : "It could not be delivered as planned. It goes back to your account.")}</p>
      {server.recoveries.map((r) => <p key={r.txHash}><TxLink hash={r.txHash} label="Receipt on the ledger" /></p>)}
      <Pill kind={back ? "pri" : "sur"} onClick={onDone}>{back ? "Done" : "Put this away"}</Pill>
    </Step>
  );
}

function Elsewhere({ account, server, state, online, now }: { account: string; server: Arrival; state: FromChainState; online: boolean; now: number }) {
  const wallet = useWallet();
  const over = server.expiresAt !== null && now >= server.expiresAt * 1000;
  if (server.state === "RECOVERY_NEEDED") return <Ended server={server} atoms={server.amountAtoms} onDone={() => void finish(account, server.id).then(state.reload, () => {})} />;
  if (["BRIDGING", "AWAITING_ATTESTATION", "DESTINATION_PENDING"].includes(server.state)) {
    return <OnItsWay atoms={server.amountAtoms} since={Date.parse(server.createdAt)} minutes={state.sources[0]?.minutes ?? null} now={now} hash={server.sources.at(-1)?.txHash ?? null} />;
  }
  return (
    <Step title={server.state === "SOURCE_REJECTED" ? "That transaction was not accepted" : "We don't know if it was sent"}>
      <Amount atoms={server.amountAtoms} />
      <p>A transfer was started on another device or tab. Finish it there, or give the burn's hash here. Do not send it again.</p>
      <HashForm account={account} id={server.id} calls={null} wallet={wallet} online={online} onTold={state.reload} />
      <Release account={account} id={server.id} expiresAt={server.expiresAt} over={over} onDone={state.reload} />
    </Step>
  );
}

/** The burn's hash, typed. Where a wallet is connected it must be this very call before it is passed on. */
function HashForm({ account, id, calls, wallet, online, onTold }: {
  account: string; id: string; calls: Kept["calls"]; wallet: Wallet; online: boolean; onTold: () => void;
}) {
  const [text, setText] = useState("");
  const [no, setNo] = useState<string | null>(null);
  const action = useAction();
  const hash = text.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!TX.test(hash) || action.busy || !online) return;
    setNo(null);
    void action.run(["hash", id, hash], async () => {
      if (calls && wallet.at) {
        if (!wallet.at.onArc) {
          setNo("Switch your wallet to Arc testnet, so that it can check the hash.");
          return;
        }
        const is = await isCall(wallet.at.provider, hash, calls.burn).catch(() => "unknown" as const);
        if (is !== "yes") {
          setNo(is === "no" ? "That is another transaction, not this transfer's burn." : "Your wallet does not know that hash yet. Check it and try again.");
          return;
        }
      }
      try {
        await report(id, hash.toLowerCase());
      } catch (error) {
        // One the server would not take is not kept, or the screen would say this transfer is on its way. After any
        // other end it may have been taken, so it is kept and told again.
        if (!hashNotTaken(error)) recordHash(account, id, hash);
        throw error;
      }
      recordHash(account, id, hash);
      setText("");
      onTold();
    });
  };
  return (
    <form className="send-form chain-hash" onSubmit={submit} noValidate>
      {calls && wallet.at?.onArc === false && <button type="button" disabled={wallet.busy || !online} onClick={() => void wallet.switchChain()}>Switch to Arc testnet</button>}
      <Field label="Burn transaction hash" hint={calls && !wallet.at ? "Copy it whole. Connect your wallet and it is checked first." : "Starts with 0x. Copy it whole."}>{(input) => <input id={input} value={text} autoComplete="off" spellCheck={false} onChange={(e) => setText(e.target.value)} />}</Field>
      {no && <Notice tone="warn">{no}</Notice>}
      {hashNotTaken(action.error) ? <Notice tone="warn">That hash was not taken. It may belong to another transfer, or too many are being looked for. Try again later.</Notice> : <Failure error={action.error} what="The hash" />}
      <button type="submit" disabled={!TX.test(hash) || action.busy || !online}>{action.busy ? "Checking…" : "Follow it"}</button>
    </form>
  );
}

/** The one way out of "not known", and only once the transfer's time is over. */
function Release({ account, id, expiresAt, over, onDone }: { account: string; id: string; expiresAt: number | null; over: boolean; onDone: () => void }) {
  const [sure, setSure] = useState(false);
  if (expiresAt !== null && !over) return <p className="muted small">If nothing was sent, you can start a new one after {dateTime(new Date(expiresAt * 1000).toISOString())}.</p>;
  return (
    <div className="chain-release">
      <label><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> My wallet shows no burn for this transfer</label>
      <button type="button" disabled={!sure} onClick={() => void letGo(account, id, expiresAt).then(onDone, () => {})}>Start a new one</button>
    </div>
  );
}
