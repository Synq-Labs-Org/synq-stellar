/** The estimate of the whole value of a two-coin group, with the age and source of its prices. Never a payment. */
import type { AssetBalances } from "@sync-stellar/schemas";
import { coinAmount } from "../../lib/asset-groups.ts";
import type { AssetParams } from "../../lib/asset-groups-params.ts";
import { dateTime } from "../../lib/network.ts";
import { Facts } from "../../ui/components.tsx";

type Price = AssetBalances["value"]["prices"][number];
/** The oldest a price may be, in seconds: what the signed rules say, or else the most any rules may say. */
const oldest = (price: Price, terms: AssetParams | null): number => {
  const limits = terms?.price[0];
  return price.source === "REFLECTOR" ? Number(limits?.reflectorMaxAge ?? 600n)
    : price.pair === "XLM/USD" ? Number(limits?.xlmMaxAge ?? 14_400n) : Number(limits?.usdcMaxAge ?? 90_000n);
};
/** The contract's reasons, in words. */
const WHY_NOT: Record<string, string> = {
  PriceStale: "The price is too old to add the coins up.",
  PriceMissing: "There is no price to add the coins up with.",
  PriceDivergence: "The two price sources disagree, so the coins are not added up.",
  PriceInvalid: "A price source gave a price that cannot be used, so the coins are not added up.",
  PriceOutOfBounds: "The price is outside what this group allows, so the coins are not added up.",
  OracleCodeMismatch: "A price source has changed, so the coins are not added up.",
  price_sources: "The price sources are not the ones Sync reviewed, so the coins are not added up.",
};
const ago = (seconds: number): string => (seconds < 60 ? "less than a minute ago" : seconds < 7200 ? `${Math.floor(seconds / 60)} minutes ago` : `${Math.floor(seconds / 3600)} hours ago`);

export function Value({ balances, readAt, terms, now }: { balances: AssetBalances; readAt: string; terms: AssetParams | null; now: number }) {
  const value = balances.value;
  const ages = value.prices.map((p) => ({ ...p, age: p.time ? Math.max(0, (now - Date.parse(p.time)) / 1000) : null }));
  const unread = ages.some((p) => p.age === null);
  const stale = ages.some((p) => p.age !== null && p.age > oldest(p, terms));
  const known = ages.flatMap((p) => (p.age === null ? [] : [p.age]));
  const sources = new Set(ages.map((p) => p.source)).size;
  const range = value.status !== "OK" ? "" : value.lowAtoms === value.highAtoms ? coinAmount(value.lowAtoms, value.asset) : `${coinAmount(value.lowAtoms, value.asset)} to ${coinAmount(value.highAtoms, value.asset)}`;
  return (
    <>
      {stale ? <p className="muted">No estimate of the whole value: a price is older than this group allows.</p>
        : unread ? <p className="muted">No estimate of the whole value: a price cannot be read right now.</p>
        : value.status !== "OK" ? <p className="muted">{WHY_NOT[value.reason] ?? <>No estimate of the whole value: <bdi>{value.reason}</bdi></>}</p>
        : <p>Estimated value of everything: <strong>about {range}</strong>. An estimate, not a payment.</p>}
      {known.length > 0 && <p className="muted">Prices from {sources === 1 ? "one source" : "two sources"}, the oldest {ago(Math.max(...known))}.</p>}
      <details className="exact">
        <summary>{value.prices.length ? "Price details" : "When this was read"}</summary>
        <Facts items={[
          ...value.prices.map((p) => [`${p.source === "REFLECTOR" ? "Reflector" : "Chainlink"}, ${p.pair}`, p.time ? `Written ${dateTime(p.time)}` : "No known time"] as const),
          ["Balances read", `${readAt}, ledger ${balances.ledger}`],
        ]} />
      </details>
    </>
  );
}
