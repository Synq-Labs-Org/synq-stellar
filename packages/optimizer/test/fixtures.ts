// LOCAL_UNIT fixture data. Addresses, hashes, rates and fees are synthetic and never live.
import { WAD, YEAR_SECS, type RateQuote } from "@sync-stellar/intelligence";
import type { ActiveMandate, MandateParams, VaultState } from "@sync-stellar/kernel";
import type { ExposureReport } from "@sync-stellar/risk-graph";
import type { Constraints, Instrument, Request } from "../src/index.ts";

export const hex = (c: string) => c.repeat(64);
export const addr = (c: string) => `C${c.repeat(55)}`;
export const NET = hex("1");
export const VAULT = addr("V");
export const USDC = addr("U");
export const AGENT = `G${"A".repeat(55)}`;
export const WASM = hex("2");
export const BLEND = addr("B");
export const DEFINDEX = addr("D");
export const SPECTRA = addr("S");
export const SPOT = addr("X");
export const NOW = 1_000n;
export const HORIZON = YEAR_SECS;

/** WAD rate from a whole number of bps. */
export const rate = (bps: number): bigint => (BigInt(bps) * WAD) / 10_000n;
export const fees = (entryBps = 10, exitBps = 10, performanceBps = 0) => ({ entryBps, exitBps, performanceBps });
export const apy = (id: string, bps: number, f = fees()): RateQuote =>
  ({ id, type: "APY", rateWad: rate(bps), basisSecs: YEAR_SECS, fees: f });

export const instrument = (id: string, venue: Instrument["venue"], quote: RateQuote, over: Partial<Instrument> = {}): Instrument =>
  ({ id, venue, quote, maxExitAtoms: 10n ** 15n, evidence: "TESTNET_LIVE", ...over });

export const blend = (bps = 500, f = fees(), over: Partial<Instrument> = {}) => instrument(BLEND, "BLEND", apy("blend", bps, f), over);
export const defindex = (bps = 700, f = fees(), over: Partial<Instrument> = {}) => instrument(DEFINDEX, "DEFINDEX", apy("dfx", bps, f), over);
export const spectra = (bps = 600, maturity = NOW + HORIZON / 2n, over: Partial<Instrument> = {}) =>
  instrument(SPECTRA, "SPECTRA_PT", { id: "pt", type: "FIXED_MATURITY", returnToMaturityWad: rate(bps), maturity, fees: fees() }, over);

const protocol = (id: string) => ({ kind: "PROTOCOL" as const, id });
export const ORACLE = "oracle-reflector";
export const ISSUER = `G${"I".repeat(55)}`;
export const REPORTS: readonly ExposureReport[] = [
  { node: BLEND, kind: "POOL", underlying: [],
    dependencies: [protocol("blend"), { kind: "ORACLE", id: ORACLE }, { kind: "ASSET_ISSUER", id: ISSUER }] },
  { node: DEFINDEX, kind: "WRAPPER", underlying: [{ node: BLEND, shareBps: 10_000 }], dependencies: [protocol("defindex")] },
  { node: SPECTRA, kind: "MARKET", underlying: [{ node: BLEND, shareBps: 10_000 }], dependencies: [protocol("spectra")] },
  { node: SPOT, kind: "ASSET", underlying: [], dependencies: [{ kind: "ASSET_ISSUER", id: "spot-issuer" }] },
];

export function mandate(caps: Readonly<Record<string, number>>, over: Partial<MandateParams> = {}): ActiveMandate {
  return {
    hash: hex("3"), epoch: 1, paused: false, agentRevoked: false,
    params: {
      version: 1, groupId: hex("4"), networkId: NET, vault: VAULT, authority: addr("H"), asset: USDC, members: [],
      pools: Object.entries(caps).map(([pool, maxExposureBps]) => ({ pool, wasmHash: WASM, maxExposureBps })),
      debt: null, minLiquidBps: 1_000, maxAction: 10n ** 12n, maxPeriodSpend: 10n ** 12n, periodSecs: 86_400n,
      agentBudget: 10n ** 12n, agent: AGENT, agentExpiresAt: 5_000n, oracleMaxAge: 120n, oracleMaxDevBps: 200,
      approvalDeadline: 500n, expiresAt: 9_000n, termsHash: hex("5"), ...over,
    },
  };
}

export const vaultState = (over: Partial<VaultState> = {}): VaultState => ({
  networkId: NET, vault: VAULT, idle: 100_000_000n, positions: [], debt: 0n, healthBps: null, pendingExitClaims: 0n,
  periodSpent: 0n, usedNonces: [], outstanding: [], ...over,
});

export const constraints = (over: Partial<Constraints> = {}): Constraints => ({
  horizonSecs: HORIZON, allowedVenues: ["BLEND", "DEFINDEX", "SPECTRA_PT", "SPOT"], budgetRemaining: 10n ** 12n,
  stepBps: 1_000, fixedFeeAtoms: 100n, safetyMarginAtoms: 1_000n, dependencyCaps: [], maxScenarioLossBps: 10_000,
  minServiceableBps: 0, scenarios: [],
  evidencePenaltyBps: { LOCAL_UNIT: 5_000, LOCAL_UPSTREAM: 2_500, TESTNET_READ: 1_000, TESTNET_LIVE: 0 },
  variablePenaltyBps: 1_000, ...over,
});

const ALL = { [BLEND]: 8_000, [DEFINDEX]: 8_000, [SPECTRA]: 8_000, [SPOT]: 2_000 };

export function request(over: Partial<Request> & { caps?: Record<string, number> } = {}): Request {
  const { caps = ALL, ...rest } = over;
  return {
    mandate: mandate(caps), state: vaultState(), now: NOW,
    snapshot: {
      hash: hex("6"), networkId: NET, ledgerFrom: 498, ledgerTo: 500, expiresAt: 2_000n,
      oracle: { code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: 950n },
      pools: Object.keys(caps).map((pool) => ({ pool, wasmHash: WASM, ...(pool === BLEND ? { open: true } : { kind: "VENUE" as const }) })),
    },
    instruments: [blend(), defindex()], exposures: REPORTS, constraints: constraints(), ...rest,
  };
}
