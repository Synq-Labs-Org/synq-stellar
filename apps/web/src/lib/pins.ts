/**
 * The contracts a payment may be signed for, fixed in this build and never taken from the server: the testnet release
 * router, account factory and fee recipient. The app signs for no other network, so there are no pins for one. A value
 * from the server that differs refuses, and so does a missing pin. Token contracts are the testnet ones of
 * @sync-stellar/registry.
 */
import { TESTNET_PAYMENTS } from "@sync-stellar/schemas";
import { addressBytes, strkey } from "./signing.ts";

export interface Pins { router: string; factory: string; feeRecipient: string }
export const TOKENS = {
  XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  /** The reviewed euro coin; a test holds it to the server's list. */
  EURC: "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ",
} as const;

/** sha256 of the reviewed older group contracts; must match GROUP_WASM_PINS in packages/ledger/src/groups.ts. */
export const GROUP_WASM_PINS = {
  mandate: "fedb4b1e9c741d5fc2e4bd22f44a98f21e63cb057e4b068e64c4fa26b6bfb537",
  authority: "1598aa8a59657d47ff31c56c3bff93b7013a3691a60a3070db07c33f28833245",
  vault: "2a61566d83b45f449fa01ac349ae0fd9bbf2d4fa12819423be9d9dc5de23484d",
  "deposit-receiver": "babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf",
} as const;

const isAccountKey = (value: string | undefined): value is string =>
  !!value && /^G[A-Z2-7]{55}$/.test(value) && strkey(6 << 3, addressBytes(value)) === value;

const envAgent = (import.meta as unknown as { env?: { VITE_AGENT_PUBLIC_KEY?: string } }).env?.VITE_AGENT_PUBLIC_KEY?.trim();
let agentPin: string | null = isAccountKey(envAgent) ? envAgent : null;
export const agentPublicKey = (): string | null => agentPin;
export function setAgentPublicKey(next: string | null): void {
  const trimmed = next?.trim();
  agentPin = isAccountKey(trimmed) ? trimmed : null;
}

export const NO_AGENT_PIN_MESSAGE = "Agent rules cannot be approved in this build because no agent key is configured.";

let pins: Pins | null = { router: TESTNET_PAYMENTS.router, factory: TESTNET_PAYMENTS.accountFactory, feeRecipient: TESTNET_PAYMENTS.feeRecipient };
export const paymentPins = (): Pins | null => pins;
export function setPaymentPins(next: Pins | null): void {
  pins = next;
}
/** The classic asset behind the USDC token contract above: who issues it on testnet. */
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const EURC_ISSUER = "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO";
