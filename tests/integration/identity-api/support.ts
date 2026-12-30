/** TEST ONLY. The real server on a temporary database, over TCP, with the software (EMULATOR) authenticator. */
import { createHash, randomUUID } from "node:crypto";
import { composePorts, DEFAULT_LIMITS, type ComposeOptions } from "../../../apps/api/src/compose.ts";
import type { MandatePort } from "../../../apps/api/src/ports.ts";
import { buildServer, type ServerOptions } from "../../../apps/api/src/server.ts";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { Keypair } from "../../../packages/identity/test/sdk.ts";
import type { Attestation } from "../../../packages/identity/src/index.ts";
import { passkeyAdditionText } from "../../../packages/schemas/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import type { LocalChain } from "./local-chain.ts";

export const ORIGIN = "http://localhost:5173";
export const sponsorSigner = keypairEnvelopeSigner(Keypair.random());

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read arbitrary response bodies
export interface Reply { status: number; body: any; cookie: string | null }

export function httpClient(base: string, origin = ORIGIN) {
  return async (cookie: string | null, method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method === "GET" ? {} : { origin, "idempotency-key": randomUUID(), "content-type": "application/json" }),
        ...headers,
      },
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] ?? null };
  };
}

const generous = { capacity: 1e6, refillPerSecond: 1e6 };

export async function startServer(pool: Pool, chain: LocalChain, options: {
  limits?: ComposeOptions["limits"]; rateLimits?: ServerOptions["rateLimits"]; mandate?: MandatePort;
} = {}) {
  const { ports } = composePorts({
    pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true,
    limits: options.limits ?? DEFAULT_LIMITS, poll: { attempts: 2, intervalMs: 1 },
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool, logger: false,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: options.rateLimits ?? { ip: generous, anonymous: generous, session: generous, account: generous },
    ports: { ...ports, ...(options.mandate ? { mandate: options.mandate } : {}) },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, http: httpClient(base) };
}

export type Http = ReturnType<typeof httpClient>;

export interface Member { cookie: string; userId: string; device: SoftwareAuthenticator; passkey: string }

export async function signUp(http: Http, name: string): Promise<Member> {
  const device = new SoftwareAuthenticator(ORIGIN);
  const challenge = await http(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: name });
  const attestation = device.register(challenge.body.publicKey);
  const verified = await http(null, "POST", "/v1/auth/verify", { challengeId: challenge.body.challengeId, credential: { type: "REGISTRATION", ...attestation } });
  if (verified.status !== 200) throw new Error(`sign up ${verified.status} ${JSON.stringify(verified.body)}`);
  return { cookie: verified.cookie!, userId: verified.body.user.id, device, passkey: attestation.credentialId };
}

export async function signInRequest(http: Http, device: SoftwareAuthenticator, passkey: string) {
  const challenge = await http(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
  const assertion = device.get(passkey, challenge.body.publicKey.challenge);
  return { challengeId: challenge.body.challengeId as string, credential: { type: "ASSERTION" as const, ...assertion } };
}

/** The second passkey's proof: a working passkey signs exactly this registration. */
export const approvalOf = (approver: { device: SoftwareAuthenticator; passkey: string }, challengeId: string, attestation: Attestation) =>
  approver.device.get(approver.passkey, createHash("sha256").update(passkeyAdditionText(challengeId, attestation)).digest("base64url"));

export async function addPasskey(http: Http, member: Member, role: "OWNER" | "RECOVERY", device = member.device,
  approver: { device: SoftwareAuthenticator; passkey: string } = member): Promise<string> {
  const challenge = await http(member.cookie, "POST", "/v1/account/passkeys/challenge", { role });
  const attestation = device.register(challenge.body.publicKey);
  const stored = await http(member.cookie, "POST", "/v1/account/passkeys", { challengeId: challenge.body.challengeId, credential: { type: "REGISTRATION", ...attestation },
    approval: approvalOf(approver, challenge.body.challengeId, attestation) });
  if (stored.status !== 200) throw new Error(`add passkey ${JSON.stringify(stored.body)}`);
  return stored.body.credentialId;
}
