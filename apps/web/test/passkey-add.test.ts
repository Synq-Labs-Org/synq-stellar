/** LOCAL_UNIT: the steps of adding the second passkey from the question about it, with the server and device stood in. */
import { describe, expect, it, vi } from "vitest";
import { ApiFailure } from "../src/lib/api.ts";
import { approveSecond, makeSecond, signSecond, type AddDeps, type Made, type Review } from "../src/lib/passkey-add.ts";

vi.mock("../src/lib/passkeys.ts", () => ({ intendedOperation: () => ({}) }));

const owner = { credentialId: "owner", ruleId: 0, active: true };
const added = { credentialId: "new", ruleId: null as number | null, active: true };
const registration = { challengeId: "c", credential: { type: "REGISTRATION", credentialId: "new", clientDataJSON: "a", attestationObject: "b" } };

function deps(over: Partial<Record<string, unknown>> = {}, device: Partial<AddDeps> = {}) {
  const calls: string[] = [];
  const answers: Record<string, unknown> = {
    passkeys: { passkeys: [owner], smartAccount: "C" }, passkeyChallenge: {}, passkeyVerify: { credentialId: "new" },
    addRecovery: { operationId: "o" }, submitAccountSignature: {}, ...over,
  };
  const api = (async (name: string) => {
    calls.push(name);
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? (answer as () => unknown)() : answer;
  }) as never;
  const all: AddDeps = { api, register: async () => registration as never, approve: async () => ({}) as never, sign: async () => ({}) as never, wait: async () => {}, ...device };
  return { all, calls };
}
const named = (name: string) => Object.assign(new Error(name), { name });
const made = { challengeId: "c", credential: registration.credential, signer: owner, account: "C" } as unknown as Made;
const review = { operation: { operationId: "o" }, intent: { target: added } } as unknown as Review;

describe("making the second passkey", () => {
  it("asks for approval of the one just made, with the passkey already there", async () => {
    expect(await makeSecond(deps().all)).toMatchObject({ at: "approve", made: { account: "C", signer: owner } });
  });
  it.each([["InvalidStateError", "same"], ["NotAllowedError", "failed"]])("says which it was when the device answers %s", async (name, at) => {
    const { all, calls } = deps({}, { register: async () => { throw named(name); } });
    expect(await makeSecond(all)).toEqual({ at });
    expect(calls).not.toContain("passkeyVerify");
  });
  it.each([[{ passkeys: [owner], smartAccount: null }], [{ passkeys: [owner, { ...added, ruleId: 1 }], smartAccount: "C" }]])("makes nothing when there is no account, or not exactly one passkey on it", async (passkeys) => {
    const { all, calls } = deps({ passkeys });
    expect(await makeSecond(all)).toBeNull();
    expect(calls).toEqual(["passkeys"]);
  });
});

describe("approving and signing", () => {
  it("stores nothing when the approval is cancelled, and keeps the new passkey for another try", async () => {
    const { all, calls } = deps({}, { approve: async () => { throw named("NotAllowedError"); } });
    expect(await approveSecond(made, all)).toMatchObject({ at: "approve", made, problem: expect.stringContaining("cancelled") });
    expect(calls).toEqual([]);
  });
  it("puts the change in front of the member before anything is signed", async () => {
    const { all, calls } = deps({ passkeys: { passkeys: [owner, added], smartAccount: "C" } });
    expect(await approveSecond(made, all)).toMatchObject({ at: "review", review: { intent: { action: "ADD", account: "C" } } });
    expect(calls).toEqual(["passkeyVerify", "passkeys", "addRecovery"]);
  });
  it("says it is not added yet when the change cannot be prepared", async () => {
    const { all } = deps({ passkeys: { passkeys: [owner, added] }, addRecovery: new ApiFailure("RATE_LIMITED", 429) });
    expect(await approveSecond(made, all)).toEqual({ at: "unfinished", unknown: false });
  });
  it("is done only once the account's rules hold the new passkey", async () => {
    let reads = 0;
    const { all, calls } = deps({ passkeys: () => ({ passkeys: [owner, { ...added, ruleId: ++reads > 2 ? 1 : null }] }) });
    const sent = vi.fn();
    expect(await signSecond(review, all, sent)).toEqual({ at: "done" });
    expect(sent).toHaveBeenCalledOnce();
    expect(calls.filter((c) => c === "submitAccountSignature")).toHaveLength(1);
  });
  it("never says done when the network has not shown it, and sends once", async () => {
    const { all, calls } = deps({ passkeys: { passkeys: [owner, added] } });
    expect(await signSecond(review, all)).toEqual({ at: "unfinished", unknown: true });
    expect(calls.filter((c) => c === "submitAccountSignature")).toHaveLength(1);
  });
  it("calls a lost answer unknown", async () => {
    const { all } = deps({ submitAccountSignature: new TypeError("network") });
    expect(await signSecond(review, all)).toEqual({ at: "unfinished", unknown: true });
  });
});
