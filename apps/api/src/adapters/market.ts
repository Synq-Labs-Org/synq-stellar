/** The research snapshot behind the group's next decision. A read that fails shows as such. */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { buildSnapshot } from "@sync-stellar/intelligence";
import { verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import type { MarketReader } from "../market.ts";
import type { MarketPort } from "../ports.ts";
import { retried } from "../reads.ts";
import { Refusal } from "@sync-stellar/domain";

const isoOf = (seconds: bigint): string => new Date(Number(seconds) * 1000).toISOString();

export function marketPort(deps: { pool: Pool; client: ChainClient; pins: WasmPins; market: MarketReader }): MarketPort {
  return {
    async snapshot(userId, groupId) {
      const found = await deps.pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId]);
      if (!found.rowCount) throw new Refusal("GROUP_NOT_FOUND");
      const { vault } = await retried(() => verifiedContracts(deps.pool, deps.client, deps.pins, groupId));
      // Read and checked together: observations too far apart are read again, under the same limit.
      const { read, snapshot } = await retried(async () => {
        const read = await deps.market.read(vault, { partial: true });
        const snapshot = buildSnapshot({ networkId: deps.client.network.networkId, required: [...read.required], observations: [...read.observations] }, { maxLedgerSpread: 20 });
        return { read, snapshot };
      });
      const prices = snapshot.observations.filter((o) => o.kind === "PRICE");
      // A feed can be read now and hold a price written hours ago: the age is that of the writing.
      const times = snapshot.observations.map((o) => o.feedTime ?? o.observedAt);
      const oldest = times.reduce((a, t) => (t < a ? t : a), times[0]!);
      return {
        groupId, snapshotId: snapshot.hash,
        quality: prices.find((o) => o.quality !== "OK")?.quality ?? (snapshot.coverage.missing.length ? "MISSING" : "OK"),
        ageSeconds: Math.max(0, Math.floor(Date.now() / 1000) - Number(oldest)),
        observations: prices.map((o) => {
          const base = {
            source: o.source, pair: o.id.replace("price:", ""), evidence: deps.market.evidence,
            developerLiquidity: deps.market.developerDeployed.includes(o.contract),
          };
          return o.quality === "OK" && o.value !== null
            ? { ...base, quality: "OK" as const, priceAtoms: o.value.toString(), decimals: o.decimals, ledger: o.ledger, observedAt: isoOf(o.observedAt), ...(o.feedTime === null ? {} : { writtenAt: isoOf(o.feedTime) }) }
            : { ...base, quality: o.quality === "OK" ? "INVALID" as const : o.quality, reason: "feed read failed or is too old" };
        }),
        rates: read.rates.map(({ pool, quote }) => {
          const o = snapshot.observations.find((x) => x.kind === "RATE" && x.contract === pool);
          const base = { id: quote.id, pool, evidence: deps.market.evidence, developerLiquidity: deps.market.developerDeployed.includes(pool) };
          return o && o.quality === "OK"
            ? { ...base, quality: "OK" as const, type: quote.type, rateWad: (quote.type === "FIXED_MATURITY" ? quote.returnToMaturityWad : quote.rateWad).toString(), ledger: o.ledger, observedAt: isoOf(o.observedAt) }
            : { ...base, quality: !o ? "MISSING" as const : o.quality === "OK" ? "INVALID" as const : o.quality, reason: "the rate could not be read or is too old" };
        }).concat((read.unread ?? []).map((u) => ({
          ...u, evidence: deps.market.evidence, developerLiquidity: deps.market.developerDeployed.includes(u.pool),
        }))),
      };
    },
  };
}
