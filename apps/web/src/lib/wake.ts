/**
 * Waking archived data, which the member pays for (docs/EXITS.md, "Archived entries"). What is signed is read here from
 * the bytes: a linked wallet signs only a restore of the entries it was quoted, and a passkey account signs only one
 * transfer from itself, of no more than it was told.
 */
import type { WakePayment } from "@sync-stellar/schemas";
import { formatAtoms } from "./amount.ts";
import { TOKENS } from "./pins.ts";
import { authDigest, decodeEntry, fromBase64Url, reader, strkey, toBase64Url } from "./signing.ts";

/** The most a wake may ever cost: 1.5 XLM. The app holds this figure itself and does not take the server's. */
export const WAKE_MOST_STROOPS = 15_000_000n;
/** The most it may cost an account that pays in USDC: 1 USDC. */
export const WAKE_MOST_USDC_ATOMS = 10_000_000n;

export const wakeCostLine = (stroops: string): string => `Waking old data costs about ${formatAtoms(stroops, 7)} XLM. Never more than 1.5.`;

const refuse = (reason: string): never => {
  throw new Error(`PAYLOAD_MISMATCH: ${reason}`);
};
const bytesOf = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/**
 * The transaction a linked wallet is asked to sign: from that wallet, one restore and nothing else, of entries among
 * `keys`, unsigned, bidding no more than 1.5 XLM. Returns the fee it bids, in stroops.
 */
export function readWakeRestore(unsigned: string, expected: { source: string; keys: readonly string[] }): bigint {
  const data = bytesOf(unsigned);
  const xdr = reader(data);
  const zero = (what: string) => { if (xdr.u32() !== 0) refuse(what); };
  if (xdr.u32() !== 2) refuse("not a transaction");
  zero("an unsupported account");
  if (strkey(6 << 3, xdr.bytes(32)) !== expected.source) refuse("the paying wallet differs");
  const fee = BigInt(xdr.u32());
  if (fee > WAKE_MOST_STROOPS) refuse("the fee is above the most this may cost");
  xdr.bytes(8);
  if (xdr.u32() !== 1) refuse("no time limit");
  xdr.bytes(16);
  zero("it carries a memo");
  if (xdr.u32() !== 1) refuse("more than one operation");
  zero("the operation has a source of its own");
  if (xdr.u32() !== 26) refuse("not a restore");
  zero("an unsupported restore");

  if (xdr.u32() !== 1) refuse("it names nothing to restore");
  const marked = xdr.u32();
  if (marked !== 0) refuse("an unsupported restore");
  zero("it also reads entries");
  const known = expected.keys.map(bytesOf);
  const count = xdr.u32();
  if (count < 1 || count > known.length) refuse("the entries differ");
  for (let i = 0; i < count; i++) {
    const at = xdr.position();
    const found = known.findIndex((key) => key.length <= data.length - at && key.every((byte, n) => data[at + n] === byte));
    if (found < 0) refuse("the entries differ");
    xdr.bytes(known[found]!.length);
    known.splice(found, 1);
  }
  xdr.bytes(12);
  xdr.bytes(8);
  zero("already signed");
  if (!xdr.done()) refuse("unexpected data after the transaction");
  return fee;
}

/** The passkey request of a wake paid by an account, or a refusal. `account` is the member's own. */
export async function checkWakePayment(payment: WakePayment, account: string, now = Date.now()): Promise<PublicKeyCredentialRequestOptions> {
  const { authorization, rpId, allowCredentials } = payment;
  if (!authorization || !rpId || !allowCredentials?.length) return refuse("nothing to check the payment against");
  if (!(Date.parse(payment.expiresAt) > now)) refuse("expired");
  const host = globalThis.location?.hostname;
  if (!host || (host !== rpId && !host.endsWith(`.${rpId}`))) refuse("another relying party");
  const entry = decodeEntry(authorization.unsignedEntry);
  const { root } = entry;
  const [from, to, amount] = root.args;
  const token = TOKENS[payment.payAsset];
  const most = payment.payAsset === "XLM" ? WAKE_MOST_STROOPS : WAKE_MOST_USDC_ATOMS;
  if (entry.address !== account || root.contract !== token || root.fn !== "transfer" || root.sub.length !== 0 || root.args.length !== 3
    || from?.t !== "address" || from.v !== account || to?.t !== "address" || to.v !== payment.recipient
    || amount?.t !== "i128" || amount.v !== payment.payAtoms || BigInt(amount.v) <= 0n || BigInt(amount.v) > most
    || (payment.payAsset === "XLM" && payment.payAtoms !== payment.payStroops)) refuse("the payment differs from what is shown");
  const digest = await authDigest(entry, authorization.contextRuleIds);
  if (toBase64Url(digest) !== payment.signingPayload) refuse("the payload is not the digest of this payment");
  const ids = allowCredentials.map((c) => ({ type: "public-key" as const, id: fromBase64Url(c.id) }));
  return { challenge: digest, rpId, allowCredentials: ids, userVerification: "required", timeout: 60_000 };
}
