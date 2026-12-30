/**
 * Taking money out, now or when the cash is free, in a side sheet. You are paid your share of each coin. Nothing here
 * asks for a balance or a fee, and no missing price, switched-off flag or unreadable figure takes the way out away.
 */
import { FROZEN } from "./EuroAdd.tsx";
import { useEffect, useRef, useState } from "react";
import type { AssetBalances, AssetHolders } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { amountProblem, coinAt, coinsOf, slotOf, shareCount, typedAtoms, type Coin, type Mode, type Pair } from "../../lib/asset-groups.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import type { Leg } from "../../lib/asset-groups-check.ts";
import type { Where } from "../../lib/asset-groups-operation.ts";
import { grouped } from "../../lib/amount.ts";
import { Field, Notice, Pill } from "../../ui/components.tsx";
import { CoinMark } from "../../ui/Coin.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { partShares, payout } from "../group/money-tab/sums.ts";
import { Big, Choice, Coins, useStillSheet } from "../group/money-tab/pieces.tsx";
import { ApprovalSheet } from "./ApprovalSheet.tsx";
import { AmountInput, AssetFailure, bothCoins } from "./parts.tsx";
import { givenLine, legKey, legName, StuckCash, StuckPools, type PoolLeg, type PoolStanding, type ReadPool, type StandingPool } from "./StuckPools.tsx";

interface Chosen { how: "NOW" | "QUEUE"; shares: bigint; min: Pair; forfeit: Leg[]; states: (PoolStanding | null)[]; parts: (bigint | null)[]; seconds: number; about: (bigint | null)[] }

/**
 * Whether the group's cash covers the whole claim of `coin` if a pool cannot pay, matching `plan_exit` in
 * `contracts/asset-vault/src/lib.rs`: giving up `Free` cash turns the fallback off; `Reserved` leaves it on with
 * `everything = cash + pools` and `have = max(0, cash - reserved)`.
 */
function cashCovers(
  read: { totalShares: string; coins: { asset: Coin; cashAtoms: string; reservedExitAtoms: string }[]; pools: { pool: string; asset: Coin; positionAtoms: string | null }[] } | null,
  shares: bigint | null,
  coin: Coin,
  forfeit: readonly Leg[],
): boolean {
  if (!read || !shares || shares <= 0n) return false;
  if (forfeit.some((l) => l.kind === "Free" && l.coin === coin)) return false;
  const of = read.coins.find((c) => c.asset === coin);
  const pools = read.pools.filter((p) => p.asset === coin);
  if (!of || BigInt(read.totalShares) <= 0n || pools.some((p) => p.positionAtoms === null)) return false;
  const cash = BigInt(of.cashAtoms);
  const reserved = BigInt(of.reservedExitAtoms);
  const have = cash > reserved ? cash - reserved : 0n;
  const all = pools.reduce((sum, p) => sum + BigInt(p.positionAtoms!), cash);
  return (all * shares) / BigInt(read.totalShares) <= have;
}

/** A reading of the pools older than this says nothing about whether one can pay. */
const FRESH_MS = 60_000;
/** Remembered for this visit: an attempt to take out of this group was refused, so every pool may be given up. */
const failedKey = (groupId: string) => `take-out-failed:${groupId}`;
/** The cash or the person's choice stands between them and giving such a pool up. */
const fine = (state: PoolStanding | null | undefined) => state === "can" || state === "covered";

/** The contract's limit on what one call may give up. */
const MOST_GIVEN = 8;

export function Leave({ where, balances, holders, onClose, poolState }: {
  where: Where; balances: AssetBalances | null; holders: AssetHolders | null; onClose: () => void; poolState?: ReadPool | undefined;
}) {
  const { groupId } = where;
  const coins = coinsOf(where.group.mode as Mode);
  const [amount, setAmount] = useState<"PART" | "ALL">("PART");
  const [percent, setPercent] = useState(50);
  const [some, setSome] = useState("");
  const [how, setHow] = useState<"NOW" | "QUEUE">("NOW");
  const [days, setDays] = useState("7");
  const [anyway, setAnyway] = useState(() => sessionStorage.getItem(failedKey(groupId)) === "1");
  const [more, setMore] = useState(anyway);
  const [lowest, setLowest] = useState<Record<Coin, string>>({ USDC: "", XLM: "", EURC: "" });
  const [giveUp, setGiveUp] = useState(anyway);
  const [given, setGiven] = useState<string[]>([]);
  const [review, setReview] = useState<Chosen | null>(null);
  const [wentBack, setWentBack] = useState(false);
  const [changed, setChanged] = useState(false);
  useStillSheet(!!review || wentBack);

  // The pools, shares and cash as the vault itself keeps them: this answers when a pool does not, and so does the rest
  // of the way out. The last answer is kept while the next is on its way.
  const lastRead = useRef<{ me: { sharesAtoms: string; lockedSharesAtoms: string } } | null>(null);
  // What the member holds free, from whichever read answered. Unknown is not nothing: it can then be typed.
  const listed = holders?.holders.find((h) => h.address === where.member);
  const me = balances?.me ?? lastRead.current?.me ?? null;
  const free = me ? BigInt(me.sharesAtoms) - BigInt(me.lockedSharesAtoms) : listed ? BigInt(listed.sharesAtoms) : null;
  const known = free !== null && free > 0n;
  // With part of the share waiting, a percentage is of the free part only, so the whole it stands for is said too.
  const percentShown = amount === "ALL" ? 100 : percent;
  const waits = me && me.lockedSharesAtoms !== "0" && known ? free : null;
  const shareNote = waits === null ? "of your share" : `of what is free (${(waits * BigInt(percentShown)) / BigInt(me!.sharesAtoms)}% of your share)`;
  const chosen = known ? (amount === "ALL" ? free : partShares(free, percent)) : typedAtoms(some);
  const shares = chosen !== null && chosen > 0n ? chosen : null;
  const preview = useResource(`exit-preview:${groupId}:${shares}`,
    async (signal) => (shares ? assetApi("assetExitPreview", { params: { id: groupId }, query: { sharesAtoms: String(shares) }, signal }) : null), 20_000);
  const claim: Pair | null = preview.data ? [BigInt(preview.data.claim.usdcAtoms), BigInt(preview.data.claim.xlmAtoms)] : null;

  const facts = useResource(`pool-facts:${groupId}:${shares}`, async (signal) => ({
    ...await assetApi("assetPoolFacts", { params: { id: groupId }, query: shares ? { sharesAtoms: String(shares) } : {}, signal }),
    asked: shares, at: Date.now(),
  }), 15_000);
  const [seen, setSeen] = useState(facts.data);
  if (facts.data && facts.data !== seen) setSeen(facts.data);
  lastRead.current = facts.data ?? seen;
  const read = facts.data ?? seen;
  const now = useNow(5_000);
  // Only a reading of these very shares, less than a minute old, says anything about paying.
  const fresh = facts.data && facts.data.asked === shares && now - facts.data.at < FRESH_MS ? facts.data : null;
  const factOf = (leg: PoolLeg) => fresh?.pools.find((p) => p.pool === leg.pool && p.asset === leg.coin);
  const legs: PoolLeg[] | null = (read?.pools ?? balances?.positions)?.map((p) => ({ kind: "Pool", pool: p.pool, coin: p.asset })) ?? null;

  const cash = coins.flatMap((coin): Leg[] => [{ kind: "Reserved", coin }, { kind: "Free", coin }]);
  const cashGiven = cash.filter((l) => given.includes(legKey(l)));
  // The contract pays the whole part of a coin from free cash when a pool says it cannot: the slice of cash and every
  // pool together, rounded once. Giving up Free cash turns that fallback off. Where each pool's holding is not known,
  // one atom a pool is allowed for that rounding.
  const covered = (coin: Coin): boolean => {
    if (!shares) return false;
    if (cashGiven.some((l) => l.kind === "Free" && l.coin === coin)) return false;
    if (fresh?.coins.some((c) => c.asset === coin)) return cashCovers(fresh, shares, coin, cashGiven);
    const held = balances?.assets.find((a) => a.asset === coin);
    if (!held || !claim) return false;
    const cashNow = BigInt(held.cashAtoms);
    const reserved = BigInt(held.reservedExitAtoms);
    const have = cashNow > reserved ? cashNow - reserved : 0n;
    const rounding = BigInt(balances?.positions.filter((p) => p.asset === coin).length ?? 0);
    return claim[slotOf(coin)] + rounding <= have;
  };
  const verdict = (leg: PoolLeg): PoolStanding => {
    if (poolState) return poolState(leg);
    const state = factOf(leg)?.state;
    return state === "CAN" ? "can" : state === "CANNOT" ? "cannot" : "unknown";
  };
  const mineAll = me ? BigInt(me.sharesAtoms) : null;
  const pools: StandingPool[] = (legs ?? []).map((leg) => {
    const fact = read?.pools.find((p) => p.pool === leg.pool && p.asset === leg.coin);
    const total = read ? BigInt(read.totalShares) : 0n;
    return {
      leg, state: covered(leg.coin) ? "covered" : verdict(leg),
      mine: fact?.positionAtoms && mineAll !== null && total > 0n ? (BigInt(fact.positionAtoms) * mineAll) / total : null,
      free: fact?.freeAtoms ? BigInt(fact.freeAtoms) : null,
    };
  });
  // Only what is offered now can be given up, and a tick on anything else is taken off, so that it cannot come back by itself.
  // A pool may say it can pay and then fail, so none is out of reach: `anyway` offers them all.
  const offeredPools = giveUp ? pools.filter((p) => anyway || !fine(p.state)).map((p) => p.leg) : [];
  const offered: Leg[] = [...offeredPools, ...cash];
  const offeredKeys = offered.map(legKey).join();
  useEffect(() => { setGiven((list) => list.filter((k) => offeredKeys.includes(k))); }, [offeredKeys]);
  const give = (key: string, on: boolean) => setGiven((list) => (on ? [...list, key] : list.filter((k) => k !== key)));
  const forfeit = how === "NOW" ? offered.filter((l) => given.includes(legKey(l))) : [];
  /** What the exit would pay of a coin with `forfeit` left out, as the contract slices it. Null where a pool is unread. */
  const rest = (coin: Coin): bigint | null => {
    const of = fresh?.coins.find((c) => c.asset === coin);
    if (!fresh || !of || !shares || BigInt(fresh.totalShares) <= 0n) return null;
    const gone = (leg: Leg) => forfeit.some((l) => legKey(l) === legKey(leg));
    const cashNow = gone({ kind: "Free", coin }) ? 0n : BigInt(of.cashAtoms) - (gone({ kind: "Reserved", coin }) ? BigInt(of.reservedExitAtoms) : 0n);
    const parts = fresh.pools.filter((p) => p.asset === coin && !gone({ kind: "Pool", pool: p.pool, coin })).map((p) => p.partAtoms);
    return parts.some((p) => p === null) ? null : parts.reduce((sum, p) => sum + BigInt(p!), (cashNow * shares) / BigInt(fresh.totalShares));
  };
  const before = payout(claim, balances, shares, forfeit);
  const about: [bigint | null, bigint | null] = ([coinAt(where.group.mode as Mode, 0), "XLM"] as const).map((coin, at) =>
    (forfeit.some((l) => l.coin === coin) ? rest(coin) ?? before[at]! : claim ? claim[at]! : rest(coin))) as [bigint | null, bigint | null];
  const minimum = (coin: Coin): bigint | null => {
    const at = slotOf(coin);
    if (lowest[coin].trim()) return typedAtoms(lowest[coin]) ?? (amountProblem(lowest[coin]) === "Enter more than nothing." ? 0n : null);
    // Of what would be paid with the given-up parts left out: otherwise the contract would refuse for too little.
    return about[at] === null ? 0n : (about[at] * 99n) / 100n;
  };
  const min: (bigint | null)[] = [minimum(coinAt(where.group.mode as Mode, 0)), minimum("XLM")];
  const both = forfeit.some((l) => l.kind === "Free" && forfeit.some((o) => o.kind === "Reserved" && o.coin === l.coin));
  const tooMany = forfeit.length > MOST_GIVEN;
  const seconds = Math.round(Number(days) * 86_400);
  // A click while the figures are still being read would otherwise accept any amount without saying so.
  const waiting = !!shares && preview.loading && !preview.data && !preview.error && Object.values(lowest).every((v) => !v.trim());
  const ready = !waiting && shares !== null && min.every((m) => m !== null) && !both && !tooMany && (how === "NOW" || (seconds >= 600 && seconds <= 30 * 86_400));
  const unbounded = shares !== null && !waiting && coins.some((c) => about[slotOf(c)] === null && !lowest[c].trim());

  if (review) {
    // A pool that changed since it was ticked: what was reviewed no longer holds, so it is not signed.
    const stale = review.forfeit.some((leg, i) => leg.kind === "Pool" && !fine(review.states[i])
      && fine(pools.find((p) => legKey(p.leg) === legKey(leg))?.state));
    // Each part by itself, by what was read of it when it was chosen: one given up knowing that it could be paid is not
    // held up, and pressing "anyway", or an earlier attempt that failed, says nothing about the others.
    const checkAgain = async (): Promise<string | null> => {
      if (!review.forfeit.some((l) => l.kind === "Pool")) return null;
      const again = await assetApi("assetPoolFacts", { params: { id: groupId }, query: { sharesAtoms: String(review.shares) } }).catch(() => null);
      if (!again) return null;
      const pays = review.forfeit.some((leg, i) => leg.kind === "Pool" && !fine(review.states[i])
        && again.pools.find((p) => p.pool === leg.pool && p.asset === leg.coin)?.state === "CAN");
      if (pays) return "A pool you are giving up can pay now, so nothing was signed. Go back and look again.";
      const cashPays = review.forfeit.some((leg, i) => leg.kind === "Pool" && !fine(review.states[i])
        && cashCovers(again, review.shares, leg.coin, review.forfeit));
      return cashPays ? "The group's cash can pay your part now, so nothing was signed. Go back and look again." : null;
    };
    const least = { sharesAtoms: String(review.shares), minUsdcAtoms: String(review.min[0]), minXlmAtoms: String(review.min[1]) };
    const approx = review.about.every((a) => a !== null) ? bothCoins(review.about as Pair, coins) : null;
    return (
      <ApprovalSheet title={review.how === "NOW" ? "Leave the group's money" : "Queue a withdrawal"} heading="Take out?" where={where}
        onClose={onClose} onBack={() => { setReview(null); setWentBack(true); }} before={checkAgain}
        remake={stale ? () => {
          const stuck = review.forfeit.filter((l) => l.kind === "Pool").map(legKey);
          setGiven((list) => list.filter((k) => !stuck.includes(k)));
          setChanged(true); setReview(null); setWentBack(true);
        } : undefined}
        intent={review.how === "NOW" ? { kind: "EXIT", shares: review.shares, min: review.min, forfeit: review.forfeit }
          : { kind: "WITHDRAW", shares: review.shares, min: review.min, deadlineSeconds: review.seconds }}
        lead={<>
          <p className="money-note money-lead-note">About</p>
          <Coins figures={coins.map((c) => [c, review.about[slotOf(c)] ?? null])} />
          <p className="money-note money-lead-note">Never less than {bothCoins(review.min, coins)}</p>
          {coins.some((c) => review.about[slotOf(c)] === null && review.min[slotOf(c)] === 0n)
            && <p className="money-note money-lead-note money-warn">Not every amount can be known now, so for those any amount is accepted.</p>}
        </>}
        done={review.how === "NOW" ? "It is in your wallet." : "Queued, not paid yet. It goes out when cash is free."}
        facts={[
          ["Shares you give back", shareCount(review.shares)],
          ["You get", "Your share of each coin, to your own account. Nothing is sold or converted."],
          ...(approx ? [["About", approx] as const] : []),
          ["Never less than", bothCoins(review.min, coins)],
          ...(review.how === "QUEUE" ? [["Paid", "When the cash is free. It is not a payment yet."] as const] : []),
        ]}
        prepare={(key) => (review.how === "NOW"
          ? assetApi("assetExit", { params: { id: groupId }, key, body: {
            ...least, forfeit: review.forfeit.map((l) => (l.kind === "Pool" ? { leg: "POOL" as const, pool: l.pool, asset: l.coin } : { leg: l.kind === "Free" ? "FREE" as const : "RESERVED" as const, asset: l.coin })),
          } }).catch((error: unknown) => {
            if (error instanceof ApiFailure && error.refused) {
              sessionStorage.setItem(failedKey(groupId), "1");
              setAnyway(true); setMore(true); setGiveUp(true);
            }
            throw error;
          })
          : assetApi("assetWithdraw", { params: { id: groupId }, key, body: { ...least, deadlineSeconds: review.seconds } }))}>
        {review.forfeit.map((leg, i) => <Notice key={legKey(leg)} tone="warn"><strong>You give up</strong> {givenLine(balances, leg, review.shares, review.parts[i])}.</Notice>)}
        {review.forfeit.length > 0 && <p className="money-note money-warn">What you give up stays with the others and cannot be had back.</p>}
      </ApprovalSheet>
    );
  }

  return (
    <Sheet title="Take out" onClose={onClose}>
      {balances?.frozen && <Notice tone="warn">{FROZEN}</Notice>}
      <form className="money-form" aria-label="Take out" onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        setChanged(false);
        setReview({
          how, shares, min: [min[0]!, min[1]!], forfeit, seconds, about,
          states: forfeit.map((l) => pools.find((p) => legKey(p.leg) === legKey(l))?.state ?? null),
          parts: forfeit.map((l) => (l.kind === "Pool" ? factOf(l)?.partAtoms : null)).map((p) => (p ? BigInt(p) : null)),
        });
      }}>
        {known ? (
          <>
            <Choice label="How much" value={amount} options={[["ALL", "All"], ["PART", "Part"]]} onChange={setAmount} />
            <Big note={shareNote}>{percentShown}%</Big>
            <input type="range" min="1" max="100" step="1" value={percentShown} aria-label="Part of your share"
              aria-valuetext={`${percentShown}% ${shareNote}`} onChange={(e) => { setPercent(Number(e.target.value)); setAmount("PART"); }} />
          </>
        ) : (
          <>
            <p className="money-note">{free === null ? "Your shares cannot be read just now. You can still enter how many to take out."
              : me && me.lockedSharesAtoms !== "0" ? "All your shares shown here are waiting in a withdrawal. Cancel it to take them out another way, or enter how many."
              : "No free shares are shown for you. If that is wrong, enter how many to take out."}</p>
            <AmountInput label="Shares to give back" value={some} onChange={setSome} />
          </>
        )}
        <AssetFailure error={preview.error} what="Working out what you would get" />
        <div className="money-get" role="status">
          {about.some((a) => a !== null) || forfeit.length ? <><p>You get about</p><Coins figures={coins.map((c) => [c, about[slotOf(c)]])} /></>
            : shares ? <p>What you would get cannot be shown yet. You can still take it out.</p> : <p>Choose how much.</p>}
        </div>
        <Choice label="When" quiet value={how} options={[["NOW", "Now"], ["QUEUE", "When cash is free"]]} onChange={setHow} />
        {how === "QUEUE" && <Field label="Wait at most (days, up to 30)">{(id) => <input id={id} type="number" min="1" max="30" value={days} onChange={(e) => setDays(e.target.value)} />}</Field>}
        <button type="button" className="money-more" aria-expanded={more} onClick={() => setMore(!more)}>More options</button>
        {more && (
          <div className="money-options">
            {how === "NOW" && (
              <>
                <p className="money-note">If a lending pool can't pay, your part of that coin is paid from the group's cash when there is enough. Otherwise this attempt fails and nothing is lost. Try it the normal way first.</p>
                <button type="button" className="money-link money-stuck" aria-expanded={giveUp} onClick={() => setGiveUp(!giveUp)}>Give up a stuck part</button>
                {giveUp && <StuckPools balances={balances} mine={mineAll} pools={pools} given={given} onGive={give} unread={legs === null} anyway={anyway} onAnyway={() => setAnyway(true)} />}
                <StuckCash legs={cash} given={given} onGive={give} />
              </>
            )}
            <p className="money-note">Lowest you accept</p>
            {coins.map((coin) => (
              <div className="money-low" key={coin}>
                <CoinMark coin={coin} size={18} />
                <AmountInput label={`Lowest ${coin}`} value={lowest[coin]} onChange={(v) => setLowest((l) => ({ ...l, [coin]: v }))} />
                <span className="money-note">{lowest[coin].trim() ? "" : about[slotOf(coin)] === null ? "Any" : `At least ${grouped(min[slotOf(coin)]!)} ${coin}`}</span>
              </div>
            ))}
          </div>
        )}
        {both && <Notice tone="warn">Choose either all the cash of a coin or only the part set aside, not both.</Notice>}
        {tooMany && <Notice tone="warn">No more than {MOST_GIVEN} parts can be given up at once.</Notice>}
        {changed && <Notice tone="warn">A lending pool changed while you were checking, so its tick was taken off. Look again.</Notice>}
        {forfeit.length > 0 && <Notice tone="warn"><strong>You give up</strong> {forfeit.map(legName).join("; ")}.</Notice>}
        {waiting && <p className="money-note" role="status">Reading what you would get. You can also type the lowest amounts under More options.</p>}
        {unbounded && <p className="money-note">With nothing entered under Lowest you accept, any amount is accepted.</p>}
        <div className="money-foot">
          <p className="money-note">No fee, and you need no money in your account.</p>
          <Pill kind="pri" type="submit" className="money-main" disabled={!ready}>Review</Pill>
        </div>
      </form>
    </Sheet>
  );
}
