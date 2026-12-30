/**
 * Decisions: whether the group needs a yes, what it has agreed, and the ways to stop things. Who is in, and paying a
 * former member out, is on Members. What these do is in `useRulesActions.ts`; every word about what rules allow comes from the bytes that are signed.
 */
import { useEffect, useRef, useState } from "react";
import type { Draft } from "../../lib/asset-groups-rules.ts";
import { useRulesFill } from "../../lib/draft-rules.ts";
import { useDraftRead, useDraftRef, type DraftRead } from "../../lib/draft.ts";
import { TYPED_CLEARED, useTypedRules } from "../../lib/draft-typed.ts";
import { BAD_OPTION, useBadOption, useOptionFill, useOptionRead, useOptionRef, type OptionMeta, type OptionRead } from "../../lib/option-rules.ts";
import { NO_AGENT_PIN_MESSAGE } from "../../lib/pins.ts";
import { Notice, Pill, TransactionLine } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { AgreedRows } from "../group/decisions-tab/Figures.tsx";
import { agreedRows, day } from "../group/decisions-tab/plain.ts";
import { PriceWarnings, Prices } from "../group/decisions-tab/Prices.tsx";
import { ProposalCard } from "../group/decisions-tab/ProposalCard.tsx";
import { RulesSheet } from "../group/decisions-tab/RulesSheet.tsx";
import { Signing } from "../group/decisions-tab/Signing.tsx";
import { StopButton, StopSheet } from "../group/decisions-tab/StopSheet.tsx";
import { AddPool } from "../group/pools/AddPool.tsx";
import { SignedHere } from "./Approval.tsx";
import { AssetFailure } from "./parts.tsx";
import { RulesForm } from "./RulesForm.tsx";
import { RulesWords } from "./RulesWords.tsx";
import { useRulesActions, type RulesInput } from "./useRulesActions.ts";

export type { Person } from "./useRulesActions.ts";

/** Said to everybody who reads the rules, and again to somebody about to leave a person out. */
export const LEFT_OUT_WORDS = "Removing someone means new rules. A member who holds shares must sign them too. A member with no shares can be removed without signing, including right after the first rules before anyone deposits, and only the remaining members can add them back.";

const NOTHING_READ: DraftRead = { state: "none" };
const NO_OPTION_READ: OptionRead = { state: "none" };

/** What was done about a card's draft: the form opened filled from it, it could not be opened, or that is over. */
interface FromCard { ref: string; state: "open" | "refused" | "over"; why?: string }
interface FromOption { nonce: number; state: "open" | "refused" | "over"; why?: string }

export function Rules({ termsError, ...input }: RulesInput & { termsError: unknown }) {
  const { where, terms, holders, now } = input;
  const { groupId, group } = where;
  const {
    mode, approval, active, proposal, inForce, proposed, nameOf, named, missingAgent, editing, setEditing,
    inRules, mustSign, holderVote, mine, gone, editMembers, moved, mayStartFirst,
    pause, revokeAgent, signProposal, proposeEdited, proposeFirst,
    activation, activationBlock, activated, activateProposal,
  } = useRulesActions(input);
  const [stopping, setStopping] = useState(false);
  const expired = !!proposal && Date.parse(proposal.approvalDeadline) <= now;
  const open = !!proposal && !expired;

  /*
   * A card's draft opens the form only where the person could open it by hand, and once. Without rules in force this
   * page is drawn for a moment before getting started takes its place, so the draft is left for that to read.
   */
  const draftRef = useDraftRef();
  const read = useDraftRead(terms?.active ? draftRef : null);
  const [card, setCard] = useState<FromCard | null>(null);
  const optionToken = useOptionRef();
  const optionRead = useOptionRead(!draftRef && terms ? optionToken : null);
  const [optionCard, setOptionCard] = useState<FromOption | null>(null);
  const [kept, setKept] = useState<Draft>();
  /* What was typed stays for this tab, so that a reload does not lose it. */
  const byHand = useRef(false);
  const [option, setOption] = useState<OptionMeta>();
  /** Moved to start the form afresh when what it held stopped counting. */
  const [form, setForm] = useState(0);
  const letGo = () => { byHand.current = false; setKept(undefined); setOption(undefined); };
  const typed = useTypedRules(groupId, where.member, terms ? terms.active?.hash ?? "none" : null, () => { letGo(); setForm((n) => n + 1); });
  const known = !!active && input.people.length > 0;
  const optionKnown = !!terms && input.people.length > 0;
  const badOption = useBadOption(optionKnown);
  useEffect(() => {
    if (!draftRef || !known || card?.ref === draftRef) return;
    const may = inRules && !open && !!editMembers;
    setCard(may ? { ref: draftRef, state: "open" } : {
      ref: draftRef, state: "refused",
      why: open ? "Rules are already waiting to be signed, so the form was not opened." : "These rules cannot be changed from here, so the form was not opened.",
    });
    if (may) setEditing(true);
  }, [draftRef, known]);
  useEffect(() => {
    if (draftRef || !optionToken || !optionKnown || optionCard?.nonce === optionToken.nonce) return;
    const may = active ? (inRules && !open && !!editMembers) : (!proposal && mayStartFirst);
    setOptionCard(may ? { nonce: optionToken.nonce, state: "open" } : {
      nonce: optionToken.nonce, state: "refused",
      why: open ? "Rules are already waiting to be signed, so the form was not opened." : "These rules cannot be changed from here, so the form was not opened.",
    });
    if (may) setEditing(true);
  }, [draftRef, optionToken, optionKnown, active, inRules, open, editMembers, proposal, mayStartFirst, optionCard]);
  /* Once, when it is known who may edit: the form opens again holding what was typed. */
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current || !terms || !input.people.length) return;
    looked.current = true;
    const found = typed.read();
    if (!found || !(active ? inRules && !open && !!editMembers : !proposal && mayStartFirst)) return;
    byHand.current = true;
    setKept(found.draft);
    setOption(found.option);
    // As typed just now: a card or an option that arrives asks before it changes anything.
    fill.touched();
    optionFill.touched();
    setEditing(true);
  }, [terms, input.people.length]);
  const filling = card?.state === "open" && card.ref === draftRef;
  const optionFilling = !filling && optionCard?.state === "open" && optionCard.nonce === optionToken?.nonce;
  const fill = useRulesFill({ read: filling ? read : NOTHING_READ, groupId, mode, from: active, now, put: setKept });
  const optionFill = useOptionFill({ read: optionFilling ? optionRead : NO_OPTION_READ, groupId, mode, from: active, now, put: setKept });
  /* The server said no to the press: the form this link opened goes again, unless something is in it, and the reason is
     said on the page. */
  const no = optionFilling && optionRead.state === "read" && !optionRead.pressed.ok ? optionRead.pressed.sentence : null;
  useEffect(() => {
    if (no === null || kept) return;
    setOptionCard((c) => c && { ...c, state: "refused" });
    optionFill.reset();
    setEditing(false);
  }, [no]);
  useEffect(() => { if (optionFill.asked.filled) setOption(optionFill.asked.filled); }, [optionFill.asked.filled]);
  useEffect(() => { if (byHand.current && kept) typed.keep(kept, option); }, [kept, option]);
  const close = () => {
    setEditing(false);
    setCard((c) => c && { ...c, state: "over" });
    setOptionCard((c) => c && { ...c, state: "over" });
    optionFill.reset();
    // What was typed stays until it is sent or given up, so that backing out of the approval loses nothing.
    if (!byHand.current) letGo();
  };
  const discard = () => { typed.drop(); letGo(); close(); };
  const clearedNote = typed.cleared && <Notice tone="warn"><p role="status">{TYPED_CLEARED}</p></Notice>;

  if (editing && editMembers && !approval) {
    return (
      <>
        {clearedNote}
        <RulesForm key={form} mode={mode} from={active} moved={moved} pricedDeployed={group.pricedDepositDeployed} onCancel={discard}
          title={active ? "Change the rules" : "The first rules"}
          onPropose={(edited, filled) => { close(); proposeEdited(edited, filled); }}
          {...(filling ? { asked: fill.asked } : {})}
          {...(optionFilling ? { optionAsked: optionFill.asked } : option ? { optionAsked: { note: { state: "filled" as const }, filled: option } } : {})}
          {...(kept ? { draft: kept } : {})}
          onDraft={(next: Draft) => { if (filling) fill.touched(); optionFill.touched(); byHand.current = true; setKept(next); }} />
      </>
    );
  }
  const rows = inForce.params ? agreedRows(inForce.params) : null;
  const paused = !!active?.paused;
  const stopped = !!active?.agentRevoked;
  /** Rules that would have added a pool and ran out of time: the way to ask again stands on their card. */
  const ranOut = expired && !!active && !!proposal?.pools.some((p) => !active.pools.some((o) => o.pool === p.pool && o.asset === p.asset));
  const addPool = active && inRules && !open && editMembers && !paused && !stopped
    ? <AddPool groupId={groupId} active={active} now={now} again={ranOut} onPropose={proposeEdited} /> : null;

  return (
    <div className="decide">
      {missingAgent && <Notice tone="warn">{NO_AGENT_PIN_MESSAGE}</Notice>}
      <AssetFailure error={termsError} what="The group's rules" />
      {terms && !(terms.vault?.matchesRegistry) && <PriceWarnings vault={terms.vault} />}
      {!terms && !termsError && <p className="muted" role="status">Reading the rules…</p>}
      {card?.state === "refused" && card.ref === draftRef && (
        <Notice tone="warn">
          <p role="status">{card.why}</p>
          {read.state === "read" && read.draft.status === "GONE" && <p>{read.draft.sentence}</p>}
        </Notice>
      )}
      {optionCard?.state === "refused" && optionCard.nonce === optionToken?.nonce && (
        <Notice tone="warn">
          {optionCard.why && <p role="status">{optionCard.why}</p>}
          {optionRead.state === "read" && !optionRead.pressed.ok && <p {...(optionCard.why ? {} : { role: "status" })}>{optionRead.pressed.sentence}</p>}
        </Notice>
      )}

      {clearedNote}
      {badOption && <Notice tone="warn"><p role="status">{BAD_OPTION}</p></Notice>}

      {proposal && (
        <ProposalCard proposal={proposal} before={inForce.params} first={!active} params={proposed.params} unreadable={proposed.unreadable} me={where.member}
          holders={holders} nameOf={nameOf} named={named} now={now} canSign={mustSign || holderVote} onSign={signProposal}
          again={ranOut ? addPool : undefined} onStart={() => activateProposal(proposal)} starting={activation.busy} block={activationBlock} startError={activation.error} />
      )}
      {activated && <TransactionLine transaction={activated} title="New rules" />}

      {!proposal && active && (
        <section className="decide-quiet"><Icon name="check" size={26} /><h2>Nothing needs you</h2></section>
      )}

      {terms && !active && !proposal && (
        <section className="decide-card" aria-label="No rules yet">
          <h2>No rules yet</h2>
          <p>Money can be added once the members have signed rules. The first rules let the agent do nothing with it.</p>
          <p className="muted">The first rules list the group&apos;s founders, and each of them has to sign. Anyone who joined afterwards is added by new rules once these are in force.</p>
          {gone > 0 && <Notice tone="warn">{gone === 1 ? "One founder is" : `${gone} founders are`} no longer in this group, so the first rules cannot be signed. Nothing has been added to it: start another group.</Notice>}
          {!mine && <p className="muted">You are not one of its members with an account.</p>}
          <div className="decide-acts">
            <Pill kind="pri" disabled={!mayStartFirst} onClick={proposeFirst}>Propose the first rules</Pill>
            <Pill kind="sur" disabled={!mayStartFirst} onClick={() => setEditing(true)}>Choose what the agent may do</Pill>
          </div>
        </section>
      )}

      {(active || !terms) && (
        <section className="decide-agreed" aria-labelledby="agreed">
          <div className="decide-cap">
            <h2 id="agreed">What we agreed</h2>
            {inRules && !open && editMembers && <button type="button" className="decide-link" aria-label="Change the rules" onClick={() => setEditing(true)}>Change</button>}
          </div>
          {inForce.unreadable && <Notice tone="error">The rules in force cannot be read from the bytes that were signed.</Notice>}
          <AgreedRows rows={rows} reading={!terms && !termsError} />
          {paused && <Notice tone="warn">The group is paused.</Notice>}
          {stopped && <Notice tone="warn">The agent is stopped.</Notice>}
          {!ranOut && addPool}
        </section>
      )}

      <div className="decide-foot">
        <span className="muted">
          {active && `Rules in force, version ${active.version}. ${Date.parse(active.expiresAt) <= now ? "Ended" : "Ends"} ${day(Date.parse(active.expiresAt))}.`}
        </span>
        <StopButton paused={paused} stopped={stopped} onOpen={() => setStopping(true)} />
      </div>

      {terms && (
        <div className="decide-every">
          <RulesSheet label={!active ? "Where prices come from" : proposal ? "Read the rules in force" : "Read every rule"}>
            {inForce.params && active && <RulesWords params={inForce.params} written={active.termsText} nameOf={named} now={now} />}
            <Prices vault={terms.vault} />
            {active && <p className="muted">{LEFT_OUT_WORDS}</p>}
            {active && <p className="decide-ref">Rules reference <code>{active.hash}</code></p>}
          </RulesSheet>
        </div>
      )}

      <SignedHere groupId={groupId} />
      {stopping && <StopSheet member={where.member} paused={paused} stopped={stopped} onPause={pause} onStop={revokeAgent} onClose={() => setStopping(false)} />}
      <Signing approval={approval} />
    </div>
  );
}
