/**
 * For someone who has left a group chat and still holds shares: where to find the group, and a page that shows their
 * share and takes it out. Nothing is added, proposed or voted from here.
 */
import { useState } from "react";
import { api, ApiFailure } from "../../lib/api.ts";
import { useNow, useResource } from "../../lib/hooks.ts";
import { coinsOf, partOf, shareCount, type Mode } from "../../lib/asset-groups.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import type { Where } from "../../lib/asset-groups-operation.ts";
import { Facts, Notice, PageHeading, Pill, Section } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { SignedHere } from "./Approval.tsx";
import { Leave } from "./Leave.tsx";
import { AssetFailure, bothCoins, CoinBlock } from "./parts.tsx";
import { AssetWithdrawals } from "./Withdrawals.tsx";

const held = (signal: AbortSignal) => assetApi("assetHeld", { params: {}, signal });

export function HeldGroups() {
  const read = useResource("held-asset-groups", held);
  if (read.error) return <AssetFailure error={read.error} what="Money in groups you have left" />;
  if (!read.data?.groups.length) return null;
  return (
    <Section title="You still have money here">
      <p className="muted">Groups you have left. You can look and take your money out, nothing more.</p>
      <div className="tiles">
        {read.data.groups.map((g) => (
          <a key={g.groupId} className="tile" href={`#/held/${g.groupId}`}>
            <strong><bdi>{g.name}</bdi></strong>
            {!g.checked && <span className="muted">The ledger could not be read just now.</span>}
            <span className="tile-open">Take money out <span className="tile-dot"><Icon name="right" /></span></span>
          </a>
        ))}
      </div>
    </Section>
  );
}

export function HeldPage({ groupId }: { groupId: string }) {
  const list = useResource("held-asset-groups", held);
  const group = useResource(`asset-group:${groupId}`, (signal) => assetApi("assetGroup", { params: { id: groupId }, signal }));
  const account = useResource("held-account", (signal) => api("account", { signal }));
  const balances = useResource(`asset-balances:${groupId}`, (signal) => assetApi("assetBalances", { params: { id: groupId }, signal }), 15_000);
  const holders = useResource(`asset-holders:${groupId}`, (signal) => assetApi("assetHolders", { params: { id: groupId }, signal }), 30_000);
  const withdrawals = useResource(`asset-withdrawals:${groupId}`, (signal) => assetApi("assetWithdrawals", { params: { id: groupId }, signal }), 10_000);
  const [leaving, setLeaving] = useState(false);
  const now = useNow(15_000);
  const reload = () => { balances.reload(); holders.reload(); withdrawals.reload(); };
  const name = list.data?.groups.find((g) => g.groupId === groupId)?.name ?? "A group you left";
  const data = balances.data;
  const mode = group.data?.mode as Mode | null | undefined;
  const member = account.data?.smartAccount;
  const where: Where | null = group.data?.mode && member ? { groupId, group: group.data, member } : null;
  const shares = data ? BigInt(data.me.sharesAtoms) : null;
  const waiting = data ? BigInt(data.me.lockedSharesAtoms) : 0n;
  const mine = withdrawals.data?.withdrawals.filter((w) => w.mine) ?? [];

  // The server shows the group to someone outside its chat only while they hold shares.
  const gone = [group.error, balances.error].some((e) => e instanceof ApiFailure && e.code === "GROUP_NOT_FOUND");

  return (
    <>
      <PageHeading title={<bdi>{name}</bdi>} lead="You have left this group. Your share of its money is still yours." />
      <p><a href="#/">Back to groups</a></p>
      <div className="content asset-held">
        {gone ? <Notice>You hold no shares here any more, so there is nothing left to take out.</Notice> : <>
        <AssetFailure error={group.error ?? balances.error} what="Your money in this group" />
        {!where && !group.error && <p className="pad muted" role="status">Reading the group…</p>}
        {where && mode && (leaving ? (
          <Leave where={where} balances={data} holders={holders.data} onClose={() => { setLeaving(false); reload(); }} />
        ) : (
          <>
            {data && <CoinBlock orb={groupId} label="What the group holds" figures={coinsOf(mode).map((c) => [c, data.assets.find((a) => a.asset === c)?.heldAtoms ?? null] as const)} />}
            <Section title="Your share">
              {data && shares !== null ? (
                <Facts items={[
                  ["Your shares", shareCount(shares)],
                  ["Your part of the group", partOf(shares, BigInt(data.totalShares))],
                  ...(waiting > 0n ? [["Waiting in withdrawals", shareCount(waiting)] as const] : []),
                  ["Leaving now would pay about", bothCoins([BigInt(data.me.claim.usdcAtoms), BigInt(data.me.claim.xlmAtoms)], coinsOf(mode))],
                ]} />
              ) : <p className="muted">Not known just now.</p>}
              {shares !== null && shares === waiting ? <p className="muted">All your shares are waiting in a withdrawal, below. Cancel it to take them out another way.</p>
                : <div className="actions"><Pill kind="pri" onClick={() => setLeaving(true)}>Take out</Pill></div>}
            </Section>
            {mine.length > 0 && (
              <Section title="Your withdrawals">
                <AssetWithdrawals where={where} list={mine} balances={data} now={now} onChanged={reload} />
              </Section>
            )}
          </>
        ))}
        </>}
        <SignedHere groupId={groupId} />
      </div>
    </>
  );
}
