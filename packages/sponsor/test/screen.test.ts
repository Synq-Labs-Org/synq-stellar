/** LOCAL_UNIT: policy screening with a fixture RPC. Quota tests live in tests/integration/ledger. */
import { describe, expect, it, vi } from "vitest";
import { keypairEnvelopeSigner } from "../../chain-stellar/src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, memoryStore, presigned, sourceEntry } from "../../chain-stellar/test/fixtures.ts";
import { createSponsor, type SponsorPolicy, type SponsorRequest } from "../src/index.ts";

function setup() {
  const s = depositScenario();
  const rpc = new FixtureRpc();
  const inner = keypairEnvelopeSigner(s.source);
  const signEnvelope = vi.fn(inner.signEnvelope);
  const quota = { maxStroops: 1_000_000n, maxOperations: 10 };
  const policy: SponsorPolicy = {
    allow: [{ contract: s.vault, fn: "deposit" }, { contract: s.token, fn: "transfer", nestedOnly: true }],
    maxFeeStroops: 100_000n, perSession: quota, perAccount: quota, global: quota,
  };
  const sponsor = createSponsor({ client: rpc.client(), store: memoryStore(), signer: { publicKey: inner.publicKey, signEnvelope }, policy, poll: { attempts: 2, intervalMs: 1 } });
  const request: SponsorRequest = {
    sessionId: "s1", accountId: "a1", requestKey: "r1", contract: s.vault, fn: "deposit", args: s.root.args, auth: [presigned(s.member.publicKey(), s.root)],
  };
  return { s, rpc, sponsor, request, signEnvelope };
}

describe("sponsor screening", () => {
  it("sponsors an allowed call with owner-signed entries in enforce mode", async () => {
    const { rpc, sponsor, request, signEnvelope } = setup();
    expect((await sponsor.sponsor(request)).state).toBe("CONFIRMED");
    expect(rpc.simulations).toEqual(["enforce"]);
    expect(signEnvelope).toHaveBeenCalledTimes(1);
  });

  it("never reaches the signer for a denied request", async () => {
    const base = setup();
    const { s } = base;
    const member = s.member.publicKey();
    const cases: [string, Partial<SponsorRequest>][] = [
      ["SPONSOR_CALL_NOT_ALLOWED", { fn: "withdraw" }],
      ["SPONSOR_CALL_NOT_ALLOWED", { contract: s.token, fn: "transfer", auth: [presigned(member, s.transfer)] }],
      ["SPONSOR_CALL_NOT_ALLOWED", { auth: [presigned(member, { ...s.root, sub: [{ ...s.transfer, fn: "approve" }] })] }],
      ["SPONSOR_AUTH_ROOT_MISMATCH", { auth: [presigned(member, s.transfer)] }],
      ["SPONSOR_SOURCE_AUTH_REFUSED", { auth: [sourceEntry(s.root).toXdr("base64")] }],
      ["SPONSOR_SOURCE_AUTH_REFUSED", { auth: [presigned(s.source.publicKey(), s.root)] }],
      ["SPONSOR_AUTH_UNSIGNED", { auth: [addressEntry(member, s.root).toXdr("base64")] }],
      ["SPONSOR_AUTH_MALFORMED", { auth: ["AAAA"] }],
    ];
    for (const [code, change] of cases) {
      await expect(base.sponsor.sponsor({ ...base.request, ...change })).rejects.toMatchObject({ code });
    }
    expect(base.signEnvelope).not.toHaveBeenCalled();
    expect(base.rpc.sent).toEqual([]);
  });

  it("requires a successful simulation and a fee under the cap before signing", async () => {
    const a = setup();
    a.rpc.simulationError = "HostError: FIXTURE auth failed";
    await expect(a.sponsor.sponsor(a.request)).rejects.toMatchObject({ code: "SIMULATION_FAILED" });
    const b = setup();
    b.rpc.minResourceFee = "1000000";
    await expect(b.sponsor.sponsor(b.request)).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    expect(a.signEnvelope).not.toHaveBeenCalled();
    expect(b.signEnvelope).not.toHaveBeenCalled();
  });
});
