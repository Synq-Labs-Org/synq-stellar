/**
 * What the group holds, coin by coin: cash and lent, and on a tap what lies behind the figures. Without a reading, which
 * is while a newer one is awaited, it keeps its place and shows no figure.
 */
import { useState } from "react";
import type { AssetBalances } from "@sync-stellar/schemas";
import { grouped } from "../../../lib/amount.ts";
import type { Coin } from "../../../lib/asset-groups.ts";
import { CoinMark } from "../../../ui/Coin.tsx";
import { AmountRows } from "../parts.tsx";
import "../money-tab.css";

type Price = AssetBalances["value"]["prices"][number];
const age = (time: string | null, now: number): string => {
  if (!time) return "no known time";
  const seconds = Math.max(0, (now - Date.parse(time)) / 1000);
  return seconds < 60 ? "less than a minute old" : seconds < 7200 ? `${Math.floor(seconds / 60)} min old` : `${Math.floor(seconds / 3600)} hours old`;
};
const sourceOf = (p: Price, now: number): string => `${p.source === "REFLECTOR" ? "Reflector" : "Chainlink"}, ${age(p.time, now)}`;

export function WhereItIs({ coins, balances, now }: { coins: readonly Coin[]; balances: (AssetBalances & { readAt: string }) | null; now: number }) {
  const [open, setOpen] = useState<Coin | null>(null);
  return (
    <section className="money-where" aria-labelledby="money-where">
      <div className="money-cap">
        <h3 id="money-where">Where it is</h3>
        <p aria-hidden="true"><i className="money-key" />Cash<i className="money-key lent" />Lent</p>
      </div>
      {coins.map((coin) => {
        const asset = balances?.assets.find((a) => a.asset === coin);
        const held = asset ? BigInt(asset.heldAtoms) : 0n;
        // Thousandths, cut in whole numbers: the drawing only. The figures beside it are the amounts.
        const cash = asset && held > 0n ? Number((BigInt(asset.cashAtoms) * 1000n) / held) : 0;
        const pools = (balances?.positions ?? []).filter((p) => p.asset === coin);
        const prices = (balances?.value.prices ?? []).filter((p) => p.pair.startsWith(`${coin}/`));
        const shown = open === coin && !!balances;
        return (
          <div key={coin} className="money-coin">
            <button type="button" disabled={!balances} aria-expanded={shown} aria-controls={`money-coin-${coin}`} onClick={() => setOpen(shown ? null : coin)}>
              <span className="money-coin-line">
                <CoinMark coin={coin} size={22} />
                <span>{asset ? `${grouped(asset.cashAtoms)} ${coin} cash` : `${coin}: ${balances ? "Not known" : "…"}`}</span>
                <span>{asset ? `${grouped(asset.inPoolsAtoms)} lent` : balances ? "Not known" : "…"}</span>
              </span>
              <span className="money-holds" aria-hidden="true">
                <i className="lent" style={{ width: `${held > 0n ? 100 : 0}%` }} /><i style={{ width: `${cash / 10}%` }} />
              </span>
            </button>
            <div id={`money-coin-${coin}`} hidden={!shown}>
              {shown && (
                <AmountRows rows={[
                  ["Set aside for withdrawals", asset ? `${grouped(asset.reservedExitAtoms)} ${coin}` : "Not known"],
                  ["Lending pool", pools.length ? <span className="money-pools">{pools.map((p) => <code key={p.pool}>{p.pool}</code>)}</span> : "None"],
                  ["Read", `${balances!.readAt}, ledger ${balances!.ledger}`],
                  ["Price source", prices.length ? prices.map((p) => sourceOf(p, now)).join("; ") : "No price is used"],
                ]} />
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
