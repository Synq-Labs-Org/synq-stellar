/**
 * Adding money in a side sheet. Every figure comes from the group's own preview; nothing is converted. In a group of
 * both coins, typing one fills in the other in the group's own proportion, and the member ticks that they own a share of
 * everything before anything is prepared. Opened from a card, it fills only the coin and amount the person wrote.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ASSET_REFUSALS, type AssetBalances, type AssetDepositRequest, type AssetOperation, type AssetTermsView } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import { assetRefusal } from "../../lib/asset-groups-words.ts";
import { useDraftRead, useDraftRef, useFilling, type Applied, type OpenDraft } from "../../lib/draft.ts";
import { useResource } from "../../lib/hooks.ts";
import { shortTime } from "../../lib/network.ts";
import {
  accepts, amountProblem, atLeast, coinAmount, coinAt, slotOf, coinsOf, NO_CONVERSION, partOf, shareCount, typedAtoms, workedExample, type Coin, type Mode, type Pair,
} from "../../lib/asset-groups.ts";
import { formatAtoms } from "../../lib/amount.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import type { Intent, Where } from "../../lib/asset-groups-operation.ts";
import { Notice, Pill } from "../../ui/components.tsx";
import { CoinMark } from "../../ui/Coin.tsx";
import { FillNote, Missing, Wrote } from "../../ui/Filled.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Sheet } from "../../ui/Sheet.tsx";
import { followAtoms, mostShares } from "../group/money-tab/sums.ts";
import { Big, Choice, Coins, useStillSheet } from "../group/money-tab/pieces.tsx";
import { ApprovalSheet, type Prepared } from "./ApprovalSheet.tsx";
import { EuroAdd } from "./EuroAdd.tsx";
import { euroHeld } from "./euro-money.ts";
import { AssetFailure, bothCoins } from "./parts.tsx";

/** `takes` and `shares` are what the form last showed, to say what moved; `total` is the group's shares then. */
interface Chosen { body: AssetDepositRequest; intent: Intent; facts: [string, string][]; takes: Pair; shares: bigint; total: bigint | null }

const pick = slotOf;
const otherCoin = (coin: Coin): Coin => (coin === "XLM" ? "USDC" : "XLM");
const heldOf = (balances: AssetBalances, coin: Coin): bigint => BigInt(balances.assets.find((a) => a.asset === coin)?.heldAtoms ?? "0");
const noLonger = (coin: Coin): string => `The group holds ${otherCoin(coin)} now, so ${coin} cannot be added on its own.`;

function CoinField({ coin, label, value, note, onChange }: { coin: Coin; label: string; value: string; note?: ReactNode; onChange: (text: string) => void }) {
  const problem = amountProblem(value);
  return (
    <div className="money-field">
      <label>
        <CoinMark coin={coin} size={30} />
        <span aria-hidden="true">{coin}</span>
        <input inputMode="decimal" autoComplete="off" placeholder="0" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
          aria-invalid={problem ? true : undefined} />
      </label>
      {note}
      {problem && <p className="bad" role="alert">{problem}</p>}
    </div>
  );
}

interface AddMoneyProps {
  where: Where; balances: AssetBalances | null; terms: AssetTermsView | null; now: number; onClose: () => void;
  /** The group's name, which a euro group's sheet says. */
  name?: string | undefined;
  /** Stands above the form, such as the choice between adding directly and privately. */
  top?: ReactNode;
}

export function AddMoney(props: AddMoneyProps) {
  const draftRef = useDraftRef();
  // A new card starts a new form: nothing typed or filled for one is carried to another.
  return <AddSheet key={draftRef ?? "by hand"} draftRef={draftRef} {...props} />;
}

/** The draft, and what of it went into the form: the text put in the field of the coin written, if any was. */
interface Filled { draft: OpenDraft<"DEPOSIT">; put: { coin: Coin; text: string } | null }

function AddSheet({ draftRef, where, balances, terms, now, onClose, top, name }: AddMoneyProps & { draftRef: string | null }) {
  const { groupId, group } = where;
  const mode = group.mode as Mode;
  const mixed = mode === "MIXED";
  const active = terms?.active ?? null;
  // In a group of both, one coin alone is taken without a price while the group holds none of the other. Otherwise it
  // needs a price, which is for testing and off unless the group turns it on.
  const oneAtPrice = mixed && group.pricedDepositDeployed && !!active?.price?.pricedDeposit;
  const [picked, setPicked] = useState<"BOTH" | Coin>("BOTH");
  const alone = (["USDC", "XLM"] as Coin[]).filter((c) => oneAtPrice || (balances !== null && heldOf(balances, otherCoin(c)) === 0n));
  const kind: "BOTH" | Coin = !mixed ? coinsOf(mode)[0]! : picked !== "BOTH" && alone.includes(picked) ? picked : "BOTH";
  // The group got the other coin after one coin alone was chosen.
  const gone = mixed && picked !== "BOTH" && balances !== null && !alone.includes(picked) ? picked : null;
  const [text, setText] = useState<Record<Coin, string>>({ USDC: "", XLM: "", EURC: "" });
  const [priced, setPriced] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [step, setStep] = useState<"amount" | "share">("amount");
  const [review, setReview] = useState<Chosen | null>(null);
  const [wentBack, setWentBack] = useState(false);
  useStillSheet(!!review || wentBack);
  const [filled, setFilled] = useState<Filled | null>(null);

  // The other coin of a group of both is left empty: the person did not write it.
  function fill(draft: OpenDraft<"DEPOSIT">): Applied {
    const coin = draft.coin.filled && accepts(mode, draft.coin.asset) ? draft.coin.asset : null;
    const put = coin && draft.amount.filled && BigInt(draft.amount.atoms) > 0n ? { coin, text: formatAtoms(BigInt(draft.amount.atoms), 7) } : null;
    setFilled({ draft, put });
    if (!put) return "nothing";
    setText({ USDC: "", XLM: "", EURC: "", [put.coin]: put.text });
    return mixed ? "partly" : "filled";
  }
  const read = useDraftRead(draftRef);
  const { note, touched } = useFilling({ read, kind: "DEPOSIT", groupId, apply: fill });
  const put = filled?.put ?? null;
  /** What was written is still what is in the field. */
  const stands = !!put && text[put.coin] === put.text;

  // The first slot's field is the group's own first coin: EURC in a euro group.
  const typed: Pair = [kind === "XLM" ? 0n : typedAtoms(text[kind === "BOTH" ? "USDC" : kind]) ?? 0n, kind === "BOTH" || kind === "XLM" ? typedAtoms(text.XLM) ?? 0n : 0n];
  const complete = kind === "BOTH" ? typed[0] > 0n && typed[1] > 0n : typed[pick(kind)] > 0n;
  const query: Record<string, string> | null = !complete ? null : kind === "BOTH"
    ? { maxUsdcAtoms: String(typed[0]), maxXlmAtoms: String(typed[1]) }
    : { asset: kind, amountAtoms: String(typed[pick(kind)]) };
  const preview = useResource(`deposit-preview:${groupId}:${JSON.stringify(query)}`,
    async (signal) => (query ? assetApi("assetDepositPreview", { params: { id: groupId }, query, signal }) : null), 20_000);

  const closed = !group.newDepositsEnabled ? "New deposits are switched off for these groups at the moment. Leaving still works."
    : group.status !== "READY" ? "The group is still being set up."
    : !terms ? null
    : !active ? "Nothing can be added until the group's rules are signed."
    : active.paused ? "The group is paused, so nothing can be added. Leaving still works."
    : Date.parse(active.expiresAt) <= now ? "The group's rules have expired. New rules must be signed first. Leaving still works."
    : !active.members.some((m) => m.address === where.member) ? "You are not in the group's signed rules yet."
    : null;

  const quote = preview.data;
  const shares = quote ? BigInt(quote.sharesAtoms) : 0n;
  const taken: Pair = quote ? [BigInt(quote.takes.usdcAtoms), BigInt(quote.takes.xlmAtoms)] : [0n, 0n];
  const holdings: Pair | null = balances ? ([coinAt(mode, 0), "XLM"] as const).map((c) => BigInt(balances.assets.find((a) => a.asset === c)?.heldAtoms ?? "0")) as Pair : null;
  const total = balances ? BigInt(balances.totalShares) : null;
  const example = quote && holdings && total !== null ? workedExample(holdings, total, taken, shares) : null;
  const part = !complete ? "0%" : !quote || total === null ? "Not known" : partOf(shares, total + shares);
  const needsPrice = quote?.priced === true;
  const lent = preview.error instanceof ApiFailure && preview.error.field === ASSET_REFUSALS.bothWhileLent.field;
  // A figure read before the money was lent is not one to go on with.
  const quoted = !lent && !closed && !!active && !!quote && shares > 0n && (!needsPrice || priced);
  const onePriced = lent && oneAtPrice;
  const failure = lent ? <Notice tone="warn">{assetRefusal(preview.error)}{onePriced && " You can add one coin at a price instead: choose it above."}</Notice>
    : <AssetFailure error={preview.error} what="Working out your share" />;
  const ready = quoted && (!mixed || (understood && !!example));
  const half = kind === "BOTH" && !complete && (typed[0] > 0n || typed[1] > 0n);

  // Typed before the group's figures were read: the other coin is filled once they are there.
  const typedLast = useRef<Coin | null>(null);
  const followable = followAtoms(balances, "USDC", 1n) !== null;
  useEffect(() => {
    const coin = typedLast.current;
    if (!followable || kind !== "BOTH" || !coin) return;
    const other: Coin = coin === "USDC" ? "XLM" : "USDC";
    const atoms = typedAtoms(text[coin]);
    const follow = atoms === null || text[other] ? null : followAtoms(balances, coin, atoms);
    if (follow !== null) setText({ ...text, [other]: formatAtoms(follow, 7) });
  }, [followable]);

  const type = (coin: Coin, value: string) => {
    touched();
    typedLast.current = coin;
    setUnderstood(false);
    const other: Coin = coin === "USDC" ? "XLM" : "USDC";
    const next = { ...text, [coin]: value };
    if (kind === "BOTH" && followAtoms(balances, coin, 1n) !== null) {
      const atoms = typedAtoms(value);
      const follow = atoms === null ? null : followAtoms(balances, coin, atoms);
      next[other] = follow === null ? "" : formatAtoms(follow, 7);
    }
    setText(next);
  };

  const open = () => {
    if (!ready || !active || !quote) return;
    const minShares = atLeast(shares);
    const body: AssetDepositRequest = kind === "BOTH"
      ? { kind: "BOTH", maxUsdcAtoms: String(typed[0]), maxXlmAtoms: String(typed[1]), minSharesAtoms: String(minShares) }
      : { kind: "ONE", asset: kind, amountAtoms: String(typed[pick(kind)]), minSharesAtoms: String(minShares), allowPriced: needsPrice && priced };
    const intent: Intent = body.kind === "BOTH"
      ? { kind: "DEPOSIT_BOTH", most: typed, minShares, rulesHash: active.hash, rulesXdr: active.paramsXdr }
      : { kind: "DEPOSIT_ONE", coin: body.asset, amount: BigInt(body.amountAtoms), minShares, allowPriced: body.allowPriced, rulesHash: active.hash, rulesXdr: active.paramsXdr };
    setReview({
      body, intent, takes: taken, shares, total,
      facts: [
        kind === "BOTH" ? ["You offer at most", bothCoins(typed)] : ["You add", coinAmount(typed[pick(kind)], kind)],
        ["Lowest number of shares you accept", shareCount(minShares)],
        ...(needsPrice ? [["Priced", "Yes, at a price (testing only)"] as [string, string]] : []),
        ...(stands && (kind === "BOTH" || kind === put!.coin) ? [["Filled from", "what you wrote"] as [string, string]] : []),
        ["Network", "Stellar testnet"],
      ],
    });
  };

  if (review) {
    const { body } = review;
    // Only one coin alone without a price rests on what the group holds. The contract refuses it too; this asks first.
    const unpriced = mixed && body.kind === "ONE" && !body.allowPriced ? body.asset : null;
    const stillAlone = async (coin: Coin): Promise<string | null> => {
      try {
        const now = await assetApi("assetBalances", { params: { id: groupId } });
        return heldOf(now, otherCoin(coin)) === 0n ? null : `${noLonger(coin)} Nothing was signed.`;
      } catch {
        return "What the group holds could not be checked, so nothing was signed. Try again.";
      }
    };
    // The amounts are read from the request that will be signed. The number of shares is not in it: only the lowest one
    // accepted is, so the server's figure is held against that and against what the amounts can buy.
    const prepared = (o: AssetOperation): Prepared => {
      const signed: Pair = [BigInt(o.consent.amounts?.usdcAtoms ?? "0"), BigInt(o.consent.amounts?.xlmAtoms ?? "0")];
      const named = o.consent.sharesAtoms === null ? null : BigInt(o.consent.sharesAtoms);
      const short = named !== null && named < BigInt(body.minSharesAtoms);
      const most = mostShares(balances, signed);
      const got = named === null || short || most === null || named > most ? null : named;
      return {
        refused: short ? "The shares named for this request are fewer than the lowest number you sign for, so it cannot be signed. Go back and look again." : undefined,
        lead: <Coins figures={coinsOf(mode).filter((c) => body.kind === "BOTH" || body.asset === c).map((c) => [c, signed[pick(c)]])} />,
        facts: [
          ...(body.kind === "BOTH" ? [["Expected to be taken", bothCoins(signed)] as const] : []),
          ["Shares, about", got === null ? "Not known" : shareCount(got)],
          ["Your part of the group, about", got === null || review.total === null ? "Not known" : partOf(got, review.total + got)],
        ],
        moved: [
          ...coinsOf(mode).filter((c) => signed[pick(c)] > review.takes[pick(c)]).map((c) => `The price moved: ${coinAmount(signed[pick(c)], c)}, not ${coinAmount(review.takes[pick(c)], c)}.`),
          ...(got !== null && got < review.shares ? [`You would get fewer shares: ${shareCount(got)}, not ${shareCount(review.shares)}.`] : []),
        ],
      };
    };
    return (
      <ApprovalSheet title="Add money" heading="Add this?" intent={review.intent} where={where} facts={review.facts} onClose={onClose}
        onBack={() => { setReview(null); setWentBack(true); }} done="It is in the group now."
        remake={unpriced && balances && heldOf(balances, otherCoin(unpriced)) !== 0n ? () => { setReview(null); setWentBack(true); } : undefined}
        before={unpriced ? () => stillAlone(unpriced) : undefined}
        prepared={prepared}
        failed={mode === "EURC_ONLY" ? { words: "It didn't go through. Your money didn't move.", again: () => { setReview(null); setWentBack(true); } } : undefined}
        prepare={(key) => assetApi("assetDeposit", { params: { id: groupId }, body: review.body, key })} />
    );
  }

  /** Beside the filled field: the words. */
  const wrote = (coin: Coin): ReactNode => {
    if (!stands || put!.coin !== coin || !filled!.draft.amount.filled) return null;
    const { words, readAt } = filled!.draft.amount;
    return <Wrote words={words} {...(readAt ? { more: `All of your ${coin} when this was read, ${shortTime(readAt)}` } : {})} />;
  };
  const second: Coin | null = kind === "BOTH" && stands && !text[otherCoin(put!.coin)] && followAtoms(balances, put!.coin, typedAtoms(put!.text) ?? 0n) !== null ? otherCoin(put!.coin) : null;
  if (mode === "EURC_ONLY") {
    return (
      <Sheet title="Add money" onClose={onClose}>
        <EuroAdd name={name} value={text.EURC} onChange={(v) => type("EURC", v)} held={balances ? euroHeld(balances) : null}
          frozen={balances?.frozen === true} ready={ready} onSubmit={() => { touched(); open(); }}
          closed={closed && <>{closed} {!active && <a href={`#/g/${groupId}/mandate`}>See the rules</a>}</>}
          note={<>
            <FillNote note={note} />
            {filled && !filled.draft.amount.filled && <Missing sentence={filled.draft.amount.sentence} />}
            {wrote("EURC")}
            <AssetFailure error={preview.error} what="Working out your share" />
          </>} />
      </Sheet>
    );
  }
  const chips = coinsOf(mode).filter((c) => kind === "BOTH" || kind === c);
  const sharing = step === "share" && mixed;
  return (
    <Sheet title="Add money" onClose={onClose} onBack={sharing ? () => setStep("amount") : undefined}>
      {!sharing && top}
      {closed ? <Notice tone="warn">{closed} {!active && <a href={`#/g/${groupId}/mandate`}>See the rules</a>}</Notice> : (
        <form className="money-form" aria-label="Add money" onSubmit={(e) => {
          e.preventDefault();
          touched();
          if (mixed && !sharing) { if (quoted) setStep("share"); return; }
          open();
        }}>
          {!sharing ? (
            <>
              <FillNote note={note} />
              {filled && !filled.draft.coin.filled && <Missing sentence={filled.draft.coin.sentence} />}
              {filled && !filled.draft.amount.filled && <Missing sentence={filled.draft.amount.sentence} />}
              {mixed && alone.length > 0 && <Choice label="What you add" quiet value={kind} options={[["BOTH", "Both coins"], ...alone.map((c) => [c, `${c} only`] as const)]}
                onChange={(k) => { touched(); setPicked(k); setUnderstood(false); setPriced(false); }} />}
              {gone && <Notice tone="warn">{noLonger(gone)}</Notice>}
              {chips.map((coin) => accepts(mode, coin) && (
                <CoinField key={coin} coin={coin} label={kind === "BOTH" ? `${coin}, at most` : `Amount in ${coin}`} value={text[coin]} note={wrote(coin)} onChange={(v) => type(coin, v)} />
              ))}
              {second && <button type="button" className="link" onClick={() => type(put!.coin, put!.text)}>Fill in the {second} that goes with it</button>}
              {mixed && kind === "BOTH" && <p className={half ? "money-note money-warn" : "money-note"} role="status">
                {half ? "This group takes both coins together" : total === 0n ? "Both coins go in together" : "Type one, the other follows"}</p>}
              <div role="status">
                <Big note="of the group">{part}</Big>
                {!complete ? null : !quote && preview.loading ? <p className="money-note">Working out your share…</p> : kind === "BOTH" && quote && (taken[0] !== typed[0] || taken[1] !== typed[1])
                  ? <p className="money-note">Would be taken now: {bothCoins(taken)}</p> : null}
              </div>
            </>
          ) : (
            <div className="money-share" data-testid="worked-example">
              <p className="money-note">Your coins go in</p>
              <Coins figures={chips.map((c) => [c, quote ? taken[pick(c)] : null])} />
              <Icon name="down" />
              <p className="money-lead">A share of everything comes out</p>
              <p className="money-note">You get {quote ? shareCount(shares) : "Not known"} shares, {part} of the group.</p>
              <p className="money-note">Leaving at once would pay about</p>
              <Coins figures={coinsOf(mode).map((c) => [c, example ? example.back[pick(c)] : null])} />
              <p className="money-note">Prices and the group's mix change. You can get back less than you put in. {NO_CONVERSION}</p>
            </div>
          )}
          {failure}
          {needsPrice && (
            <Notice tone="warn">
              <p><strong>This needs a price, which is for testing only.</strong> You get fewer shares than the value you bring, to protect those already in.</p>
              <label className="check"><input type="checkbox" checked={priced} onChange={(e) => { touched(); setPriced(e.target.checked); }} />Use a price for this deposit</label>
            </Notice>
          )}
          <div className="money-foot">
            {sharing && <label className="check"><input type="checkbox" checked={understood} disabled={!example} onChange={(e) => setUnderstood(e.target.checked)} />I own a share of everything, not my own coins</label>}
            {mixed && !sharing
              ? <Pill kind="pri" type="submit" className="money-main" disabled={!quoted}>Continue</Pill>
              : <Pill kind="pri" type="submit" className="money-main" disabled={!ready}>Review</Pill>}
          </div>
        </form>
      )}
    </Sheet>
  );
}
