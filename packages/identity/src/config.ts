import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

/** Testnet pins from docs/preflight/smart-accounts.json. A verifier address is part of the passkey's on-chain identity. */
export const TESTNET_SMART_ACCOUNT = {
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  verifierWasmHash: "e63a030d0f1a1481e36059a4837c433083b33e704c1f9625b7314795b6d72b76",
} as const;

export interface RelyingParty {
  readonly rpId: string;
  readonly rpName: string;
  /** Exact web origins allowed to run ceremonies. https, or http on localhost. */
  readonly origins: readonly string[];
}

export interface IdentityConfig {
  readonly client: ChainClient;
  readonly relyingParty: RelyingParty;
  readonly accountWasmHash: string;
  readonly webauthnVerifier: string;
  /** Default false. When true the test authenticator is accepted and its credentials are labelled EMULATOR. */
  readonly allowEmulator?: boolean;
  readonly challengeTtlSeconds?: number;
  readonly sessionTtlSeconds?: number;
  /** Injectable clock, milliseconds. */
  readonly now?: () => number;
}

export function checkRelyingParty(rp: RelyingParty): void {
  if (rp.origins.length === 0) throw new Refusal("RP_CONFIG_INVALID");
  for (const origin of rp.origins) {
    const url = new URL(origin);
    const local = url.hostname === "localhost";
    const scheme = url.protocol === "https:" || (local && url.protocol === "http:");
    const scoped = url.hostname === rp.rpId || url.hostname.endsWith(`.${rp.rpId}`);
    if (url.origin !== origin || !scheme || !scoped) throw new Refusal("RP_CONFIG_INVALID", { origin });
  }
}
