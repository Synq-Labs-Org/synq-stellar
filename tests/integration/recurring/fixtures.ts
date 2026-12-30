/** TEST ONLY. FIXTURE chain view and venue: nothing here is a network, a deployment or evidence of one. */
import type { VenueConfig, RecurringView } from "../../../apps/api/src/recurring-venue.ts";
import { verifyRegistration } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { mandate } from "../../../packages/kernel/test/fixtures.ts";
import { fixtureContract } from "../../../workers/execution/test/fixtures.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { recurringChallenge, type RecurringBuy } from "../../../packages/schemas/src/index.ts";

export const VENUE = fixtureContract("venue");
export const VAULT = fixtureContract("vault");
export const BASE = fixtureContract("asset");
export const TOKEN = fixtureContract("token");
export const AGENT = "GBVFTZL5HIPT4PFQVTZVIWR77V7LWYCXU4CLYWWHHOEXB64XPG5LDMTU";
export const WASM = "2".repeat(64);
export const ORIGIN = "http://localhost:5173";
export const RP = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };

const pinned = (name: string) => ({ address: fixtureContract(name), wasmHash: WASM });
export const venue: VenueConfig = {
  address: VENUE, wasmHash: WASM, symbol: "XLM", decimals: 7,
  route: { label: "developer-controlled", router: pinned("router"), factory: pinned("factory"), pair: pinned("pair"), base: BASE, receipt: TOKEN },
};

/** A mandate that allows purchases of up to 20 USDC, 100 USDC a day and 200 USDC in all. */
export function fixtureView(networkId: string): RecurringView {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const m = mandate({
    networkId, vault: VAULT, asset: BASE, agent: AGENT, pools: [{ pool: VENUE, wasmHash: WASM, maxExposureBps: 8_000 }],
    maxAction: 200_000_000n, maxPeriodSpend: 1_000_000_000n, periodSecs: 86_400n, agentBudget: 2_000_000_000n, oracleMaxDevBps: 500,
    agentExpiresAt: now + 30n * 86_400n, expiresAt: now + 30n * 86_400n,
  });
  return { vault: VAULT, mandate: m, venue };
}

export interface Passkey { device: SoftwareAuthenticator; credentialId: string }

/** An EMULATOR passkey stored for the user, as registration would store it. */
export async function addPasskey(pool: Pool, userId: string): Promise<Passkey> {
  const device = new SoftwareAuthenticator(ORIGIN, RP.rpId);
  const challenge = Buffer.from(userId).toString("base64url");
  const found = await verifyRegistration(device.register({ challenge }), challenge, RP, true);
  await pool.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,$3,'EMULATOR','OWNER')",
    [found.credentialId, userId, found.publicKey]);
  return { device, credentialId: found.credentialId };
}

/** What the member's browser sends: an assertion over the challenge it computed from the terms hash. */
export async function approval(passkey: Passkey, userId: string, buy: Pick<RecurringBuy, "termsHash">) {
  return { termsHash: buy.termsHash, ...passkey.device.get(passkey.credentialId, await recurringChallenge(userId, buy.termsHash)) };
}

export const heartbeat = (pool: Pool, agent = AGENT) =>
  pool.query("INSERT INTO recurring_workers (venue, agent) VALUES ($1,$2) ON CONFLICT (venue) DO UPDATE SET agent = $2, seen_at = now()", [VENUE, agent]);
