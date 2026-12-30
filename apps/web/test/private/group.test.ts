/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles answer in whatever shape a test asks for */
/** LOCAL_UNIT: the private way into a group and out again, against a test server whose calls the client checks itself. */
import { createHash } from "node:crypto";
import { sha256 } from "@noble/hashes/sha2";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { TESTNET_ASSET_GROUPS, type AssetTermsDto } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiFailure } from "../../src/lib/api.ts";
import { expectedCall, setAssetPins, type Action } from "../../src/lib/asset-groups-check.ts";
import { decodeParams, fromHex } from "../../src/lib/asset-groups-params.ts";
import { TESTNET_NETWORK_ID } from "../../src/lib/network.ts";
import { setAgentPublicKey, TOKENS } from "../../src/lib/pins.ts";
import type { Value } from "../../src/lib/signing.ts";
import { expectedInvocation } from "../../src/lib/private/one-time.ts";
import { AGENT, firstParams, vec } from "../asset-groups-terms-fixtures.ts";
import { HOLDER, MANDATE, OTHER_CONTRACT, PINS, SECONDS, VAULT } from "../asset-groups-fixtures.ts";
import { callEntry, ME, POOL as PRIVATE_POOL, RELAYER, World } from "./world.ts";

const ONE = 10_000_000n;
const GROUP_ID = "55555555-5555-4555-8555-555555555555";
const contracts = {
  vault: VAULT, mandate: MANDATE, authority: OTHER_CONTRACT,
  vaultCode: TESTNET_ASSET_GROUPS.vaultWasmHash, mandateCode: TESTNET_ASSET_GROUPS.mandateWasmHash, authorityCode: TESTNET_ASSET_GROUPS.authorityWasmHash,
};
const POOL_A = OTHER_CONTRACT;
const unhex = (h: string) => Buffer.from(h, "hex");

function scval(v: Value): xdr.ScVal {
  switch (v.t) {
    case "address": return Address.fromString(v.v).toScVal();
    case "symbol": return xdr.ScVal.scvSymbol(v.v);
    case "u32": return xdr.ScVal.scvU32(Number(v.v));
    case "u64": return nativeToScVal(BigInt(v.v), { type: "u64" });
    case "i128": return nativeToScVal(BigInt(v.v), { type: "i128" });
    case "bytes": return xdr.ScVal.scvBytes(unhex(v.v));
    case "bool": return xdr.ScVal.scvBool(v.v === "true");
    case "vec": return xdr.ScVal.scvVec(v.v.map(scval));
    default: throw new Error(v.t);
  }
}

function entryFor(action: Action, address: string): string {
  const want = expectedCall(action, contracts, address);
  const call = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[]): xdr.SorobanAuthorizedInvocation =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args,
      })), subInvocations: sub,
    });
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(address).toScAddress(), nonce: 3n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: call(want.contract, action.fn, want.args.map(([, v]) => scval(v)),
      want.sub.map((s) => call(s.call.contract, s.call.fn, s.call.args.map(scval), []))),
  }).toXdr("base64");
}

function server(w: World) {
  const at = { member: null as string | null, rules: null as null | { active: string[] | null; proposal: { address: string; approved: boolean }[] | null }, shares: 0n, locked: 0n, cash: 100n * ONE, pool: null as null | "CAN" | "CANNOT" };
  const relayed: string[] = [];
  const asked: any[] = [];
  const params = (members: string[]) => firstParams({ members, fields: { mode: xdr.ScVal.scvU32(1), price: vec([]) } });
  const terms = (members: { address: string; approved: boolean }[]) => {
    const encoded = Buffer.from(params(members.map((m) => m.address)).toXdr());
    return { hash: createHash("sha256").update(encoded).digest("hex"), paramsXdr: encoded.toString("hex"), members: members.map((m) => ({ ...m, userId: ME })), mode: "XLM_ONLY" };
  };
  // One time for the page and the ledger.
  w.clock = w.pool.time * 1000;
  const consent = { deadline: new Date(w.clock + 600_000).toISOString(), operationId: "ab".repeat(32) };
  let pending: Action | null = null;
  let next = 0;
  Object.assign(w.handlers, {
    assetGroup: () => ({ groupId: GROUP_ID, status: "READY", mode: "XLM_ONLY", assets: [{ asset: "XLM", contract: TOKENS.XLM }], contracts: (["vault", "mandate", "authority"] as const).map((role) => ({ role, address: contracts[role], wasmHash: contracts[`${role}Code`] })) }),
    getGroup: () => ({ members: [{ userId: ME, smartAccount: w.account }] }),
    assetTerms: () => ({
      active: at.rules?.active ? terms(at.rules.active.map((address) => ({ address, approved: true }))) : null,
      proposal: at.rules?.proposal ? terms(at.rules.proposal) : null,
    }),
    setPrivateMember: ({ body }: any) => { at.member = body.address; return { groupId: GROUP_ID, address: body.address }; },
    assetPoolFacts: () => ({
      totalShares: "2000", coins: [{ asset: "XLM", cashAtoms: at.cash.toString(), reservedExitAtoms: "0" }],
      pools: at.pool ? [{ pool: POOL_A, asset: "XLM", state: at.pool, positionAtoms: (20n * ONE).toString(), freeAtoms: "0", partAtoms: (10n * ONE).toString() }] : [],
    }),
    assetWithdrawals: () => ({ withdrawals: at.locked ? [{ requestId: "cd".repeat(32), member: at.member, mine: true, state: "OPEN", reason: "WAITING_FOR_LIQUIDITY", sharesAtoms: at.locked.toString(), deadline: consent.deadline }] : [] }),
    assetDepositPreview: () => ({ sharesAtoms: "1000" }),
    assetBalances: () => ({ me: { sharesAtoms: at.shares.toString(), lockedSharesAtoms: at.locked.toString(), claim: { usdcAtoms: "0", xlmAtoms: (at.shares * 1000n).toString() } } }),
    assetExitPreview: () => ({ sharesAtoms: at.shares.toString(), claim: { usdcAtoms: "0", xlmAtoms: (10n * ONE).toString() } }),
    preparePrivateCall: ({ body }: any) => {
      const address = at.member!;
      const min = body.input?.minXlmAtoms;
      pending = body.action === "deposit"
        ? { fn: "deposit", coin: "XLM", amount: BigInt(body.input.amountAtoms), minShares: BigInt(body.input.minSharesAtoms), mandateHash: terms(at.rules!.active!.map((a) => ({ address: a, approved: true }))).hash, deadline: Math.floor(Date.parse(consent.deadline) / 1000), opId: consent.operationId, allowPriced: false }
        : body.action === "exit" ? { fn: "redeem_in_kind", shares: BigInt(body.input.sharesAtoms), min: [0n, BigInt(min)], forfeit: body.input.forfeit.map((l: any) => ({ kind: "Pool", pool: l.pool, coin: l.asset })), opId: consent.operationId }
          : body.action === "cancel" ? { fn: "cancel_redeem", requestId: body.requestId }
            : body.action === "withdraw" ? { fn: "request_redeem", shares: BigInt(body.input.sharesAtoms), min: [0n, BigInt(min)], deadline: Math.floor(Date.parse(consent.deadline) / 1000), opId: consent.operationId }
              : body.action === "pause" || body.action === "discard" ? { fn: "pause" }
                : body.action === "revokeAgent" ? { fn: "revoke_agent" }
                  : body.action === "payOut" ? { fn: "pay_out_former", holder: body.holder } : { fn: "approve", hash: body.hash };
      asked.push(body);
      if (body.action === "propose") {
        return { operationId: `66666666-6666-4666-8666-${String(++next).padStart(12, "0")}`, groupId: GROUP_ID, networkId: TESTNET_NETWORK_ID, address, relayer: RELAYER, entry: proposalEntry(address, params(body.input.memberIds)), consent };
      }
      return {
        operationId: `66666666-6666-4666-8666-${String(++next).padStart(12, "0")}`, groupId: GROUP_ID, networkId: TESTNET_NETWORK_ID, address, relayer: RELAYER,
        entry: entryFor(pending, address), consent,
      };
    },
    relayPrivateCall: ({ body }: any) => {
      const entry = signerOf(body.entry);
      relayed.push(entry);
      const address = at.member!;
      if (pending!.fn === "deposit") { w.balances.set(address, w.balances.get(address)! - pending!.amount); at.shares = 1000n; }
      if (pending!.fn === "cancel_redeem") at.locked = 0n;
      if (pending!.fn === "request_redeem") at.locked = pending!.shares;
      if (pending!.fn === "redeem_in_kind") { w.balances.set(address, w.balances.get(address)! + 10n * ONE); at.shares = 0n; }
      return { operationId: body.operationId, groupId: GROUP_ID, state: "CONFIRMED", txHash: "aa".repeat(32) };
    },
  });
  return { at, relayed, asked };
}
/** A proposal is the one call with no `Action`: the mandate's `propose`, by this address, of these rules. */
function proposalEntry(address: string, rules: xdr.ScVal): string {
  const built = xdr.SorobanAuthorizationEntry.fromXdr(entryFor({ fn: "pause" }, address), "base64");
  return new xdr.SorobanAuthorizationEntry({
    credentials: built.credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(MANDATE).toScAddress(), functionName: "propose", args: [Address.fromString(address).toScVal(), rules],
      })), subInvocations: [],
    }),
  }).toXdr("base64");
}
/** Who signed: the app's decoder refuses a signed entry, so the SDK reads it. */
function signerOf(signed: string): string {
  const found = (xdr.SorobanAuthorizationEntry.fromXdr(signed, "base64").credentials as any).address.signature.vec[0].map;
  return Buffer.from(found[0].val.bytes.toBytes()).toString("hex");
}

const action = (client: any, slot: string) => client.snapshot().actions[slot];
const IN = `groupIn:${GROUP_ID}`, OUT = `groupOut:${GROUP_ID}`;

describe("a private member", () => {
  beforeEach(() => setAgentPublicKey(AGENT));
  afterEach(() => setAgentPublicKey(null));

  async function joined() {
    const w = new World();
    const s = server(w);
    const client = await w.funded();
    await client.groupIn({ groupId: GROUP_ID, amount: 10n * ONE });
    expect(action(client, IN)).toMatchObject({ step: "NEEDS_MEMBER_PASSKEY", need: "CONFIRM_IT_IS_YOU" });
    await client.confirmMember(GROUP_ID);
    return { w, s, client };
  }

  it("waits for the group, truthfully, until the rules name the address", async () => {
    const { w, s, client } = await joined();
    const address = action(client, IN).address;
    expect(s.at.member).toBe(address);
    expect(action(client, IN)).toMatchObject({ step: "WAITING_FOR_RULES", need: "ASK_GROUP" });
    s.at.rules = { active: null, proposal: [{ address, approved: false }, { address: HOLDER, approved: false }] };
    await client.tick();
    expect(action(client, IN)).toMatchObject({ step: "NEEDS_RULES_APPROVAL", need: "APPROVE_RULES" });
    s.at.rules.proposal![0]!.approved = true;
    await client.tick();
    // They approved on the group's own screens: the wait here moves on, and nothing is signed for it.
    expect(action(client, IN).step).toBe("WAITING_FOR_APPROVALS");
    expect(w.count("relayPrivateCall")).toBe(0);
  });

  it("waits for a group whose contracts are not made yet", async () => {
    const w = new World();
    server(w);
    // As the server is before anybody has made them: nothing started, and no rules to read.
    w.handlers.assetGroup = () => ({ groupId: GROUP_ID, status: "NOT_STARTED", mode: null, assets: [], contracts: [] });
    w.handlers.assetTerms = () => { throw new ApiFailure("NOT_DEPLOYED", 409); };
    const client = await w.funded();
    await client.groupIn({ groupId: GROUP_ID, amount: ONE });
    await client.confirmMember(GROUP_ID);
    expect(action(client, IN)).toMatchObject({ step: "WAITING_FOR_RULES", need: "ASK_GROUP" });
  });

  it("funds the address, deposits, and brings it back into the private balance", async () => {
    const { w, s, client } = await joined();
    const address = action(client, IN).address;
    s.at.rules = { active: [address, HOLDER], proposal: null };
    await client.tick();
    expect(action(client, IN).step).toBe("DONE");
    expect([w.count("privateRelay"), w.count("relayPrivateCall"), s.at.shares]).toEqual([1, 1, 1000n]);
    // Signed by the key of the one-time address and no other.
    expect(Keypair.fromPublicKey(address).rawPublicKey()).toEqual(new Uint8Array(Buffer.from(s.relayed[0]!, "hex")));
    await client.groupOut(GROUP_ID);
    await client.tick();
    await client.tick();
    expect(action(client, OUT).step).toBe("DONE");
    // Paid back by the relayer, and the address closed: nothing is left there and nothing was sent from here.
    expect([w.count("privateAddressCall"), w.count("privateAddressClose"), w.balances.has(address)]).toEqual([1, 1, false]);
    await client.sync();
    expect(client.snapshot().balances[0]!.available).toBe(100n * ONE);
    expect(client.snapshot().history.slice(0, 2).map((h) => h.type)).toEqual(["GROUP_OUT", "GROUP_IN"]);
  });

  /** A member whose money is in the group, about to take it out. */
  async function inside() {
    const made = await joined();
    made.s.at.rules = { active: [action(made.client, IN).address, HOLDER], proposal: null };
    await made.client.tick();
    expect(action(made.client, IN).step).toBe("DONE");
    return made;
  }
  const turns = async (client: any) => { for (let i = 0; i < 3; i++) await client.tick(); };

  it("asks before cancelling a queued withdrawal, then cancels it and leaves", async () => {
    const { w, s, client } = await inside();
    s.at.locked = s.at.shares;
    await client.groupOut(GROUP_ID);
    await turns(client);
    expect(action(client, OUT)).toMatchObject({ step: "NEEDS_LEAVE_DECISION", need: "CHOOSE_HOW_TO_LEAVE", leave: { queued: { requestId: "cd".repeat(32) }, giveUp: null } });
    expect(w.count("relayPrivateCall")).toBe(1);
    await client.chooseLeave(GROUP_ID, { how: "CANCEL_QUEUED" });
    await turns(client);
    expect(action(client, OUT).step).toBe("DONE");
    expect(s.asked.map((b) => b.action)).toEqual(["deposit", "cancel", "exit"]);
  });

  it("never gives up a pool that cannot pay unless the person says so, naming exactly what was shown", async () => {
    const { w, s, client } = await inside();
    Object.assign(s.at, { pool: "CANNOT", cash: 0n });
    await client.groupOut(GROUP_ID);
    await turns(client);
    expect(action(client, OUT)).toMatchObject({ step: "NEEDS_LEAVE_DECISION", leave: { canQueue: true, giveUp: { pools: [POOL_A], receive: "0", lose: (10n * ONE).toString() } } });
    expect(w.count("relayPrivateCall")).toBe(1);
    await client.chooseLeave(GROUP_ID, { how: "NOW_GIVING_UP" });
    await turns(client);
    expect(s.asked.at(-1)).toMatchObject({ action: "exit", input: { forfeit: [{ leg: "POOL", pool: POOL_A, asset: "XLM" }] } });
    expect(action(client, OUT).error).toBeNull();
    expect(action(client, OUT).step).toBe("DONE");
  });

  it("queues for a pool that cannot pay, waits, and finishes once it is paid", async () => {
    const { w, s, client } = await inside();
    Object.assign(s.at, { pool: "CANNOT", cash: 0n });
    await client.groupOut(GROUP_ID);
    await turns(client);
    await client.chooseLeave(GROUP_ID, { how: "QUEUE", days: 7 });
    await turns(client);
    expect(action(client, OUT)).toMatchObject({ step: "WAITING_IN_QUEUE", need: null });
    expect(s.asked.at(-1).action).toBe("withdraw");
    // The queue is paid to the address.
    Object.assign(s.at, { locked: 0n, shares: 0n });
    const address = action(client, OUT).address;
    w.balances.set(address, 10n * ONE);
    await turns(client);
    expect(action(client, OUT).step).toBe("DONE");
    expect(w.balances.has(address)).toBe(false);
  });

  it("asks again when the pool it was to give up can pay after all", async () => {
    const { s, client } = await inside();
    Object.assign(s.at, { pool: "CANNOT", cash: 0n });
    await client.groupOut(GROUP_ID);
    await turns(client);
    s.at.pool = "CAN";
    await client.chooseLeave(GROUP_ID, { how: "NOW_GIVING_UP" });
    expect(action(client, OUT)).toMatchObject({ step: "NEEDS_LEAVE_DECISION", leave: { giveUp: null } });
    expect(s.asked.map((b) => b.action)).toEqual(["deposit"]);
  });

  it("never funds twice when the deposit's answer is lost or the page reloads", async () => {
    const { w, s, client } = await joined();
    const address = action(client, IN).address;
    s.at.rules = { active: [address, HOLDER], proposal: null };
    const relay = w.handlers.relayPrivateCall!;
    w.handlers.relayPrivateCall = () => { w.handlers.relayPrivateCall = relay; throw new ApiFailure("NETWORK"); };
    await client.tick();
    expect(action(client, IN)).toMatchObject({ step: "DEPOSITING", error: { code: "OFFLINE" } });
    const again = w.client();
    await again.init();
    await again.tick();
    expect(action(again, IN).step).toBe("DONE");
    expect([w.count("privateRelay"), w.count("preparePrivateCall")]).toEqual([1, 1]);
  });

  it("signs nothing but the call it asked for", async () => {
    for (const change of [
      (a: any) => ({ ...a, entry: entryFor({ fn: "pause" }, a.address) }),
      (a: any) => ({ ...a, relayer: HOLDER }),
      (a: any) => ({ ...a, networkId: "0".repeat(64) }),
    ]) {
      const { w, s, client } = await joined();
      s.at.rules = { active: [action(client, IN).address, HOLDER], proposal: null };
      w.meddle.set("preparePrivateCall", change);
      await client.tick();
      expect(action(client, IN)).toMatchObject({ step: "FAILED", error: { code: "SIGN_REFUSED" } });
      expect(w.count("relayPrivateCall")).toBe(0);
    }
  });

  it("signs for the relayer only the very call it built itself, and nothing more under it", async () => {
    const address = Keypair.random().publicKey();
    const call = { kind: "LEND" as const, asset: 1 as const, amountAtoms: "5" };
    const root = (entry: string) => xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64").rootInvocation.toXdr("base64");
    expect(expectedInvocation(address, call, PRIVATE_POOL).toXdr("base64")).toBe(root(callEntry(address, call)));
    for (const change of [{ ...call, amountAtoms: "6" }, { ...call, kind: "WITHDRAW" as const }]) {
      expect(expectedInvocation(address, call, PRIVATE_POOL).toXdr("base64")).not.toBe(root(callEntry(address, change)));
    }
    for (const other of [callEntry(address, { kind: "LEND", asset: 1, amountAtoms: "6" }), callEntry(Keypair.random().publicKey(), call)]) {
      const { w, s, client } = await joined();
      s.at.rules = { active: [action(client, IN).address, HOLDER], proposal: null };
      await client.tick();
      w.meddle.set("privateAddressCallPrepare", (a) => ({ ...a, entry: other }));
      await client.groupOut(GROUP_ID);
      await client.tick();
      expect(action(client, OUT)).toMatchObject({ step: "FAILED", error: { code: "SIGN_REFUSED" } });
      expect(w.count("privateAddressCall")).toBe(0);
    }
  });

  it("opens only the address it rebuilt itself", async () => {
    const w = new World();
    server(w);
    const client = await w.funded();
    w.meddle.set("privateAddressPrepare", (a) => ({ ...a, txHash: Buffer.from(sha256(new TextEncoder().encode("other"))).toString("hex") }));
    await client.groupIn({ groupId: GROUP_ID, amount: ONE });
    expect(action(client, IN)).toMatchObject({ step: "FAILED", error: { code: "SIGN_REFUSED" } });
    expect(w.count("privateAddress")).toBe(0);
  });

  it("says the switch replaces the person's place in the rules, then waits for the new ones", async () => {
    const w = new World();
    const s = server(w);
    // In the rules in force under their usual account.
    s.at.rules = { active: [w.account, HOLDER], proposal: null };
    const client = await w.funded();
    await client.groupIn({ groupId: GROUP_ID, amount: ONE });
    expect(action(client, IN)).toMatchObject({ step: "NEEDS_MEMBER_PASSKEY", replacesRules: true });
    await client.confirmMember(GROUP_ID);
    expect(action(client, IN)).toMatchObject({ step: "WAITING_FOR_RULES", need: "ASK_GROUP", replacesRules: true });
    expect([w.count("privateRelay"), w.count("relayPrivateCall")]).toEqual([0, 0]);
    s.at.rules.active = [action(client, IN).address, HOLDER];
    await client.tick();
    expect(action(client, IN).step).toBe("DONE");
  });

  it("says when the group's rules fix the address", async () => {
    const w = new World();
    server(w);
    const client = await w.funded();
    await client.groupIn({ groupId: GROUP_ID, amount: ONE });
    w.handlers.setPrivateMember = () => { throw new ApiFailure("REQUEST_INVALID", 400, null, "InActiveRules"); };
    await client.confirmMember(GROUP_ID);
    expect(action(client, IN)).toMatchObject({ step: "FAILED", error: { code: "GROUP_ADDRESS_FIXED" } });
  });
});

/** The version as a server that tells the truth about these bytes would describe it. */
function told(rules: xdr.ScVal): AssetTermsDto {
  const hex = Buffer.from(rules.toXdr()).toString("hex");
  const p = decodeParams(fromHex(hex));
  const limits = (i: 0 | 1) => {
    const l = p.assets[i];
    return {
      maxActionAtoms: String(l.maxAction), maxPeriodSpendAtoms: String(l.maxPeriodSpend), agentBudgetAtoms: String(l.agentBudget), minLiquidBps: l.minLiquidBps,
      expenseMaxOpAtoms: String(l.expenseMaxOp), expenseMaxPeriodAtoms: String(l.expenseMaxPeriod),
    };
  };
  const iso = (secs: bigint) => new Date(Number(secs) * 1000).toISOString();
  return {
    hash: createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex"), paramsXdr: hex, version: p.version, mode: "XLM_ONLY",
    members: p.members.map((address) => ({ address, userId: null, approved: false })), limits: { USDC: limits(0), XLM: limits(1) }, pools: [], expensePayee: null, price: null,
    periodSeconds: Number(p.periodSecs), agent: p.agent, approvalDeadline: iso(p.approvalDeadline), expiresAt: iso(p.expiresAt), agentExpiresAt: iso(p.agentExpiresAt),
    termsText: null, summary: "", changes: null,
  };
}

describe("what else a private member does", () => {
  beforeEach(() => { setAgentPublicKey(AGENT); setAssetPins(PINS); });
  afterEach(() => setAgentPublicKey(null));

  const CALL = `groupCall:${GROUP_ID}`;
  async function member() {
    const w = new World();
    const s = server(w);
    const client = await w.funded();
    await client.groupIn({ groupId: GROUP_ID, amount: ONE });
    await client.confirmMember(GROUP_ID);
    const address = action(client, IN).address as string;
    // The group now knows them by it.
    w.handlers.getGroup = () => ({ members: [{ userId: ME, smartAccount: address }] });
    return { w, s, client, address };
  }
  const press = async (client: any, ask: any) => {
    const ready = await client.prepareGroupCall(GROUP_ID, ask);
    await client.sendGroupCall(GROUP_ID, ready.call.operationId);
    await client.tick();
  };
  const pause = { request: { action: "pause" }, intent: { kind: "PAUSE" } };
  const rules = (members: string[]) => firstParams({ members, fields: { mode: xdr.ScVal.scvU32(1), price: vec([]) } });

  it("signs pause, stopping the agent, paying out and throwing away with the address's own key", async () => {
    for (const [request, intent] of [
      [{ action: "pause" }, { kind: "PAUSE" }], [{ action: "revokeAgent" }, { kind: "REVOKE" }],
      [{ action: "payOut", holder: HOLDER }, { kind: "PAY_OUT", holder: HOLDER }], [{ action: "discard", hash: "ab".repeat(32) }, { kind: "PAUSE" }],
    ] as const) {
      const { s, client, address, w } = await member();
      await press(client, { request, intent });
      expect(action(client, CALL)).toMatchObject({ step: "DONE", error: null });
      expect(Keypair.fromPublicKey(address).rawPublicKey()).toEqual(new Uint8Array(Buffer.from(s.relayed.at(-1)!, "hex")));
      expect(w.count("relayPrivateCall")).toBe(1);
    }
  });

  it("approves the rules shown, and no others", async () => {
    const { w, client, address } = await member();
    const shown = told(rules([address, HOLDER]));
    await press(client, { request: { action: "approve", hash: shown.hash }, intent: { kind: "APPROVE", hash: shown.hash, told: shown, encoded: shown.paramsXdr } });
    expect(action(client, CALL).step).toBe("DONE");
    const other = told(rules([address]));
    await expect(client.prepareGroupCall(GROUP_ID, { request: { action: "approve", hash: other.hash }, intent: { kind: "APPROVE", hash: other.hash, told: shown, encoded: other.paramsXdr } })).rejects.toThrow();
    expect(w.count("relayPrivateCall")).toBe(1);
    expect(action(client, CALL)).toBeUndefined();
  });

  it("proposes only the rules the person entered", async () => {
    const { w, client, address } = await member();
    w.clock = SECONDS * 1000;
    const terms = { mode: "XLM_ONLY", after: 0, members: [address, HOLDER], limits: null, pools: [], payee: null, periodSeconds: 86_400, approvalDays: 14, expiresDays: 365, price: null };
    const ask = (memberIds: string[]) => ({ request: { action: "propose", input: { memberIds } }, intent: { kind: "PROPOSE", terms } });
    await press(client, ask([address, HOLDER]));
    expect(action(client, CALL).step).toBe("DONE");
    await expect(client.prepareGroupCall(GROUP_ID, ask([address]) as any)).rejects.toThrow(/differ|members|not/i);
    expect(w.count("relayPrivateCall")).toBe(1);
  });

  it("signs nothing but the call asked for", async () => {
    const { w, client } = await member();
    w.meddle.set("preparePrivateCall", (a) => ({ ...a, entry: entryFor({ fn: "revoke_agent" }, a.address) }));
    await expect(client.prepareGroupCall(GROUP_ID, pause as any)).rejects.toThrow();
    expect(w.count("relayPrivateCall")).toBe(0);
  });

  it("keeps the signed call and asks about it again after a reload, sending nothing twice", async () => {
    const { w, client } = await member();
    const relay = w.handlers.relayPrivateCall!;
    w.handlers.relayPrivateCall = () => { throw new ApiFailure("NETWORK"); };
    await press(client, pause);
    expect(action(client, CALL)).toMatchObject({ step: "SENDING", error: { code: "OFFLINE" } });
    await expect(client.prepareGroupCall(GROUP_ID, pause as any)).rejects.toMatchObject({ code: "CALL_UNDER_WAY" });
    w.handlers.relayPrivateCall = relay;
    const again = w.client();
    await again.init();
    await again.tick();
    expect(action(again, CALL).step).toBe("DONE");
    expect(w.count("preparePrivateCall")).toBe(1);
  });

  it("opens an address that leaving had closed before it signs", async () => {
    const { w, client, address } = await member();
    w.balances.delete(address);
    const opened = w.count("privateAddress");
    await press(client, pause);
    expect([w.count("privateAddress") - opened, w.balances.has(address), action(client, CALL).step]).toEqual([1, true, "DONE"]);
  });

  it("says when these words do not hold the address, and touches nothing", async () => {
    const { w, client } = await member();
    w.handlers.getGroup = () => ({ members: [{ userId: ME, smartAccount: Keypair.random().publicKey() }] });
    const opened = w.count("privateAddress");
    await expect(client.prepareGroupCall(GROUP_ID, pause as any)).rejects.toMatchObject({ code: "WRONG_WORDS" });
    expect([w.count("privateAddress"), w.count("preparePrivateCall")]).toEqual([opened, 0]);
  });

  it("says it is not known when the server cannot say what became of it", async () => {
    const { w, client } = await member();
    w.handlers.relayPrivateCall = ({ body }: any) => ({ operationId: body.operationId, groupId: GROUP_ID, state: "UNKNOWN", txHash: "aa".repeat(32) });
    await press(client, pause);
    expect(action(client, CALL)).toMatchObject({ step: "FAILED", error: { code: "OUTCOME_UNKNOWN" } });
  });
});
