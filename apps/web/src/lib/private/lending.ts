/**
 * Lending XLM from a one-time address in the pinned Blend test pool, and bringing all of it back. One address does it, made
 * from the recovery code alone, so it is found again after anything is lost. The ledger says what is lent.
 */
import type { Core } from "./core.ts";
import { fail, PrivateFailure } from "./errors.ts";
import { fund, oneTimeAddress, openAddress, prepareCall, returnHome, settleCall } from "./one-time.ts";
import { ASSETS } from "./pins.ts";
import type { ActionRecord } from "./types.ts";

/** Far above the numbers groups use. */
export const LENDING_NUMBER = 1000;
const XLM = ASSETS[0].contract;

export const lendingAddress = (core: Core) => oneTimeAddress(core.secrets.oneTimeSeed(LENDING_NUMBER));

/** Kept for the history: the money left the private balance, or came back to it. */
const lentDone = (core: Core, record: ActionRecord, type: "LENT" | "LENT_BACK") => {
  core.log({ type, asset: 1, amount: record.amount, at: core.now(), id: record.id });
  return core.record(record, { step: "DONE" });
};

async function choose(core: Core, record: ActionRecord): Promise<void> {
  if (!record.address) await core.record(record, { number: LENDING_NUMBER, address: lendingAddress(core) });
}

export async function runLendIn(core: Core, record: ActionRecord): Promise<void> {
  await choose(core, record);
  const position = () => core.deps.chain.lending(record.address!, XLM);
  // Settled, and then interrupted before it was written down.
  if (record.before !== undefined && !record.send && (await position()).supplyTokens > BigInt(record.before)) return lentDone(core, record, "LENT");
  if (record.send?.what !== "call") {
    if (!await openAddress(core, record)) return core.record(record, { step: "OPENING_ADDRESS" });
    if (!await fund(core, record)) return;
    await core.record(record, { step: "LENDING", before: (await position()).supplyTokens.toString() });
    await prepareCall(core, record, { kind: "LEND", asset: 1, amountAtoms: record.amount });
  }
  // The pool holding more than before shows that it landed, whatever became of the answer.
  if ((await position()).supplyTokens > BigInt(record.before!)) await core.record(record, { send: undefined });
  else if (await settleCall(core, record) === "waiting") return core.record(record, { step: "LENDING" });
  await lentDone(core, record, "LENT");
}

/** `record.amount` grows to what has come back to the private balance. */
export async function runLendOut(core: Core, record: ActionRecord): Promise<void> {
  await choose(core, record);
  const lent = async () => (await core.deps.chain.lending(record.address!, XLM)).supplyTokens > 0n;
  const withdrawing = () => record.send?.what === "call" && !record.send.leaf;
  if (!record.send || record.send.what === "address" || withdrawing()) {
    if (await lent()) {
      if (!await openAddress(core, record)) return core.record(record, { step: "OPENING_ADDRESS" });
      await core.record(record, { step: "WITHDRAWING" });
      try {
        if (!withdrawing()) await prepareCall(core, record, { kind: "WITHDRAW", asset: 1, amountAtoms: null });
        if (await settleCall(core, record) === "waiting") return;
      } catch (error) {
        // The pool would not let go of it just now: it stays lent.
        const code = (error as { code?: string }).code;
        if (code === "PAYMENT_REFUSED" || (error instanceof PrivateFailure && error.code === "SERVER_REFUSED")) return fail("LENDING_CANNOT_PAY_NOW");
        throw error;
      }
      if (await lent()) return core.record(record, { step: "WITHDRAWING" });
    } else if (withdrawing()) await core.record(record, { send: undefined });
  }
  if (!await returnHome(core, record)) return;
  if (BigInt(record.amount) === 0n) return fail("NOT_ENOUGH");
  await lentDone(core, record, "LENT_BACK");
}
