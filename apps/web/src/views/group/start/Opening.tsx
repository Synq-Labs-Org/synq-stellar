/**
 * From "set up" to "open": choosing the first rules, proposing them, everyone's signature and the last step. Everything
 * signed goes through `useRulesActions` and `ApprovalSheet`. This component holds the open approval, so it stays mounted
 * while the sheet is open, whatever step is under it.
 */
import { useEffect, useRef, useState } from "react";
import type { AssetGroupDto, OperationKind } from "@sync-stellar/schemas";
import { assetApi } from "../../../lib/asset-groups-api.ts";
import { coinsOf, type Mode } from "../../../lib/asset-groups.ts";
import type { Edited, Draft } from "../../../lib/asset-groups-rules.ts";
import { draftFrom, waitingWords } from "../../../lib/asset-groups-rules.ts";
import type { Where } from "../../../lib/asset-groups-operation.ts";
import { useNow } from "../../../lib/hooks.ts";
import { dateTime } from "../../../lib/network.ts";
import { useOnline } from "../../../lib/online.ts";
import { track, useOperations } from "../../../lib/operations.ts";
import { NO_AGENT_PIN_MESSAGE } from "../../../lib/pins.ts";
import { Notice, Pill, TransactionLine } from "../../../ui/components.tsx";
import { Icon } from "../../../ui/icons.tsx";
import { ApprovalSheet } from "../../asset-groups/ApprovalSheet.tsx";
import { proposesOf } from "../../private/member-signing.ts";
import { AssetFailure } from "../../asset-groups/parts.tsx";
import { RulesForm } from "../../asset-groups/RulesForm.tsx";
import { useTypedRules } from "../../../lib/draft-typed.ts";
import { RulesWords } from "../../asset-groups/RulesWords.tsx";
import { useRulesActions } from "../../asset-groups/useRulesActions.ts";
import { useRulesFill } from "../../../lib/draft-rules.ts";
import { forgetDraftRef, useDraftRead, useDraftRef, type DraftRead } from "../../../lib/draft.ts";
import { Sheet } from "../../../ui/Sheet.tsx";
import { useGroupPage } from "../context.ts";
import { useGroupReads } from "../reads.tsx";
import { useGroupStage } from "../stage.ts";
import { AgentStep, LEND, lendTerms, type Choice, type Lend } from "./agent.tsx";
import { Faces, type Face } from "./faces.tsx";
import { Overlay, StartOrb, Title, useStep, type Step } from "./flow.tsx";
import { EveryProposed, PoolNotes, RuleList } from "./lines.tsx";
import { useKnownPools, usePoolCode } from "./pools.ts";
import type { SetUpState } from "./setUp.ts";
import { TabStart, type Figure } from "./tab.tsx";
import { ThrowAwayOffer, ThrowAwaySheet } from "./ThrowAway.tsx";
import { ON_ITS_WAY, onWayLine, proposedHash, useSentProposal, Watch } from "./sent.tsx";
import { shownOf, shownOfParams } from "./words.ts";

/** "Setting up", and after a while, or when nothing is on its way, the way to look again. */
export function MakingStep({ slow, busy, onCheck, error }: { slow: boolean; busy: boolean; onCheck: () => void; error: unknown }) {
  const { groupId, asset, choice } = useGroupPage();
  const online = useOnline();
  const mode = (asset.group?.mode as Mode | null | undefined) ?? choice?.mode ?? null;
  const late = slow || !busy;
  return (
    <>
      <StartOrb groupId={groupId} mode={mode} size="l" />
      <Title>{late ? "This is taking longer" : "Setting up"}</Title>
      <p className="start-line" role="status">{late ? "Nothing is lost. Look again in a moment." : "If you leave, it picks up from here."}</p>
      <AssetFailure error={error} what="Setting up the group" />
      {!busy && <Pill kind="pri" disabled={!online} onClick={onCheck}>Check again</Pill>}
    </>
  );
}

const NOTHING_READ: DraftRead = { state: "none" };

export function Opening({ group, setup, strip, onSheet }: {
  group: AssetGroupDto; setup: SetUpState; strip: boolean; onSheet?: ((open: boolean) => void) | undefined;
}) {
  const { groupId, tab, me, members, names, isCreator } = useGroupPage();
  const { terms, balances, holders, reload } = useGroupReads();
  const stage = useGroupStage();
  const now = useNow(15_000);
  const online = useOnline();
  const { step, go, close } = useStep(groupId, tab);
  const mode = group.mode as Mode;
  const member = members.find((m) => m.userId === me)?.smartAccount ?? "";
  const where: Where = { groupId, group, member };
  const actions = useRulesActions({ where, people: members, terms: terms.data, holders: holders.data, names, now, onChanged: reload });
  const { proposal, approval, activation, activationBlock, activated, mustSign } = actions;
  const maker = members.find((m) => m.role === "CREATOR");
  const makerName = maker ? <bdi>{names(maker.userId)}</bdi> : "Its maker";

  /* What the maker chose, kept while going back and forth. */
  const [choice, setChoice] = useState<Choice>("nothing");
  const [lend, setLend] = useState<Lend>(LEND);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(null));
  const [custom, setCustom] = useState<Edited | null>(null);
  /** A figure in `custom` is as it was written in a message. */
  const [customFilled, setCustomFilled] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [rulesOpen, setRulesOpen] = useState(false);
  /** The proposal that was on the screen when "Throw these rules away" was pressed. */
  const [throwing, setThrowing] = useState<string | null>(null);
  const pools = useKnownPools(groupId, stage.phase !== "setting-up" && step !== null && coinsOf(mode).includes("USDC"));

  const expired = !!proposal && Date.parse(proposal.approvalDeadline) <= now;
  const sentProposal = useSentProposal(groupId, { listed: proposal?.hash ?? null, active: !!actions.active, now });
  // Only where a proposal would be made anew: another listed proposal can still be read and signed meanwhile.
  const onWay = stage.phase === "no-rules" || ((stage.phase === "signing" || stage.phase === "signed") && expired) ? sentProposal.onWay : null;
  useEffect(() => {
    if (!sentProposal.onWay) return;
    const timer = setInterval(reload, 4000);
    return () => clearInterval(timer);
  }, [sentProposal.onWay?.operationId]);
  const prepared = useRef<{ operationId: string; hash: string } | null>(null);

  /* Propose, then sign: the second approval opens by itself once the proposal is listed, with the passkey still to be pressed. */
  const operations = useOperations(groupId);
  const before = useRef(new Set<string>());
  const [next, setNext] = useState<"none" | "sign" | "signing">("none");
  const [said, setSaid] = useState("");
  const opening = () => { before.current = new Set(operations.map((o) => o.operationId)); setSaid(""); };
  const sign = (second = false) => { opening(); setNext(second ? "signing" : "none"); actions.signProposal(); };
  const closeApproval = () => {
    if (!approval) return;
    const sent = operations.some((o) => o.subject === approval.title && !before.current.has(o.operationId));
    if (approval.intent.kind === "PROPOSE") {
      if (sent) { if (prepared.current) sentProposal.note(prepared.current); setNext("sign"); go("wait"); }
      else setSaid("Nothing was proposed.");
    } else if (approval.intent.kind === "APPROVE" && !sent) setSaid("Not signed. Nothing changed.");
    approval.onClose();
  };
  useEffect(() => {
    // Only ever for the very proposal made here: any other one is shown to be read first.
    if (next === "sign" && proposal && proposal.hash === sentProposal.mine && !expired && mustSign && !approval && step !== null) sign(true);
  }, [next, proposal?.hash, mustSign, !approval]);

  // Somebody else's proposal that arrives while one of rules is about to be signed: said before the passkey, since
  // proposing replaces it. `told` is the last proposal the member has been told of, or saw when the sheet opened.
  const proposing = approval?.intent.kind === "PROPOSE";
  const told = useRef<string | null>(null);
  const seen = useRef<string | null>(null);
  if (!proposing) seen.current = told.current = proposal?.hash ?? null;
  const replacing = (p: NonNullable<typeof proposal>) => {
    const count = p.members.filter((m) => m.approved).length;
    return `Somebody else has proposed rules meanwhile. Proposing yours would replace theirs and drop ${count} ${count === 1 ? "signature" : "signatures"}.`;
  };
  const theirs = proposing && proposal && proposal.hash !== seen.current ? replacing(proposal) : null;
  const fresh = useRef(reload);
  fresh.current = reload;
  useEffect(() => {
    if (!proposing) return;
    const timer = setInterval(() => fresh.current(), 4000);
    return () => clearInterval(timer);
  }, [proposing]);
  const stillAlone = async () => {
    try {
      const listed = (await assetApi("assetTerms", { params: { id: groupId } })).proposal;
      if (!listed || listed.hash === told.current) return null;
      told.current = listed.hash;
      // What was prepared can no longer be sent as it is: the next round prepares it anew.
      reload();
      return { problem: replacing(listed), retryable: true };
    } catch {
      return { problem: "The rules could not be read just now. Nothing was sent.", retryable: true };
    }
  };

  // The last step is on its way until the ledger says the rules are in force. What was sent is kept, and asked about again.
  const lastId = proposal ? `open:${proposal.hash}` : "";
  const last = operations.find((o) => o.operationId === lastId) ?? null;
  useEffect(() => {
    if (!lastId || !actions.activationId || !activated) return;
    track({ operationId: lastId, groupId, kind: "MANDATE_ACTIVATE" as OperationKind, subject: "Open the group", executionId: actions.activationId, transaction: activated, at: new Date().toISOString() });
  }, [actions.activationId]);
  const lastResult = activation.busy ? null : last?.transaction ?? activated;
  const unsure = lastResult?.finality === "UNKNOWN";
  const failed = !!activation.error || !!activationBlock || lastResult?.finality === "FAILED";
  const confirming = activation.busy || (!!lastResult && !failed);
  useEffect(() => {
    if (!lastResult || failed || stage.phase !== "signed") return;
    const timer = setInterval(reload, 4000);
    return () => clearInterval(timer);
  }, [!!lastResult, failed, stage.phase]);

  const signed = proposal?.members.filter((m) => m.approved).length ?? 0;
  const count = proposal ? `${signed} of ${proposal.members.length} signed` : "";
  const faces: Face[] = (proposal?.members ?? []).map((m) => ({
    userId: m.userId ?? m.address, name: m.address === member ? "You" : actions.nameOf(m.userId, m.address), signed: m.approved, note: m.approved ? "Signed" : "Not yet",
  }));
  const coins = coinsOf(mode);
  const inProposal = !!proposal?.members.some((m) => m.address === member);
  // The contract lets any founder propose the first rules. Its maker is asked to; another founder may.
  const mayPropose = actions.mayStartFirst;
  /** The way to the choice of rules: the maker's own next step, and a quiet second way for another founder. */
  const toChoose = (label: string) => (isCreator
    ? <Pill kind="pri" onClick={() => go("agent")}>{label}</Pill>
    : <button type="button" className="start-quiet" onClick={() => go("agent")}>Propose them yourself</button>);
  const gone = actions.gone;

  const goneLine = gone > 0 && <Notice tone="warn">{gone === 1 ? "One founder is" : `${gone} founders are`} no longer in this group, so the first rules cannot be signed. Nothing has been added to it: start another group.</Notice>;

  /* ---- what the address and the group's state ask for ---- */
  const { phase } = stage;
  const wanted: Step | null = step;
  let view: "sending" | "making" | "agent" | "editor" | "review" | "wait" | "last" | "open" | "unread" | null = null;
  const choosing = wanted === "agent" || wanted === "editor" || wanted === "review";
  if (wanted !== null) {
    if (phase === "setting-up") view = "making";
    else if (phase === "no-rules") view = mayPropose ? (choosing ? wanted : "agent") : null;
    else if (phase === "signing") view = expired && mayPropose && choosing ? wanted : "wait";
    else if (phase === "signed") view = expired && mayPropose && choosing ? wanted : "last";
    else if (phase === "empty" || phase === "running") view = "open";
    else if (phase === "unknown") view = "unread";
    if (onWay) view = "sending";
  }

  /* A card's draft of the first rules opens the editor, only where this member may propose them, and once. */
  const draftRef = useDraftRef();
  const [card, setCard] = useState<{ ref: string; why: string | null } | null>(null);
  const read = useDraftRead(card && !card.why ? card.ref : null);
  const known = !["unknown", "reading", "unread"].includes(phase) && members.length > 0;
  useEffect(() => {
    if (!draftRef || strip || !known || card?.ref === draftRef) return;
    const why = phase === "signing" || phase === "signed" || onWay ? "Rules are already waiting to be signed, so the form was not opened."
      : phase !== "no-rules" || !mayPropose ? "These rules cannot be changed from here, so the form was not opened." : null;
    setCard({ ref: draftRef, why });
    if (why) return;
    // Out of the address before the step is added, so that going back does not return to it.
    forgetDraftRef(draftRef);
    setChoice("custom");
    go("editor");
  }, [draftRef, known]);
  const fill = useRulesFill({ read: card && !card.why ? read : NOTHING_READ, groupId, mode, from: null, now, put: setDraft });

  const toPropose = choice === "custom" ? custom : choice === "lend" ? lendTerms(lend, mode).terms : null;
  const shown = shownOf(toPropose, mode);
  // What is about to be proposed lends only to pools that run the reviewed code.
  const lending = step === "review" ? [...new Set(shown.pools.map((p) => p.address))] : [];
  const poolCode = usePoolCode(lending);
  const poolsGood = lending.every((a) => poolCode.of(a) === "reviewed");
  const founderNames = group.founders.map((a) => members.find((m) => m.smartAccount === a)).map((m) => (m ? m.displayName : "A founder who left"));

  /* What was typed in the editor stays for this tab, so that a reload does not lose it. */
  // Where rules are in force by now this editor is past: the Decisions page throws the typing away and says so.
  const typed = useTypedRules(groupId, member, terms.data && !terms.data.active ? "none" : null, () => { setDraft(draftFrom(null)); });
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current || !terms.data || !member) return;
    looked.current = true;
    const found = typed.read();
    if (!found) return;
    setDraft(found.draft);
    setChoice("custom");
    fill.touched();
  }, [terms.data, member]);

  const propose = () => {
    opening();
    setNext("none");
    if (choice === "nothing") return actions.proposeFirst();
    if (choice === "lend") {
      const read = lendTerms(lend, mode);
      setProblems(read.problems);
      if (!read.problems.length) actions.proposeEdited(read.terms);
      return;
    }
    if (custom) actions.proposeEdited(custom, customFilled);
  };

  const activationNotices = (
    <>
      {activationBlock && <Notice tone="error"><ul>{activationBlock.problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
      <AssetFailure error={activation.error} what="Opening the group" />
      {lastResult && <TransactionLine transaction={lastResult} title="New rules" />}
    </>
  );
  /** Everyone signed: the button stays for everybody, since the last signer's start can fail. */
  const finish = proposal && (
    <>
      {lastResult?.finality === "FAILED" && <p className="start-amber" role="status">The last step did not go through.</p>}
      {unsure ? <p className="start-amber" role="status">We don't know yet whether the group opened. It is asked about again; nothing is sent twice.</p>
        : confirming ? <p className="start-confirming" role="status">Confirming</p> : (
        <Pill kind="pri" disabled={!online || activation.busy} onClick={() => actions.activateProposal(proposal)}>Finish opening</Pill>
      )}
      {activationNotices}
    </>
  );

  const figures: Figure[] = coins.map((c) => [c, phase === "no-rules" || phase === "signing" || phase === "signed"
    ? (balances.data ? balances.data.assets.find((a) => a.asset === c)?.heldAtoms ?? null : balances.loading ? undefined : null)
    : balances.data?.assets.find((a) => a.asset === c)?.heldAtoms ?? (balances.loading ? undefined : null)]);

  // Offered for as long as a first proposal is open, readable or not. Not while the last step is on its way, except
  // once nobody knows what became of it: the server then refuses if the group did open.
  const away = !!proposal && !actions.active && group.founders.includes(member) && (!confirming || unsure) && (
    <ThrowAwayOffer disabled={!online} onThrow={() => { setThrowing(proposal.hash); onSheet?.(true); }} />
  );
  const notThrough = sentProposal.failed ? <Notice tone="error">Your proposal did not go through.</Notice>
    : sentProposal.over && <Notice tone="warn">Your proposal was thrown away or replaced.</Notice>;
  const again = onWay && !onWay.executionId && (
    <button type="button" className="start-quiet" onClick={() => { sentProposal.ignore(); go("agent"); }}>Propose again</button>
  );
  /** Out of time: these rules can never be put into effect, so the ways on are others. */
  const ranOut = (
    <>
      <p className="start-amber">The time to sign ran out.</p>
      {notThrough}
      {mayPropose ? toChoose("Propose new rules") : gone ? goneLine : <p className="start-wait">A founder can propose new ones.</p>}
      {away}
    </>
  );

  /* ---- what stands on the tab ---- */
  const unreadable = actions.proposed.unreadable;
  const reading = stage.phase === "unknown" && terms.loading;
  const lines = actions.proposed.params;
  const readyToSign = phase === "signing" && mustSign && !expired;
  const inline = !strip && readyToSign && (tab === "mandate" || tab === "preferences" || tab === "moves");
  const mark = phase === "gathering" || phase === "setting-up" ? 0 : phase === "empty" || phase === "running" ? 2 : 1;

  let body;
  if (phase === "unknown" || phase === "reading" || phase === "unread") {
    body = strip ? null : (
      <div className="start-tab">
        {reading ? <p className="muted" role="status">Reading the group…</p> : <>
          <p>The rules cannot be read just now. Nothing was changed.</p>
          <button type="button" onClick={reload}>Try again</button>
        </>}
      </div>
    );
  } else if (inline) {
    body = (
      <div className="start-tab">
        <p className="start-mark-wrap">Everyone signs</p>
        <h2>First rules proposed</h2>
        {lines ? <RuleList shown={shownOfParams(lines)} /> : unreadable
          ? <Notice tone="error">These rules cannot be read from what would be signed, so this app does not show or sign them.</Notice>
          : <p className="muted" role="status">Reading the rules…</p>}
        {lines && <button type="button" className="start-quiet" onClick={() => setRulesOpen(true)}>Read every rule</button>}
        <p className="start-small">{waitingWords(true)[0]}</p>
        <div className="start-signed"><Faces label="Who has signed" people={faces} size={28} /><span>{count}</span></div>
        <p className="start-small">Sign by {dateTime(proposal!.approvalDeadline)}.</p>
        {said && <p role="status">{said}</p>}
        <div className="start-actions">
          <Pill kind="pri" disabled={!lines || !online} onClick={() => sign()}>Sign</Pill>
          <Pill kind="sur" onClick={() => { location.hash = `#/g/${groupId}/vault`; }}>Not now</Pill>
        </div>
        {away}
      </div>
    );
  } else {
    body = (
      <TabStart strip={strip} mark={mark} phase={phase} coins={coins} figures={figures} {...(proposal ? { faces, count } : {})}
        {...(onWay ? { words: [ON_ITS_WAY, onWayLine(onWay)] as const } : expired ? { words: ["Not open yet", "These rules can no longer be used."] as const } : {})}>
        {again}
        {card?.why && <p className="start-amber" role="status">{card.why}</p>}
        {phase === "setting-up" && (isCreator
          ? <Pill kind="pri" onClick={() => go("agent")}>Continue setting up</Pill>
          : <p className="start-wait">{makerName} is setting it up</p>)}
        {phase === "no-rules" && !onWay && <>{notThrough}{goneLine}</>}
        {phase === "no-rules" && !onWay && !(isCreator && mayPropose) && <p className="start-wait">{makerName} is choosing the first rules</p>}
        {phase === "no-rules" && !onWay && mayPropose && toChoose("Choose the rules")}
        {(phase === "signing" || phase === "signed") && !onWay && (expired ? ranOut : (
          <>
            {phase === "signed" ? finish : mustSign
              ? <Pill kind="pri" onClick={() => { if (tab === "mandate") sign(); else location.hash = `#/g/${groupId}/mandate`; }}>Sign</Pill>
              : <Pill kind="sur" onClick={() => go("wait")}>See who signed</Pill>}
            {away}
          </>
        ))}
        {(phase === "empty" || (phase === "running" && !strip)) && <Pill kind="pri" href={`#/g/${groupId}/funding`}>Add money</Pill>}
      </TabStart>
    );
  }

  const title = view === "making" ? "Setting up" : view === "agent" ? "What may the agent do?" : view === "editor" ? "Choose what the agent may do"
    : view === "review" ? "Your first rules" : view === "sending" ? ON_ITS_WAY : view === "wait" ? "Who has signed" : view === "last" ? "Opening the group" : view === "open" ? "The group is open" : "The group";
  const back = view === "editor" ? () => go("agent") : view === "review" ? () => go(choice === "custom" ? "editor" : "agent") : view === "agent" || view === "wait" ? close : undefined;

  return (
    <>
      {body}
      {last && <Watch key={last.executionId} record={last} />}
      {sentProposal.record && <Watch key={sentProposal.record.operationId + (sentProposal.record.executionId ?? "")} record={sentProposal.record} />}
      {view !== null && (
        <Overlay label={title} onClose={close} onBack={back}>
          {view === "making" && <MakingStep slow={setup.slow} busy={setup.action.busy} onCheck={() => setup.start(true)} error={setup.action.error} />}
          {view === "sending" && onWay && (
            <>
              <StartOrb groupId={groupId} mode={mode} size="l" />
              <Title>{ON_ITS_WAY}</Title>
              <p className="start-line" role="status">{onWayLine(onWay)}</p>
              {again}
              <Pill kind="sur" onClick={close}>Back to the group</Pill>
            </>
          )}
          {view === "agent" && (
            <>
              {notThrough}
              {goneLine}
              <AgentStep groupId={groupId} mode={mode} choice={choice} lend={lend} pools={pools} onChoice={setChoice} onLend={setLend}
                onContinue={() => go(choice === "custom" ? "editor" : "review")} />
            </>
          )}
          {view === "editor" && (
            <>
              <Title>What may the agent do?</Title>
              <RulesForm mode={mode} from={null} pricedDeployed={group.pricedDepositDeployed} title="" cancel={false} draft={draft}
                onDraft={(next) => { fill.touched(); setDraft(next); typed.keep(next); }} {...(card ? { asked: fill.asked } : {})}
                onCancel={() => go("agent")} onPropose={(edited, filled = false) => { setCustom(edited); setCustomFilled(filled); setChoice("custom"); go("review"); }} />
            </>
          )}
          {view === "review" && (
            <>
              <Title>Your first rules</Title>
              {choice === "custom" && !custom ? <Pill kind="pri" onClick={() => go("editor")}>Set the rules</Pill> : (
                <>
                  <RuleList shown={shown} />
                  <PoolNotes addresses={lending} known={pools} check={poolCode.of} onAgain={poolCode.again} />
                  <EveryProposed shown={shown} mode={mode} founders={founderNames} />
                  <p className="start-amber">Everyone has to sign.</p>
                  <p className="start-small">{waitingWords(true)[0]}</p>
                  {actions.missingAgent && <Notice tone="warn">{NO_AGENT_PIN_MESSAGE}</Notice>}
                  {!online && <Notice tone="warn">You are offline.</Notice>}
                  {problems.length > 0 && <Notice tone="error"><ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul></Notice>}
                  {said && <p role="status">{said}</p>}
                  <Pill kind="pri" disabled={!actions.mayStartFirst || !online || !poolsGood} onClick={propose}><Icon name="key" />Propose and sign</Pill>
                </>
              )}
            </>
          )}
          {view === "wait" && proposal && (
            <>
              <Title>{signed === 0 ? "Rules proposed" : mustSign ? "Your turn" : "Waiting for the others"}</Title>
              <p className="start-line" role="status">{count}</p>
              <div className="start-wheel">
                <StartOrb groupId={groupId} mode={mode} size="s" />
                <Faces label="Founders" people={faces} />
              </div>
              {said && <p role="status">{said}</p>}
              {expired ? ranOut : mustSign ? (
                <>
                  {sentProposal.mine && proposal.hash !== sentProposal.mine && <p className="start-amber">This is not the proposal you made. Read it before you sign.</p>}
                  {proposal.hash !== sentProposal.mine && (lines ? <><RuleList shown={shownOfParams(lines)} /><button type="button" className="start-quiet" onClick={() => setRulesOpen(true)}>Read every rule</button></>
                    : unreadable ? <Notice tone="error">These rules cannot be read from what would be signed, so this app does not show or sign them.</Notice>
                      : <p className="muted" role="status">Reading the rules…</p>)}
                  <p className="start-amber">You still have to sign.</p>
                  <Pill kind="pri" disabled={!online || !lines} onClick={() => sign()}><Icon name="key" />Sign</Pill>
                  <button type="button" className="start-quiet" onClick={close}>Not now</button>
                </>
              ) : (
                <>
                  {!inProposal && <p className="start-line">You join by new rules once these are in force.</p>}
                  <Pill kind="sur" onClick={close}>Back to the group</Pill>
                  <button type="button" className="start-quiet" onClick={() => { location.hash = `#/g/${groupId}/chat`; }}>Open chat</button>
                </>
              )}
              {!expired && away}
            </>
          )}
          {view === "wait" && !proposal && <p className="muted" role="status">Reading the rules…</p>}
          {view === "last" && (
            <>
              <StartOrb groupId={groupId} mode={mode} size="l" />
              {expired ? <><Title>Not open yet</Title>{ranOut}</> : (
                <>
                  <Title>{confirming ? "Opening the group" : "Everyone signed"}</Title>
                  {!confirming && !failed && <p className="start-line">One last step opens the group.</p>}
                  {finish}
                  {away}
                </>
              )}
            </>
          )}
          {view === "open" && (
            <>
              <StartOrb groupId={groupId} mode={mode} size="l" />
              <Title>The group is open</Title>
              {phase === "empty" && <p className="start-line">Nothing in it yet.</p>}
              <Pill kind="pri" onClick={() => { location.hash = `#/g/${groupId}/funding`; }}>Add money</Pill>
              <button type="button" className="start-quiet" onClick={close}>Later</button>
            </>
          )}
          {view === "unread" && (
            <>
              <Title>The group</Title>
              {terms.loading ? <p className="muted" role="status">Reading the group…</p> : <>
                <p>The rules cannot be read just now. Nothing was changed.</p>
                <button type="button" onClick={reload}>Try again</button>
              </>}
            </>
          )}
        </Overlay>
      )}
      {rulesOpen && lines && (
        <Sheet title="Every rule" onClose={() => setRulesOpen(false)}>
          <RulesWords params={lines} written={proposal?.termsText ?? null} nameOf={actions.named} now={now} />
        </Sheet>
      )}
      {throwing && (
        <ThrowAwaySheet where={where} hash={throwing} terms={terms.data} onReload={reload}
          onClose={() => { setThrowing(null); onSheet?.(false); reload(); }} />
      )}
      {approval && (
        <ApprovalSheet {...approval} onClose={closeApproval}
          prepare={approval.intent.kind !== "PROPOSE" ? approval.prepare : async (key) => {
            const made = await approval.prepare(key);
            const hash = await proposedHash(made);
            prepared.current = hash ? { operationId: made.operationId, hash } : null;
            return made;
          }}
          heading={approval.intent.kind === "PROPOSE" ? "Propose these rules? · 1 of 2" : next === "signing" ? "Sign these rules? · 2 of 2" : "Sign these rules?"}
          done={approval.intent.kind === "PROPOSE" ? "The rules are proposed. Now sign them." : "Your signature is in."}
          {...(proposing ? { still: stillAlone } : {})}
          // A private member's request is made by the wallet, past 'prepare': what it proposes is read from it here.
          prepared={(operation) => {
            const hash = approval.intent.kind === "PROPOSE" ? proposesOf(operation) : null;
            if (hash) prepared.current = { operationId: operation.operationId, hash };
            return {};
          }}>
          {theirs && <Notice tone="warn">{theirs}</Notice>}
        </ApprovalSheet>
      )}
    </>
  );
}
