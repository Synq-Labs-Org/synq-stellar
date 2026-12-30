/** Paying a contact, taking out, swapping with the test trader, and the way out with no proof. */
import { StrKey } from "@stellar/stellar-sdk";
import { KIND, sealNote } from "@sync-stellar/private-wallet/sealed";
import { buildOpenExit, buildPayment, buildSpend, buildTakeOut, ownReceivingKey } from "@sync-stellar/private-wallet/spend";
import type { ReceivingKey } from "@sync-stellar/private-wallet/receiving";
import type { OwnNote } from "@sync-stellar/private-wallet/state";
import { markPending } from "@sync-stellar/private-wallet/state";
import { askSwap, QUOTE_LASTS_AT_MOST, type SwapAsk } from "@sync-stellar/private-wallet/swap";
import { openExitArgs } from "@sync-stellar/private-wallet/xdr";
import { contactKey } from "./contact.ts";
import type { Core } from "./core.ts";
import { fail } from "./errors.ts";
import { deadline, gather, prepareFlight, relayBody, settle, sideOf } from "./flight.ts";
import { askPaymentId } from "@sync-stellar/private-wallet/requests";
import type { ActionRecord } from "./types.ts";

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const done = (core: Core, record: ActionRecord) => core.record(record, { step: "DONE" });

/** Holds the request for this device, or keeps holding it: the server lets one device pay at a time. */
async function hold(core: Core, partId: string): Promise<string> {
  const claim = core.claims[partId] ??= crypto.randomUUID();
  await core.save();
  await core.deps.api("claimPrivatePart", { params: { id: partId }, body: { claim } });
  return claim;
}
const tellSent = (core: Core, partId: string) =>
  core.deps.api("sentPrivatePart", { params: { id: partId }, body: { claim: core.claims[partId]! } }).catch(() => {});

/**
 * A request is paid with a payment ID of its own, so the note made for the payee is the same on every try and every
 * device of this person. If it is already in the pool's tree, the request was paid: nothing is sent again.
 */
async function openingOf(core: Core, record: ActionRecord, owner: string) {
  const { prover, secrets } = core.wallet();
  const rho = secrets.noteRandom(askPaymentId(record.partId!), 0);
  return { owner, rho, leaf: await prover.leaf(record.asset, record.amount, await prover.oc(owner, rho)), txHash: null };
}
async function refuseIfPaid(core: Core, record: ActionRecord, owner: string): Promise<void> {
  await core.sync();
  const opening = await openingOf(core, record, owner);
  if (!core.state.leaves.includes(opening.leaf)) return;
  core.log({ type: "SENT", asset: record.asset, amount: record.amount, at: core.now(), id: record.partId!, personId: record.personId, paid: opening });
  await core.save();
  await hold(core, record.partId!).then(() => tellSent(core, record.partId!), () => {});
  return fail("ALREADY_PAID");
}

export async function runPay(core: Core, record: ActionRecord): Promise<void> {
  if (!record.flight || record.flight.merge) {
    // Checked before anything moves, a merge included.
    const to = await contactKey(core, record.personId!);
    if (record.partId) {
      await refuseIfPaid(core, record, to.owner);
      await hold(core, record.partId);
    }
    const inputs = await gather(core, record, BigInt(record.amount));
    if (!inputs) return;
    // Again, right before the send: merging may have taken long.
    if (record.partId) {
      await hold(core, record.partId);
      await refuseIfPaid(core, record, to.owner);
    }
    await core.record(record, { step: "PROVING" });
    const memo = new TextEncoder().encode(record.memo ?? "");
    const paymentId = record.partId ? askPaymentId(record.partId) : crypto.getRandomValues(new Uint8Array(16));
    const built = await buildPayment(core.wallet(), core.state, {
      to, asset: record.asset, amount: BigInt(record.amount), inputs, deadline: await deadline(core), paymentId, ...(memo.length && { memo }),
    });
    record.paid = { owner: to.owner, rho: core.secrets.noteRandom(paymentId, 0), leaf: built.spend.inputs[3]!, txHash: null };
    await prepareFlight(core, record, built, { via: "relay", body: relayBody(core, built) });
  }
  if (await settle(core, record) === "waiting") return;
  const paid = record.paid && { ...record.paid, txHash: record.flight!.txHash ?? null };
  core.log({ type: "SENT", asset: record.asset, amount: record.amount, at: core.now(), id: record.id, personId: record.personId, paid });
  if (record.partId) await tellSent(core, record.partId);
  await done(core, record);
  // The payment stands whether or not the notice arrives.
  if (record.notice) await core.deps.api("privateNotice", { body: { personId: record.personId! }, key: record.id }).catch(() => {});
}

export async function runTakeOut(core: Core, record: ActionRecord): Promise<void> {
  if (!record.flight || record.flight.merge) {
    const to = record.to!;
    if (!(StrKey.isValidEd25519PublicKey(to) || StrKey.isValidContract(to)) || to === core.config.pool) return fail("ADDRESS_BAD");
    const inputs = await gather(core, record, BigInt(record.amount));
    if (!inputs) return;
    await core.record(record, { step: "PROVING" });
    const built = await buildTakeOut(core.wallet(), core.state, {
      asset: record.asset, amount: BigInt(record.amount), recipient: to, inputs, deadline: await deadline(core),
    });
    await prepareFlight(core, record, built, { via: "relay", body: relayBody(core, built) });
  }
  if (await settle(core, record) === "waiting") return;
  core.log({ type: "TOOK_OUT", asset: record.asset, amount: record.amount, at: core.now(), id: record.id, to: record.to });
  await done(core, record);
}

export const swapPrice = (core: Core, giveAsset: number, give: bigint): bigint => {
  const { testDollarAtoms, xlmAtoms } = core.config.swap.price;
  return giveAsset === 1 ? give * BigInt(testDollarAtoms) / BigInt(xlmAtoms) : give * BigInt(xlmAtoms) / BigInt(testDollarAtoms);
};

const askOf = async (core: Core, record: ActionRecord): Promise<SwapAsk> => ({
  giveAsset: record.asset, giveAmount: BigInt(record.amount), getAsset: record.getAsset!, getAmount: BigInt(record.getAmount!),
  to: await ownReceivingKey(core.wallet()), rho: record.rho!, paymentId: Uint8Array.from(record.paymentId!.match(/../g)!, (b) => parseInt(b, 16)),
});

/** Up to the quote; `confirmSwap` does the rest once the person has seen what they get. */
export async function quoteSwapStep(core: Core, record: ActionRecord): Promise<void> {
  if (!core.config.swap.on) return fail("SWAP_OFF");
  const give = BigInt(record.amount);
  const getAsset = record.asset === 1 ? 2 : 1;
  const get = swapPrice(core, record.asset, give);
  if (get <= 0n) return fail("AMOUNT_BAD");
  if (!await gather(core, record, give)) return;
  const wallet = core.wallet();
  const ask = await askSwap(wallet, { giveAsset: record.asset, giveAmount: give, getAsset, getAmount: get });
  const me = await ownReceivingKey(wallet);
  const oc = await wallet.prover.oc(me.owner, ask.rho);
  const sealed = hexOf(sealNote({ kind: KIND.swap, asset: getAsset, amount: get, rho: ask.rho, sender: me.owner, paymentId: ask.paymentId, memo: new Uint8Array(0) }, me.viewPublic));
  const quote = await core.deps.api("privateSwapQuote", { body: { giveAsset: record.asset, giveAtoms: record.amount, getAsset, oc, sealed } });
  const leaf = async (owner: string, asset: number, amount: bigint, rho: string) => wallet.prover.leaf(asset, amount.toString(), await wallet.prover.oc(owner, rho));
  const now = await core.deps.chain.time();
  if (quote.giveAtoms !== record.amount || quote.getAtoms !== get.toString() || quote.trader.oc !== await wallet.prover.oc(quote.trader.owner, quote.trader.rho)
    || quote.makeLeaf !== await leaf(quote.trader.owner, record.asset, give, quote.trader.rho)
    || quote.requireLeaf !== await leaf(me.owner, getAsset, get, ask.rho) || quote.deadline > now + QUOTE_LASTS_AT_MOST) return fail("SERVER_ANSWER_WRONG");
  await core.record(record, {
    step: "NEEDS_CONFIRM", getAsset, getAmount: get.toString(), quoteId: quote.quoteId, trader: quote.trader, rho: ask.rho,
    paymentId: hexOf(ask.paymentId), quoteDeadline: quote.deadline, flight: undefined,
  });
}

/** The second half of `acceptSwap` (private-wallet): that one also checks a quote that carries the trader's proof. */
async function buildSwapHalf(core: Core, ask: SwapAsk, to: ReceivingKey, rho: string, inputs: readonly OwnNote[], until: number, me: ReceivingKey) {
  const { prover } = core.wallet();
  const change = inputs.reduce((n, i) => n + i.amount, 0n) - ask.giveAmount;
  const built = await buildSpend(core.wallet(), core.state, {
    asset: ask.giveAsset, inputs, deadline: until, paymentId: ask.paymentId,
    requireLeaf: await prover.leaf(ask.getAsset, ask.getAmount.toString(), await prover.oc(me.owner, ask.rho)),
    outputs: [{ to, amount: ask.giveAmount, kind: KIND.swap, rho }, { to: me, amount: change, kind: KIND.change }],
  });
  built.expected.push({ paymentId: built.pending.paymentId, asset: ask.getAsset, amount: ask.getAmount, rho: ask.rho, kind: KIND.swap });
  return built;
}

export async function runSwap(core: Core, record: ActionRecord): Promise<void> {
  if (!record.flight || record.flight.merge) {
    const wallet = core.wallet();
    const ask = await askOf(core, record);
    const trader = record.trader!;
    if (await core.deps.chain.time() + 20 > record.quoteDeadline!) return fail("QUOTE_EXPIRED");
    const inputs = await gather(core, record, ask.giveAmount);
    if (!inputs) return;
    const me = await ownReceivingKey(wallet);
    await core.record(record, { step: "PROVING" });
    // The trader's own half is proved only once ours is sent, so there is nothing of it to check here: the pool takes our
    // spend only together with one that makes the note ours demands.
    const built = await buildSwapHalf(core, ask, { owner: trader.owner, viewPublic: Uint8Array.from(trader.viewPublic.match(/../g)!, (b) => parseInt(b, 16)) }, trader.rho, inputs, record.quoteDeadline!, me);
    await prepareFlight(core, record, built, { via: "swap", body: { quoteId: record.quoteId!, pool: core.config.pool, spend: sideOf(built) } });
  }
  if (await settle(core, record) === "waiting") return;
  core.log({ type: "SWAPPED", asset: record.asset, amount: record.amount, at: core.now(), id: record.id });
  await done(core, record);
}

export async function runExit(core: Core, record: ActionRecord): Promise<void> {
  if (record.step === "PREPARING") {
    await core.sync();
    const note = core.state.notes.find((n) => n.position === record.position && !n.spent) ?? fail("NOT_ENOUGH");
    const to = record.to!;
    if (!(StrKey.isValidEd25519PublicKey(to) || StrKey.isValidContract(to)) || to === core.config.pool) return fail("ADDRESS_BAD");
    const built = await buildOpenExit(core.wallet(), core.state, note, to);
    // The signed call works only while the pool still knows the state it was made from (its last 128), and whether it has
    // gone stale is not known here: so the note is held until it has been used or the person lets it go.
    core.state = markPending(core.state, { paymentId: record.id, nullifiers: [note.nullifier], deadline: Number.MAX_SAFE_INTEGER });
    if (record.call) {
      await core.record(record, {
        step: "EXPORTED", nullifier: note.nullifier, amount: note.amount.toString(), asset: note.asset as 1 | 2,
        call: { contract: core.config.pool, fn: "open_exit", args: openExitArgs(built).map((v) => v.toXdr("base64")) },
      });
      return;
    }
    await core.record(record, {
      step: "SENDING", nullifier: note.nullifier, amount: note.amount.toString(), asset: note.asset as 1 | 2,
      flight: {
        via: "relay", key: crypto.randomUUID(), paymentId: record.id, leaf: null, nullifier: note.nullifier, deadline: Number.MAX_SAFE_INTEGER, merge: false, tries: 0,
        body: {
          kind: "OPEN_EXIT", pool: core.config.pool,
          exit: {
            asset: built.asset, amount: built.amount.toString(), rho: built.rho, position: built.position, path: built.path, nk: built.nk,
            pkHash: built.pkHash, exitPk: hexOf(built.exitPk), to: built.to, signature: hexOf(built.signature),
          },
        },
      },
    });
  }
  if (record.step === "EXPORTED") {
    await core.sync();
    if (!await core.ledger().isSpent(record.nullifier!)) return;
  } else if (await settle(core, record) === "waiting") return;
  core.log({ type: "TOOK_OUT", asset: record.asset, amount: record.amount, at: core.now(), id: record.id, to: record.to });
  await done(core, record);
}
