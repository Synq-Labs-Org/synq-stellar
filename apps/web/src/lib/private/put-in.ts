/** From the member's own account into the pool: prepared by the server, checked here, signed with their passkey. */
import { buildPayIn } from "@sync-stellar/private-wallet/spend";
import { expect } from "@sync-stellar/private-wallet/state";
import type { PrivatePayIn } from "@sync-stellar/schemas";
import { authDigest, decodeEntry, toBase64Url, type Value } from "../signing.ts";
import { ApiFailure } from "../api.ts";
import type { Core } from "./core.ts";
import { codeOf, fail, PrivateFailure } from "./errors.ts";
import { ASSETS } from "./pins.ts";
import type { ActionRecord } from "./types.ts";

/** Prepared requests live only in this page: after a reload a new one is made, nothing having been signed. */
export type Prepared = Map<string, { ticket: PrivatePayIn; digest: Uint8Array<ArrayBuffer> }>;
const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export async function preparePutIn(core: Core, record: ActionRecord, prepared: Prepared): Promise<void> {
  const amount = BigInt(record.amount);
  const coin = core.config.assets.find((a) => a.id === record.asset)!;
  if (!core.config.payInOn) return fail("PAY_INS_OFF");
  if (amount > BigInt(coin.maxPayIn)) return fail("AMOUNT_BAD");
  const account = await core.account() ?? fail("NO_ACCOUNT");
  const note = await buildPayIn(core.wallet(), { asset: record.asset, amount });
  const sealed = hexOf(note.sealed);
  const ticket = await core.deps.api("privatePayIn", { body: { asset: record.asset, amountAtoms: record.amount, oc: note.oc, sealed } });

  const token = ASSETS[record.asset - 1]!.contract;
  if (ticket.contract !== core.config.pool || ticket.token !== token || ticket.amountAtoms !== record.amount) return fail("SERVER_ANSWER_WRONG");
  const entry = decodeEntry(ticket.authorization.unsignedEntry);
  const u = (t: "address" | "u32" | "u64" | "i128" | "bytes", v: string): Value => ({ t, v });
  const transfer = { contract: token, fn: "transfer", args: [u("address", account), u("address", core.config.pool), u("i128", record.amount)], sub: [] };
  const wanted = {
    contract: core.config.pool, fn: "pay_in",
    args: [u("address", account), u("u32", String(record.asset)), u("u64", record.amount), u("bytes", note.oc), u("bytes", sealed)], sub: [transfer],
  };
  // Good for an hour at the very most.
  if (entry.expiryLedger > await core.deps.chain.ledger() + 720) return fail("SIGN_REFUSED");
  const digest = await authDigest(entry, ticket.authorization.contextRuleIds);
  if (entry.address !== account || JSON.stringify(entry.root) !== JSON.stringify(wanted) || toBase64Url(digest) !== ticket.signingPayload
    || ticket.rpId !== core.deps.host && !core.deps.host.endsWith(`.${ticket.rpId}`)) return fail("SIGN_REFUSED");
  prepared.set(record.id, { ticket, digest });
  core.state = expect(core.state, note.expected);
  await core.record(record, { step: "NEEDS_PASSKEY", leaf: note.leaf, expiresAt: Date.parse(ticket.expiresAt) });
}

/** Outside the lock: the passkey prompt is the person's to take their time over. */
export async function signPutIn(core: Core, record: ActionRecord, prepared: Prepared): Promise<void> {
  const found = prepared.get(record.id);
  if (!found) return fail("INTERRUPTED");
  const assertion = await core.deps.signer.passkey(found.digest, found.ticket.rpId, found.ticket.credentialId);
  await core.lock(async () => {
    if (record.step !== "NEEDS_PASSKEY") return;
    prepared.delete(record.id);
    await core.record(record, { step: "SENDING", signed: { body: { operationId: found.ticket.operationId, ...assertion }, key: crypto.randomUUID(), tries: 0 } });
  });
}

/** Done when the note is in the ledger or the server says the transaction is confirmed. */
export async function settlePutIn(core: Core, record: ActionRecord): Promise<void> {
  const signed = record.signed as { body: never; key: string; tries: number };
  const found = async () => { await core.sync(); return core.state.leaves.includes(record.leaf!); };
  if (signed.tries > 0 && await found()) return core.record(record, { step: "DONE" });
  // Past the signature's time and some: whatever was sent can no longer land.
  const late = () => core.now() > record.expiresAt! + 120_000;
  // Sent once more only while the first answer is missing: the server answers the same key and refuses a second send.
  if (signed.tries < 2 && !late()) {
    const first = signed.tries === 0;
    signed.tries++;
    await core.record(record, { step: "SENDING" });
    try {
      const { transaction } = await core.deps.api("submitPrivatePayIn", { body: signed.body, key: signed.key });
      if (transaction.finality === "CONFIRMED") {
        await core.sync().catch(() => {});
        return core.record(record, { step: "DONE" });
      }
      if (transaction.finality === "FAILED") throw new PrivateFailure("FAILED_ON_LEDGER");
      signed.tries = 2;
      return core.record(record, { step: "CONFIRMING" });
    } catch (error) {
      if (error instanceof PrivateFailure) throw error;
      if (first && error instanceof ApiFailure && error.refused) throw new PrivateFailure(codeOf(error).code);
      return core.record(record, { step: "UNANSWERED" });
    }
  }
  if (late() && !await found()) return fail("EXPIRED");
}
