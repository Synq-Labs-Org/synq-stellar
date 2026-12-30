/**
 * USDC from another chain straight into a one-coin group: which chain, how much, then the passkey, which signs which
 * receiving contract may join the vault, how much and for at least how many shares. Only then is a wallet asked to
 * send; the rest is carried on by FromChain.tsx. If the money cannot join it goes to the member's own account.
 */
import { useRef, useState, type FormEvent } from "react";
import type { AssetGroupDto, AssetTermsView } from "@sync-stellar/schemas";
import { grouped } from "../../lib/amount.ts";
import { api, ApiFailure } from "../../lib/api.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { atLeast, shareCount } from "../../lib/asset-groups.ts";
import { chainByDomain } from "../../lib/chains.ts";
import { amountAtoms, readKept, Stopped, takeGroupCalls } from "../../lib/fromChain.ts";
import { checkIntent, Differs, type CheckedIntent } from "../../lib/groupChain.ts";
import { useResource } from "../../lib/hooks.ts";
import { useOnline } from "../../lib/online.ts";
import { passkeyError, signDigest } from "../../lib/signing.ts";
import { Facts, Failure, Field, Notice, Pill } from "../../ui/components.tsx";
import { FromChain } from "./FromChain.tsx";
import { Amount, ChainList, fullName, shortName, usuallyFirst, Waiting, inOrder } from "./parts.tsx";
import { useFromChain } from "./useFromChain.ts";
import { STOPPED, WOKEN } from "./words.ts";
import "../../styles/from-chain.css";

/** How often, and for how long, the calls are asked for while the signature settles on the ledger. */
export interface Settling { everyMs: number; tries: number }
const SETTLING: Settling = { everyMs: 3000, tries: 30 };

export interface GroupFromChainProps {
  groupId: string;
  name: string;
  group: AssetGroupDto;
  /** The reader's own account. */
  member: string;
  /** The group's signed rules; null while there are none. */
  rules: AssetTermsView["active"] | null;
  now: number;
  onClose: () => void;
  settling?: Settling;
}

function closedBecause(p: GroupFromChainProps): string | null {
  const { group, rules, now, member } = p;
  if (!group.newDepositsEnabled) return "New deposits are switched off for these groups at the moment. Leaving still works.";
  if (group.status !== "READY") return "The group is still being set up.";
  if (!rules) return "Nothing can be added until the group's rules are signed.";
  if (rules.paused) return "The group is paused, so nothing can be added. Leaving still works.";
  if (Date.parse(rules.expiresAt) <= now) return "The group's rules have expired. New rules must be signed first. Leaving still works.";
  if (!rules.members.some((m) => m.address === member)) return "You are not in the group's signed rules yet.";
  return null;
}

export function GroupFromChain(props: GroupFromChainProps) {
  const { member, name, onClose } = props;
  const state = useFromChain(member || null);
  // One transfer at a time: what is open is shown, whatever it is.
  if (state.current.kind !== "none") return <FromChain account={member} confirmed state={state} onClose={onClose} />;
  if (state.loading) return <p className="muted" role="status">Reading…</p>;
  const closed = closedBecause(props);
  if (closed) return <Notice tone="warn">{closed}</Notice>;
  if (!state.sources.length) return <><p>Adding from another chain is not available just now.</p><Failure error={state.failed} what="Your transfers" /></>;
  return <Start {...props} sources={state.sources} title={`Into ${name}`} reload={state.reload} />;
}

function Start({ groupId, name, group, member, rules, settling = SETTLING, sources, title, reload }: GroupFromChainProps & {
  sources: ReturnType<typeof useFromChain>["sources"]; title: string; reload: () => void;
}) {
  const offered = inOrder(sources.filter((s) => chainByDomain(s.sourceDomain)?.usdc === s.sourceToken.toLowerCase() && chainByDomain(s.sourceDomain)?.chainId === s.chainId), (s) => s.sourceDomain);
  const [picked, setPicked] = useState<number | null>(null);
  const [going, setGoing] = useState<number | null>(null);
  const [text, setText] = useState("");
  const [review, setReview] = useState<string | null>(null);
  const [stage, setStage] = useState<"idle" | "passkey" | "network">("idle");
  const [problem, setProblem] = useState<{ problems: string[] } | { words: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const busy = useRef(false);
  // What was checked before the passkey was asked, and the key of that attempt, for a second try of the same one.
  const attempt = useRef<{ of: string; key: string; checked: CheckedIntent | null }>({ of: "", key: "", checked: null });
  const online = useOnline();

  const source = offered.find((s) => s.sourceDomain === going) ?? (offered.length === 1 ? offered[0]! : null);
  const atoms = review;
  const preview = useResource(`chain-preview:${groupId}:${atoms}`,
    async (signal) => (atoms ? assetApi("assetDepositPreview", { params: { id: groupId }, query: { asset: "USDC", amountAtoms: atoms }, signal }) : null), 20_000);
  const minShares = preview.data ? atLeast(BigInt(preview.data.sharesAtoms)) : null;

  if (!offered.length) return <Notice tone="error"><strong>Do not send anything.</strong> The server offers a chain this page cannot check.</Notice>;
  const offline = !online && <Notice tone="warn">You are offline. Nothing is sent from here until you are back.</Notice>;

  if (!source) {
    const choice = offered.find((s) => s.sourceDomain === picked) ?? offered[0]!;
    return (
      <>{offline}<ChainList title="From which chain?" action="Continue" picked={choice.sourceDomain}
        chains={offered.map((s) => ({ domain: s.sourceDomain, says: usuallyFirst(s.minutes * 60) }))}
        onPick={setPicked} onGo={() => setGoing(choice.sourceDomain)} /></>
    );
  }

  if (!atoms) {
    const typed = amountAtoms(text);
    const submit = (event: FormEvent) => {
      event.preventDefault();
      if (typed && online) setReview(typed);
    };
    return (
      <div className="chain-step">
        {offline}
        <h3>How much?</h3>
        <form className="send-form chain-form" onSubmit={submit} noValidate>
          <div className="amount-hero">
            <Field label="USDC" hint={`USDC on ${shortName(source.sourceDomain)}`}>{(id) => (
              <input id={id} value={text} inputMode="decimal" autoComplete="off" placeholder="0" aria-invalid={text !== "" && !typed}
                onChange={(e) => setText(e.target.value.replace(",", "."))} />
            )}</Field>
          </div>
          {text !== "" && !typed && <p className="bad">Use a number above 0 with at most 6 decimals.</p>}
          <Pill kind="pri" type="submit" disabled={!typed || !online}>Continue</Pill>
          {offered.length > 1 && <button type="button" className="link" onClick={() => setGoing(null)}>Change the chain</button>}
        </form>
      </div>
    );
  }

  const join = async () => {
    if (busy.current || !online || !rules || minShares === null) return;
    busy.current = true;
    setProblem(null);
    setError(null);
    setStage("passkey");
    try {
      if (readKept(member) !== null) throw new Stopped("BUSY");
      const of = `${source.sourceDomain}:${atoms}:${minShares}:${rules.hash}`;
      if (attempt.current.of !== of) attempt.current = { of, key: crypto.randomUUID(), checked: null };
      const held = attempt.current;
      const arrival = await api("groupArrival", {
        params: { id: groupId }, key: held.key,
        body: { sourceDomain: source.sourceDomain, sourceToken: source.sourceToken, amountAtoms: atoms, minSharesAtoms: String(minShares) },
      });
      if (arrival.operation) {
        const terms = { groupId, group, member, amountAtoms: BigInt(atoms), minShares, rulesHash: rules.hash };
        held.checked = await checkIntent(arrival, terms);
        const signature = await signDigest(held.checked.digest, held.checked.rpId, held.checked.credentialId);
        setStage("network");
        try {
          await api("submitSignature", { params: { id: arrival.operation.operationId }, body: signature, key: crypto.randomUUID() });
        } catch (failure) {
          // Refused: nothing was registered. Anything else may have gone out, and asking for the calls finds out.
          if (failure instanceof ApiFailure && failure.refused) throw failure;
        }
      }
      // Signed in this visit, or nothing goes on: the calls are read against what this browser saw signed.
      const checked = held.checked;
      if (!checked || checked.receiver !== arrival.receiver) throw new Differs(["This request was not signed here. Change the amount and start again."]);
      setStage("network");
      await takeGroupCalls(member, arrival.id, atoms, source.sourceDomain, {
        groupId, name, receiver: checked.receiver, claimId: checked.claimId, expiresAt: checked.expiresAt,
      }, async () => {
        for (let i = 1; ; i++) {
          try {
            return await api("arrivalBurn", { params: { id: arrival.id }, body: {}, key: crypto.randomUUID() });
          } catch (failure) {
            // Not on the ledger yet. Asked again for a while, and nothing has been sent by then.
            if (!(failure instanceof ApiFailure && failure.code === "CAPABILITY_UNAVAILABLE") || i >= settling.tries) throw failure;
            await new Promise((done) => setTimeout(done, settling.everyMs));
          }
        }
      });
      reload();
    } catch (failure) {
      const passkey = passkeyError(failure);
      if (failure instanceof Differs) setProblem({ problems: failure.problems });
      else if (failure instanceof Stopped) setProblem(failure.why === "DIFFERS" ? { problems: [...failure.problems] } : { words: STOPPED[failure.why] });
      else if (passkey) setProblem({ words: passkey });
      // The wake sheet has opened over this one. Nothing was registered and no wallet was asked.
      else if (failure instanceof ApiFailure && failure.code === "RESTORE_NEEDED") setProblem({ words: WOKEN });
      else setError(failure);
    } finally {
      busy.current = false;
      setStage("idle");
    }
  };

  return (
    <div className="chain-step">
      {offline}
      <h3>{title}</h3>
      <Amount atoms={atoms} />
      <Facts items={[
        ["From", fullName(source.sourceDomain)],
        ["Fee to bridge", "None"],
        ["Takes", usuallyFirst(source.minutes * 60)],
        ["Lowest number of shares you accept", minShares === null ? (preview.error ? "Not known" : "…") : shareCount(minShares)],
      ]} />
      {/* The vault takes no smaller first money; said before anything is signed. */}
      {preview.error instanceof ApiFailure && preview.error.field === "BadAmount"
        ? <Notice tone="warn">The first money into a group must be at least 1 USDC.</Notice>
        : <Failure error={preview.error} what="The number of shares" />}
      {problem && ("problems" in problem
        ? <Notice tone="error"><strong>Nothing was signed or sent.</strong><ul>{problem.problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>
        : <Notice tone="warn">{problem.words}</Notice>)}
      <Failure error={error} what="Adding from another chain" />
      <p className="chain-note">If it can't join, it goes to your own account.</p>
      {stage === "idle"
        ? <Pill kind="pri" disabled={!online || minShares === null || minShares <= 0n} onClick={() => void join()}>Add {grouped(atoms)} with passkey</Pill>
        : <Waiting says={stage === "passkey" ? "Confirm with your passkey." : "Recording it. Your wallet is asked next."} button={stage === "passkey" ? "Waiting for your passkey" : "Waiting for the network"} />}
      {stage === "idle" && <button type="button" className="link" onClick={() => { setReview(null); setProblem(null); setError(null); }}>Change the amount</button>}
    </div>
  );
}
