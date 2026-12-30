/**
 * Splitting a bill, the pay link for somebody without an account, and private pay requests: the HTTP shapes, and the two
 * rules both ends must reckon alike (how a total divides, and what a link says).
 *
 * A request becomes paid only from the ledger: a member's part through its payment request, a guest's through their own
 * transaction. A private payment cannot be read by the server: the payer's "sent" is only their word, and the part is
 * `paid` when the person owed says their own device found the money.
 */
import { z } from "zod";

const id = z.uuid();
const time = z.iso.datetime();
const atoms = z.string().regex(/^(0|[1-9][0-9]{0,38})$/);
const positive = z.string().regex(/^[1-9][0-9]{0,38}$/);
const assetId = z.string().min(1).max(300);
const seq = z.string().regex(/^[0-9]{1,19}$/);
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const MAX_BILL_PARTS = 16;
export const MAX_LABEL = 40;
export const MAX_TITLE = 140;

/**
 * Equal parts of `total` among `people` sharers. Everybody else pays the same whole number of smallest units; whoever paid
 * the bill takes what is left over, so the parts add up exactly.
 */
export function splitEqually(total: bigint, others: number, payerShares: boolean): { each: bigint; own: bigint } {
  if (!Number.isInteger(others) || others < 1) throw new Error("nobody to share with");
  const each = total / BigInt(others + (payerShares ? 1 : 0));
  return { each, own: total - each * BigInt(others) };
}

// ---- Bills ----

const context = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("group"), groupId: id }),
  z.strictObject({ kind: z.literal("direct"), personId: id }),
]);
const expiresIn = z.number().int().min(3600).max(2_592_000).optional();
/** Somebody in Sync, or somebody outside it named by what was typed. */
const publicPart = z.union([
  z.strictObject({ personId: id, amountAtoms: positive }),
  z.strictObject({ label: z.string().min(1).max(MAX_LABEL), amountAtoms: positive }),
]);
export const newBillBodySchema = z.discriminatedUnion("private", [
  z.strictObject({
    private: z.literal(false), context, assetId, totalAtoms: positive, ownAtoms: atoms,
    title: z.string().min(1).max(MAX_TITLE), parts: z.array(publicPart).min(1).max(MAX_BILL_PARTS), expiresInSeconds: expiresIn,
  }),
  z.strictObject({
    private: z.literal(true), context, expiresInSeconds: expiresIn,
    /** The part's ID is made by the asker, since it is part of what is sealed. */
    parts: z.array(z.strictObject({ id, personId: id, sealed: z.string().regex(/^[A-Za-z0-9_-]{40,2000}$/) })).min(1).max(MAX_BILL_PARTS),
  }),
]);
export type NewBillBody = z.infer<typeof newBillBodySchema>;

export const BILL_PART_STATES = ["waiting", "paying", "sent", "paid", "paid_outside", "declined", "cancelled", "expired", "attention"] as const;
export type BillPartState = (typeof BILL_PART_STATES)[number];

export const billPartSchema = z.object({
  id, personId: id.nullable(), label: z.string().nullable(), amountAtoms: atoms.nullable(), state: z.enum(BILL_PART_STATES),
  /** The payment request behind a member's public part; only its two sides are given it. */
  requestId: id.nullable(),
  sealed: z.string().nullable(), expiresAt: time.nullable(), remindedAt: time.nullable(),
  /** The viewer's own part. */
  mine: z.boolean(),
  /** A guest's payment, where the ledger showed one. The person owed only. */
  txHash: hex32.nullable(),
  /** Whether a pay link is live for it. The person owed only. */
  linkExpiresAt: time.nullable(),
  /** When the ledger showed it paid. */
  paidAt: time.nullable(),
});
export type BillPartDto = z.infer<typeof billPartSchema>;

export const billSchema = z.object({
  id, creatorId: id, direction: z.enum(["OWED_TO_ME", "I_OWE", "SEEN"]), private: z.boolean(),
  groupId: id.nullable(), chatId: id.nullable(), afterSeq: seq, createdAt: time,
  assetId: assetId.nullable(), totalAtoms: atoms.nullable(), ownAtoms: atoms.nullable(), title: z.string().nullable(),
  parts: z.array(billPartSchema),
});
export type BillDto = z.infer<typeof billSchema>;
/** `can` says what this server will start now, so that no screen offers a button that cannot work. */
export const billListSchema = z.object({ bills: z.array(billSchema), can: z.object({ split: z.boolean(), link: z.boolean(), ask: z.boolean(), pay: z.boolean() }) });
export type BillsCan = z.infer<typeof billListSchema>["can"];

export const claimBodySchema = z.strictObject({ claim: id });
/** `twice`: the money for this one request is there more than once. */
export const receivedBodySchema = z.strictObject({ twice: z.boolean().optional() });

// ---- The pay link ----

/** Everything a link's page shows, and nothing else about the bill. */
export const linkTermsSchema = z.strictObject({
  version: z.literal(1), networkId: hex32, partId: id, assetId, amountAtoms: positive, to: z.string().regex(/^[CG][A-Z2-7]{55}$/),
  reference: hex32, title: z.string().min(1).max(MAX_TITLE), askedBy: z.strictObject({ name: z.string().max(80), username: z.string().max(60).nullable() }),
  expiresAt: time,
});
export type LinkTerms = z.infer<typeof linkTermsSchema>;
/** The bytes a link's digest is taken over are exactly the stored text. */
export const encodeLinkTerms = (terms: LinkTerms): string => `sync-stellar/pay-link/1\n${JSON.stringify(linkTermsSchema.parse(terms))}`;
export const decodeLinkTerms = (text: string): LinkTerms => linkTermsSchema.parse(JSON.parse(text.slice(text.indexOf("\n") + 1)));

export const newLinkBodySchema = z.strictObject({ expiresInSeconds: expiresIn });
export const newLinkSchema = z.object({ token, terms: z.string().max(2000), expiresAt: time });

export const payLinkSchema = z.object({
  terms: z.string().max(2000), status: z.enum(["OPEN", "HELD", "PAID", "CLOSED", "EXPIRED", "OFF"]), heldUntil: time.nullable(),
  receipt: z.object({ txHash: hex32, ledger: z.number().int(), paidAt: time }).nullable(),
});
export type PayLinkDto = z.infer<typeof payLinkSchema>;
export const guestTxSchema = z.object({ xdr: z.string(), txHash: hex32, validUntil: time });
export const guestStateSchema = z.object({ state: z.enum(["WAITING", "PAID", "FAILED", "EXPIRED", "NEEDS_A_LOOK"]), txHash: hex32 });
export type GuestStateDto = z.infer<typeof guestStateSchema>;
export type GuestTxDto = z.infer<typeof guestTxSchema>;

const linkBody = z.strictObject({ linkToken: token });
const session = { auth: "session" } as const;
/** `replay: "none"`: the service answers a repeat itself. */
const post = { ...session, method: "POST", replay: "none" } as const;
const open = { method: "POST", auth: "none", replay: "none" } as const;
const one = { notFound: "RESOURCE_NOT_FOUND", personal: true, params: z.strictObject({ id: z.string().min(1).max(64) }) } as const;
const none = z.strictObject({});
const page = z.strictObject({ before: id.optional(), limit: z.coerce.number().int().min(1).max(100).optional() });

export const splitRoutes = {
  createBill: { ...post, path: "/v1/bills", summary: "Split a bill, or ask privately; the idempotency key identifies it", body: newBillBodySchema, response: billSchema, bounded: true },
  listBills: { ...session, method: "GET", path: "/v1/bills", summary: "Bills the actor is owed by or owes, newest first", query: page, response: billListSchema },
  groupBills: { auth: "session", group: true, notFound: "GROUP_NOT_FOUND", params: z.strictObject({ id: z.string().min(1).max(64) }), method: "GET", path: "/v1/groups/:id/bills", summary: "The bill cards of a group chat", query: page, response: billListSchema },
  chatBills: { ...session, ...one, method: "GET", path: "/v1/chats/:id/bills", summary: "The bill cards of a direct chat", query: page, response: billListSchema },
  bill: { ...session, ...one, method: "GET", path: "/v1/bills/:id", summary: "One bill", response: billSchema },
  billPartPaidOutside: { ...post, ...one, path: "/v1/bill-parts/:id/paid-outside", summary: "The person owed marks a part paid outside Sync", body: none, response: billSchema },
  cancelBillPart: { ...post, ...one, path: "/v1/bill-parts/:id/cancel", summary: "The person owed takes a part back", body: none, response: billSchema },
  declineBillPart: { ...post, ...one, path: "/v1/bill-parts/:id/decline", summary: "The person asked says no", body: none, response: billSchema },
  remindBillPart: { ...post, ...one, path: "/v1/bill-parts/:id/remind", summary: "Remind, at most once a day and three times", body: none, response: billSchema },
  newPayLink: { ...post, ...one, path: "/v1/bill-parts/:id/link", summary: "A pay link for one part, shown once; an earlier one stops working", body: newLinkBodySchema, response: newLinkSchema },
  revokePayLink: { ...post, ...one, path: "/v1/bill-parts/:id/link/revoke", summary: "Switch a pay link off", body: none, response: billSchema },
  claimPrivatePart: { ...post, ...one, path: "/v1/bill-parts/:id/claim", summary: "Hold a private request while paying it, so that one device pays", body: claimBodySchema, response: billSchema },
  sentPrivatePart: { ...post, ...one, path: "/v1/bill-parts/:id/sent", summary: "The payer says a private payment was sent; this is not proof", body: claimBodySchema, response: billSchema },
  privatePartReceived: { ...post, ...one, path: "/v1/bill-parts/:id/received", summary: "The person owed found the private payment on their own device, once or more than once", body: receivedBodySchema, response: billSchema },
  // The pool a payment proof is checked against: the checker may hold no session, and never takes it from the proof.
  proofPool: { auth: "none", method: "GET", path: "/v1/proof-pool", summary: "The private pool this server uses, or null", response: z.object({ pool: z.string().regex(/^C[A-Z2-7]{55}$/).nullable() }) },
  payLink: { ...open, path: "/v1/pay-link", summary: "What a pay link's holder is shown", body: linkBody, response: payLinkSchema },
  payLinkPrepare: {
    ...open, path: "/v1/pay-link/pay", summary: "Prepare a guest's own transaction",
    body: z.strictObject({ linkToken: token, from: z.string().regex(/^G[A-Z2-7]{55}$/), attemptKey: token }), response: guestTxSchema,
  },
  payLinkSubmit: {
    ...open, path: "/v1/pay-link/submit", summary: "Send the guest's signed transaction",
    body: z.strictObject({ linkToken: token, attemptKey: token, signedXdr: z.string().min(1).max(20_000) }), response: guestStateSchema,
  },
  payLinkStatus: { ...open, path: "/v1/pay-link/status", summary: "What became of a guest's payment", body: z.strictObject({ linkToken: token, attemptKey: token }), response: guestStateSchema },
} as const;
