/**
 * Sending a spend through the relayer and learning what became of it. It is saved before it is sent, an unanswered send
 * is asked about again with the same body, and only the ledger or the server's confirmed answer makes it done.
 */
import { markPending } from "@sync-stellar/private-wallet/state";
import { planSpend } from "@sync-stellar/private-wallet/plan";
import { buildMerge, type BuiltSpend } from "@sync-stellar/private-wallet/spend";
import type { OwnNote } from "@sync-stellar/private-wallet/state";
import type { PrivateSend, PrivateSpend } from "@sync-stellar/schemas";
import { ApiFailure } from "../api.ts";
import type { Core } from "./core.ts";
import { codeOf, fail, PrivateFailure } from "./errors.ts";
import type { ActionRecord, Flight, Step } from "./types.ts";

/** The server takes a deadline at most 600 seconds ahead. */
export const DEADLINE_SECONDS = 540;

export const deadline = async (core: Core) => await core.deps.chain.time() + DEADLINE_SECONDS;

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const sideOf = (built: BuiltSpend): PrivateSpend => ({
  proof: built.spend.proof,
  inputs: built.spend.inputs,
  side: { ...built.spend.side, fee: built.spend.side.fee.toString(), sealed: built.spend.side.sealed.map(hexOf) },
});

/** Marks the notes, saves, and only then may `settle` send. */
export async function prepareFlight(
  core: Core, record: ActionRecord, built: BuiltSpend, send: { via: Flight["via"]; body: unknown; merge?: boolean },
): Promise<void> {
  core.state = markPending(core.state, built.pending, built.expected);
  await core.record(record, {
    step: "SENDING",
    flight: {
      via: send.via, body: send.body, key: crypto.randomUUID(), paymentId: built.pending.paymentId, leaf: built.spend.inputs[3]!,
      nullifier: built.pending.nullifiers[0]!, deadline: built.pending.deadline, merge: send.merge ?? false, tries: 0,
    },
  });
}

export const relayBody = (core: Core, built: BuiltSpend) => ({ kind: "TRANSACT" as const, pool: core.config.pool, spend: sideOf(built) });

async function landed(core: Core, flight: Flight): Promise<boolean> {
  await core.sync();
  return flight.leaf === null ? core.deps.chain.pool(core.config.pool).isSpent(flight.nullifier) : core.state.leaves.includes(flight.leaf);
}

async function drop(core: Core, flight: Flight): Promise<void> {
  core.state = { ...core.state, pending: core.state.pending.filter((p) => p.paymentId !== flight.paymentId) };
  await core.save();
}

/**
 * One look, and one send if it is still open. "landed": it happened. "waiting": ask again later. Throws the code of a
 * flight that did and will do nothing.
 */
export async function settle(core: Core, record: ActionRecord, step: (s: Step) => Step = (s) => s): Promise<"landed" | "waiting"> {
  const flight = record.flight!;
  const at = (s: Step) => core.record(record, { step: step(s) });
  if (flight.tries > 0 && await landed(core, flight).catch(() => false)) return "landed";
  const late = async () => (await core.deps.chain.time()) > flight.deadline;

  const first = flight.tries === 0;
  flight.tries++;
  // Asked again, it goes on saying it is not confirmed until there is an answer, not "sending" for the length of each try.
  await (record.step === "UNANSWERED" ? core.record(record) : at("SENDING"));
  let answer: PrivateSend;
  try {
    answer = flight.via === "swap"
      ? await core.deps.api("privateSwap", { body: flight.body as never, key: flight.key })
      : await core.deps.api("privateRelay", { body: flight.body as never, key: flight.key });
  } catch (error) {
    // A refusal of the only send there ever was means nothing happened. Of a repeat, it says nothing of the first.
    if (first && error instanceof ApiFailure && error.refused) {
      await drop(core, flight);
      if (flight.via === "swap" && error.code === "RESOURCE_NOT_FOUND") return fail("QUOTE_EXPIRED");
      throw new PrivateFailure(codeOf(error).code);
    }
    if (await late() && !await landed(core, flight)) { await drop(core, flight); return fail("EXPIRED"); }
    await at("UNANSWERED");
    return "waiting";
  }
  if (answer.txHash) flight.txHash = answer.txHash;
  if (answer.state === "CONFIRMED") {
    await core.sync().catch(() => {});
    return "landed";
  }
  if (answer.state === "FAILED" || answer.state === "EXPIRED") {
    await drop(core, flight);
    return fail(answer.state === "FAILED" ? "FAILED_ON_LEDGER" : "EXPIRED");
  }
  if (answer.state !== "PENDING") {
    if (await landed(core, flight)) return "landed";
    if (answer.state === "SPENT") return fail("SPENT_ELSEWHERE");
    if (await late()) { await drop(core, flight); return fail("EXPIRED"); }
  }
  await at("CONFIRMING");
  return "waiting";
}

/** The notes that pay `total`, merging two at a time first where that is needed. Null while a merge is on its way. */
export async function gather(core: Core, record: ActionRecord, total: bigint): Promise<readonly OwnNote[] | null> {
  for (;;) {
    if (record.flight?.merge) {
      if (await settle(core, record, () => "MERGING") === "waiting") return null;
      await core.record(record, { flight: undefined });
    }
    await core.sync();
    const plan = planSpend(core.state, record.asset, total);
    if (plan.kind === "spend") return plan.inputs;
    await core.record(record, { step: "MERGING" });
    const built = await buildMerge(core.wallet(), core.state, { inputs: plan.inputs, deadline: await deadline(core) });
    await prepareFlight(core, record, built, { via: "relay", merge: true, body: relayBody(core, built) });
  }
}
