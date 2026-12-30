/**
 * Route manifest for USDC arriving on Stellar from another chain. Every pair is closed unless the server's environment
 * names a verified one in ARRIVAL_ROUTES when it starts.
 */
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { ARC, STELLAR } from "./config.ts";

export type ArrivalPairStatus = "VERIFIED_FLAG_OFF" | "BLOCKED_PROVIDER";

export interface ArrivalPair {
  readonly id: string;
  readonly sourceName: string;
  readonly sourceDomain: number;
  readonly sourceChainId: number | null;
  readonly destinationDomain: number;
  readonly flag: string;
  readonly enabled: false;
  readonly status: ArrivalPairStatus;
  readonly reason: string | null;
  /** The longest a standard transfer's attestation was seen to take after the source receipt; null when not measured. */
  readonly standardFinalitySeconds: number | null;
}

interface SourceDef {
  readonly name: string; readonly domain: number; readonly slug: string; readonly chainId: number | null; readonly verified: boolean;
  readonly finalitySeconds?: number;
}

/** Circle domains read from developers.circle.com/crosschain-transfers/supported-blockchains on 2026-12-24. */
const SOURCES: readonly SourceDef[] = [
  { name: "Ethereum", domain: 0, slug: "ethereum", chainId: null, verified: false },
  { name: "Avalanche", domain: 1, slug: "avalanche", chainId: null, verified: false },
  { name: "OP Mainnet", domain: 2, slug: "op-mainnet", chainId: null, verified: false },
  { name: "Arbitrum", domain: 3, slug: "arbitrum", chainId: null, verified: false },
  { name: "Solana", domain: 5, slug: "solana", chainId: null, verified: false },
  { name: "Base", domain: 6, slug: "base", chainId: null, verified: false },
  { name: "Polygon PoS", domain: 7, slug: "polygon", chainId: null, verified: false },
  { name: "Sui", domain: 8, slug: "sui", chainId: null, verified: false },
  { name: "Aptos", domain: 9, slug: "aptos", chainId: null, verified: false },
  { name: "Unichain", domain: 10, slug: "unichain", chainId: null, verified: false },
  { name: "Linea", domain: 11, slug: "linea", chainId: null, verified: false },
  { name: "Codex", domain: 12, slug: "codex", chainId: null, verified: false },
  { name: "Sonic", domain: 13, slug: "sonic", chainId: null, verified: false },
  { name: "World Chain", domain: 14, slug: "world-chain", chainId: null, verified: false },
  { name: "Monad", domain: 15, slug: "monad", chainId: null, verified: false },
  { name: "Sei", domain: 16, slug: "sei", chainId: null, verified: false },
  { name: "BNB Smart Chain (USYC only)", domain: 17, slug: "bnb", chainId: null, verified: false },
  { name: "XDC", domain: 18, slug: "xdc", chainId: null, verified: false },
  { name: "HyperEVM", domain: 19, slug: "hyperevm", chainId: null, verified: false },
  { name: "Ink", domain: 21, slug: "ink", chainId: null, verified: false },
  { name: "Plume", domain: 22, slug: "plume", chainId: null, verified: false },
  { name: "Starknet", domain: 25, slug: "starknet", chainId: null, verified: false },
  // Arc testnet is the only source whose TokenMessenger, MessageTransmitter, USDC and Stellar pins were read and matched.
  { name: "Arc testnet", domain: ARC.domain, slug: "arc-testnet", chainId: ARC.chainId, verified: true, finalitySeconds: 8 }, // docs/preflight/cctp.md: 0.3 to 8 s
  { name: "EDGE", domain: 28, slug: "edge", chainId: null, verified: false },
  { name: "Injective", domain: 29, slug: "injective", chainId: null, verified: false },
  { name: "Morph", domain: 30, slug: "morph", chainId: null, verified: false },
  { name: "Pharos", domain: 31, slug: "pharos", chainId: null, verified: false },
  { name: "Cronos", domain: 32, slug: "cronos", chainId: null, verified: false },
  { name: "Plasma", domain: 33, slug: "plasma", chainId: null, verified: false },
  { name: "X Layer", domain: 37, slug: "x-layer", chainId: null, verified: false },
];

export const ARRIVAL_PAIRS: readonly ArrivalPair[] = Object.freeze(SOURCES.map((s) => Object.freeze({
  id: `${s.slug}:stellar-testnet`, sourceName: s.name, sourceDomain: s.domain, sourceChainId: s.chainId,
  destinationDomain: STELLAR.domain, flag: `bridge.${s.slug}-stellar-testnet`, enabled: false as const,
  status: s.verified ? "VERIFIED_FLAG_OFF" as const : "BLOCKED_PROVIDER" as const,
  standardFinalitySeconds: s.finalitySeconds ?? null,
  reason: s.verified ? "closed unless ARRIVAL_ROUTES names it" : "source chain contracts not pinned or verified",
})));

export function arrivalPairForSource(sourceDomain: number): ArrivalPair | null {
  return ARRIVAL_PAIRS.find((p) => p.sourceDomain === sourceDomain) ?? null;
}

/** Unknown source refuses, unverified provider stays BLOCKED_PROVIDER, verified pair keeps its flag off. */
export function arrivalRouteStatus(sourceDomain: number, destinationDomain: number = STELLAR.domain): ArrivalPair {
  if (destinationDomain !== STELLAR.domain) throw new Refusal("CCTP_UNSUPPORTED_DESTINATION", { destinationDomain: String(destinationDomain) });
  if (!Number.isInteger(sourceDomain) || sourceDomain < 0 || sourceDomain > 0xffffffff) throw new Refusal("CCTP_UNSUPPORTED_CHAIN", { sourceDomain: String(sourceDomain) });
  const pair = arrivalPairForSource(sourceDomain);
  if (!pair) throw new Refusal("CCTP_UNSUPPORTED_CHAIN", { sourceDomain: String(sourceDomain) });
  return pair;
}

/** The closed gate: it always throws. Only `arrivalGate` can answer otherwise. */
export function assertArrivalRouteEnabled(sourceDomain: number, destinationDomain: number = STELLAR.domain): never {
  const pair = arrivalRouteStatus(sourceDomain, destinationDomain);
  if (pair.status === "BLOCKED_PROVIDER") throw new Refusal("CCTP_BLOCKED_PROVIDER", { pair: pair.id });
  throw new Refusal("CCTP_ROUTE_DISABLED", { pair: pair.id, flag: pair.flag });
}

/**
 * The gate the environment asks for, read once at start: `opened` is ARRIVAL_ROUTES, pair flags parted by commas. A name
 * this list does not have, a pair whose provider is blocked, or any network but Stellar testnet stops the program. Nothing
 * a request, a database row or the web app holds is read here.
 */
export function arrivalGate(opened: string | undefined, passphrase: string): { assert(sourceDomain: number, destinationDomain: number): void } {
  const names = (opened ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  if (names.length && passphrase !== TESTNET_PASSPHRASE) throw new Error("ARRIVAL_ROUTES opens test routes only, and this is not Stellar testnet: unset it");
  const open = new Set(names.map((name) => {
    const pair = ARRIVAL_PAIRS.find((p) => p.flag === name);
    if (!pair) throw new Error(`ARRIVAL_ROUTES: no route is named "${name}"`);
    if (pair.status !== "VERIFIED_FLAG_OFF") throw new Error(`ARRIVAL_ROUTES: "${name}" cannot be opened: ${pair.reason}`);
    return pair.sourceDomain;
  }));
  return {
    assert(sourceDomain, destinationDomain) {
      if (!open.has(arrivalRouteStatus(sourceDomain, destinationDomain).sourceDomain)) assertArrivalRouteEnabled(sourceDomain, destinationDomain);
    },
  };
}
