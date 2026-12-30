/** LOCAL_UNIT, EMULATOR passkeys. P02-T02: mismatched origin, RP or challenge, and reused or expired challenges, are refused. */
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { takeChallenge } from "../src/challenges.ts";
import { checkRelyingParty } from "../src/config.ts";
import { lowSSignature, P256_ORDER, verifyAssertion, verifyRegistration } from "../src/webauthn.ts";
import { memoryChallenges } from "./memory-challenges.ts";
import { SoftwareAuthenticator, type Fault } from "./software-authenticator.ts";

const rp = { rpId: "localhost", rpName: "Sync", origins: ["http://localhost:3000"] };
const challenge = randomBytes(32).toString("base64url");
const reason = (value: string) => ({ code: "AUTH_FAILED", detail: { reason: value } });

async function enrolled() {
  const device = new SoftwareAuthenticator();
  const registered = await verifyRegistration(device.register({ challenge }), challenge, rp, true);
  return { device, ...registered };
}

const faults: [string, Fault, string][] = [
  ["wrong origin", { origin: "https://evil.example" }, "ORIGIN_MISMATCH"],
  ["wrong port origin", { origin: "http://localhost:3001" }, "ORIGIN_MISMATCH"],
  ["wrong RP ID", { rpId: "evil.example" }, "RP_ID_MISMATCH"],
  ["wrong challenge", { challenge: randomBytes(32).toString("base64url") }, "CHALLENGE_MISMATCH"],
  ["registration type replayed as sign-in", { type: "webauthn.create" }, "TYPE_MISMATCH"],
  ["no user presence", { flags: 0x04 }, "USER_PRESENCE_MISSING"],
  ["no user verification", { flags: 0x01 }, "USER_VERIFICATION_MISSING"],
  ["backup state without eligibility", { flags: 0x15 }, "BACKUP_FLAGS_INVALID"],
  ["cross origin iframe", { crossOrigin: true }, "CROSS_ORIGIN"],
];

describe("P02-T02 assertion checks", () => {
  it("P02-T02 accepts a genuine assertion and normalises its high S to low S", async () => {
    const { device, credentialId, publicKey, kind } = await enrolled();
    const verified = await verifyAssertion(device.get(credentialId, challenge), challenge, publicKey, rp);
    expect(kind).toBe("EMULATOR");
    expect(BigInt(`0x${verified.signature.subarray(32).toString("hex")}`)).toBeLessThanOrEqual(P256_ORDER / 2n);
  });

  it.each(faults)("P02-T02 refuses %s", async (_name, fault, code) => {
    const { device, credentialId, publicKey } = await enrolled();
    await expect(verifyAssertion(device.get(credentialId, challenge, fault), challenge, publicKey, rp)).rejects.toMatchObject(reason(code));
  });

  it("P02-T02 refuses a signature by another key and a tampered signature", async () => {
    const a = await enrolled();
    const b = await enrolled();
    const assertion = a.device.get(a.credentialId, challenge);
    await expect(verifyAssertion(assertion, challenge, b.publicKey, rp)).rejects.toMatchObject(reason("SIGNATURE_INVALID"));
    const flipped = Buffer.from(assertion.signature, "base64url");
    flipped[flipped.length - 1]! ^= 1;
    await expect(verifyAssertion({ ...assertion, signature: flipped.toString("base64url") }, challenge, a.publicKey, rp)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it.each(faults.filter(([name]) => !name.startsWith("registration")))("P02-T02 refuses registration with %s", async (_name, fault) => {
    const attestation = new SoftwareAuthenticator().register({ challenge }, fault);
    await expect(verifyRegistration(attestation, challenge, rp, true)).rejects.toMatchObject({ code: "AUTH_FAILED" });
  });

  it("P02-T02 refuses the test authenticator unless emulators are allowed", async () => {
    await expect(verifyRegistration(new SoftwareAuthenticator().register({ challenge }), challenge, rp, false)).rejects.toMatchObject(reason("EMULATOR_REFUSED"));
  });

  it("P02-T02 rejects malformed DER", () => {
    expect(() => lowSSignature(Buffer.from("3006020100020101", "hex"))).toThrow("AUTH_FAILED");
    expect(() => lowSSignature(Buffer.from("30060201010201010000", "hex"))).toThrow("AUTH_FAILED");
  });
});

describe("P02-T02 challenge lifecycle", () => {
  const issue = async (expiresIn = 60_000, purpose = "LOGIN") => {
    const store = memoryChallenges();
    const id = randomUUID();
    await store.insert({ id, challenge: randomBytes(32), purpose, userId: null, origin: rp.origins[0]!, rpId: rp.rpId, boundHash: null, expiresAt: new Date(Date.now() + expiresIn) });
    return { store, id };
  };
  const expected = { purpose: (p: string) => p === "LOGIN", origin: rp.origins[0]!, rpId: rp.rpId };

  it("P02-T02 a challenge works once", async () => {
    const { store, id } = await issue();
    await takeChallenge(store, id, new Date(), expected);
    await expect(takeChallenge(store, id, new Date(), expected)).rejects.toMatchObject(reason("CHALLENGE_REUSED"));
  });

  it("P02-T02 refuses expired, unknown, other-purpose, other-origin and other-RP use, and burns the challenge", async () => {
    const expired = await issue(-1);
    await expect(takeChallenge(expired.store, expired.id, new Date(), expected)).rejects.toMatchObject(reason("CHALLENGE_EXPIRED"));
    await expect(takeChallenge(expired.store, randomUUID(), new Date(), expected)).rejects.toMatchObject(reason("CHALLENGE_UNKNOWN"));
    for (const [change, code] of [[{ purpose: (p: string) => p === "TX" }, "CHALLENGE_PURPOSE"], [{ origin: "https://evil.example" }, "ORIGIN_MISMATCH"], [{ rpId: "evil.example" }, "RP_ID_MISMATCH"]] as const) {
      const { store, id } = await issue();
      await expect(takeChallenge(store, id, new Date(), { ...expected, ...change })).rejects.toMatchObject(reason(code));
      await expect(takeChallenge(store, id, new Date(), expected)).rejects.toMatchObject(reason("CHALLENGE_REUSED"));
    }
  });

  it("P02-T02 refuses a relying party configuration that would widen the origin", () => {
    for (const origin of ["http://app.example", "https://app.example.evil.test", "https://app.example/path"]) {
      expect(() => checkRelyingParty({ rpId: "app.example", rpName: "x", origins: [origin] })).toThrow("RP_CONFIG_INVALID");
    }
  });
});

describe("test authenticator isolation", () => {
  it("production code never imports a test folder", () => {
    const root = new URL("../../../", import.meta.url);
    const offenders: string[] = [];
    const walk = (dir: URL) => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        if (item.name === "node_modules" || item.name === "test" || item.name === "tests") continue;
        const url = new URL(item.isDirectory() ? `${item.name}/` : item.name, dir);
        if (item.isDirectory()) walk(url);
        else if (/\.tsx?$/.test(item.name) && !/\.test\.tsx?$/.test(item.name) && /software-authenticator|identity\/test/.test(readFileSync(url, "utf8"))) offenders.push(url.pathname);
      }
    };
    for (const folder of ["apps/", "packages/", "plugins/"]) walk(new URL(folder, root));
    expect(offenders).toEqual([]);
  });
});
