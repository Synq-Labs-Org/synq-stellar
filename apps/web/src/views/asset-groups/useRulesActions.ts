/**
 * Everything the rules of a coin group can do, with no look of its own: propose, sign, put into effect, pause, stop the
 * agent and pay a former member out. What is signed goes through `approval`, which a view hands to `Approval` or
 * `ApprovalSheet` as it is.
 */
import { useEffect, useRef, useState } from "react";
import type { AssetHolders, AssetTermsDto, AssetTermsView, PrivateCallRequest } from "@sync-stellar/schemas";
import { useAction, useResource } from "../../lib/hooks.ts";
import { shareCount, type Mode } from "../../lib/asset-groups.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import { Refused, verifyAssetContractsOnChain } from "../../lib/asset-groups-check.ts";
import { rememberGroupContracts } from "../../lib/asset-groups-known.ts";
import { contractsOf, type Intent, type Where } from "../../lib/asset-groups-operation.ts";
import { poolProblems, verifyRulesAgent } from "../../lib/asset-groups-terms.ts";
import { TESTNET_NETWORK_ID } from "../../lib/network.ts";
import { shortAddress } from "../../lib/payments.ts";
import { agentPublicKey, TOKENS } from "../../lib/pins.ts";
import type { Names } from "../../types.ts";
import type { TransactionLine } from "../../ui/components.tsx";
import type { ApprovalProps } from "./Approval.tsx";
import { useSignedTerms } from "./RulesWords.tsx";
import { poolChoices, proposalOf, waitingWords, type Edited } from "../../lib/asset-groups-rules.ts";


interface Review { title: string; intent: Intent; facts: [string, string][]; privately: PrivateCallRequest; prepare: (key: string) => ReturnType<typeof assetApi<"assetPause">> }

export interface Person { userId: string; displayName: string; smartAccount: string | null }

export interface RulesInput {
  where: Where; people: readonly Person[]; terms: AssetTermsView | null; holders: AssetHolders | null; names: Names; now: number; onChanged: () => void;
}

export function useRulesActions({ where, people, terms, holders, names, now, onChanged }: RulesInput) {
  const { groupId, group } = where;
  const mode = group.mode as Mode;
  const [review, setReview] = useState<Review | null>(null);
  const activation = useAction();
  const [activationBlock, setActivationBlock] = useState<{ problems: string[]; retryable: boolean } | null>(null);
  const [activated, setActivated] = useState<Parameters<typeof TransactionLine>[0]["transaction"] | null>(null);
  /** The execution of the last activation sent from here, so that its end can be asked about. */
  const [activationId, setActivationId] = useState<string | null>(null);
  const missingAgent = agentPublicKey() === null;
  const active = terms?.active ?? null;
  const proposal = terms?.proposal ?? null;
  const nameOf = (userId: string | null, address: string): string => (userId ? names(userId) : shortAddress(address));
  const [editing, setEditing] = useState(false);
  // For the form to pick a pool from. Where it cannot be read, an address is written by hand and checked all the same.
  const listed = useResource(`rules-pools:${groupId}:${editing}`, async (signal) => (editing ? await assetApi("assetReviewedPools", { params: { id: groupId }, signal }) : null));
  const inForce = useSignedTerms(active);
  const proposed = useSignedTerms(proposal);
  /** A member's name beside nothing to check it by is not enough for signing: an unknown address is written whole. */
  const named = (address: string): string => {
    const now = people.find((p) => p.smartAccount === address);
    if (now) return now.displayName;
    // Somebody in the rules in force who has since switched to a private address: said as their old one, not as a stranger.
    const was = people.find((p) => p.userId === active?.members.find((m) => m.address === address)?.userId);
    return was ? `${was.displayName}'s old address ${shortAddress(address)}` : address;
  };

  const stop = (route: "assetPause" | "assetRevokeAgent", title: string, what: string) => setReview({
    title, intent: { kind: route === "assetPause" ? "PAUSE" : "REVOKE" }, facts: [["What happens", what]],
    privately: { action: route === "assetPause" ? "pause" : "revokeAgent" },
    prepare: (key) => assetApi(route, { params: { id: groupId }, body: {}, key }),
  });

  /**
   * New rules for the members named. `edited` is what the form holds; without it they are the same as before, or for the
   * first ones, the agent may do nothing.
   */
  const propose = (title: string, members: { userId: string; address: string }[], from: AssetTermsDto | null, said: string, edited: Edited | null = null, filled = false) => {
    const made = proposalOf({ mode, members, from, edited, now });
    setEditing(false);
    setReview({
      title,
      intent: { kind: "PROPOSE", terms: made.terms },
      facts: [["What happens", said], ["Until everyone signs", waitingWords(!from)[0]!], ...(filled ? [["Filled from", "what you wrote"] as [string, string]] : [])],
      privately: { action: "propose", input: made.body },
      prepare: (key) => assetApi("proposeAssetTerms", { params: { id: groupId }, body: made.body, key }),
    });
  };

  const inRules = active?.members.some((m) => m.address === where.member) ?? false;
  const withAccount = people.filter((p): p is Person & { smartAccount: string } => p.smartAccount !== null);
  const former = holders?.holders.filter((h) => !h.member && !h.approved) ?? [];
  const mustSign = proposal?.members.some((m) => m.address === where.member && !m.approved) ?? false;
  // A holder left out of the new rules votes too: proposal.outsideHolders is the source, and holders is only in addition.
  const outsideMe = proposal?.outsideHolders?.find((h) => h.address === where.member);
  const holderVote = !!proposal && !proposal.members.some((m) => m.address === where.member)
    && (outsideMe ? !outsideMe.approved : !!holders?.holders.some((h) => h.address === where.member && h.sharesAtoms !== "0"));

  const mine = withAccount.some((p) => p.smartAccount === where.member);
  // The contract takes exactly the founders in the first rules. Later rules may add or leave out anyone.
  const founders = group.founders.map((address) => withAccount.find((p) => p.smartAccount === address));
  const gone = founders.filter((p) => !p).length;
  const first = gone ? null : founders.map((p) => ({ userId: p!.userId, address: p!.smartAccount }));
  const outside = active ? people.filter((p) => !active.members.some((m) => m.address === p.smartAccount)) : [];
  /** Edited rules keep the members in force, each by the address the group knows them by now; the first ones are the founders. */
  const editMembers = active
    ? (active.members.every((m) => m.userId) ? active.members.map((m) => ({ userId: m.userId!, address: people.find((p) => p.userId === m.userId)?.smartAccount ?? m.address })) : null)
    : first;
  /** A member has switched to a private address since these rules: naming it is a change of its own. */
  const moved = !!active && !!editMembers?.some((m, i) => m.address !== active.members[i]!.address);
  const activateProposal = (p: AssetTermsDto) => {
    setActivationBlock(null);
    void activation.run(p.hash, async (key) => {
      try {
        const params = await verifyRulesAgent(p.paramsXdr, p.hash);
        const contracts = contractsOf(group, true);
        if (params.networkId !== TESTNET_NETWORK_ID || params.vault !== contracts.vault || params.authority !== contracts.authority
          || params.usdc !== TOKENS.USDC || params.xlm !== TOKENS.XLM) {
          throw new Refused(["These rules do not match this group's contracts."]);
        }
        const unreviewed = poolProblems(params);
        if (unreviewed.length) throw new Refused([...new Set(unreviewed)]);
        await verifyAssetContractsOnChain(contracts);
        rememberGroupContracts(groupId, { vault: contracts.vault, mandate: contracts.mandate, authority: contracts.authority });
      } catch (failure) {
        if (failure instanceof Refused) setActivationBlock({ problems: failure.problems, retryable: failure.retryable });
        else setActivationBlock({ problems: ["These rules could not be checked, so nothing was activated."], retryable: false });
        return;
      }
      const sent = await assetApi("activateAssetTerms", { params: { id: groupId, hash: p.hash }, body: {}, key });
      setActivated(sent.transaction);
      setActivationId(sent.executionId);
      onChanged();
    });
  };

  // A holder who is left out must sign too, and whether they did is not always known: then nothing starts by itself.
  const everyoneSigned = !!proposal && proposal.members.length > 0 && proposal.members.every((m) => m.approved)
    && !proposal.outsideHolders?.some((h) => !h.approved)
    && (!active || (!!holders && holders.holders.every((h) => proposal.members.some((m) => m.address === h.address))));
  /** The proposed rules this member went to sign here. */
  const signedHere = useRef<string | null>(null);
  // The last to sign starts the rules, with the same checks as the button and once only. When it fails the button is there for everyone.
  // Who is last is known only once the own signature is in: one that finds somebody still missing leaves the start to them.
  const signers = [...(proposal?.members ?? []), ...(proposal?.outsideHolders ?? [])];
  const notTheLast = signers.some((m) => m.address === where.member && m.approved) && signers.some((m) => !m.approved);
  useEffect(() => {
    if (notTheLast) signedHere.current = null;
    if (!proposal || !everyoneSigned || signedHere.current !== proposal.hash || Date.parse(proposal.approvalDeadline) <= now) return;
    signedHere.current = null;
    activateProposal(proposal);
  }, [proposal?.hash, everyoneSigned, notTheLast]);

  const approval: ApprovalProps | null = review && {
    title: review.title, intent: review.intent, where, facts: review.facts, prepare: review.prepare, privately: review.privately,
    onClose: () => { setReview(null); onChanged(); },
    ...(review.intent.kind === "APPROVE" || review.intent.kind === "PROPOSE" ? { rules: { nameOf: named, before: inForce.params } } : {}),
  };

  const pause = () => stop("assetPause", "Pause the group", "Nothing new is added or risked. Members can still leave. Only new signed rules lift the pause.");
  const revokeAgent = () => stop("assetRevokeAgent", "Stop the agent", "The agent can do nothing more. What it already did stays. Members can still leave.");

  /** Opens the approval of the proposed rules. */
  const signProposal = () => {
    if (!proposal) return;
    signedHere.current = proposal.hash;
    setReview({
      title: "Sign the new rules", intent: { kind: "APPROVE", hash: proposal.hash, told: proposal, encoded: proposal.paramsXdr },
      facts: [["Rules reference", `${proposal.hash.slice(0, 8)}…${proposal.hash.slice(-8)}`]],
      privately: { action: "approve", hash: proposal.hash },
      prepare: (key) => assetApi("approveAssetTerms", { params: { id: groupId, hash: proposal.hash }, body: {}, key }),
    });
  };

  /** Proposes what an editor holds, to the members who would have to sign it. */
  const proposeEdited = (edited: Edited, filled = false) => {
    if (editMembers) propose(active ? "Propose new rules" : "Propose the first rules", editMembers, active, "These become the group's rules once every member listed has signed.", edited, filled);
  };
  /** May this member propose the first rules? Every founder must still be here, and they must be one. */
  const mayStartFirst = !!first && group.founders.includes(where.member);
  const proposeFirst = () => {
    if (mayStartFirst) propose("Propose the first rules", first!, null, "These become the group's rules once every member listed has signed.");
  };

  const payOut = (holder: string, name: string, sharesAtoms: string) => setReview({
    title: "Pay a former member out", intent: { kind: "PAY_OUT", holder },
    facts: [["Who", name], ["Goes to their own address", holder], ["What", `All their shares (${shareCount(sharesAtoms)} when last read), as their part of each coin. You cannot choose the amount or the recipient.`]],
    privately: { action: "payOut", holder },
    prepare: (key) => assetApi("assetPayOut", { params: { id: groupId }, body: { holder }, key }),
  });

  return {
    pools: poolChoices(listed.data), mode, now, approval, active, proposal, inForce, proposed, nameOf, named, missingAgent, editing, setEditing,
    inRules, former, mustSign, holderVote, mine, gone, first, outside, editMembers, moved, mayStartFirst,
    pause, revokeAgent, signProposal, propose, proposeEdited, proposeFirst, payOut,
    activation, activationBlock, activated, activationId, activateProposal, everyoneSigned,
  };
}
