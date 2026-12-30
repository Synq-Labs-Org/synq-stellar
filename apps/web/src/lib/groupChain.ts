/**
 * The passkey step of adding to a group from another chain. Nothing reaches the authenticator unless the bytes to be
 * signed say exactly what is on screen, and the receiver they name is, on the chain itself, the released deposit
 * receiver bound to this group's vault and to the member's own account as the only way back.
 */
import type { AssetGroupDto, GroupArrival } from "@sync-stellar/schemas";
import { contractsOf } from "./asset-groups-operation.ts";
import { verifyAssetContractsOnChain } from "./asset-groups-check.ts";
import { contractFacts, NoAnswer } from "./chain-read.ts";
import { STELLAR_USDC, PERSONAL_MARGIN_SECONDS, PERSONAL_SECONDS } from "./invoiceArrivals.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "./network.ts";
import { addressBytes, authDigest, decodeEntry, toBase64Url, type Value } from "./signing.ts";

/** The released deposit receiver, the same one a group's other deposits use. */
export const DEPOSIT_RECEIVER_CODE_HASH = "babfcdd4ff21b052bb7502c3538b6b69ba92881c46cb83560b299cd8212f04bf";

export interface GroupChainTerms {
  groupId: string;
  group: AssetGroupDto;
  /** The member's own account. */
  member: string;
  amountAtoms: bigint;
  minShares: bigint;
  rulesHash: string;
}

export interface CheckedIntent {
  digest: Uint8Array<ArrayBuffer>;
  rpId: string;
  credentialId: string;
  receiver: string;
  claimId: string;
  expiresAt: number;
}

export class Differs extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join(" "));
    this.problems = problems;
  }
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const bytesOf = (text: string): Uint8Array => Uint8Array.from(text.match(/../g) ?? [], (p) => parseInt(p, 16));
/** ScVal of a contract's address: type 18, then SC_ADDRESS_TYPE_CONTRACT and its 32 bytes. */
const scContract = (address: string): number[] => [0, 0, 0, 18, 0, 0, 0, 1, ...addressBytes(address)];

/** As the vault computes it: SHA-256 over the member, the receiver and the nonce. */
export async function intentId(member: string, receiver: string, nonce: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([...scContract(member), ...scContract(receiver), ...bytesOf(nonce)]))));
}

export async function checkIntent(arrival: GroupArrival, t: GroupChainTerms, now = Date.now(), host = globalThis.location?.hostname): Promise<CheckedIntent> {
  const refuse = (problem: string): never => { throw new Differs([problem]); };
  const o = arrival.operation ?? refuse("There is nothing to sign.");
  const contracts = contractsOf(t.group, true);
  if (o.kind !== "REGISTER_INTENT" || o.groupId !== t.groupId || arrival.groupId !== t.groupId) refuse("The server prepared a different kind of action.");
  if (o.networkId !== TESTNET_NETWORK_ID || o.authorization.networkPassphrase !== TESTNET_PASSPHRASE) refuse("The request is not for Stellar testnet.");
  if (!(Date.parse(o.expiresAt) > now)) refuse("This request has expired.");
  if (!/^C[A-Z2-7]{55}$/.test(arrival.receiver) || !/^C[A-Z2-7]{55}$/.test(t.member)) refuse("The receiving contract or your account cannot be read.");

  const entry = decodeEntry(o.authorization.unsignedEntry);
  if (entry.address !== t.member) refuse("The approval is for another account than yours.");
  if (entry.expiryLedger !== o.consent.signatureExpirationLedger) refuse("The approval would stay usable until another ledger than stated.");
  const call = entry.root;
  if (call.contract !== contracts.vault || call.fn !== "register_intent" || call.sub.length || call.args.length !== 3) refuse("The action to be signed is not joining this group's vault.");
  const [intent, nonce, least] = call.args as [Value, Value, Value];
  if (nonce.t !== "bytes" || !/^[0-9a-f]{64}$/.test(nonce.v)) refuse("The reference of this request cannot be read.");
  const claimId = await intentId(t.member, arrival.receiver, (nonce as { v: string }).v);
  const expiresAt = arrival.expiresAt;
  if (expiresAt * 1000 <= now + PERSONAL_MARGIN_SECONDS * 1000 || expiresAt * 1000 > now + (PERSONAL_SECONDS + 300) * 1000) refuse("The time it stands for is not the one a transfer gets.");
  const field = (name: string, val: Value): [Value, Value] => [{ t: "symbol", v: name }, val];
  const want: Value = { t: "map", v: [
    field("expires_at", { t: "u64", v: String(expiresAt) }), field("id", { t: "bytes", v: claimId }),
    field("mandate_hash", { t: "bytes", v: t.rulesHash }), field("max_amount", { t: "i128", v: String(t.amountAtoms) }),
    field("member", { t: "address", v: t.member }), field("min_shares", { t: "i128", v: String(t.minShares) }),
    field("receiver", { t: "address", v: arrival.receiver }),
  ] };
  if (JSON.stringify(intent) !== JSON.stringify(want)) refuse("What would be signed differs from what is shown: the amount, the least shares, the rules, your account or the time.");
  if (least.t !== "i128" || least.v !== String(t.amountAtoms)) refuse("The least amount differs from what is shown.");

  const ids = o.authorization.contextRuleIds;
  if (ids.length !== entry.contexts || ids.some((id) => !Number.isInteger(id) || id < 0)) refuse("The passkey rules differ from the calls.");
  if (!o.rpId || !host || (host !== o.rpId && !host.endsWith(`.${o.rpId}`))) refuse("The passkey request is for another site.");
  const digest = await authDigest(entry, ids);
  if (toBase64Url(digest) !== o.signingPayload) refuse("The passkey challenge does not belong to this request.");

  // Asked of the network itself: a server cannot name a contract of its own as the receiver.
  await verifyAssetContractsOnChain(contracts);
  let facts;
  try { facts = (await contractFacts([arrival.receiver])).get(arrival.receiver)!; } catch { throw new Differs([new NoAnswer().message]); }
  const bound = facts.links;
  if (facts.code !== DEPOSIT_RECEIVER_CODE_HASH || bound.get("vault") !== contracts.vault || bound.get("asset") !== STELLAR_USDC
    || bound.get("member") !== t.member || bound.get("recovery") !== t.member) {
    refuse("The receiving contract is not the released one for this group and your account.");
  }
  return { digest, rpId: o.rpId, credentialId: o.credentialId, receiver: arrival.receiver, claimId, expiresAt };
}
