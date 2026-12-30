// LOCAL_UNIT fixture data. Addresses, sources and digests are synthetic and never live.
import * as m from "../src/index.ts";

export const hex = (c: string) => c.repeat(64);
export const addr = (c: string) => `C${c.repeat(55)}`;
export const NOW = 1_000n;

export const feed = (which: "A" | "B" | "C", over: Partial<m.Observation> = {}): m.Observation => ({
  id: "price:USDC/USD", kind: "PRICE", source: `fixture-feed-${which}`, contract: addr(which), wasmHash: hex("a"),
  unit: "USD", decimals: 7, value: 10_000_000n, ledger: 500, observedAt: 990n, feedTime: 950n, digest: hex("d"),
  quality: "OK", ...over,
});

export const poolObservation: m.Observation = {
  id: "contract:pool", kind: "CONTRACT", source: "fixture-rpc", contract: addr("P"), wasmHash: hex("2"), unit: "wasm",
  decimals: 0, value: null, ledger: 498, observedAt: 985n, feedTime: null, digest: hex("e"), quality: "OK",
};

export const input = (): m.SnapshotInput => ({
  networkId: hex("1"), required: ["price:USDC/USD", "contract:pool"],
  observations: [feed("A"), feed("B", { value: 10_010_000n, ledger: 499 }), poolObservation],
});

export const guard = (over: Partial<m.GuardConfig> = {}): m.GuardConfig => ({
  id: "price:USDC/USD", unit: "USD",
  sources: (["A", "B", "C"] as const).map((w) => ({ source: `fixture-feed-${w}`, contract: addr(w), decimals: 7 })),
  maxAge: 120n, maxDevBps: 200, maxFutureSkew: 5n, minSources: 2, peg: null, ...over,
});
