/**
 * What holding a DeFindex venue position depends on, for the look-through risk graph (bible 20 and 25): our venue,
 * the external vault, its strategy and the Blend pool underneath. The pool is its own node under its address, so
 * holding it directly and through DeFindex is one counterparty. Shares describe composition only; value is counted
 * once, from the external vault shares.
 */
import type { Dependency, ExposureReport, Underlying } from "@sync-stellar/plugin-sdk";

export interface StrategyLayer {
  readonly address: string;
  readonly wasmHash: string;
  /** Net amount of the external vault's assets in this strategy. */
  readonly invested: bigint;
  /** null when the strategy's pool could not be read. */
  readonly pool: string | null;
  readonly keeper: string | null;
}

export interface Composition {
  readonly venue: { readonly address: string; readonly wasmHash: string };
  readonly externalVault: {
    readonly address: string;
    readonly wasmHash: string;
    /** Manager, emergency manager, rebalance manager and fee receiver. */
    readonly admins: readonly string[];
    /** null when holdings could not be read. */
    readonly holdings: { readonly idle: bigint; readonly strategies: readonly StrategyLayer[] } | null;
  };
  readonly assetIssuer: string;
}

export interface PoolFacts {
  readonly address: string;
  readonly wasmHash: string;
  readonly oracle: string;
  readonly admin: string;
}

const PROTOCOL: Dependency = { kind: "PROTOCOL", id: "defindex" };

export function poolReport(pool: PoolFacts, assetIssuer: string): ExposureReport {
  return {
    node: pool.address,
    kind: "POOL",
    dependencies: [
      { kind: "PROTOCOL", id: "blend" },
      { kind: "ORACLE", id: pool.oracle },
      { kind: "ADMIN", id: pool.admin },
      { kind: "ASSET_ISSUER", id: assetIssuer },
      { kind: "CODE", id: pool.wasmHash },
    ],
    underlying: [],
  };
}

/** Rounded up so a strategy is never understated, and capped so the parts never exceed the whole. */
function shares(holdings: NonNullable<Composition["externalVault"]["holdings"]>): Underlying[] {
  const total = holdings.strategies.reduce((sum, s) => sum + s.invested, holdings.idle);
  let left = 10_000n;
  return holdings.strategies.filter((s) => s.invested > 0n).map((s) => {
    const up = (s.invested * 10_000n + total - 1n) / total;
    const share = up < left ? up : left;
    left -= share;
    return { node: s.address, shareBps: Number(share) };
  });
}

/**
 * One report per node. `pool` is added when its facts were read; if another plugin also reports that pool, the
 * caller keeps one of the two, because the graph refuses a node reported twice.
 */
export function exposureReports(c: Composition, pools: readonly PoolFacts[]): ExposureReport[] {
  const x = c.externalVault;
  return [
    {
      node: c.venue.address,
      kind: "WRAPPER",
      dependencies: [PROTOCOL, { kind: "CODE", id: c.venue.wasmHash }],
      underlying: [{ node: x.address, shareBps: 10_000 }],
    },
    {
      node: x.address,
      kind: "WRAPPER",
      dependencies: [
        PROTOCOL,
        ...[...new Set(x.admins)].map((id): Dependency => ({ kind: "ADMIN", id })),
        { kind: "ASSET_ISSUER", id: c.assetIssuer },
        { kind: "CODE", id: x.wasmHash },
      ],
      underlying: x.holdings === null ? null : shares(x.holdings),
    },
    ...(x.holdings?.strategies ?? []).map((s): ExposureReport => ({
      node: s.address,
      kind: "WRAPPER",
      dependencies: [PROTOCOL, ...(s.keeper === null ? [] : [{ kind: "ADMIN" as const, id: s.keeper }]), { kind: "CODE", id: s.wasmHash }],
      underlying: s.pool === null ? null : [{ node: s.pool, shareBps: 10_000 }],
    })),
    ...pools.map((p) => poolReport(p, c.assetIssuer)),
  ];
}
