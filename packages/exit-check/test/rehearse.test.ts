/** LOCAL_UNIT: a fixture node that runs no contract code. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Address, scValToNative } from "@stellar/stellar-sdk";
import { exitCall, readOnlyNode, rehearseGroup, type RehearsalInput, type RehearsalMember } from "../src/index.ts";
import { contractId, FixtureNode, group, keyAccount, passkey, PAYER, VERIFIER } from "./node-fixture.ts";

const G = group(1);
const ana = contractId(101), ben = contractId(102), cy = contractId(103);
const member = (n: number, account: string | null): RehearsalMember => ({ userId: `user-${n}`, account, passkeys: [passkey(n)] });
const MEMBERS = [member(1, ana), member(2, ben), member(3, cy)];

function world() {
  const node = new FixtureNode();
  node.add(G, ana, { shares: 500n, pays: [40n, 12n] }, passkey(1));
  node.add(G, ben, { shares: 300n }, passkey(2));
  return node;
}
const run = (node: FixtureNode, extra: Partial<RehearsalInput> = {}) => rehearseGroup({
  client: node.client(), group: G, members: MEMBERS, webauthnVerifier: VERIFIER, payer: PAYER, maxFeeStroops: 5_000_000n, ...extra,
});
const of = (found: Awaited<ReturnType<typeof run>>, account: string) => found.results.find((r) => r.account === account)!;

describe("a rehearsal", () => {
  it("says what each holder would be paid, and that someone without shares has nothing in", async () => {
    const found = await run(world());
    expect(of(found, ana)).toMatchObject({ state: "CAN_LEAVE", reasons: [], why: null, amounts: { usdc: 40n, xlm: 12n }, shares: 500n, locked: 0n, ledger: 1000, userId: "user-1" });
    expect(of(found, ben)).toMatchObject({ state: "CAN_LEAVE", amounts: { usdc: 300n, xlm: 0n } });
    expect(of(found, cy)).toMatchObject({ state: "NOTHING_IN", amounts: null });
    expect(found.failed).toBeNull();
  });

  it("simulates the call the app builds for taking everything out", async () => {
    const node = world();
    await run(node);
    const sent = node.simulated.map((tx) => (tx.operations[0] as unknown as { func: { invokeContract: { functionName: { toString(): string }; args: never[] } } }).func.invokeContract)
      .find((c) => c.functionName.toString() === "redeem_in_kind")!;
    const built = exitCall(G, ana, 500n);
    expect(built.fn).toBe("redeem_in_kind");
    // All but the operation id, which is new each time.
    expect(sent.args.slice(0, 5).map((a) => (a as { toXdr(f: string): string }).toXdr("base64"))).toEqual(built.args.slice(0, 5).map((a) => a.val.toXdr("base64")));
  });

  it("covers a holder who is no longer a member, without naming them", async () => {
    const node = world();
    node.add(G, contractId(150), { shares: 5n }, passkey(9));
    expect(of(await run(node), contractId(150))).toMatchObject({ userId: null, state: "CAN_LEAVE" });
  });

  it("reports pools that cannot pay, and dust", async () => {
    const node = world();
    node.add(G, ana, { shares: 500n, refuses: 831 }, passkey(1));
    node.add(G, ben, { shares: 1n, refuses: 830 }, passkey(2));
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["POOL_CANNOT_PAY"], amounts: null });
    expect(of(found, ben)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["WORTH_NOTHING"] });
  });

  it("asks nothing of the rules, so a paused, ended or agent-less group still reads as one to leave", async () => {
    const node = world();
    node.before = (_what, call) => {
      if (call && [G.addresses.mandate, G.addresses.authority].includes(call.contract)) throw new Error("the rules were read");
    };
    expect(of(await run(node), ana).state).toBe("CAN_LEAVE");
    expect(node.simulated.every((tx) => !tx.toXdr().includes(G.addresses.mandate))).toBe(true);
  });

  it("treats a queued withdrawal as standing in the way of the whole share, and shows what the rest would pay", async () => {
    const node = world();
    node.add(G, ana, { shares: 500n, locked: 200n }, passkey(1));
    node.add(G, ben, { shares: 300n, locked: 300n }, passkey(2));
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["WITHDRAWAL_QUEUED"], amounts: { usdc: 300n, xlm: 0n }, locked: 200n });
    expect(of(found, ben)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["WITHDRAWAL_QUEUED"], amounts: null });
    const asked = node.simulated.flatMap((tx) => {
      const call = (tx.operations[0] as unknown as { func: { invokeContract: { functionName: { toString(): string }; args: Parameters<typeof scValToNative>[0][] } } }).func.invokeContract;
      return call.functionName.toString() === "redeem_in_kind" ? [scValToNative(call.args[1]!)] : [];
    });
    expect(asked).toEqual([300n]);
  });

  it("rehearses the last member out", async () => {
    const node = new FixtureNode();
    node.add(G, ana, { shares: 500n, pays: [501n, 0n] }, passkey(1));
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CAN_LEAVE", amounts: { usdc: 501n, xlm: 0n } });
    expect(found.results.filter((r) => r.state === "NOTHING_IN")).toHaveLength(2);
  });

  it("says nobody could leave from a vault running other code, and simulates no exit of it", async () => {
    const node = world();
    node.codeHash = "ff".repeat(32);
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["WRONG_CODE"], amounts: null });
    expect(node.seen).not.toContain("redeem_in_kind");
  });

  it("finds an account without the member's passkey, and leaves plain key accounts out of that question", async () => {
    const node = world();
    node.rules.set(ana, passkey(7));
    node.rules.set(ben, null);
    node.add(G, keyAccount(5), { shares: 1n });
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["NO_PASSKEY_RULE"] });
    expect(of(found, ben)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["NO_PASSKEY_RULE"] });
    expect(of(found, keyAccount(5)).state).toBe("CAN_LEAVE");
  });

  it("weighs the fee against what the sponsor pays, and never guesses near the ceiling", async () => {
    const node = world();
    node.add(G, ana, { shares: 500n, fee: 6_000_000n }, passkey(1));
    node.add(G, ben, { shares: 300n, fee: 3_000_000n }, passkey(2));
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["FEE_OVER_CEILING"] });
    expect(of(found, ben)).toMatchObject({ state: "NOT_CHECKED", why: "FEE_NEAR_CEILING" });
  });

  it("says when the paying account is empty or there is none", async () => {
    const node = world();
    node.payerBalance = 5_000_000n;
    expect(of(await run(node), ana).reasons).toEqual(["PAYER_UNAVAILABLE"]);
    expect(of(await run(world(), { payer: null }), ana).reasons).toEqual(["PAYER_UNAVAILABLE"]);
  });

  it("handles archived entries: a vault restore blocks the app, an archived account is not judged", async () => {
    const node = world();
    node.add(G, ana, { shares: 500n, restore: true }, passkey(1));
    node.lifetimes.set(ben, node.ledger - 1);
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "CANNOT_LEAVE", reasons: ["ENTRY_ARCHIVED"] });
    expect(of(found, ben)).toMatchObject({ state: "NOT_CHECKED", why: "ACCOUNT_ARCHIVED" });
    const soon = world();
    soon.lifetimes.set(ben, soon.ledger + 100);
    expect(of(await run(soon), ben)).toMatchObject({ state: "CAN_LEAVE", warnings: ["ENTRY_ENDS_SOON"] });
  });

  it("never turns an unknown refusal or an unexpected authorisation into a yes or a no", async () => {
    const node = world();
    node.add(G, ana, { shares: 500n, refuses: 1207 }, passkey(1));
    node.add(G, ben, { shares: 300n, strangeAuth: true }, passkey(2));
    const found = await run(node);
    expect(of(found, ana)).toMatchObject({ state: "NOT_CHECKED", why: "UNKNOWN_ANSWER", reasons: [] });
    expect(of(found, ben)).toMatchObject({ state: "NOT_CHECKED", why: "UNKNOWN_ANSWER" });
  });

  it("asks again when the ledger moved between the reads, and gives up if it keeps moving", async () => {
    const once = world();
    let moved = false;
    once.before = (what, call) => {
      if (!moved && what === "redeem_in_kind" && call?.account === ana) { moved = true; once.ledger++; }
    };
    expect(of(await run(once), ana)).toMatchObject({ state: "CAN_LEAVE", ledger: 1001 });
    const always = world();
    always.before = (what) => { if (what === "redeem_in_kind") always.ledger++; };
    expect(of(await run(always), ana)).toMatchObject({ state: "NOT_CHECKED", why: "CHANGED_WHILE_READING", amounts: null, shares: null });
  });

  it("says not checked, and stops asking, when the node goes down halfway", async () => {
    const node = world();
    node.add(G, cy, { shares: 1n }, passkey(3));
    node.add(G, contractId(151), { shares: 1n }, passkey(4));
    let answered = 0;
    node.before = (_what, call) => { if (call?.account === ben) answered = node.seen.length; };
    const all = await run(node);
    expect(answered).toBeGreaterThan(0);
    const down = world();
    down.add(G, cy, { shares: 1n }, passkey(3));
    down.add(G, contractId(151), { shares: 1n }, passkey(4));
    down.downAfter = node.seen.indexOf("get_context_rule") + 1;
    const found = await run(down);
    expect(of(found, ana).state).toBe("CAN_LEAVE");
    for (const account of [ben, cy, contractId(151)]) expect(of(found, account)).toMatchObject({ state: "NOT_CHECKED", why: "NODE_UNAVAILABLE", amounts: null });
    expect(found.calls).toBeLessThan(all.calls);
  });

  it("checks nobody when the holders cannot be read", async () => {
    const node = world();
    node.downAfter = 0;
    const found = await run(node);
    expect(found.failed).toBe("NODE_UNAVAILABLE");
    expect(found.results.map((r) => r.state)).toEqual(["NOT_CHECKED", "NOT_CHECKED", "NOT_CHECKED"]);
  });

  it("stops at its ceiling of node calls and at its time budget", async () => {
    const node = world();
    const found = await run(node, { callLimit: 8 });
    expect(found.calls).toBe(8);
    expect(node.seen.length).toBeLessThanOrEqual(8);
    expect(found.results.filter((r) => r.why === "CALL_LIMIT").length).toBeGreaterThan(0);
    const slow = world();
    slow.before = (what) => (what === "shares" ? new Promise((done) => setTimeout(done, 200)) : undefined);
    expect((await run(slow, { budgetMs: 80 })).results.some((r) => r.why === "TIMED_OUT")).toBe(true);
  });

  it("reads each group's own vault", async () => {
    const node = world();
    const other = group(2);
    node.add(other, contractId(160), { shares: 9n }, passkey(8));
    const found = await run(node, { group: other });
    expect(found.results.filter((r) => r.state !== "NOTHING_IN").map((r) => r.account)).toEqual([contractId(160)]);
    expect(of(found, ana).state).toBe("NOTHING_IN");
  });
});

describe("that nothing can be signed or sent", () => {
  it("sends nothing, and every simulated transaction carries no signature and no authorisation", async () => {
    const node = world();
    await run(node);
    expect(node.sends).toBe(0);
    for (const tx of node.simulated) {
      expect(tx.signatures).toHaveLength(0);
      expect((tx.operations[0] as { auth?: unknown[] }).auth ?? []).toHaveLength(0);
      expect(Address.fromString(VERIFIER).toString()).toBe(VERIFIER);
      expect(tx.source).toBe("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    }
  });

  it("is given a node with no way to send, which refuses anything carrying an authorisation", async () => {
    const node = world();
    const port = await readOnlyNode(node.client(), { calls: 10, deadline: Date.now() + 1000 }).client.rpc() as unknown as Record<string, unknown>;
    expect(Object.keys(port).sort()).toEqual(["getLatestLedger", "getLedgerEntries", "getNetwork", "simulateTransaction"]);
    expect(port.sendTransaction).toBeUndefined();
    const simulate = port.simulateTransaction as (tx: unknown) => Promise<unknown>;
    await expect(simulate({ signatures: [1], operations: [] })).rejects.toMatchObject({ code: "SIGN_REFUSED" });
    await expect(simulate({ signatures: [], operations: [{ auth: [1] }] })).rejects.toMatchObject({ code: "SIGN_REFUSED" });
    expect(node.simulated).toHaveLength(0);
  });

  it("names no key, signer, pipeline or send anywhere in its source", () => {
    const at = new URL("../src/", import.meta.url);
    for (const file of readdirSync(at)) {
      const code = readFileSync(new URL(file, at), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/Keypair|signEnvelope|signEntry|sendTransaction|createPipeline|EnvelopeSigner|fromSecret|SECRET|\.sign\(/);
    }
  });
});
