/**
 * Joining a group under a private address, one step at a time: the address, the group letting it in, the money. A reload
 * looks again, so closing this is safe.
 */
import { useState } from "react";
import { keepChatWords } from "../chat-words.ts";
import { useGroupIn, type Private } from "../../../lib/private/hooks.ts";
import { dateTime } from "../../../lib/network.ts";
import { useNow } from "../../../lib/hooks.ts";
import { RulesWords, useSignedTerms } from "../../asset-groups/RulesWords.tsx";
import { Note, Press, Steps } from "../parts/Bits.tsx";
import { Move } from "../parts/Move.tsx";
import { useOnce } from "../parts/use-once.ts";
import { amountWords, shortAddress } from "../format.ts";
import { go, PRIVATE } from "../route.ts";
import { failure } from "../words.ts";
import { useGroupEnd, type GroupFacts } from "./GroupData.tsx";

const PROPOSE_WORDS = "I switched to a private address for this group. Can you propose new rules that name it? Open Decisions, then Change the rules.";
/** What cannot be done between the switch and the new rules. */
const UNTIL = "Until new rules are in force you can't pause, stop the agent, propose or add money here.";

export function GroupJoining({ wallet, groupId, facts }: { wallet: Private; groupId: string; facts: GroupFacts }) {
  const { action, confirmMember, approveRules, dismiss } = useGroupIn(wallet, groupId);
  const [busy, run] = useOnce();
  const end = useGroupEnd(groupId, facts.name, "out");
  const [stopping, setStopping] = useState(false);
  if (!action) return null;
  const { step } = action;
  const terms = facts.terms.data;
  const sum = amountWords(action.amount, 1);
  const trouble = action.error && action.error.code !== "SIGN_CANCELLED" ? failure(action.error) : null;
  const said = action.error ? failure(action.error) : null;
  const stop = () => run(async () => { await dismiss(); go(PRIVATE); });

  if (step === "NEEDS_MEMBER_PASSKEY") {
    return (
      <Move end={end} title="A new address for this group" step="confirm" warn={!!said}
        line={said ? `${said.title}. ${said.line}` : "The group and Sync know it's you. Outsiders see an address they don't know."}
        actions={<>
          <Press disabled={busy} onClick={() => run(confirmMember)}>Confirm with passkey</Press>
          <Press kind="plain" disabled={busy} onClick={stop}>Cancel</Press>
        </>}>
        {action.replacesRules && <Note warn>The group's rules name your usual account. {UNTIL} Another member has to propose them.</Note>}
        {!action.replacesRules && !!terms?.active && <Note>The members have to approve new rules that name it.</Note>}
      </Move>
    );
  }
  if (step === "NEEDS_RULES_APPROVAL") {
    return <Approve facts={facts} end={end} hash={action.rulesHash} busy={busy} error={said ? `${said.title}. ${said.line}` : null}
      onApprove={(hash) => run(() => approveRules(hash))} />;
  }

  const inActive = !!terms?.active?.members.some((m) => m.address === action.address);
  const at = step === "PREPARING" || step === "OPENING_ADDRESS" ? 0
    : step === "FUNDING" || step === "DEPOSITING" || (["CONFIRMING", "SENDING", "UNANSWERED"].includes(step) && inActive) ? 2 : 1;
  const proposal = terms?.proposal;
  // Before a group is set up there are no terms to read at all: the server refuses, which is not the same as loading.
  const first = !terms?.active && !facts.terms.loading;
  const waiting = step === "WAITING_FOR_RULES";
  const approvals = proposal ? `${proposal.members.filter((m) => m.approved).length} of ${proposal.members.length}` : undefined;
  const small = at === 2 ? "Sending it there" : waiting ? (terms?.active ? "New rules needed" : "In the first rules")
    : step === "WAITING_FOR_APPROVALS" ? approvals : step === "WAITING_FOR_ACTIVATION" ? "To be started" : undefined;
  const line = trouble ? `${trouble.title}. Still checking.`
    : waiting && terms?.active ? "Another member has to propose new rules that name your new address."
      : waiting && first ? "Your private address is set. The group's first rules will name it."
        : step === "WAITING_FOR_APPROVALS" ? "Waiting for the other members to approve the rules."
        : step === "WAITING_FOR_ACTIVATION" ? "Everyone has signed. A member starts the new rules on the group's Decisions page."
          : at === 2 ? `Adding ${sum}.` : "A new address is made for you.";
  const resting = waiting || step === "WAITING_FOR_APPROVALS" || step === "WAITING_FOR_ACTIVATION";
  return (
    <Move end={end} title="Joining" step="joining" busy={!resting} line={line} warn={!!trouble}
      actions={<>
        {waiting && terms?.active && <Press onClick={() => { keepChatWords(groupId, PROPOSE_WORDS); go(`#/g/${groupId}/chat`); }}>Ask in the group chat</Press>}
        {waiting && first && <Press onClick={() => go(`#/g/${groupId}/vault`)}>Go to the group</Press>}
        {step === "WAITING_FOR_ACTIVATION" && <Press onClick={() => go(`#/g/${groupId}/mandate`)}>Go to Decisions</Press>}
        <Press kind={waiting || step === "WAITING_FOR_ACTIVATION" ? "ghost" : "pri"} onClick={() => go(PRIVATE)}>Close</Press>
        {resting && (stopping
          ? <Press kind="plain" disabled={busy} onClick={stop}>Yes, stop. No money moves.</Press>
          : <Press kind="plain" onClick={() => setStopping(true)}>Stop adding</Press>)}
      </>}>
      <Steps names={["New address", "The group lets it in", "Money added"]} at={at} small={small} />
      {resting && action.replacesRules && !inActive && <Note>{UNTIL}</Note>}
      {stopping && <Note>The group keeps your new address.</Note>}
    </Move>
  );
}

/** The proposed rules as the app shows any rules, read from the signed bytes and checked against their hash. */
function Approve({ facts, end, hash, busy, error, onApprove }: {
  facts: GroupFacts; end: ReturnType<typeof useGroupEnd>; hash: string | undefined; busy: boolean; error: string | null; onApprove: (hash: string) => void;
}) {
  const proposal = facts.terms.data?.proposal ?? null;
  const match = proposal && proposal.hash === hash ? proposal : null;
  const signed = useSignedTerms(match);
  const now = useNow(15_000);
  const nameOf = (address: string): string => facts.members.find((m) => m.smartAccount === address)?.displayName ?? shortAddress(address);
  return (
    <Move end={end} title="Approve the new rules" step="rules" warn={!!error}
      line={error ?? (match ? `They name your new address. Open until ${dateTime(match.approvalDeadline)}.` : "They name your new address.")}
      actions={<>
        <Press disabled={busy || !signed.params} onClick={() => onApprove(hash!)}>Approve these rules</Press>
        <Press kind="plain" onClick={() => go(PRIVATE)}>Not now</Press>
      </>}>
      {signed.params && match ? <div className="pv-rules"><RulesWords params={signed.params} written={match.termsText} nameOf={nameOf} now={now} /></div>
        : signed.unreadable ? <Note warn>These rules can't be read here, so they can't be approved.</Note>
          : <p className="pv-note" role="status"><span>Reading the rules…</span></p>}
    </Move>
  );
}
