/** Proposing, approving and stopping a recurring buy. A member approves what this browser shows and hashes itself. */
import { useState } from "react";
import { recurringChallenge, recurringTermsHash, type RecurringBuy, type RecurringList } from "@sync-stellar/schemas";
import { formatAtoms, parseDecimal, percent, usdc, USDC_DECIMALS } from "../../lib/amount.ts";
import { api, ApiFailure } from "../../lib/api.ts";
import { useAction } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import { approveTerms } from "../../lib/signing.ts";
import { Facts, Failure, Field, Notice } from "../../ui/components.tsx";
import { DeveloperLiquidity } from "../../ui/strategies/parts.tsx";
import type { Schedule } from "../../ui/strategies/types.ts";
import { every, why, type RecurringControls } from "./RecurringBuys.tsx";
import { VaultAddressWarning } from "../../ui/VaultAddressWarning.tsx";

export const schedulesOf = ({ buys }: RecurringList): Schedule[] => buys.map((b) => ({
  id: b.id, token: { symbol: b.terms.tokenSymbol, decimals: b.terms.tokenDecimals }, amountPerSlotAtoms: b.terms.amountPerPurchaseAtoms,
  budgetAtoms: b.terms.budgetAtoms, spentAtoms: b.spentAtoms, periodSecs: b.terms.periodSecs, slots: b.terms.purchases, status: b.status,
  reason: b.reason, nextOpensAt: b.nextOpensAt, developerLiquidity: b.terms.liquidity === "developer-controlled", history: b.history,
}));

/** Why terms were refused, or why nothing can be proposed. */
const REFUSED: Record<string, string> = {
  NOT_DEPLOYED: "The group's contracts are not deployed yet.",
  NO_VENUE: "No spot venue has been deployed for this group's vault.",
  READ_UNAVAILABLE: "The chain cannot be read right now.",
  NO_WORKER: "The service that carries out purchases is not running.",
  NO_MANDATE: "The group has no active mandate.",
  MANDATE_PAUSED: "The mandate is paused.",
  MANDATE_EXPIRED: "The mandate has expired.",
  AGENT_REVOKED: "The agent's authority was revoked.",
  OTHER_AGENT: "The active mandate names another agent.",
  VENUE_NOT_IN_MANDATE: "The active mandate does not include the spot venue. A new mandate with the protocol soroswap is needed.",
  ASSET_MISMATCH: "The venue does not trade the group's asset.",
  BUDGET_RANGE: "The total budget must cover at least one purchase and no more than all of them.",
  OVER_MAX_ACTION: "One purchase is larger than the mandate allows for one action.",
  OVER_AGENT_BUDGET: "The budget is more than the mandate still allows the agent.",
  OVER_PERIOD_LIMIT: "This would spend more in one period than the mandate allows.",
  PERIOD_OUT_OF_RANGE: "Purchases must be at least 10 minutes and at most a year apart.",
  SLIP_TOO_WIDE: "The price slip is wider than the venue or the mandate allows.",
  END_TOO_SOON: "The end date leaves too little time for every purchase.",
  END_AFTER_MANDATE: "The end date is after the mandate expires.",
  TOO_MANY: "The group already has as many recurring buys as it can.",
};

function Refused({ error }: { error: unknown }) {
  if (error instanceof ApiFailure && error.field && REFUSED[error.field]) {
    return <Notice tone="error"><strong>Refused.</strong> {REFUSED[error.field]} <code>{error.code}</code></Notice>;
  }
  if (error instanceof ApiFailure && error.code === "SCHEDULE_CLOSED" && error.field) {
    return <Notice tone="error"><strong>Closed.</strong> {why(error.field)}. <code>{error.code}</code></Notice>;
  }
  return <Failure error={error} what="Recurring buy" />;
}

/** Said before anyone proposes or approves. */
const Risk = ({ symbol }: { symbol: string }) => (
  <p>
    <strong>{symbol} can lose value.</strong> A withdrawal is paid in USDC, so when the group&apos;s cash is short, withdrawing may mean selling it
    at the price of that moment. Any loss is shared by all members in proportion to their share.
  </p>
);

function Terms({ buy }: { buy: RecurringBuy }) {
  const t = buy.terms;
  return (
    <>
    <Facts items={[
      ["Buys", `${t.tokenSymbol} with ${usdc(t.amountPerPurchaseAtoms)}, ${every(t.periodSecs)}`],
      ["Number of purchases", String(t.purchases)],
      ["Total budget", usdc(t.budgetAtoms)],
      ["Largest price slip", `${percent(t.maxSlippageBps)} below the market price, pool fee included`],
      ["No purchase after", dateTime(t.endsAt * 1000)],
      ["Members who must approve", String(t.members.length)],
      ["Token", <code className="hash">{t.token}</code>],
      ["Venue", <code className="hash">{t.venue}</code>],
      ["Vault", <code className="hash">{t.vault}</code>],
    ]} />
    <VaultAddressWarning use="Deposit" />
    </>
  );
}

function Card({ buy, me, groupId, onChange }: { buy: RecurringBuy; me: string; groupId: string; onChange: () => void }) {
  const [reviewing, setReviewing] = useState(false);
  const action = useAction();
  const open = buy.status === "PROPOSED" || buy.status === "ACTIVE";
  const approved = buy.approvedBy.includes(me);

  const approve = async () => {
    const done = await action.run({ approve: buy.id }, async (key) => {
      // Only what is on screen is signed: the hash is made here from those terms, and they must be this buy's.
      const hash = await recurringTermsHash(buy.terms);
      if (hash !== buy.termsHash || buy.terms.id !== buy.id || buy.terms.groupId !== groupId) throw new ApiFailure("TERMS_MISMATCH", 409);
      const { passkeys } = await api("account");
      const signed = await approveTerms(await recurringChallenge(me, hash), passkeys.filter((p) => p.active).map((p) => p.credentialId));
      return api("approveRecurringBuy", { params: { id: buy.id }, body: { termsHash: hash, ...signed }, key });
    });
    if (done) { setReviewing(false); onChange(); }
  };
  const stop = async () => {
    const done = await action.run({ stop: buy.id }, (key) => api("stopRecurringBuy", { params: { id: buy.id }, body: {}, key }));
    if (done) onChange();
  };

  return (
    <>
      {buy.status === "PROPOSED" && (
        <p className="pad muted">{buy.approvedBy.length} of {buy.terms.members.length} members have approved.{approved ? " You are one of them." : ""}</p>
      )}
      {reviewing && buy.status === "PROPOSED" && !approved && (
        <div className="pad">
          <Terms buy={buy} />
          <Risk symbol={buy.terms.tokenSymbol} />
          <p className="muted">
            Your passkey signs these exact terms. This server checks the signature. It is not a transaction and nothing moves now:
            purchases start once every member has approved, within the limits of the mandate.
          </p>
        </div>
      )}
      {open && (
        <div className="actions">
          {buy.status === "PROPOSED" && !approved && !reviewing && <button type="button" className="primary" onClick={() => setReviewing(true)}>Review terms</button>}
          {buy.status === "PROPOSED" && !approved && reviewing && <button key="approve" type="button" className="primary" disabled={action.busy} onClick={(event) => { if (event.detail <= 1) void approve(); }}>Approve with passkey</button>}
          <button type="button" disabled={action.busy} onClick={stop}>Stop this recurring buy</button>
        </div>
      )}
      <Refused error={action.error} />
    </>
  );
}

const UNITS = { minutes: 60, hours: 3600, days: 86_400, weeks: 604_800 } as const;
const local = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function ProposeForm({ groupId, offer, onChange }: { groupId: string; offer: NonNullable<RecurringList["offer"]>; onChange: () => void }) {
  const [amount, setAmount] = useState("");
  const [every_, setEvery] = useState("1");
  const [unit, setUnit] = useState<keyof typeof UNITS>("days");
  const [count, setCount] = useState("4");
  const [budget, setBudget] = useState("");
  const [slip, setSlip] = useState(formatAtoms(BigInt(Math.min(80, offer.maxSlippageBps)), 2));
  const [end, setEnd] = useState(() => local(Math.min(Date.now() + 7 * 86_400_000, offer.latestEndsAt * 1000)));
  const action = useAction();

  const atoms = parseDecimal(amount, USDC_DECIMALS);
  const purchases = Number(count);
  const periodSecs = Number(every_) * UNITS[unit];
  const total = budget.trim() ? parseDecimal(budget, USDC_DECIMALS) : atoms === null || !Number.isInteger(purchases) || purchases < 1 ? null : atoms * BigInt(purchases);
  const bps = parseDecimal(slip, 2);
  const endsAt = Math.floor(new Date(end).getTime() / 1000);
  const valid = atoms !== null && atoms > 0n && total !== null && bps !== null && bps > 0n && bps <= 10_000n && Number.isSafeInteger(periodSecs)
    && periodSecs > 0 && Number.isInteger(purchases) && purchases >= 1 && purchases <= 200 && Number.isSafeInteger(endsAt) && endsAt > 0;

  return (
    <form className="pad" aria-label="Propose a recurring buy" onSubmit={async (e) => {
      e.preventDefault();
      if (!valid) return;
      const body = {
        venue: offer.venue, amountPerPurchaseAtoms: atoms.toString(), periodSecs, purchases, budgetAtoms: total.toString(),
        maxSlippageBps: Number(bps), endsAt,
      };
      const done = await action.run(body, (key) => api("proposeRecurringBuy", { params: { id: groupId }, body, key }));
      if (done) { setAmount(""); onChange(); }
    }}>
      <p>Propose a recurring buy of {offer.tokenSymbol}. {offer.liquidity === "developer-controlled" && <DeveloperLiquidity />}</p>
      <Risk symbol={offer.tokenSymbol} />
      <p className="muted">
        One purchase may be at most {usdc(offer.maxAmountAtoms)}, all of them at most {usdc(offer.maxBudgetAtoms)}. Nothing is bought until every
        member approves. Any member can stop it.
      </p>
      <div className="inline">
        <Field label="Each purchase (USDC)">{(id) => <input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
        <Field label="Every">{(id) => <input id={id} type="number" min="1" value={every_} onChange={(e) => setEvery(e.target.value)} />}</Field>
        <Field label="Unit">{(id) => (
          <select id={id} value={unit} onChange={(e) => setUnit(e.target.value as keyof typeof UNITS)}>
            {Object.keys(UNITS).map((u) => <option key={u}>{u}</option>)}
          </select>
        )}</Field>
        <Field label="Number of purchases">{(id) => <input id={id} type="number" min="1" max="200" value={count} onChange={(e) => setCount(e.target.value)} />}</Field>
        <Field label="Total budget (USDC)">{(id) => <input id={id} inputMode="decimal" value={budget} placeholder="All purchases" onChange={(e) => setBudget(e.target.value)} />}</Field>
        <Field label="Largest price slip (%)">{(id) => <input id={id} inputMode="decimal" value={slip} onChange={(e) => setSlip(e.target.value)} />}</Field>
        <Field label="No purchase after">{(id) => <input id={id} type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />}</Field>
      </div>
      <div className="actions"><button type="submit" className="primary" disabled={!valid || action.busy}>Propose these terms</button></div>
      <Refused error={action.error} />
    </form>
  );
}

export function recurringControls({ groupId, me, list, onChange }: { groupId: string; me: string; list: RecurringList; onChange: () => void }): RecurringControls {
  return {
    card: (schedule) => {
      const buy = list.buys.find((b) => b.id === schedule.id);
      return buy ? <Card buy={buy} me={me} groupId={groupId} onChange={onChange} /> : null;
    },
    footer: list.offer
      ? <ProposeForm groupId={groupId} offer={list.offer} onChange={onChange} />
      : list.refused && <p className="pad muted">A new recurring buy cannot be proposed. {REFUSED[list.refused] ?? why(list.refused)}</p>,
  };
}
