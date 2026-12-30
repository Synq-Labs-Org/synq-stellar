/** Requests for money, receipts and the cards of a chat: what the server's words for them mean here. */
import type { ChatCardPage, PaymentRequestDto, People, Profile } from "@sync-stellar/schemas";
import { api, failureOf, limited, pathOf } from "./api.ts";
import { grouped } from "./amount.ts";
import type { AssetCode } from "./payments.ts";
import type { Status } from "./status.ts";

export type Card = ChatCardPage["cards"][number];

const NETWORK = "stellar:cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472:1";
/** The asset registry's IDs; a test holds them to the registry. Only these two are ever named or paid. */
export const ASSET_IDS: Record<AssetCode, string> = {
  XLM: `${NETWORK}:XLM:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC:7`,
  USDC: `${NETWORK}:USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA:7`,
};
export const assetOf = (assetId: string): AssetCode | null =>
  (Object.keys(ASSET_IDS) as AssetCode[]).find((code) => ASSET_IDS[code] === assetId) ?? null;
/** A euro group's money. Not one of ASSET_IDS: nothing is paid or asked for in it. */
export const EURC_ASSET_ID = `${NETWORK}:EURC-GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO:CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ:7`;
export const amountText = (assetId: string, atoms: string): string =>
  `${grouped(atoms)} ${assetOf(assetId) ?? (assetId === EURC_ASSET_ID ? "EURC" : "of an unknown asset")}`;

export function requestStatus(r: Pick<PaymentRequestDto, "state" | "ending" | "direction">): { status: Status; label: string; detail: string } {
  const mine = r.direction === "OUTGOING";
  switch (r.state) {
    case "open": return { status: "pending", label: "Waiting", detail: mine ? "Not paid yet." : "Waiting for you. Nothing moves unless you pay and approve it." };
    case "paying": return {
      status: "unknown", label: "Still checking",
      detail: `A payment of this request is under way and may still go through. It is not paid until it reads Paid.${r.ending ? " It was asked to end; that takes effect only if the payment can no longer happen." : ""}`,
    };
    case "paid": return { status: "confirmed", label: "Paid", detail: "Confirmed on the ledger." };
    case "declined": return { status: "failed", label: "Declined", detail: mine ? "They declined it." : "You declined it." };
    case "cancelled": return { status: "failed", label: "Cancelled", detail: "It was cancelled and cannot be paid." };
    case "expired": return { status: "failed", label: "Expired", detail: "Its time ran out. It cannot be paid." };
    case "attention": return { status: "unknown", label: "Needs a look", detail: "Money moved, but not as this request asked. Check what was paid below before doing anything else." };
  }
}

/** Somebody the member is connected to, or nobody: a block and a removal look the same. */
export function personOf(people: People | null, id: string | null): Profile | null {
  if (!people || !id) return null;
  return people.contacts.find((c) => c.userId === id) ?? people.chats.find((c) => c.person.userId === id)?.person ?? null;
}

const PAGE = 200;
/** All of a chat's cards. Older ones change as requests move on, so they are read from the start each time. */
export async function loadCards(chatId: string, signal: AbortSignal): Promise<Card[]> {
  const cards: Card[] = [];
  let after = "0";
  for (;;) {
    const page = await api("chatCards", { params: { id: chatId }, query: { after, limit: String(PAGE) }, signal });
    cards.push(...page.cards);
    if (page.cards.length === 0 || BigInt(page.cursor) <= BigInt(after)) return cards;
    after = page.cursor;
    if (page.cards.length < PAGE) return cards;
  }
}

/** The receipts file, read by the app so that a refusal is shown in words and not saved as a file. */
export async function exportReceipts(query: Record<string, string>): Promise<Blob> {
  return limited(pathOf("exportReceipts", {}, query), { credentials: "same-origin", headers: { accept: "text/csv" } }, async (response) => {
    if (!response.ok) throw await failureOf(response);
    return response.blob();
  });
}
