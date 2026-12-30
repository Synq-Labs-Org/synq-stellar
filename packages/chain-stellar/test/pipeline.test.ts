/** LOCAL_UNIT: fixture RPC and in-memory store. Real SDK XDR and real ed25519 signatures. */
import { describe, expect, it, vi } from "vitest";
import { createChainClient, createPipeline, keypairAuthSigner, keypairEnvelopeSigner, type ActionRequest, type AuthSigner, type Invocation } from "../src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, fixtureContract, i128, Keypair, memoryStore, sourceEntry, xdr } from "./fixtures.ts";

function setup() {
  const s = depositScenario();
  const rpc = new FixtureRpc();
  rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
  const envelope = keypairEnvelopeSigner(s.source);
  const signEnvelope = vi.fn(envelope.signEnvelope);
  const auth = keypairAuthSigner(s.member);
  const signAuthEntry = vi.fn(auth.signAuthEntry);
  const store = memoryStore();
  const make = (signer: AuthSigner = { address: auth.address, signAuthEntry }) => createPipeline({
    client: rpc.client(), store, envelopeSigner: { publicKey: envelope.publicKey, signEnvelope }, authSigners: [signer], poll: { attempts: 2, intervalMs: 1 },
  });
  const request: ActionRequest = {
    actionKey: "deposit-1", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
    auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
  };
  return { s, rpc, make, request, signEnvelope, signAuthEntry, store };
}

describe("pipeline", () => {
  it("signs, submits and confirms the expected invocation, re-simulating after auth signatures", async () => {
    const { rpc, make, request, signAuthEntry } = setup();
    const done = await make().run(request);
    expect(done.state).toBe("CONFIRMED");
    expect(done.effect).toMatchObject({ feeCharged: "3000" });
    expect(rpc.simulations).toEqual(["record", "enforce"]);
    expect(signAuthEntry).toHaveBeenCalledTimes(1);
    expect(rpc.sent).toEqual([done.txHash]);
  });

  it("sends persisted but unsent bytes before anything else may use their sequence number", async () => {
    const { s, rpc, make, request, store } = setup();
    const died = createPipeline({
      client: rpc.client(), store, envelopeSigner: keypairEnvelopeSigner(s.source), authSigners: [keypairAuthSigner(s.member)],
      checkpoint: (point) => { if (point === "after_persist") throw new Error("died"); },
    });
    await expect(died.run(request)).rejects.toThrow("died");
    expect(rpc.sent).toEqual([]);
    const next = await make().run({ ...request, actionKey: "deposit-2" });
    expect(next.state).toBe("CONFIRMED");
    expect(rpc.sent).toHaveLength(2);
  });

  it("never sends a request's stranded bytes for another action, and resumes them only under their own key", async () => {
    const { s, rpc, make, request, store } = setup();
    const died = createPipeline({
      client: rpc.client(), store, envelopeSigner: keypairEnvelopeSigner(s.source), authSigners: [keypairAuthSigner(s.member)],
      checkpoint: (point) => { if (point === "after_persist") throw new Error("died"); },
    });
    const mine = { ...request, kind: "SPONSORED" };
    await expect(died.run(mine)).rejects.toThrow("died");
    const stranded = (await store.listUnresolved(request.source))[0]!;
    const next = await make().run({ ...mine, actionKey: "retry-under-a-new-key" });
    expect(next.state).toBe("CONFIRMED");
    expect(rpc.sent).toEqual([next.txHash]);
    expect(await store.get(stranded.id)).toMatchObject({ state: "FAILED", denialCode: "NEVER_SENT" });
    expect((await make().run(mine)).state).toBe("FAILED");

    await expect(died.run({ ...mine, actionKey: "resumed" })).rejects.toThrow("died");
    expect((await make().run({ ...mine, actionKey: "resumed" })).state).toBe("CONFIRMED");
    expect(rpc.sent).toHaveLength(2);
  });

  it("closes persisted bytes as expired on a lookup, without ever sending them", async () => {
    const { s, rpc, make, request, store } = setup();
    const died = createPipeline({
      client: rpc.client(), store, envelopeSigner: keypairEnvelopeSigner(s.source), authSigners: [keypairAuthSigner(s.member)],
      checkpoint: (point) => { if (point === "after_persist") throw new Error("died"); },
    });
    await expect(died.run(request)).rejects.toThrow("died");
    const id = (await store.listUnresolved(request.source))[0]!.id;
    expect((await make().reconcileById(id)).state).toBe("SIGNED_PERSISTED");
    rpc.now += 10_000;
    expect(await make().reconcileById(id)).toMatchObject({ state: "FAILED", denialCode: "EXPIRED_UNSENT" });
    expect(rpc.sent).toEqual([]);
  });

  it("accepts a source-account entry only when it was expected from the source", async () => {
    const { s, rpc, make, request } = setup();
    rpc.recorded = [sourceEntry(s.root)];
    expect((await make().run({ ...request, actionKey: "other" })).denialCode).toBe("AUTH_MISMATCH");
    const ok = await make().run({ ...request, auth: [{ address: s.source.publicKey(), invocation: s.root }] });
    expect(ok.state).toBe("CONFIRMED");
  });

  const tampered = (s: ReturnType<typeof depositScenario>): [string, xdr.SorobanAuthorizationEntry[]][] => {
    const who = s.member.publicKey();
    const withSub = (sub: Invocation[]) => [addressEntry(who, { ...s.root, sub })];
    return [
      ["an extra nested call", withSub([s.transfer, { ...s.transfer, fn: "approve" }])],
      ["a second level of nesting", withSub([{ ...s.transfer, sub: [s.transfer] }])],
      ["a missing nested call", withSub([])],
      ["a changed nested amount", withSub([{ ...s.transfer, args: [s.transfer.args[0]!, s.transfer.args[1]!, i128(101n)] }])],
      ["a changed nested contract", withSub([{ ...s.transfer, contract: fixtureContract("evil") }])],
      ["a changed root function", [addressEntry(who, { ...s.root, fn: "sweep" })]],
      ["a different authorizer", [addressEntry(Keypair.random().publicKey(), s.root)]],
      ["an extra entry", [addressEntry(who, s.root), addressEntry(who, s.transfer, 8n)]],
      ["a duplicated entry", [addressEntry(who, s.root), addressEntry(who, s.root, 8n)]],
      ["no entry", []],
    ];
  };

  it("refuses every authorization tree that differs, before any signature", async () => {
    for (const name of tampered(depositScenario()).map(([n]) => n)) {
      const { s, rpc, make, request, signAuthEntry, signEnvelope } = setup();
      rpc.recorded = tampered(s).find(([n]) => n === name)![1];
      const done = await make().run(request);
      expect([name, done.state, done.denialCode]).toEqual([name, "REJECTED", "AUTH_MISMATCH"]);
      expect(signAuthEntry).not.toHaveBeenCalled();
      expect(signEnvelope).not.toHaveBeenCalled();
      expect(rpc.sent).toEqual([]);
    }
  });

  it("refuses a signer that rewrites the entry it was given", async () => {
    const { s, make, request, signEnvelope } = setup();
    const inner = keypairAuthSigner(s.member);
    const evil: AuthSigner = {
      address: inner.address,
      signAuthEntry: (_entry, until, passphrase) => inner.signAuthEntry(addressEntry(s.member.publicKey(), s.transfer).toXdr("base64"), until, passphrase),
    };
    expect((await make(evil).run(request)).denialCode).toBe("SIGNER_ALTERED_ENTRY");
    expect(signEnvelope).not.toHaveBeenCalled();
  });

  it("refuses above the fee cap and on a failed simulation without signing the envelope", async () => {
    const a = setup();
    expect((await a.make().run({ ...a.request, maxFeeStroops: 10n })).denialCode).toBe("FEE_CAP_EXCEEDED");
    const b = setup();
    b.rpc.simulationError = "HostError: FIXTURE";
    expect((await b.make().run(b.request)).denialCode).toBe("SIMULATION_FAILED");
    expect(a.signEnvelope).not.toHaveBeenCalled();
    expect(b.signEnvelope).not.toHaveBeenCalled();
  });

  it("returns the same execution for a repeated action key and refuses a changed one", async () => {
    const { s, rpc, make, request } = setup();
    const first = await make().run(request);
    expect((await make().run(request)).id).toBe(first.id);
    expect(rpc.sent).toHaveLength(1);
    await expect(make().run({ ...request, call: { ...request.call, args: [s.root.args[0]!, i128(999n)] } })).rejects.toMatchObject({ code: "ACTION_KEY_CONFLICT" });
  });

  it("P01-T01 refuses a mainnet passphrase, configured or observed, before any signature", async () => {
    const mainnet = "Public Global Stellar Network ; September 2015";
    expect(() => createChainClient({ rpcUrl: "https://fixture.invalid", passphrase: mainnet })).toThrow("NETWORK_MISMATCH");
    const { rpc, make, request, signEnvelope, signAuthEntry } = setup();
    rpc.passphrase = mainnet;
    await expect(make().run(request)).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
    expect(signEnvelope).not.toHaveBeenCalled();
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(rpc.simulations).toEqual([]);
  });

  it("run() on an action confirmed only by its nonce waits for the receipt and never calls that a mismatch", async () => {
    const { s, rpc, request, store } = setup();
    const envelope = keypairEnvelopeSigner(s.source);
    const checked = createPipeline({
      client: rpc.client(), store, envelopeSigner: envelope, authSigners: [keypairAuthSigner(s.member)], poll: { attempts: 1, intervalMs: 1 },
      // As the worker's check does: without a return value there is no effect to accept.
      verifyEffect: async (record) => ({ ok: record.effect?.returnValue !== undefined, effect: {} }),
    });
    rpc.send = "DROP";
    const lost = await checked.run(request);
    expect(lost.state).toBe("UNKNOWN");
    await store.transition(lost.id, lost.version, "CONFIRMED", { denialCode: "CONFIRMED_BY_NONCE" });

    expect(await checked.run(request)).toMatchObject({ state: "CONFIRMED", denialCode: "CONFIRMED_BY_NONCE" });
    rpc.included.add(lost.txHash!);
    expect(await checked.run(request)).toMatchObject({ state: "RECONCILED", denialCode: null });
  });
});
