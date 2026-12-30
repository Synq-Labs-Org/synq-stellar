/** USDC arriving from another chain for a person or an invoice (docs/BRIDGE_ARRIVALS.md). Browser-safe. */
import { z } from "zod";
import { assetOperationSchema } from "./asset-groups.ts";
import { atomsSchema, hex32Schema } from "./common.ts";
import type { RouteDef } from "./routes.ts";

const sourceDomain = z.number().int().min(0).max(0xffffffff);
const sourceToken = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
/** Accounts, muxed accounts and contracts. A muxed contract is refused outright: money sent to one is stuck. */
const recipient = z.string().regex(/^([GC][A-Z2-7]{55}|M[A-Z2-7]{68})$/);
const account = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const positive = atomsSchema.refine((s) => s !== "0", "must be positive");

/**
 * No request names an address. A personal arrival is paid into the member's own passkey account, an invoice to the
 * merchant the invoice names, and in both the way back is the member's own passkey account.
 */
export const arrivalQuoteRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("PERSONAL"), sourceDomain, sourceToken, amountAtoms: positive, maxFeeAtoms: atomsSchema }),
  z.strictObject({ kind: z.literal("INVOICE"), sourceDomain, sourceToken, invoice: z.string().min(1).max(200) }),
]);
export type ArrivalQuoteRequest = z.infer<typeof arrivalQuoteRequestSchema>;

/**
 * A guest with no account, paying the invoice of a checkout link. `attemptKey` is made and kept by their browser.
 * `refundAddress` is their own Stellar account, where the money goes if it cannot pay; it is the one address a request
 * may name, and it is theirs to get right.
 */
const guest = { checkoutToken: z.string().min(1).max(100), attemptKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/) };
export const guestArrivalQuoteRequestSchema = z.strictObject({
  ...guest, sourceDomain, sourceToken, refundAddress: z.string().regex(/^G[A-Z2-7]{55}$/),
});
export type GuestArrivalQuoteRequest = z.infer<typeof guestArrivalQuoteRequestSchema>;
export const guestArrivalRequestSchema = z.strictObject({ ...guest, id: hex32Schema });
export type GuestArrivalRequest = z.infer<typeof guestArrivalRequestSchema>;
export const guestArrivalSourceRequestSchema = z.strictObject({ ...guest, id: hex32Schema, txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });
export type GuestArrivalSourceRequest = z.infer<typeof guestArrivalSourceRequestSchema>;

const summary = z.object({
  lines: z.array(z.string()), sourceChainId: z.number().int(), burnAmountAtoms: atomsSchema, burnAmountCctp: atomsSchema,
  maxFeeAtoms: atomsSchema, minReceivedAtoms: atomsSchema, recipientType: z.enum(["ACCOUNT", "RECEIVER_CONTRACT"]),
  recipientAddress: recipient, payee: recipient, recovery: account, irreversible: z.literal(true),
  /**
   * What the receiver's address is computed from. `salt` is the SHA-256 of the XDR of the vector [asset, recipient,
   * claimId bytes, i128 minAtoms, i128 maxAtoms, recovery, u64 expiresAt]; the address is the contract ID of `deployer` and
   * `salt` on that network. It does not say what is deployed there (docs/GAPS.md).
   */
  receiver: z.object({
    deployer: account, salt: hex32Schema, networkPassphrase: z.string(), codeHash: hex32Schema, asset: account, recipient, claimId: hex32Schema,
    minAtoms: atomsSchema, maxAtoms: atomsSchema, recovery: account, expiresAt: z.number().int().positive(),
  }).nullable(),
});

/** On a checkout, when the invoice can be paid from another chain now. */
export const arrivalOfferSchema = z.object({
  sourceDomain, sourceName: z.string(), sourceToken,
  /** How long the transfer itself usually takes, after it is signed. */
  minutes: z.number().int().positive(),
  /** How long after a quote its money can still reach the invoice; after that it comes back. */
  maxHours: z.number().int().positive(),
});
export type ArrivalOffer = z.infer<typeof arrivalOfferSchema>;

export const arrivalQuoteSchema = z.object({
  id: hex32Schema.nullable(),
  canBurn: z.boolean(),
  reason: z.string().nullable(),
  pair: z.object({ id: z.string(), flag: z.string(), status: z.enum(["VERIFIED_FLAG_OFF", "BLOCKED_PROVIDER"]) }).nullable(),
  claimId: hex32Schema.nullable(),
  expiresAt: z.number().int().positive().nullable(),
  summary: summary.nullable(),
});
export type ArrivalQuote = z.infer<typeof arrivalQuoteSchema>;

const call = z.object({ to: sourceToken, data: z.string().regex(/^0x[0-9a-f]+$/) });
export const arrivalBurnSchema = z.object({
  id: hex32Schema, chainId: z.number().int().positive(), approve: call, burn: call,
  expiresAt: z.number().int().positive().nullable(), lines: z.array(z.string()),
});
export type ArrivalBurn = z.infer<typeof arrivalBurnSchema>;

/**
 * USDC from another chain into a one-coin group. No address is named: the server makes the receiver, and what cannot
 * join goes to the member's own account. `operation` is what the passkey signs, and null once it is registered.
 */
export const groupArrivalRequestSchema = z.strictObject({ sourceDomain, sourceToken, amountAtoms: positive, minSharesAtoms: positive });
export type GroupArrivalRequest = z.infer<typeof groupArrivalRequestSchema>;
export const groupArrivalSchema = z.object({
  id: hex32Schema, groupId: z.string(), receiver: account, expiresAt: z.number().int().positive(), operation: assetOperationSchema.nullable(),
});
export type GroupArrival = z.infer<typeof groupArrivalSchema>;

export const ARRIVAL_STATES = [
  "READY", "AWAITING_SOURCE", "BRIDGING", "AWAITING_ATTESTATION", "DESTINATION_PENDING", "CREDITED", "RECOVERY_NEEDED", "RECOVERED",
  "PAID_WITHOUT_CREDIT", "SOURCE_REJECTED",
] as const;

export const arrivalStatusSchema = z.object({
  id: hex32Schema, kind: z.enum(["PERSONAL", "INVOICE", "GROUP"]), state: z.enum(ARRIVAL_STATES), claimId: hex32Schema,
  /** The chain it comes from, by Circle's number. */
  sourceDomain: z.number().int().nonnegative().optional(),
  amountAtoms: atomsSchema, minReceivedAtoms: atomsSchema, recipient, payee: recipient, recovery: account,
  expiresAt: z.number().int().positive().nullable(),
  sources: z.array(z.object({
    txHash: z.string(), state: z.enum(["SUBMITTED", "SENT", "CLAIMED", "MINTED", "REJECTED"]), reason: z.string().nullable(),
    destinationTxHash: hex32Schema.nullable(),
  })),
  creditTxHash: hex32Schema.nullable(), creditedAtoms: atomsSchema.nullable(),
  recoveries: z.array(z.object({ txHash: hex32Schema, atoms: atomsSchema })),
  note: z.string().nullable(),
  /** What happens to money that did not or cannot pay, in plain words; null while nothing is wrong. */
  outlook: z.string().nullable(),
});
export type ArrivalStatus = z.infer<typeof arrivalStatusSchema>;

/**
 * A member's own money from another chain, for the wallet. `sources` is what may be offered now; it is empty while the
 * pair is off. `arrivals` are their own whose calls were given out, newest first.
 */
export const arrivalSourceOfferSchema = z.object({
  sourceDomain, chainId: z.number().int().positive(), sourceName: z.string(), sourceToken,
  /** How long the transfer itself usually takes, after it is signed. */
  minutes: z.number().int().positive(),
});
export type ArrivalSourceOffer = z.infer<typeof arrivalSourceOfferSchema>;
export const myArrivalsSchema = z.object({
  sources: z.array(arrivalSourceOfferSchema),
  arrivals: z.array(arrivalStatusSchema.extend({ createdAt: z.iso.datetime() })),
});
export type MyArrivals = z.infer<typeof myArrivalsSchema>;

export const latestArrivalRequestSchema = z.strictObject({ checkoutToken: guest.checkoutToken });
export const latestArrivalSchema = z.object({ arrival: arrivalStatusSchema.nullable() });
export type LatestArrival = z.infer<typeof latestArrivalSchema>;
/** For anybody holding the link: nothing that says who paid. */
export const guestLatestArrivalSchema = z.object({
  arrival: z.strictObject({
    state: z.enum(ARRIVAL_STATES), amountAtoms: atomsSchema, createdAt: z.iso.datetime(), expiresAt: z.number().int().positive().nullable(),
  }).nullable(),
});
export type GuestLatestArrival = z.infer<typeof guestLatestArrivalSchema>;

const mine = {
  auth: "session", personal: true, notFound: "RESOURCE_NOT_FOUND", params: z.strictObject({ id: z.string().min(1).max(64) }),
} as const;

export const arrivalRoutes = {
  quoteArrival: { method: "POST", path: "/v1/bridge-arrivals/quote", summary: "What a transfer from another chain would do; no calldata", auth: "session", body: arrivalQuoteRequestSchema, response: arrivalQuoteSchema },
  // The calls are given out once. A stored copy would be handed back without proving the destination again.
  arrivalBurn: { ...mine, method: "POST", path: "/v1/bridge-arrivals/:id/burn", summary: "The source chain calls, once, after the destination is proven again", body: z.strictObject({}), response: arrivalBurnSchema, replay: false },
  arrivalSource: { ...mine, method: "POST", path: "/v1/bridge-arrivals/:id/source", summary: "The source transaction; followed and recovered even with the pair off", body: z.strictObject({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }), response: z.object({ ok: z.literal(true) }) },
  groupArrival: { method: "POST", path: "/v1/groups/:id/chain-deposits", summary: "Prepare USDC from another chain joining this group: the receiver, and the call to sign", auth: "session", group: true, notFound: "GROUP_NOT_FOUND", params: z.strictObject({ id: z.string().min(1).max(64) }), body: groupArrivalRequestSchema, response: groupArrivalSchema, replay: "rerun" },
  arrival: { ...mine, method: "GET", path: "/v1/bridge-arrivals/:id", summary: "Where the money is", response: arrivalStatusSchema },
  myArrivals: { method: "GET", path: "/v1/bridge-arrivals", summary: "What may be sent from another chain now, and the member's own transfers", auth: "session", personal: true, response: myArrivalsSchema },
  latestArrival: { method: "POST", path: "/v1/bridge-arrivals/latest", summary: "The member's own latest transfer for a checkout", auth: "session", personal: true, body: latestArrivalRequestSchema, response: latestArrivalSchema, replay: "rerun" },
  guestLatestArrival: { method: "POST", path: "/v1/checkout/arrival/latest", summary: "Whoever holds a link: the state of the latest guest transfer for it", auth: "none", body: latestArrivalRequestSchema, response: guestLatestArrivalSchema, replay: "rerun" },
  guestArrivalQuote: { method: "POST", path: "/v1/checkout/arrival", summary: "A guest: what paying this invoice from another chain would do; no calldata", auth: "none", body: guestArrivalQuoteRequestSchema, response: arrivalQuoteSchema },
  guestArrivalBurn: { method: "POST", path: "/v1/checkout/arrival/burn", summary: "A guest: the source chain calls, once", auth: "none", body: guestArrivalRequestSchema, response: arrivalBurnSchema, replay: false },
  guestArrivalSource: { method: "POST", path: "/v1/checkout/arrival/source", summary: "A guest: their source transaction", auth: "none", body: guestArrivalSourceRequestSchema, response: z.object({ ok: z.literal(true) }) },
  guestArrival: { method: "POST", path: "/v1/checkout/arrival/status", summary: "A guest: where their money is", auth: "none", body: guestArrivalRequestSchema, response: arrivalStatusSchema, replay: "rerun" },
} as const satisfies Record<string, RouteDef>;
