/**
 * Sending in steps: how much, then to whom. The review with the exact fee, and the approval, are on the payment itself.
 * Opened from a card, it starts with what the person wrote, beside their words; every press is still theirs.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { useDraftRead, useDraftRef, useFilling, type Applied, type OpenDraft } from "../lib/draft.ts";
import { formatAtoms } from "../lib/amount.ts";
import { shortTime } from "../lib/network.ts";
import { normalizeUsername, usernameProblem } from "../lib/names.ts";
import { useOnline } from "../lib/online.ts";
import { plain } from "../lib/plain.ts";
import { ASSET_CODES, money, type AssetCode, type HeldAsset } from "../lib/payments.ts";
import { startPayment } from "../lib/startPayment.ts";
import type { AskedSend } from "../lib/accountSend.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Failure, Notice, Pill } from "../ui/components.tsx";
import { Icon } from "../ui/icons.tsx";
import { Orb } from "../ui/Orb.tsx";
import { ADDRESS, AmountField, amountOf, AssetChoice, FEE_LIMIT } from "../ui/PayFields.tsx";
import { ExampleNotice } from "../ui/PayParts.tsx";
import { FillNote, Missing, NamedPerson, Wrote } from "../ui/Filled.tsx";
import "../styles/wallet.css";
import { PayChoice } from "./private/PayChoice.tsx";
import { EuroSend } from "./asset-groups/EuroSend.tsx";

const WRONG_ADDRESS = "Testnet only. Check every character: money sent to a wrong address does not come back.";
const NOT_A_CONTACT = "You can pay a contact by name. Add this person under People first, or ask them for their address.";

/** What a card put in the fields, so that each can say so for as long as it holds it. */
interface Filled {
  draft: OpenDraft<"PAYMENT">;
  coin: AssetCode | null;
  amount: string | null;
  /** The named person, when they are a contact under that username. */
  person: { userId: string; username: string } | null;
}

export function Send({ people, toUser }: { people: PeopleLive; toUser: string | null }) {
  const draftRef = useDraftRef();
  // A new card starts a new form: nothing typed or filled for one is carried to another.
  return <SendForm key={draftRef ?? "by hand"} draftRef={draftRef} people={people} toUser={toUser} />;
}

function SendForm({ draftRef, people, toUser }: { draftRef: string | null; people: PeopleLive; toUser: string | null }) {
  const contacts = people.data?.contacts ?? [];
  const [typed, setTyped] = useState("");
  const [asset, setAsset] = useState<HeldAsset>("USDC");
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState<AssetCode | null>(null);
  const [limit, setLimit] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ field: "to" | "amount" | "limit"; text: string } | null>(null);
  const [step, setStep] = useState<"amount" | "who">("amount");
  /** A euro transfer on its way to being signed. It takes no fee choice, so it has its own last step. */
  const [euro, setEuro] = useState<{ asked: AskedSend; to: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Each step takes the keyboard when it arrives.
  useEffect(() => { heading.current?.focus(); }, [step]);
  const action = useAction();
  const ids = useId();
  const online = useOnline();
  const balances = useResource("balances", (signal) => api("myBalances", { signal }), 15000);
  const off = balances.error instanceof ApiFailure && balances.error.code === "CAPABILITY_UNAVAILABLE";
  // Someone who holds one coin only starts on it. Only the first reading does this, and never over a choice made
  // here or a coin a card wrote.
  const started = useRef(false);
  const readings = balances.data?.account?.balances;
  useEffect(() => {
    if (started.current || !readings) return;
    started.current = true;
    const held = readings.filter((b) => b.atoms !== "0");
    if (!draftRef && held.length === 1) setAsset(held[0]!.asset);
  }, [readings, draftRef]);
  const has = balances.data?.account?.balances?.find((b) => b.asset === asset)?.atoms;
  // Euros leave by the coin's own transfer, which needs no payments on the server: then only the account is read.
  const eurosOnly = off && asset === "EURC";
  const feeMode: AssetCode = fee ?? (asset === "EURC" ? "USDC" : asset);
  /** Offered to someone who holds euros, and while what they hold cannot be read. */
  const holdsEuros = balances.data?.account?.balances === null
    || !!balances.data?.account?.balances?.some((b) => b.asset === "EURC" && b.atoms !== "0");
  const codes: readonly HeldAsset[] = holdsEuros || asset === "EURC" ? [...ASSET_CODES, "EURC"] : ASSET_CODES;

  /** A contact as the list and the summary name it. */
  const label = (c: (typeof contacts)[number]): string => `${plain(c.displayName)}${c.username ? ` (@${c.username})` : ""}`;
  const [filled, setFilled] = useState<Filled | null>(null);
  /** The named person was put aside for another. */
  const [other, setOther] = useState(false);
  const contactFor = (person: { userId: string; username: string }) => contacts.find((c) => c.userId === person.userId && c.username === person.username);

  function fill(draft: OpenDraft<"PAYMENT">): Applied {
    const coin = draft.coin.filled ? draft.coin.asset : null;
    // An amount is never filled without its coin.
    const value = coin && draft.amount.filled && BigInt(draft.amount.atoms) > 0n ? formatAtoms(BigInt(draft.amount.atoms), 7) : null;
    const person = draft.person.filled && contactFor(draft.person) ? { userId: draft.person.userId, username: draft.person.username } : null;
    if (coin) setAsset(coin);
    if (value !== null) setAmount(value);
    setFilled({ draft, coin, amount: value, person });
    const count = [coin, value, person].filter((v) => v !== null).length;
    return count === 3 ? "filled" : count === 0 ? "nothing" : "partly";
  }
  const read = useDraftRead(draftRef);
  const { note, touched } = useFilling({ read, kind: "PAYMENT", ready: !!people.data || !!people.error, apply: fill });

  /** The person this page was opened for, when they are a contact: the amount is then all that is asked. */
  const named = draftRef
    ? (filled?.person && !other ? contactFor(filled.person) : undefined)
    : toUser ? contacts.find((c) => c.userId === toUser) : undefined;
  const amountStands = !!filled && filled.amount !== null && amount === filled.amount && asset === filled.coin;
  /** Why no person stands here, where a card meant one to. */
  const noPerson = !filled || other || named ? null
    : !filled.draft.person.filled ? filled.draft.person.sentence
      : people.error ? "Your contacts could not be read, so nobody is filled in." : NOT_A_CONTACT;

  /** The amount as atoms, or nothing with the reason shown. */
  function amountAtoms(): string | null {
    const why = (text: string): null => { setProblem({ field: "amount", text }); return null; };
    const value = amountOf(amount);
    if ("problem" in value) return why(value.problem);
    if (has !== undefined && BigInt(value.atoms) > BigInt(has)) return why(`That is more than the ${money({ asset, atoms: has })} you hold.`);
    return value.atoms;
  }

  /** What was written in the box: an address, or the username of a contact. */
  function written(): { address: string } | { username: string } | null {
    const why = (text: string): null => { setProblem({ field: "to", text }); return null; };
    const value = typed.trim();
    if (ADDRESS.test(value)) return { address: value };
    if (!value) return why("Choose who to send to.");
    if (/^[GC][A-Z0-9]{20,}$/i.test(value)) return why("A Stellar address is 56 characters and starts with G or C.");
    const username = normalizeUsername(value);
    const wrong = username ? usernameProblem(username) : "Type a username or a Stellar address.";
    return wrong ? why(wrong) : { username };
  }

  /** The caller has cleared the last reason; a new one from reading the box must stay. */
  async function pay(chosen: { personId: string } | { address: string } | { username: string } | null): Promise<void> {
    action.clear();
    const atoms = amountAtoms();
    if (!atoms) return setStep("amount");
    if (!chosen) return;
    const most = amountOf(limit ?? FEE_LIMIT[feeMode]);
    if ("problem" in most) return setProblem({ field: "limit", text: most.problem });
    await action.run([chosen, asset, atoms, feeMode, most.atoms], async (key) => {
      let to: { personId: string } | { address: string };
      if ("username" in chosen) {
        const { person } = await api("findPerson", { query: { username: chosen.username } });
        if (person.relation !== "CONTACT") {
          setProblem({ field: "to", text: NOT_A_CONTACT });
          return;
        }
        to = { personId: person.userId };
      } else to = chosen;
      if (asset === "EURC") {
        const account = balances.data?.account?.address ?? (await api("account")).smartAccount;
        if (!account) return setProblem({ field: "to", text: "Your account could not be read just now, so nothing was built. Try again." });
        const contact = "personId" in to ? contacts.find((c) => c.userId === (to as { personId: string }).personId) : undefined;
        setEuro({
          asked: { account, amountAtoms: atoms, payee: "personId" in to ? { type: "PERSON", personId: to.personId } : { type: "ADDRESS", address: to.address } },
          to: contact ? label(contact) : "address" in to ? "a Stellar address" : "username" in chosen ? `@${chosen.username}` : "your contact",
        });
        return;
      }
      const payee = "personId" in to ? { type: "PERSON" as const, personId: to.personId } : { type: "ADDRESS" as const, address: to.address };
      // The review says so when who or how much is still what a card filled in.
      const stillFilled = amountStands || (!!filled?.person && "personId" in to && to.personId === filled.person.userId);
      await startPayment(
        { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee, asset, amountAtoms: atoms, feeMode, maxFeeAtoms: most.atoms },
        { kind: "PAYMENT", wallet: null, asset, atoms, feeMode, maxFeeAtoms: most.atoms, ...to, ...(stillFilled ? { filled: true as const } : {}) },
        key,
      );
    });
  }

  function next(event: FormEvent): void {
    event.preventDefault();
    touched();
    setProblem(null);
    if (named) return void pay({ personId: named.userId });
    if (amountAtoms()) setStep("who");
  }

  const said = (
    <>
      <Failure error={balances.error} what="Your balances" />
      <Failure error={action.error} what="The payment" />
      {!online && <Notice tone="warn">You are offline. Nothing can be sent until the connection is back.</Notice>}
      {action.busy && <p className="muted" role="status">{asset === "EURC" ? "Checking…" : "Getting the fee…"}</p>}
    </>
  );

  if (euro) {
    return (
      <div className="wallet-page narrow send-flow">
        <div className="send-orb" aria-hidden="true"><Orb look="silver" size={120} spin live /></div>
        <h1>Send euros</h1>
        {!online && <Notice tone="warn">You are offline. Nothing can be sent until the connection is back.</Notice>}
        <EuroSend asked={euro.asked} to={euro.to} onBack={() => setEuro(null)} />
      </div>
    );
  }

  return (
    <div className="wallet-page narrow send-flow">
      {step === "amount" ? <a className="link send-back" href="#/wallet">Back</a>
        : <button type="button" className="link send-back" disabled={action.busy} onClick={() => { setProblem(null); action.clear(); setStep("amount"); }}>Back</button>}
      <div className="send-orb" aria-hidden="true"><Orb look="silver" size={120} spin live /></div>
      <h1 ref={heading} tabIndex={-1}>{step === "amount" ? "How much?" : "To who?"}</h1>
      <ExampleNotice />
      <FillNote note={note} />
      {off && !eurosOnly ? (
        <>
          <Notice tone="warn"><strong>Sending is unavailable.</strong> This server does not have personal payments yet.</Notice>
          <Pill kind="sur" onClick={() => { started.current = true; setAsset("EURC"); }}>Send euros (EURC) instead</Pill>
        </>
      ) : step === "amount" ? (
        <form className="send-step" onSubmit={next} noValidate>
          {named && !filled && <p className="muted">To <bdi>{label(named)}</bdi></p>}
          {named && !filled && asset !== "EURC" && <PayChoice userId={named.userId} />}
          {named && filled?.draft.person.filled && <NamedPerson person={named} words={filled.draft.person.words} lastPaidAt={filled.draft.person.lastPaidAt}
            onOther={() => { touched(); setOther(true); }} />}
          {noPerson && <Missing sentence={noPerson} />}
          <label className="sr-only" htmlFor={`${ids}-amount`}>Amount</label>
          <input id={`${ids}-amount`} className="send-sum" inputMode="decimal" autoComplete="off" placeholder="0" value={amount}
            aria-invalid={problem?.field === "amount" || undefined} onChange={(e) => { touched(); setAmount(e.target.value); setProblem(null); }} />
          {filled?.draft.amount.filled && amountStands && <Wrote words={filled.draft.amount.words}
            {...(filled.draft.amount.readAt ? { more: `All of your ${asset} when this was read, ${shortTime(filled.draft.amount.readAt)}` } : {})} />}
          {filled && !filled.draft.amount.filled && <Missing sentence={filled.draft.amount.sentence} />}
          <AssetChoice legend="Coin" name="asset" value={asset} codes={codes} onChange={(a) => {
            touched();
            // A filled amount was written in the filled coin and no other.
            if (amountStands && a !== asset) setAmount("");
            started.current = true; setAsset(a); setFee(null); setLimit(null); setProblem(null);
          }} />
          {filled?.draft.coin.filled && asset === filled.coin && <Wrote words={filled.draft.coin.words} />}
          {filled && !filled.draft.coin.filled && <Missing sentence={filled.draft.coin.sentence} />}
          <p className="muted small">{has === undefined ? `In ${asset}` : `You have ${money({ asset, atoms: has })}`}</p>
          {problem?.field === "amount" && <p className="bad" role="alert">{problem.text}</p>}
          {named && said}
          <Pill type="submit" kind="pri" disabled={action.busy || (!!named && !online)}>{named ? "Review" : "Continue"}</Pill>
        </form>
      ) : (
        <div className="send-step">
          <p className="muted">{money({ asset, atoms: (amountOf(amount) as { atoms: string }).atoms })}. {asset === "EURC" ? "Sync pays the network fee." : "You see the exact fee before you approve."}</p>
          {noPerson && <Missing sentence={noPerson} />}
          {contacts.length > 0 && (
            <ul className="send-people" aria-label="Contacts">
              {contacts.map((c) => (
                <li key={c.userId}>
                  <button type="button" disabled={action.busy || !online} onClick={() => { touched(); setProblem(null); void pay({ personId: c.userId }); }}><bdi>{label(c)}</bdi><Icon name="right" size={14} /></button>
                </li>
              ))}
            </ul>
          )}
          <p className="send-warning">{WRONG_ADDRESS}</p>
          <form className="send-paste" onSubmit={(e) => { e.preventDefault(); touched(); setProblem(null); void pay(written()); }} noValidate>
            <label className="sr-only" htmlFor={`${ids}-to`}>Or a Stellar address or username</label>
            <input id={`${ids}-to`} placeholder="Or a Stellar address or username" value={typed} autoComplete="off" autoCapitalize="none" spellCheck={false}
              maxLength={56} aria-invalid={problem?.field === "to" || undefined} onChange={(e) => { touched(); setTyped(e.target.value); setProblem(null); }} />
            <button type="submit" disabled={action.busy || !online}>Next</button>
          </form>
          {problem?.field === "to" && <p className="bad" role="alert">{problem.text}</p>}
          {asset !== "EURC" && (
            <>
              <details className="send-fee">
                <summary>Network fee</summary>
                <AssetChoice legend="Pay the network fee in" name="fee" value={feeMode} onChange={(a) => { touched(); setFee(a); setLimit(null); }} />
                <AmountField label="Most you will pay in fees" hint={`In ${feeMode}.`} value={limit ?? FEE_LIMIT[feeMode]}
                  invalid={problem?.field === "limit"} onChange={(v) => { touched(); setLimit(v); setProblem(null); }} />
              </details>
              {problem?.field === "limit" && <p className="bad" role="alert">{problem.text}</p>}
            </>
          )}
          {said}
        </div>
      )}
    </div>
  );
}
