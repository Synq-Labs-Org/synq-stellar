/** Local Postgres, EMULATOR passkeys, no network. Ceremonies, single use, sessions and the persisted counter. */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IdentityPort } from "../../../apps/api/src/ports.ts";
import { passkeyAdditionText } from "../../schemas/src/index.ts";
import { createChainClient } from "../../chain-stellar/src/index.ts";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { createIdentityService, listCredentials, TESTNET_SMART_ACCOUNT } from "../src/index.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";

const origin = "http://localhost:3000";
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let clock = Date.now();

beforeAll(async () => { db = await temporaryDatabase(); }, 60000);
afterAll(async () => { await db.drop(); }, 60000);

const service = () => createIdentityService({
  pool: db.pool, client: createChainClient({ rpcUrl: "https://soroban-testnet.stellar.org" }), ...TESTNET_SMART_ACCOUNT,
  relyingParty: { rpId: "localhost", rpName: "Sync", origins: [origin] }, allowEmulator: true, now: () => clock,
});

async function register(identity: ReturnType<typeof service>, device: SoftwareAuthenticator, name: string) {
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, origin);
  const attestation = device.register(publicKey);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...attestation } }, origin);
  return { session, credentialId: attestation.credentialId, challengeId, attestation };
}

async function login(identity: ReturnType<typeof service>, device: SoftwareAuthenticator, credentialId: string, counter?: number) {
  const { challengeId, publicKey } = await identity.challenge({ purpose: "LOGIN" }, origin);
  const assertion = device.get(credentialId, String(publicKey.challenge), counter === undefined ? {} : { counter });
  const request = { challengeId, credential: { type: "ASSERTION" as const, ...assertion } };
  return { request, result: identity.verify(request, origin) };
}

describe("a sign-up under a name kept for Sync", () => {
  it("is refused before a username is held or a passkey asked for", async () => {
    const count = async (table: string) => (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
    const before = [await count("challenges"), await count("username_holds"), await count("users")];
    await expect(service().challenge({ purpose: "REGISTER", displayName: "Ѕync Support", username: "honest_name" }, origin))
      .rejects.toMatchObject({ code: "DISPLAY_NAME_RESERVED" });
    expect([await count("challenges"), await count("username_holds"), await count("users")]).toEqual(before);
  });
});

describe("P02-T02 identity service", () => {
  it("P02-T02 registers, signs in, and refuses replay, expiry, a foreign origin and counter regression", async () => {
    const identity: ReturnType<typeof service> & IdentityPort = service();
    const device = new SoftwareAuthenticator();
    const first = await register(identity, device, "Asha");
    expect(first.session.user.displayName).toBe("Asha");
    await expect(identity.verify({ challengeId: first.challengeId, credential: { type: "REGISTRATION", ...first.attestation } }, origin))
      .rejects.toMatchObject({ detail: { reason: "CHALLENGE_REUSED" } });
    await expect(identity.challenge({ purpose: "LOGIN" }, "https://evil.example")).rejects.toMatchObject({ code: "ORIGIN_REFUSED" });

    const ok = await login(identity, device, first.credentialId);
    expect((await ok.result).user.id).toBe(first.session.user.id);
    await expect(identity.verify(ok.request, origin)).rejects.toMatchObject({ detail: { reason: "CHALLENGE_REUSED" } });

    const stale = await login(identity, device, first.credentialId, 1);
    await expect(stale.result).rejects.toMatchObject({ detail: { reason: "COUNTER_REGRESSION" } });

    const { challengeId, publicKey } = await identity.challenge({ purpose: "LOGIN" }, origin);
    const assertion = device.get(first.credentialId, String(publicKey.challenge));
    clock += 301_000;
    await expect(identity.verify({ challengeId, credential: { type: "ASSERTION", ...assertion } }, origin)).rejects.toMatchObject({ detail: { reason: "CHALLENGE_EXPIRED" } });
    clock = Date.now();
    expect((await listCredentials(db.pool, first.session.user.id)).map((c) => [c.kind, c.role, c.active])).toEqual([["EMULATOR", "OWNER", true]]);
  });

  it("stores only a token hash, and sessions expire and revoke", async () => {
    const identity = service();
    const { session } = await register(identity, new SoftwareAuthenticator(), "Ben");
    const stored = await db.pool.query("SELECT token_hash FROM sessions WHERE user_id = $1", [session.user.id]);
    expect(stored.rows[0].token_hash).not.toBe(session.token);
    expect((await identity.resolveSession(session.token))?.user.id).toBe(session.user.id);
    clock += 13 * 3600_000;
    expect(await identity.resolveSession(session.token)).toBeNull();
    clock = Date.now();
    await identity.revokeSession(session.token);
    expect(await identity.resolveSession(session.token)).toBeNull();
    expect(await identity.resolveSession("nonsense")).toBeNull();
  });

  it("a passkey added with only a session cannot sign in", async () => {
    const identity = service();
    const device = new SoftwareAuthenticator();
    const { session, credentialId: first } = await register(identity, device, "Cy");
    const { challengeId, publicKey } = await identity.addPasskeyChallenge(session.user.id, "RECOVERY", origin);
    const attestation = device.register(publicKey);
    await expect(identity.addPasskeyVerify(session.user.id, challengeId, attestation, origin))
      .rejects.toMatchObject({ detail: { reason: "PASSKEY_APPROVAL_REQUIRED" } });
    // The registration challenge is used up by the refusal: it is approved on a new one, by the first passkey.
    const again = await identity.addPasskeyChallenge(session.user.id, "RECOVERY", origin);
    const second = device.register(again.publicKey);
    const approval = device.get(first, createHash("sha256").update(passkeyAdditionText(again.challengeId, second)).digest("base64url"));
    const added = await identity.addPasskeyVerify(session.user.id, again.challengeId, second, origin, approval);
    expect(added.active).toBe(false);
    await expect((await login(identity, device, added.credentialId)).result).rejects.toMatchObject({ detail: { reason: "CREDENTIAL_UNKNOWN" } });
  });
});
