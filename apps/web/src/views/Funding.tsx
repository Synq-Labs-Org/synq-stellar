import { useState } from "react";
import { FUNDING_PENDING_STATES, FUNDING_ROUTES, type DepositIntent, type FundingBurn, type FundingStatus } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { grouped, parseDecimal, usdc, USDC_DECIMALS } from "../lib/amount.ts";
import { useAction, useNow, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { SOURCE } from "../lib/invoiceArrivals.ts";
import { fundingStatus } from "../lib/status.ts";
import { ApprovalReview } from "../ui/ApprovalReview.tsx";
import { Columns, Facts, Failure, Field, Notice, Pill, Ring, Section, StatusTag, TxLink } from "../ui/components.tsx";
import "../styles/money.css";
import { VaultAddressWarning } from "../ui/VaultAddressWarning.tsx";
import { WhoSees } from "./who-sees/WhoSees.tsx";

/** Intent ids and terms are kept per member and group so a deposit can still be followed after a reload. */
const storageKey = (me: string, groupId: string): string => `sync.intents.${me}.${groupId}`;
interface Saved { intentId: string; intent: DepositIntent | null }
const loadSaved = (key: string): Saved[] => {
  try { return JSON.parse(localStorage.getItem(key) ?? "[]") as Saved[]; } catch { return []; }
};

type Route = (typeof FUNDING_ROUTES)[number];
const ROUTE_CARDS: Record<Route, readonly [string, string]> = {
  NATIVE: ["Your Sync account", "Sign once with your passkey"],
  REFERENCED: ["Another Stellar wallet", "Send to an address we give you"],
  CCTP: ["Another chain", "USDC through Circle’s bridge"],
};
const FROM: Record<Route, string> = { NATIVE: "from your Sync account", REFERENCED: "from another Stellar wallet", CCTP: "from another chain" };
type Reached = (typeof FUNDING_PENDING_STATES)[number];
const STEPS: Record<"CCTP" | "STELLAR", readonly (readonly [string, Reached])[]> = {
  CCTP: [["Left the other chain", "SOURCE_CONFIRMED"], ["Approved by Circle", "ATTESTED"], ["Arriving on Stellar", "DEST_CONFIRMED"]],
  STELLAR: [["Transfer in a ledger", "SOURCE_CONFIRMED"], ["Arrived on Stellar", "DEST_CONFIRMED"]],
};

/** How far a deposit has come. Not drawn for a flagged one, whose words say what is known. */
function Steps({ funding }: { funding: FundingStatus }) {
  if (funding.flags.length > 0) return null;
  const at = funding.funded ? FUNDING_PENDING_STATES.length : FUNDING_PENDING_STATES.indexOf(funding.state);
  const steps = [
    ...STEPS[funding.route === "CCTP" ? "CCTP" : "STELLAR"].map(([name, state]) => [name, at >= FUNDING_PENDING_STATES.indexOf(state)] as const),
    ["Shares credited", funding.funded] as const,
  ];
  const current = steps.findIndex(([, done]) => !done);
  return (
    <ol className="steps">
      {steps.map(([name, done], i) => (
        <li key={name} className={done ? "done" : i === current ? "now" : "later"} aria-current={i === current ? "step" : undefined}>
          <Ring status={done ? "confirmed" : "pending"} />{name}<span className="sr-only">{done ? ": done" : ": not yet"}</span>
        </li>
      ))}
    </ol>
  );
}

export function FundingProgress({ funding }: { funding: FundingStatus }) {
  const { status, detail } = fundingStatus(funding);
  // A CCTP source hash belongs to another chain, which has no Stellar explorer.
  const source = funding.sourceTxHash;
  return (
    <>
      <div className="row">
        <StatusTag status={status} />
        <span className="grow"><span className="muted">{detail}</span></span>
        <code className="muted">{funding.state}</code>
      </div>
      <Steps funding={funding} />
      {funding.recoveryNeedsAttention && (
        <Notice tone="warn">Recovery needs attention. Money is waiting at this deposit’s receiving address, and sending it back to your account has stopped after too many tries. It can only go to your account. Do not send it again.</Notice>
      )}
      {!funding.funded && funding.flags.length === 0 && FUNDING_PENDING_STATES.indexOf(funding.state) >= FUNDING_PENDING_STATES.indexOf("SOURCE_SUBMITTED") && (
        <p className="muted">Do not send it again. It is not in the pool until shares are credited.</p>
      )}
      <Facts items={[
        ...(source ? [["Source transaction", funding.route === "CCTP" ? <code>{source} (source chain testnet)</code> : <TxLink hash={source} />] as const] : []),
        ...(funding.destinationTxHash ? [["Stellar transaction", <TxLink hash={funding.destinationTxHash} />] as const] : []),
        ...(funding.funded ? [
          ["Credited", usdc(funding.creditedAtoms)] as const,
          ["Shares credited (atoms)", <code>{funding.creditedShares}</code>] as const,
          ["Credit transaction", <><TxLink hash={funding.creditTxHash} /> ledger {funding.creditLedger}</>] as const,
        ] : []),
        ["Updated", dateTime(funding.updatedAt)],
      ]} />
    </>
  );
}

/** Circle's forwarder on Stellar testnet, as the 32 bytes a burn carries. */
const FORWARDER = "3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e";
const STELLAR_DOMAIN = 27n;
const STANDARD_FINALITY = 2000n;
const word = (value: bigint | string): string => (typeof value === "bigint" ? value.toString(16) : value.replace(/^0x/, "")).toLowerCase().padStart(64, "0");
const hexOf = (text: string): string => [...text].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** Rebuild the exact CCTP approval and burn calls expected for a group deposit intent. */
export function expectedFundingCalls(intent: DepositIntent): { calls: FundingBurn | null; problems: string[] } {
  const problems: string[] = [];
  if (intent.route !== "CCTP") problems.push("Only a cross-chain deposit uses these source chain calls.");
  if (!/^[0-9a-f]{64}$/.test(intent.intentId)) problems.push("The deposit ID cannot be checked.");
  if (!/^C[A-Z2-7]{55}$/.test(intent.receiver)) problems.push("The receiving address is not a contract address.");
  const amount = /^[1-9][0-9]*$/.test(intent.expectedAtoms) ? BigInt(intent.expectedAtoms) : 0n;
  if (amount <= 0n || amount % 10n !== 0n) problems.push("The deposit amount cannot be expressed exactly on the source chain.");
  if (intent.feeAtoms !== "0") problems.push("A fee would be taken out of the deposit amount.");
  if (problems.length) return { calls: null, problems };

  const units = amount / 10n;
  const hook = `${"0".repeat(56)}${intent.receiver.length.toString(16).padStart(8, "0")}${hexOf(intent.receiver)}${intent.intentId}`;
  return {
    problems: [],
    calls: {
      approve: {
        chainId: SOURCE.chainId,
        to: SOURCE.usdc,
        value: "0",
        data: `0x095ea7b3${word(SOURCE.tokenMessenger)}${word(units)}`,
      },
      burn: {
        chainId: SOURCE.chainId,
        to: SOURCE.tokenMessenger,
        value: "0",
        data: `0x779b432d${[
          units, STELLAR_DOMAIN, FORWARDER, SOURCE.usdc, FORWARDER, 0n, STANDARD_FINALITY, 0x100n,
        ].map(word).join("")}${word(BigInt(hook.length / 2))}${hook.padEnd(Math.ceil(hook.length / 64) * 64, "0")}`,
      },
    },
  };
}

/** Check every field of the server's approve and burn calls against the rebuilt expected calls. */
export function checkFundingBurn(received: unknown, intent: DepositIntent): { calls: FundingBurn | null; problems: string[] } {
  const expected = expectedFundingCalls(intent);
  if (!expected.calls) return expected;
  const problems: string[] = [];
  if (!received || typeof received !== "object" || Array.isArray(received)) {
    return { calls: null, problems: ["The server did not send the source chain calls to check."] };
  }
  const topKeys = Object.keys(received as Record<string, unknown>).sort().join(",");
  if (topKeys !== "approve,burn") problems.push("The server sent unexpected calls.");
  const checkCall = (label: "approval" | "burn", got: unknown, want: FundingBurn["approve"]): void => {
    if (!got || typeof got !== "object" || Array.isArray(got)) {
      problems.push(`The ${label} call is missing or unreadable.`);
      return;
    }
    const record = got as Record<string, unknown>;
    if (Object.keys(record).sort().join(",") !== "chainId,data,to,value") {
      problems.push(`The ${label} call contains unexpected fields.`);
    }
    if (record.chainId !== want.chainId) problems.push(`The ${label} call is for another chain than Arc testnet.`);
    if (typeof record.to !== "string" || record.to.toLowerCase() !== want.to) {
      problems.push(`The ${label} call goes to an unexpected contract.`);
    }
    if (record.value !== "0") problems.push(`The ${label} call tries to send native value.`);
    if (typeof record.data !== "string" || record.data !== want.data) {
      problems.push(label === "approval"
        ? "The approval allows something else than exactly this amount to Circle's token messenger."
        : "The burn is not exactly this amount, to the shown receiving contract, for this deposit.");
    }
  };
  const body = received as Record<string, unknown>;
  checkCall("approval", body.approve, expected.calls.approve);
  checkCall("burn", body.burn, expected.calls.burn);
  return problems.length ? { calls: null, problems } : { calls: expected.calls, problems: [] };
}

/** CCTP: the calls go to the member's own source chain wallet; this app never signs them. */
function Bridge({ intent, expired }: { intent: DepositIntent; expired: boolean }) {
  const [calls, setCalls] = useState<FundingBurn | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [hash, setHash] = useState("");
  const action = useAction();
  return (
    <div className="bridge">
      {!expired && <WhoSees about={{ kind: "cross", into: "group" }} />}
      {!expired && <button type="button" disabled={action.busy} onClick={() => void action.run("burn", async (key) => {
        setCalls(null);
        setProblems([]);
        const received = await api("fundingBurn", { params: { id: intent.intentId }, body: {}, key });
        const checked = checkFundingBurn(received, intent);
        if (checked.problems.length || !checked.calls) {
          setProblems(checked.problems);
          return;
        }
        setCalls(checked.calls);
      })}>Show the source chain calls (once)</button>}
      {problems.length > 0 && (
        <Notice tone="error">
          <strong>Do not send these calls.</strong> What the server sent does not match this deposit.
          <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </Notice>
      )}
      {calls && <pre className="summary">{JSON.stringify(calls, null, 2)}</pre>}
      <form className="inline" onSubmit={(e) => {
        e.preventDefault();
        void action.run(hash, async (key) => { await api("fundingSource", { params: { id: intent.intentId }, body: { txHash: hash.trim() }, key }); });
      }}>
        <Field label="Burn transaction hash">{(id) => <input id={id} value={hash} onChange={(e) => setHash(e.target.value)} />}</Field>
        <button type="submit" disabled={action.busy || !/^0x[0-9a-fA-F]{64}$/.test(hash.trim())}>Report it</button>
      </form>
      <Failure error={action.error} what="Bridge" />
    </div>
  );
}

function Intent({ saved, groupId, now, onSign }: { saved: Saved; groupId: string; now: number; onSign: (intent: DepositIntent, cancel?: boolean) => void }) {
  const [done, setDone] = useState(false);
  const status = useResource(`funding:${saved.intentId}`, async (signal) => {
    const result = await api("funding", { params: { id: saved.intentId }, signal });
    if (result.funded) setDone(true);
    return result;
  }, done ? undefined : 10_000);
  // A browser that only followed the id takes the terms from the server, which gives them to the member who made the intent.
  const served = status.data && !status.data.funded ? status.data.intent ?? null : null;
  const elsewhere = served !== null && served.groupId !== groupId;
  const intent = elsewhere ? null : saved.intent ?? served;
  const expired = intent !== null && Date.parse(intent.expiresAt) <= now && !status.data?.funded;
  // Where to send is shown only once the chain shows the intent registered.
  const ready = status.data !== null && status.data.state !== "CREATED";
  return (
    <article className="intent" aria-label={`Deposit ${saved.intentId.slice(0, 8)}`}>
      <h3>{intent ? `${grouped(intent.expectedAtoms)} USDC ${FROM[intent.route]}` : "Deposit"}</h3>
      <p className="muted">Deposit <code>{saved.intentId.slice(0, 16)}…</code></p>
      {elsewhere && <Notice tone="warn">This deposit belongs to another group. Open that group to sign it.</Notice>}
      {!intent && !elsewhere && status.data && !status.data.funded && (
        <Notice tone="warn">The terms of this deposit cannot be read right now, so it cannot be signed here right now. It is read again shortly.</Notice>
      )}
      {intent && (
        <>
          {expired && <Notice tone="warn">This intent has expired. Do not send a transfer to it.</Notice>}
          <Facts items={[
            ["Network", "Stellar testnet"],
            ["Route", intent.route],
            ["Amount", `${usdc(intent.expectedAtoms)} (${intent.expectedAtoms} atoms)`],
            ...(intent.route === "NATIVE" ? [["Vault", <code>{intent.receiver}</code>] as const]
              : ready ? [["Recipient", <code>{intent.receiver}</code>] as const] : [["Recipient", "Shown after your registration is confirmed"] as const]),
            ...(intent.muxId && ready ? [["Mux ID", <code>{intent.muxId}</code>] as const] : []),
            ["Minimum shares (atoms)", <code>{intent.minSharesAtoms}</code>],
            ["Fee", intent.feeAtoms === null ? "Not quoted" : usdc(intent.feeAtoms)],
            ["Mandate hash", <code>{intent.mandateHash}</code>],
            ["Expires", dateTime(intent.expiresAt)],
          ]} />
          {intent.route === "NATIVE" && <VaultAddressWarning use="Deposit" />}
        </>
      )}
      {intent && !expired && status.data && !status.data.funded && (intent.route === "NATIVE" || !ready) && (
        <div className="actions">
          <button type="button" className="primary" onClick={() => onSign(intent)}>
            {intent.route === "NATIVE" ? "Review and sign the deposit" : "Review and register on chain"}
          </button>
        </div>
      )}
      {intent && intent.route !== "NATIVE" && ready && status.data && !status.data.funded && status.data.belowMinimum && (
        <Notice tone="warn">
          <p>This deposit can no longer mint its minimum shares. Cancelling returns what was sent to your own account.</p>
          <button type="button" onClick={() => onSign(intent, true)}>Review and cancel</button>
        </Notice>
      )}
      {intent?.route === "CCTP" && ready && !status.data?.funded && <Bridge intent={intent} expired={expired} />}
      {status.data ? <FundingProgress funding={status.data} /> : <Failure error={status.error} what="Deposit status" />}
      {status.loading && !status.data && <p className="pad muted" role="status">Reading this deposit…</p>}
    </article>
  );
}

export function Funding({ groupId, me }: { groupId: string; me: string }) {
  const store = storageKey(me, groupId);
  const [saved, setSaved] = useState(() => loadSaved(store));
  const [route, setRoute] = useState<Route>("NATIVE");
  const [amount, setAmount] = useState("");
  const [minShares, setMinShares] = useState("");
  const [domain, setDomain] = useState("");
  const [lookup, setLookup] = useState("");
  const create = useAction();
  const now = useNow(5000);
  // The server's own probe of the bridge. Services shows why the list could not be read.
  const services = useResource("capabilities", (signal) => api("capabilities", { signal }), 60_000);
  const bridgeBlocked = services.data?.capabilities.some((c) => c.capability === "funding.cctp" && c.status === "BLOCKED_PROVIDER") ?? false;

  const add = (entry: Saved): void => setSaved((list) => {
    const next = [entry, ...list.filter((s) => s.intentId !== entry.intentId)].slice(0, 10);
    localStorage.setItem(store, JSON.stringify(next));
    return next;
  });

  const atoms = parseDecimal(amount, USDC_DECIMALS);
  const shares = minShares.trim() === "" ? undefined : /^[1-9][0-9]{0,38}$/.test(minShares.trim()) ? minShares.trim() : null;
  const domainValid = route !== "CCTP" || /^(0|[1-9][0-9]{0,8})$/.test(domain);
  const [signing, setSigning] = useState<{ intent: DepositIntent; cancel: boolean } | null>(null);

  if (signing) {
    return (
      <ApprovalReview
        expected={{ kind: signing.cancel ? "CANCEL_INTENT" : signing.intent.route === "NATIVE" ? "DEPOSIT" : "REGISTER_INTENT", groupId, intent: signing.intent }}
        prepare={(key) => api(signing.cancel ? "fundingCancellation" : "fundingOperation", { params: { id: signing.intent.intentId }, body: {}, key })}
        onClose={() => setSigning(null)} />
    );
  }

  const newDeposit = (
    <div className="quiet-head">
      <Section title="New deposit">
        <form className="deposit-form" onSubmit={(e) => {
          e.preventDefault();
          if (!atoms || shares === null || !domainValid) return;
          const body = { route, amountAtoms: atoms.toString(), ...(shares ? { minSharesAtoms: shares } : {}), ...(route === "CCTP" ? { sourceDomain: Number(domain) } : {}) };
          void create.run(body, async (key) => {
            const intent = await api("createDepositIntent", { params: { id: groupId }, body, key });
            add({ intentId: intent.intentId, intent });
          });
        }}>
          <fieldset className="routes">
            <legend>Where the money comes from</legend>
            {FUNDING_ROUTES.map((r) => (
              <label key={r}>
                <input type="radio" name="route" className="sr-only" value={r} checked={route === r} onChange={() => setRoute(r)} />
                <strong>{ROUTE_CARDS[r][0]}</strong>
                <span>{ROUTE_CARDS[r][1]}</span>
              </label>
            ))}
          </fieldset>
          <div className="amount-big">
            <Field label="Amount (testnet USDC)">{(id) => <input id={id} inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
          </div>
          <div className="inline">
            <Field label="Minimum shares (atoms, optional)">{(id) => <input id={id} inputMode="numeric" value={minShares} onChange={(e) => setMinShares(e.target.value)} />}</Field>
            {route === "CCTP" && <Field label="Source domain">{(id) => <input id={id} inputMode="numeric" value={domain} onChange={(e) => setDomain(e.target.value)} />}</Field>}
          </div>
          {amount && !atoms && <Notice tone="error">Enter a positive amount with at most 7 decimals.</Notice>}
          {bridgeBlocked && (
            <Notice tone="warn">
              <strong>Cross-chain (CCTP) deposits are blocked by the provider</strong> (BLOCKED_PROVIDER). Do not burn anything on the source chain now.
            </Notice>
          )}
          <p className="muted">This asks for terms. It moves nothing until you sign or send from your own wallet.</p>
          <Pill type="submit" kind="pri" disabled={create.busy || !atoms || shares === null || !domainValid || (bridgeBlocked && route === "CCTP")}>Get deposit instructions</Pill>
        </form>
        {create.error instanceof ApiFailure && create.error.code === "MANDATE_NOT_OPEN"
          // The server's code for it is the approval screen's; here it means there is nothing to deposit under.
          ? <Notice tone="warn">Nothing can be deposited yet: the group has no mandate in force. One has to be approved and activated under Decisions first.</Notice>
          : <Failure error={create.error} what="Funding" />}
      </Section>
    </div>
  );
  const follow = (
    <Section title="Follow a deposit">
      <form className="inline" onSubmit={(e) => {
        e.preventDefault();
        if (/^[0-9a-f]{64}$/.test(lookup.trim())) add({ intentId: lookup.trim(), intent: null });
        setLookup("");
      }}>
        <Field label="Follow an intent ID">{(id) => <input id={id} placeholder="Paste the ID" value={lookup} onChange={(e) => setLookup(e.target.value)} />}</Field>
        <button type="submit">Follow</button>
      </form>
    </Section>
  );
  return (
    <Columns
      main={<>{newDeposit}{follow}</>}
      side={
        <Section title="Your deposits">
          {saved.length === 0 && <p className="pad muted">No deposits followed in this browser.</p>}
          {saved.map((s) => <Intent key={s.intentId} saved={s} groupId={groupId} now={now} onSign={(intent, cancel = false) => setSigning({ intent, cancel })} />)}
        </Section>
      } />
  );
}
