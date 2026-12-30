/**
 * USDC from your own account to an address on another chain: chain, address and amount; what arrives; two passkey
 * approvals (the exact amount, then the send); and where it is until it is seen on that chain. Nothing is sent twice:
 * an answer that was lost is looked up, never repeated.
 */
import { useRef, useState, type FormEvent } from "react";
import type { Departure } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";
import { api, ApiFailure } from "../../lib/api.ts";
import { chainByDomain } from "../../lib/chains.ts";
import { NoAnswer } from "../../lib/chain-read.ts";
import { addressProblem, Differs, sendableAtoms, signDeparture, termProblems, type AddressProblem } from "../../lib/departures.ts";
import { useNow } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";
import { passkeyError } from "../../lib/signing.ts";
import { Facts, Failure, Field, Notice, Pill } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Amount, ChainList, ChainMark, fullName, inOrder, shortName, Steps, usuallyFirst, Waiting, type Stage } from "../from-chain/parts.tsx";
import { MOVING, type ToChainState } from "./useToChain.ts";
import { WOKEN } from "../from-chain/words.ts";
import "../../styles/from-chain.css";
import "../../styles/to-chain.css";

/** A transfer is usually seconds; this long after it was started it is said to be late. */
const LATE_MS = 10 * 60_000;

const ADDRESS_WORDS: Record<NonNullable<AddressProblem>, string> = {
  SHAPE: "Enter a whole address: 0x and 40 letters and numbers.",
  EMPTY: "Nothing can receive money at that address.",
  CONTRACT: "That is a contract of the coin or of Circle. Money sent there is lost.",
  CHECKSUM: "A letter is wrong, or the capitals were lost. Copy the address whole from the wallet.",
};

export function ToChain({ account, state, openId, onOpen, onClose }: {
  account: string | null; state: ToChainState;
  /** The transfer shown; null is the form for a new one. */
  openId: string | null; onOpen: (id: string | null) => void; onClose: () => void;
}) {
  const online = useOnline();
  // Kept here so that a transfer just made shows before the list names it.
  const [made, setMade] = useState<Departure | null>(null);
  const found = state.departures.find((d) => d.id === openId) ?? (made?.id === openId ? made : null);
  const offline = !online && <Notice tone="warn">You are offline. Nothing is sent from here until you are back.</Notice>;

  if (!account) return <p>Your account could not be read, so nothing can be sent from it just now.</p>;
  if (found) {
    return <>{offline}<Transfer key={found.id} account={account} seen={found} state={state} online={online} onNew={() => onOpen(null)} onClose={onClose} /></>;
  }
  if (state.loading) return <p className="muted" role="status">Reading…</p>;
  if (!state.chains.length) return <><p>Sending to another chain is not available just now.</p><Failure error={state.failed} what="Your transfers" /></>;
  return <>{offline}<Form state={state} online={online} onMade={(d) => { setMade(d); onOpen(d.id); state.reload(); }} /></>;
}

function Form({ state, online, onMade }: { state: ToChainState; online: boolean; onMade: (d: Departure) => void }) {
  const offered = inOrder(state.chains.filter((c) => chainByDomain(c.domain)?.chainId === c.chainId), (c) => c.domain);
  const [domain, setDomain] = useState<number | null>(null);
  const [choosing, setChoosing] = useState<number | null>(null);
  const [address, setAddress] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [differs, setDiffers] = useState<string[]>([]);
  const key = useRef({ of: "", key: "" });
  const chain = offered.find((c) => c.domain === domain) ?? offered[0];
  if (!chain) return <Notice tone="error"><strong>Do not send anything.</strong> The server offers a chain this page cannot check.</Notice>;

  if (choosing !== null) {
    return (
      <ChainList title="To which chain?" action={`Use ${shortName(choosing)}`} picked={choosing}
        chains={offered.map((c) => ({ domain: c.domain, says: usuallyFirst(c.expectedSeconds) }))}
        onPick={setChoosing} onGo={() => { setDomain(choosing); setChoosing(null); }} />
    );
  }

  const to = address.trim();
  const atoms = sendableAtoms(text);
  const wrong = to ? addressProblem(to, chain.domain) : null;
  const ready = !!to && !wrong && !!atoms && online && !busy;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    setDiffers([]);
    const of = `${chain.domain}:${to}:${atoms}`;
    if (key.current.of !== of) key.current = { of, key: crypto.randomUUID() };
    try {
      const made = await api("createDeparture", { body: { domain: chain.domain, recipient: to, amountAtoms: atoms }, key: key.current.key });
      const problems = termProblems(made, { domain: chain.domain, recipient: to, amountAtoms: atoms });
      if (problems.length) setDiffers(problems);
      else onMade(made);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="chain-step to-chain-form" onSubmit={(e) => void submit(e)} noValidate>
      <button type="button" className="to-chain-picked" onClick={() => setChoosing(chain.domain)}>
        <ChainMark domain={chain.domain} /><span className="chain-pick-name">{shortName(chain.domain)}</span><span className="muted">Change</span>
      </button>
      <Field label="To this address">{(id) => (
        <input id={id} value={address} autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="0x…" aria-invalid={wrong ? true : undefined}
          onChange={(e) => setAddress(e.target.value)} />
      )}</Field>
      {wrong && <p className="bad" role="alert">{ADDRESS_WORDS[wrong]}</p>}
      <p className="chain-note">Use your own wallet, or one that takes USDC on {shortName(chain.domain)}. This can't be undone.</p>
      <div className="amount-hero">
        <Field label="USDC">{(id) => (
          <input id={id} value={text} inputMode="decimal" autoComplete="off" placeholder="0" aria-invalid={text !== "" && !atoms}
            onChange={(e) => setText(e.target.value.replace(",", "."))} />
        )}</Field>
      </div>
      {text !== "" && !atoms && <p className="bad">Use a number above 0.</p>}
      {atoms && /\.\d{7}$/.test(text) && <p className="muted">{grouped(atoms)} leaves. The seventh decimal stays in your account.</p>}
      {differs.length > 0 && <Notice tone="error"><strong>Do not send anything.</strong><ul>{differs.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
      {error instanceof ApiFailure && error.code === "NOT_ENOUGH_FUNDS" ? <Notice tone="warn">Your account does not hold that much USDC.</Notice>
        : error instanceof ApiFailure && error.field === "amountBelowFee" ? <Notice tone="warn">That is too little: the fee would take almost all of it.</Notice>
          : <Failure error={error} what="Sending to another chain" />}
      <Pill kind="pri" type="submit" disabled={!ready}>{busy ? "Checking…" : "Continue"}</Pill>
    </form>
  );
}

type Stage_ = "idle" | "passkey" | "network";

function Transfer({ account, seen, state, online, onNew, onClose }: {
  account: string; seen: Departure; state: ToChainState; online: boolean; onNew: () => void; onClose: () => void;
}) {
  const [answer, setAnswer] = useState<Departure | null>(null);
  const [stage, setStage] = useState<Stage_>("idle");
  const [problem, setProblem] = useState<{ problems: string[] } | { words: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  // The passkey signed and no answer came: looked up, not sent again.
  const [unsure, setUnsure] = useState(false);
  const busy = useRef(false);
  const now = useNow(1000);
  // The later of what an action answered and what the list says.
  const RANK = { APPROVE: 0, APPROVING: 1, BURN: 2, BURNING: 3, BURNED: 4, ATTESTED: 5, ARRIVED: 6 } as const;
  const d = answer && RANK[answer.state] > RANK[seen.state] ? answer : seen;
  const chain = chainByDomain(d.domain);
  const name = shortName(d.domain);
  const where = `${d.recipient.slice(0, 6)}…${d.recipient.slice(-4)}`;

  const step = d.state === "APPROVE" || d.state === "BURN" ? d.state : null;
  const send = async () => {
    if (busy.current || !online || !step) return;
    busy.current = true;
    setProblem(null);
    setError(null);
    setUnsure(false);
    setStage("passkey");
    try {
      const signing = await api("prepareDeparture", { params: { id: d.id }, body: {}, key: crypto.randomUUID() });
      const signature = await signDeparture(signing, step, { account, domain: d.domain, recipient: d.recipient, amountAtoms: d.amountAtoms, feeAtoms: d.feeAtoms });
      setStage("network");
      try {
        setAnswer(await api("signDeparture", { params: { id: d.id }, body: { operationId: signing.operationId, signature }, key: signing.operationId, wakeId: signing.operationId }));
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.refused) throw failure;
        setUnsure(true);
      }
      state.reload();
    } catch (failure) {
      const passkey = passkeyError(failure);
      if (failure instanceof Differs) setProblem({ problems: failure.problems });
      else if (failure instanceof NoAnswer) setProblem({ words: failure.message });
      else if (passkey) setProblem({ words: passkey });
      // The wake sheet has opened over this one. An approval already given stands: only this step is asked again.
      else if (failure instanceof ApiFailure && failure.code === "RESTORE_NEEDED") setProblem({ words: WOKEN });
      else if (failure instanceof ApiFailure && failure.code === "PAYMENT_CHANGED") setProblem({ words: "The fee on the other side went up, so nothing was signed or sent. Start again to see the new one." });
      else setError(failure);
    } finally {
      busy.current = false;
      setStage("idle");
    }
  };

  const facts = (
    <Facts items={[
      ["To", <code key="to" className="address">{d.recipient}</code>],
      ["Chain", chain ? fullName(d.domain) : name],
      ["Fee", `${grouped(d.feeAtoms)} USDC`],
      ["They get", `${grouped(d.arrivesAtoms)} USDC`],
      ["Arrives", usuallyFirst(d.expectedSeconds)],
    ]} />
  );

  if (unsure && step) {
    return (
      <div className="chain-step">
        <h3>We don't know yet</h3>
        <Amount atoms={d.amountAtoms} />
        <p role="status">No answer came after your passkey. It is being looked up. Do not send it again elsewhere.</p>
        <Pill onClick={() => { setUnsure(false); state.reload(); }}>Check again</Pill>
      </div>
    );
  }

  if (step || d.state === "APPROVING" || d.state === "BURNING") {
    const waiting = stage !== "idle" || !step;
    // Two approvals: the first only allows the amount, the second sends it.
    const second = d.state === "BURN" || d.state === "BURNING";
    const says = stage === "passkey" ? "Confirm with your passkey."
      : !second ? "Allowing exactly this amount. Nothing has left yet." : `Sending. ${usuallyFirst(d.expectedSeconds)}.`;
    return (
      <div className="chain-step">
        <h3>{second ? "Two of two: send it" : "One of two: allow this amount"}</h3>
        <Amount atoms={d.amountAtoms} />
        {facts}
        {problem && ("problems" in problem
          ? <Notice tone="error"><strong>Nothing was signed.</strong><ul>{problem.problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>
          : <Notice tone="warn">{problem.words}</Notice>)}
        {step && d.reason && !problem && <Notice tone="warn">It didn't leave. Your money didn't move.</Notice>}
        <Failure error={error} what="Sending to another chain" />
        <p className="chain-note">A wrong address can't be undone. An exchange may not credit it, and a blocked address keeps it stuck.</p>
        <p className="chain-note">{d.state === "BURNING" ? "The money leaves with this step."
          : second ? "Nothing has left yet. If you stop here, it stays with you."
            : "Nothing moves yet. Your passkey is asked once more."}</p>
        {waiting ? <Waiting says={says} button={stage === "passkey" ? "Waiting for your passkey" : "Waiting for the network"} />
          : <Pill kind="pri" disabled={!online} onClick={() => void send()}>{d.reason || problem || error ? "Try again" : `${second ? "Send" : "Allow"} ${grouped(d.amountAtoms)} with passkey`}</Pill>}
        {!waiting && <button type="button" className="link" onClick={onNew}>Start a different one</button>}
      </div>
    );
  }

  const arrived = d.state === "ARRIVED";
  const dropped = d.reason === "NOT_FORWARDED";
  const late = !arrived && (dropped || now - Date.parse(d.sentAt ?? d.createdAt) > LATE_MS);
  const stages: Stage[] = [
    { label: "Left your account", state: "done", note: new Date(d.sentAt ?? d.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) },
    { label: "Circle confirms", state: arrived || d.state === "ATTESTED" ? "done" : late ? "late" : "now", note: late && d.state === "BURNED" ? "Taking longer than usual" : null },
    { label: `Arrives on ${name}`, state: arrived ? "done" : d.state === "ATTESTED" ? (late ? "late" : "now") : "todo", note: where },
  ];
  const link = chain && (d.mintTxHash ? `${chain.explorer}/tx/${d.mintTxHash}` : `${chain.explorer}/address/${d.recipient}`);
  return (
    <div className="chain-step">
      <h3>{grouped(d.amountAtoms)} USDC to {name}</h3>
      <Steps stages={stages} />
      {late && <Notice tone="warn">{dropped ? "Circle did not send it on. " : ""}It left your account. Don't send it again.</Notice>}
      {d.manual && (
        <details className="chain-more" open={late || undefined}>
          <summary>Finish it yourself</summary>
          <p>Anyone can finish it: send this call on {chain?.name ?? name} (chain {d.manual.chainId}) from any wallet there with a little gas. The money can only go to {where}.</p>
          <Field label="To">{(id) => <textarea id={id} className="arrival-call" readOnly rows={2} value={d.manual!.to} onFocus={(e) => e.target.select()} />}</Field>
          <Field label="Data">{(id) => <textarea id={id} className="arrival-call" readOnly rows={4} value={d.manual!.data} onFocus={(e) => e.target.select()} />}</Field>
        </details>
      )}
      {late && <Pill onClick={state.reload}>Check again</Pill>}
      {arrived && link && <a className="pill to-chain-look" href={link} target="_blank" rel="noreferrer">See it on {name}<Icon name="link" size={16} /></a>}
      {!arrived && !late && <p className="chain-note">You can close this.</p>}
      {!late && <Pill kind={arrived ? "pri" : "sur"} onClick={onClose}>Done</Pill>}
    </div>
  );
}

/** The wallet page's lines for transfers out that are not finished. */
export function ToChainRows({ state, onOpen }: { state: ToChainState; onOpen: (id: string) => void }) {
  // One never signed moved nothing and is not waiting for anything.
  const open = state.departures.filter((d) => d.state !== "ARRIVED" && d.state !== "APPROVE");
  return (
    <>
      {open.map((d) => (
        <button key={d.id} type="button" className="chain-waiting" onClick={() => onOpen(d.id)}>
          <span><strong>To {shortName(d.domain)}</strong><span className="muted">{MOVING.has(d.state) && d.state !== "APPROVING" ? "On its way" : "Nothing has left yet"}</span></span>
          <span className="chain-waiting-amount">{grouped(d.amountAtoms)} USDC</span>
          <Icon name="right" size={18} />
        </button>
      ))}
    </>
  );
}
