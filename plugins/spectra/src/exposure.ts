/**
 * What holding a Spectra venue position depends on, for the look-through risk graph: our venue, the PT, the
 * yield-bearing wrapper and the Blend pool under it. The pool is its own node under its address, so holding it
 * directly and through a PT is one counterparty. A layer whose composition could not be read reports null.
 */
import type { Dependency, ExposureReport } from "@sync-stellar/plugin-sdk";

const PROTOCOL: Dependency = { kind: "PROTOCOL", id: "spectra" };
const code = (id: string): Dependency => ({ kind: "CODE", id });
const admin = (id: string): Dependency => ({ kind: "ADMIN", id });

export interface Composition {
  readonly venue: { readonly address: string; readonly wasmHash: string };
  readonly engine: { readonly wasmHash: string };
  /** Admin of the engine, PT and wrapper. */
  readonly spectraAdmin: string;
  readonly assetIssuer: string;
  /** null when the venue's receipt could not be read. */
  readonly pt: {
    readonly address: string;
    readonly wasmHash: string;
    /** null when the PT's interest-bearing token could not be read. */
    readonly wrapper: {
      readonly address: string;
      readonly wasmHash: string;
      /** null when the wrapper's pool could not be read. */
      readonly pool: {
        readonly address: string;
        /** null when the pool's code, oracle or admin could not be read. */
        readonly facts: { readonly wasmHash: string; readonly oracle: string; readonly admin: string } | null;
      } | null;
    } | null;
  } | null;
}

const only = (node: string | undefined) => (node === undefined ? null : [{ node, shareBps: 10_000 }]);

/** One report per node. If another plugin also reports the pool, the caller keeps one of the two. */
export function exposureReports(c: Composition): ExposureReport[] {
  const out: ExposureReport[] = [{
    node: c.venue.address,
    kind: "WRAPPER",
    dependencies: [PROTOCOL, admin(c.spectraAdmin), code(c.venue.wasmHash), code(c.engine.wasmHash)],
    underlying: only(c.pt?.address),
  }];
  const pt = c.pt;
  if (!pt) return out;
  out.push({
    node: pt.address,
    kind: "MARKET",
    dependencies: [PROTOCOL, admin(c.spectraAdmin), code(pt.wasmHash)],
    underlying: only(pt.wrapper?.address),
  });
  const w = pt.wrapper;
  if (!w) return out;
  out.push({
    node: w.address,
    kind: "WRAPPER",
    dependencies: [PROTOCOL, admin(c.spectraAdmin), { kind: "ASSET_ISSUER", id: c.assetIssuer }, code(w.wasmHash)],
    underlying: only(w.pool?.address),
  });
  const pool = w.pool;
  if (!pool) return out;
  out.push({
    node: pool.address,
    kind: "POOL",
    dependencies: [
      { kind: "PROTOCOL", id: "blend" },
      { kind: "ASSET_ISSUER", id: c.assetIssuer },
      ...(pool.facts ? [{ kind: "ORACLE" as const, id: pool.facts.oracle }, admin(pool.facts.admin), code(pool.facts.wasmHash)] : []),
    ],
    underlying: pool.facts ? [] : null,
  });
  return out;
}
