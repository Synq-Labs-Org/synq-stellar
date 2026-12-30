/**
 * A one-time address of the wallet: made, paid from the private balance, having the relayer send its calls, paying back
 * into the pool and closed. It never pays a fee and never sends anything itself. Every signature is of something rebuilt
 * here, and everything is saved before it is sent.
 */
import { ed25519 } from "@noble/curves/ed25519";
import { Account, Address, authorizeEntry, Keypair, nativeToScVal, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { DEFAULT_LEDGER_MS, ledgersFor } from "@sync-stellar/domain/ledger-time";
import { accountOperations, type AccountChange } from "@sync-stellar/private-route/account";
import { buildPayIn, buildTakeOut, ownReceivingKey } from "@sync-stellar/private-wallet/spend";
import { expect } from "@sync-stellar/private-wallet/state";
import { payInArgs } from "@sync-stellar/private-wallet/xdr";
import type { PrivateAddressCall, PrivateAddressPrepared } from "@sync-stellar/schemas";
import { ApiFailure } from "../api.ts";
import { TESTNET_PASSPHRASE } from "../network.ts";
import { decodeEntry, strkey } from "../signing.ts";
import type { Chain } from "./chain.ts";
import type { Core } from "./core.ts";
import { codeOf, fail, PrivateFailure } from "./errors.ts";
import { deadline, gather, prepareFlight, relayBody, settle } from "./flight.ts";
import { ASSETS, LENDING } from "./pins.ts";
import type { ActionRecord } from "./types.ts";

/** How long a signature lasts, about five minutes, as ledgers. The relayer refuses more than twice this. */
export const signatureLedgers = async (chain: Chain): Promise<number> =>
  ledgersFor(5 * 60, await chain.ledgerMs?.() ?? DEFAULT_LEDGER_MS);
/** Asking the lending pool for more than is there takes all of it. */
const ALL = (1n << 63n) - 1n;

export const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
export const oneTimeAddress = (seed: Uint8Array) => strkey(6 << 3, ed25519.getPublicKey(seed));
export const seedOf = (core: Core, record: ActionRecord) => core.secrets.oneTimeSeed(record.number!);
const keyOf = (core: Core, record: ActionRecord) => Keypair.fromRawEd25519Seed(seedOf(core, record));

/** The transaction the relayer is to send, rebuilt here; its hash is signed only if the server's is the same. */
async function signAccountChange(core: Core, record: ActionRecord, change: AccountChange, ready: PrivateAddressPrepared) {
  const relayer = core.config.relayer.address;
  const now = await core.deps.chain.time();
  if (ready.relayer !== relayer || ready.maxTime <= now || ready.maxTime > now + 600) return fail("SIGN_REFUSED");
  const builder = new TransactionBuilder(new Account(relayer, (BigInt(ready.sequence) - 1n).toString()), {
    fee: "10000", networkPassphrase: TESTNET_PASSPHRASE, timebounds: { minTime: ready.maxTime - 120, maxTime: ready.maxTime },
  });
  for (const op of accountOperations(change, { account: record.address!, trustlines: [] }, relayer)) builder.addOperation(op);
  const hash = builder.build().hash();
  if (hexOf(hash) !== ready.txHash) return fail("SIGN_REFUSED");
  return {
    publicKey: record.address!, dollar: false, sequence: ready.sequence, maxTime: ready.maxTime, signature: hexOf(keyOf(core, record).sign(hash)),
  };
}

/** Creates the address, its reserve paid by the relayer. True once the ledger shows it. */
export async function openAddress(core: Core, record: ActionRecord): Promise<boolean> {
  const publicKey = record.address!;
  if ((await core.deps.chain.account(publicKey)).exists) {
    if (record.send?.what === "address") await core.record(record, { send: undefined });
    return true;
  }
  if (!core.config.oneTimeAddressesOn) return fail("ADDRESSES_OFF");
  const kept = record.send?.what === "address" ? record.send : null;
  if (kept && await core.deps.chain.time() > kept.maxTime!) {
    await core.record(record, { send: undefined });
    return fail("EXPIRED");
  }
  if (!kept) {
    await core.record(record, { step: "OPENING_ADDRESS" });
    const body = await signAccountChange(core, record, "open", await core.deps.api("privateAddressPrepare", { body: { publicKey, dollar: false } }));
    await core.record(record, { send: { what: "address", maxTime: body.maxTime, hash: crypto.randomUUID(), body } });
  }
  const answer = await core.deps.api("privateAddress", { body: record.send!.body as never, key: record.send!.hash! });
  if (answer.state === "FAILED" || answer.state === "EXPIRED") {
    await core.record(record, { send: undefined });
    return fail(answer.state === "FAILED" ? "FAILED_ON_LEDGER" : "EXPIRED");
  }
  return (await core.deps.chain.account(publicKey)).exists;
}

/**
 * Closes the empty address, so that its reserve goes home. The money is home already, so a refusal leaves the address open
 * and is no failure. True when there is nothing more to do.
 */
async function closeAddress(core: Core, record: ActionRecord): Promise<boolean> {
  const publicKey = record.address!;
  const at = await core.deps.chain.account(publicKey);
  const kept = record.send?.what === "close" ? record.send : null;
  if (!at.exists || (!kept && at.xlmAtoms > 0n)) {
    if (kept) await core.record(record, { send: undefined });
    return !at.exists;
  }
  try {
    if (kept && await core.deps.chain.time() > kept.maxTime!) {
      await core.record(record, { send: undefined });
      return false;
    }
    if (!kept) {
      const body = await signAccountChange(core, record, "close", await core.deps.api("privateAddressClosePrepare", { body: { publicKey, dollar: false } }));
      await core.record(record, { send: { what: "close", maxTime: body.maxTime, hash: crypto.randomUUID(), body } });
    }
    const answer = await core.deps.api("privateAddressClose", { body: record.send!.body as never, key: record.send!.hash! });
    if (answer.state === "FAILED" || answer.state === "EXPIRED") {
      await core.record(record, { send: undefined });
      return true;
    }
  } catch (error) {
    if (!(error instanceof ApiFailure && error.refused) || ["QUOTA_EXCEEDED", "RATE_LIMITED"].includes(error.code)) throw error;
    await core.record(record, { send: undefined });
    return true;
  }
  if ((await core.deps.chain.account(publicKey)).exists) return false;
  await core.record(record, { send: undefined });
  return true;
}

const invocation = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[]) => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args,
  })),
  subInvocations: sub,
});

/** All that the address's signature may authorize for a call: the call, and the one payment of its own money under it. */
export function expectedInvocation(address: string, call: PrivateAddressCall, pool: string): xdr.SorobanAuthorizedInvocation {
  const addr = (a: string) => Address.fromString(a).toScVal();
  const token = ASSETS[call.asset - 1]!.contract;
  const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
  const pays = (to: string, amount: bigint) => invocation(token, "transfer", [addr(address), addr(to), i128(amount)], []);
  if (call.kind === "PAY_IN") {
    const amount = BigInt(call.amountAtoms);
    return invocation(pool, "pay_in", payInArgs(address, { asset: call.asset, amount, oc: call.oc, sealed: bytesOf(call.sealed) }), [pays(pool, amount)]);
  }
  const amount = call.amountAtoms === null ? ALL : BigInt(call.amountAtoms);
  const entry = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  const request = xdr.ScVal.scvMap([entry("address", addr(token)), entry("amount", i128(amount)), entry("request_type", xdr.ScVal.scvU32(call.kind === "LEND" ? 0 : 1))]);
  return invocation(LENDING.pool, "submit", [addr(address), addr(address), addr(address), xdr.ScVal.scvVec([request])], call.kind === "LEND" ? [pays(LENDING.pool, amount)] : []);
}

/** Signs one call of the address and keeps it, ready to send. */
export async function prepareCall(core: Core, record: ActionRecord, call: PrivateAddressCall, more: { amount?: string; leaf?: string } = {}): Promise<void> {
  const publicKey = record.address!;
  if (call.kind !== "PAY_IN") await core.deps.chain.checkLending();
  const ready = await core.deps.api("privateAddressCallPrepare", { body: { publicKey, call } });
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(ready.entry, "base64");
  // The network asks with either of two forms of credentials; this reads both.
  if (ready.relayer !== core.config.relayer.address || decodeEntry(ready.entry).address !== publicKey
    || entry.rootInvocation.toXdr("base64") !== expectedInvocation(publicKey, call, core.config.pool).toXdr("base64")) return fail("SIGN_REFUSED");
  // How long the signature lasts is chosen here.
  const until = await core.deps.chain.ledger() + await signatureLedgers(core.deps.chain);
  const signed = await authorizeEntry(entry, keyOf(core, record), until, TESTNET_PASSPHRASE);
  await core.record(record, { send: { what: "call", body: { publicKey, call, entry: signed.toXdr("base64") }, hash: crypto.randomUUID(), until, tries: 0, ...more } });
}

/**
 * Sends the kept call, or asks about it again. "done": the server says confirmed, or its note is in the pool. A signature
 * whose last ledger has passed can never be applied again, so only then is an unanswered one given up.
 */
export async function settleCall(core: Core, record: ActionRecord): Promise<"done" | "waiting"> {
  const sent = record.send!;
  const expired = await core.deps.chain.ledger() > sent.until!;
  const landed = async () => {
    if (!sent.leaf) return false;
    await core.sync();
    return core.state.leaves.includes(sent.leaf);
  };
  const done = async () => {
    await core.record(record, { send: undefined, ...(sent.leaf ? { amount: (BigInt(record.amount) + BigInt(sent.amount!)).toString() } : {}) });
    return "done" as const;
  };
  const drop = async () => { await core.record(record, { send: undefined }); };
  if (sent.tries! > 0 && await landed()) return done();
  const first = sent.tries === 0;
  sent.tries!++;
  await core.save();
  let answer;
  try {
    answer = await core.deps.api("privateAddressCall", { body: sent.body as never, key: sent.hash! });
  } catch (error) {
    // A refusal of the only send there ever was means nothing happened. Of a repeat, it says nothing of the first.
    if (first && error instanceof ApiFailure && error.refused) {
      await drop();
      throw new PrivateFailure(codeOf(error).code);
    }
    if (!expired) throw error;
    await drop();
    return fail("EXPIRED");
  }
  if (answer.state === "CONFIRMED") {
    await core.sync().catch(() => {});
    return done();
  }
  if (answer.state === "FAILED" || answer.state === "EXPIRED") {
    await drop();
    return fail(answer.state === "FAILED" ? "FAILED_ON_LEDGER" : "EXPIRED");
  }
  if (answer.state !== "PENDING") {
    if (await landed()) return done();
    if (expired) { await drop(); return fail("EXPIRED"); }
  }
  return "waiting";
}

/** Pays the address up to `record.amount` from the private balance, once. False while that is on its way. */
export async function fund(core: Core, record: ActionRecord): Promise<boolean> {
  const amount = BigInt(record.amount);
  const at = await core.deps.chain.account(record.address!);
  if (record.flight && !record.flight.merge) {
    if (await settle(core, record, (s) => s === "SENDING" || s === "CONFIRMING" ? "FUNDING" : s) === "waiting") return false;
    await core.record(record, { flight: undefined, funded: true });
  } else if (!record.funded && at.xlmAtoms < amount) {
    const inputs = await gather(core, record, amount - at.xlmAtoms);
    if (!inputs) return false;
    await core.record(record, { step: "PROVING" });
    const built = await buildTakeOut(core.wallet(), core.state, {
      asset: 1, amount: amount - at.xlmAtoms, recipient: record.address!, inputs, deadline: await deadline(core),
    });
    await prepareFlight(core, record, built, { via: "relay", body: relayBody(core, built) });
    if (await settle(core, record) === "waiting") { await core.record(record, { step: "FUNDING" }); return false; }
    await core.record(record, { flight: undefined, funded: true });
  }
  if ((await core.deps.chain.account(record.address!)).xlmAtoms >= amount) return true;
  await core.record(record, { step: "FUNDING" });
  return false;
}

/**
 * Everything the address holds goes back into the pool, sent by the relayer, and then the address is closed.
 * `record.amount` grows by what has arrived. False while something is on its way.
 */
export async function returnHome(core: Core, record: ActionRecord): Promise<boolean> {
  for (;;) {
    if (record.send?.what === "call") {
      if (await settleCall(core, record) === "waiting") return false;
    }
    if (record.send?.what === "close") return closeAddress(core, record);
    const at = await core.deps.chain.account(record.address!);
    if (at.xlmAtoms === 0n) return closeAddress(core, record);
    const max = BigInt(core.config.assets[0]!.maxPayIn);
    if (!core.config.payInOn || max <= 0n) return fail("PAY_INS_OFF");
    await core.record(record, { step: "RETURNING" });
    const amount = at.xlmAtoms < max ? at.xlmAtoms : max;
    const wallet = core.wallet();
    const made = await buildPayIn(wallet, { asset: 1, amount, to: await ownReceivingKey(wallet) });
    core.state = expect(core.state, made.expected);
    await prepareCall(core, record, { kind: "PAY_IN", asset: 1, amountAtoms: amount.toString(), oc: made.oc, sealed: hexOf(made.sealed) },
      { amount: amount.toString(), leaf: made.leaf });
  }
}
