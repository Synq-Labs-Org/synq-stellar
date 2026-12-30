/**
 * Private requests, seen from one device. What is asked for is sealed between the two people; the server carries it
 * unread. The one asked pays from private money; the one asking learns it was paid only by finding the money here.
 */
import { openAsk, sealAsk, askPaymentId, type SealedAsk } from "@sync-stellar/private-wallet/requests";
import type { BillDto, NewBillBody } from "@sync-stellar/schemas";
import { KIND } from "@sync-stellar/private-wallet/sealed";
import { TESTNET_PASSPHRASE } from "../network.ts";
import { checkedContactKey } from "./contact.ts";
import type { Core } from "./core.ts";
import { fail } from "./errors.ts";
import type { AssetId } from "./pins.ts";

/**
 * What a private request leaves seen, in the words a screen shows before asking and before paying. Sync passes the
 * payment on itself, so it can tell which private payment paid which request.
 */
export const ASK_WHO_SEES = "Outsiders don't see how much or what for. Neither does Sync. Sync does see who asked whom and when, and can work out which payment on the ledger paid it.";
/** For the one who paid, when the other side's device found the money twice. */
export const paidTwiceWords = (name: string): string =>
  `This was paid twice. Both payments reached ${name}. Ask ${name} to send one back: in your chat with ${name}, ask privately for the same amount.`;

export interface Asked { asset: AssetId; amount: bigint; title: string }

const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const placeOf = (partId: string, requesterId: string, payerId: string) => ({ passphrase: TESTNET_PASSPHRASE, partId, requesterId, payerId });

/**
 * The words of one part, opened with the other person's signed key. Null: they cannot be read here, because one of the
 * two has changed private keys since, or they were not sealed by the other person.
 */
export async function openPart(core: Core, bill: BillDto, partId: string): Promise<Asked | null> {
  const part = bill.parts.find((p) => p.id === partId);
  if (!part?.sealed || !part.personId) return null;
  const me = core.deps.userId;
  if (me !== bill.creatorId && me !== part.personId) return null;
  const other = me === bill.creatorId ? part.personId : bill.creatorId;
  const { found } = await checkedContactKey(core, other);
  const opened: SealedAsk | null = openAsk(part.sealed, placeOf(part.id, bill.creatorId, part.personId), core.secrets.viewSecret(), found.viewPublic);
  return opened && (opened.asset === 1 || opened.asset === 2) ? { asset: opened.asset, amount: opened.amount, title: opened.title } : null;
}

export interface PrivateAsk {
  context: NewBillBody["context"];
  title: string;
  parts: readonly { personId: string; asset: AssetId; amount: bigint }[];
}

/** Seals each person's part for them and sends only that. The receiving key of each is checked and remembered. */
export async function askPrivately(core: Core, input: PrivateAsk, key: string = crypto.randomUUID()): Promise<BillDto> {
  const parts = [];
  for (const part of input.parts) {
    if (part.amount <= 0n) return fail("AMOUNT_BAD");
    const { found, seen } = await checkedContactKey(core, part.personId);
    core.contacts[part.personId] = seen;
    const id = crypto.randomUUID();
    parts.push({
      id, personId: part.personId,
      sealed: sealAsk({ asset: part.asset, amount: part.amount, title: input.title }, placeOf(id, core.deps.userId, part.personId), core.secrets.viewSecret(), found.viewPublic),
    });
  }
  await core.save();
  return core.deps.api("createBill", { body: { private: true, context: input.context, parts }, key });
}

export interface Arrivals {
  /** The money is here, in the amount and coin asked: the server has been told. */
  received: string[];
  /** Money came with this request's mark in another amount or coin. */
  wrong: string[];
  /** It came more than once. */
  twice: string[];
}

/** Looks in this wallet's own notes for the money of requests this person made. Call after a sync. */
export async function findArrivals(core: Core, bills: readonly BillDto[]): Promise<Arrivals> {
  const found: Arrivals = { received: [], wrong: [], twice: [] };
  for (const bill of bills) {
    if (!bill.private || bill.creatorId !== core.deps.userId) continue;
    for (const part of bill.parts) {
      const mark = hexOf(askPaymentId(part.id));
      const notes = core.state.notes.filter((n) => n.kind === KIND.payment && n.paymentId === mark);
      if (!notes.length) continue;
      const asked = await openPart(core, bill, part.id);
      if (!asked) continue;
      const exact = notes.filter((n) => n.asset === asked.asset && n.amount === asked.amount).length;
      if (!exact) found.wrong.push(part.id);
      if (exact > 1) found.twice.push(part.id);
      if (exact && part.state !== "attention" && (part.state !== "paid" || exact > 1)) {
        await core.deps.api("privatePartReceived", { params: { id: part.id }, body: { twice: exact > 1 } });
        found.received.push(part.id);
      }
    }
  }
  return found;
}
