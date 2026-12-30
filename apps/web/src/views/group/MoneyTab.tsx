/** Money: what the group has and what part is the reader's; adding to it and taking it out. */
import { useEffect, useSyncExternalStore, type CSSProperties } from "react";
import { grouped } from "../../lib/amount.ts";
import { coinAmount, coinsOf, partOf, type Coin, type Mode } from "../../lib/asset-groups.ts";
import type { Where } from "../../lib/asset-groups-operation.ts";
import { useNow } from "../../lib/hooks.ts";
import { useOperations } from "../../lib/operations.ts";
import { CoinMark } from "../../ui/Coin.tsx";
import { Failure, Notice } from "../../ui/components.tsx";
import { ExampleNotice } from "../../ui/PayParts.tsx";
import { RoundAction, RoundActions } from "../../ui/RoundActions.tsx";
import { AddMoney } from "../asset-groups/AddMoney.tsx";
import { GoalsSection } from "../goals/GoalsSection.tsx";
import { SignedHere } from "../asset-groups/Approval.tsx";
import { Leave } from "../asset-groups/Leave.tsx";
import type { AssetPageProps } from "../asset-groups/Page.tsx";
import { AssetFailure } from "../asset-groups/parts.tsx";
import { useSignedTerms } from "../asset-groups/RulesWords.tsx";
import { Value } from "../asset-groups/Value.tsx";
import { euroHeld, euroRows } from "../asset-groups/euro-money.ts";
import { EuroPeople, EuroTop } from "../asset-groups/EuroMoney.tsx";
import { AssetWithdrawals } from "../asset-groups/Withdrawals.tsx";
import { GroupChainChoice, GroupChainSheet } from "../from-chain/GroupChainSheet.tsx";
import { Funding } from "../Funding.tsx";
import { usePrivateMember } from "../private/moves/GroupData.tsx";
import { GroupRouteOnSheet } from "../private/moves/GroupRoute.tsx";
import { Vault } from "../Vault.tsx";
import { useGroupPage } from "./context.ts";
import { WhereItIs } from "./money-tab/WhereItIs.tsx";
import { OldSection } from "./OldSection.tsx";
import { OrbSlot } from "./orb.tsx";
import { useGroupReads } from "./reads.tsx";
import "./money-tab.css";

export function MoneyTab() {
  const { groupId, tab, me, name, members, names, asset, revision, stream, detail, people } = useGroupPage();
  const goals = tab === "funding" ? null : <GoalsSection groupId={groupId} members={members} me={me} names={names} people={people} vaultMode={asset.group ? asset.group.mode as Mode : null} />;
  if (asset.group) {
    return (
      <>
        {stream === "reconnecting" && <Notice tone="warn">Live updates are interrupted. What you see may be out of date.</Notice>}
        <Failure error={detail.error} what="Group" />
        <MoneyAsset groupId={groupId} group={asset.group} part={tab === "funding" ? "add" : "money"} name={name} people={members} me={me} names={names} onSetUp={asset.reload} />
        {goals}
      </>
    );
  }
  return (
    <OldSection>
      {tab === "funding" ? <Funding groupId={groupId} me={me} /> : <Vault groupId={groupId} revision={revision("SHARES_CREDITED", "REDEEM_STATE", "TX_STATE")} />}
      {goals}
    </OldSection>
  );
}

const onHash = (listener: () => void): (() => void) => {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
};

/** A figure too long for the orb is written smaller, never cut. */
const fit = (figure: string) => ({ "--chars": figure.length }) as CSSProperties;

/** How soon a reading that is older than what was just done is asked for again. */
const BEHIND_MS = 2_000;

/** The money of a group that holds coins. */
export function MoneyAsset({ groupId, group, name, part, people, me }: AssetPageProps & { part: "money" | "add" }) {
  const mode = group.mode as Mode;
  const coins = coinsOf(mode);
  const { balances, terms, holders, withdrawals, reload } = useGroupReads();
  // Taking out has its own address, so that the button at the top of every page opens it too. Adding has one already.
  const hash = useSyncExternalStore(onHash, () => location.hash);
  const leaving = hash.endsWith("?leave");
  const now = useNow(15_000);
  const member = people.find((p) => p.userId === me)?.smartAccount ?? "";
  const where: Where = { groupId, group, member };
  // Known to the group by a private address: the account cannot add or take out, so both go to private money.
  const hidden = usePrivateMember(member);
  const privately = (move: "add" | "out") => `#/wallet/private/group/${groupId}/${move}`;
  useEffect(() => {
    if (hidden && (part === "add" || leaving)) location.replace(privately(leaving ? "out" : "add"));
  }, [hidden, part, leaving]);
  // The latest ledger in which something signed here took effect. A reading from before it is not what the group has now,
  // so none of its figures are shown: they are read again until one from that ledger or after it answers.
  const floor = Math.max(0, ...useOperations(groupId).map((o) => (o.transaction?.finality === "CONFIRMED" ? o.transaction.ledger ?? 0 : 0)));
  const behind = !!balances.data && balances.data.ledger < floor;
  const data = behind ? null : balances.data;
  const reading = (balances.loading || behind) && !balances.error;
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(balances.reload, BEHIND_MS);
    return () => clearTimeout(timer);
  }, [behind, balances.data]);
  const signed = useSignedTerms(terms.data?.active ?? null);
  const close = () => { location.hash = `#/g/${groupId}/vault`; reload(); };

  const heldOf = (coin: Coin): string | null => data?.assets.find((a) => a.asset === coin)?.heldAtoms ?? null;
  const figure = (coin: Coin): string => {
    const atoms = heldOf(coin);
    return atoms !== null ? grouped(atoms) : reading ? "…" : "Not known";
  };
  const mine = data ? BigInt(data.me.sharesAtoms) : null;
  const myPart = data && mine !== null ? (BigInt(data.totalShares) === 0n ? "0%" : partOf(mine, BigInt(data.totalShares))) : reading ? "…" : "Not known";
  const paused = !!terms.data?.active?.paused || !group.newDepositsEnabled;
  const list = withdrawals.data?.withdrawals ?? [];
  const euro = mode === "EURC_ONLY";
  const takeOut = () => { location.hash = hidden ? privately("out") : `#/g/${groupId}/vault?leave`; };

  return (
    <div className="money-page">
      <h2 className="sr-only">Money</h2>
      <ExampleNotice />
      {euro && <EuroTop held={data ? euroHeld(data) : null} reading={reading} closed={paused} addHref={`#/g/${groupId}/funding`} onTakeOut={takeOut} />}
      {!euro && <><OrbSlot size="large">
        <div className="money-orb">
          {coins.map((coin, i) => (
            <p key={coin} className={i ? "money-second" : "money-first"} style={fit(figure(coin))}>
              <span>{figure(coin)}</span><CoinMark coin={coin} size={i ? 18 : 24} /><span className="sr-only">{coin} in the group</span>
            </p>
          ))}
        </div>
      </OrbSlot>
      <div className="money-actions" data-closed={paused ? "" : undefined}>
        <RoundActions>
          <RoundAction icon="plus" label="Add money" first href={hidden ? privately("add") : `#/g/${groupId}/funding`} />
          <RoundAction icon="up" label="Take out" onClick={takeOut} />
        </RoundActions>
      </div></>}
      <AssetFailure error={balances.error} what="Balances" />
      {balances.loading && !balances.data && <p className="money-note" role="status">Reading the group's money…</p>}
      {behind && <p className="money-note" role="status">Updating the figures…</p>}
      <AssetFailure error={withdrawals.error} what="Withdrawals" />
      <AssetWithdrawals where={where} list={list} balances={data} now={now} onChanged={reload} />
      {euro && <EuroPeople rows={euroRows(people, me, data, behind ? null : holders.data ?? null)} reading={reading || holders.loading} />}
      {!euro && <><section className="money-yours">
        <h2 className="sr-only">Your share</h2>
        <strong>{myPart}</strong>
        <p>
          <span>{hidden ? "Yours · private part" : "Yours"}</span>
          <small>{data ? `Leaving now: about ${coins.map((c) => coinAmount(c === "XLM" ? data.me.claim.xlmAtoms : data.me.claim.usdcAtoms, c)).join(" and ")}` : reading ? "…" : "What leaving would pay is not known."}</small>
        </p>
      </section>
      {(data || behind) && <WhereItIs coins={coins} balances={data} now={now} />}
      {data && <div className="asset-value"><Value balances={data} readAt={data.readAt} terms={signed.params} now={now} /></div>}</>}
      <SignedHere groupId={groupId} />
      {!hidden && part === "add" && !leaving && (hash.endsWith("?chain") && mode === "USDC_ONLY"
        ? <GroupChainSheet groupId={groupId} name={name} group={group} member={member} rules={terms.data?.active ?? null} now={now} onClose={close} />
        : <AddMoney where={where} name={name} balances={data} terms={terms.data} now={now} onClose={close}
          top={<><GroupRouteOnSheet groupId={groupId} mixed={mode !== "XLM_ONLY"} />{mode === "USDC_ONLY" && <GroupChainChoice groupId={groupId} member={member} />}</>} />)}
      {!hidden && leaving && <Leave where={where} balances={data} holders={behind ? null : holders.data} onClose={close} />}
    </div>
  );
}
