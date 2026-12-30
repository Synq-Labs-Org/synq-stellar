/**
 * Facts: every figure Sync may show. The model points at a fact by its slot; code prints it with its own label,
 * source and time. Money is a string of whole smallest units with a named asset, never a number. "Not known" has
 * no value at all, so it can never be read as zero.
 */
import { z } from "zod";
import { formatAtoms, I128_MAX } from "@sync-stellar/domain";
import { ledgerSchema, line, timeSchema } from "./base.ts";
import { factRefSchema, personRefSchema, slot } from "./refs.ts";

export const COINS = ["USDC", "XLM"] as const;
export type Coin = (typeof COINS)[number];
/** The coins a figure can be in. A euro group's money is read and shown; Sync drafts and suggests only in COINS. */
export const FACT_COINS = [...COINS, "EURC"] as const;
export type FactCoin = (typeof FACT_COINS)[number];
export const COIN_DECIMALS = 7;

/** The asset id of `@sync-stellar/domain`, limited to the reviewed coins and their seven decimals. */
export const assetIdSchema = z.string().max(256)
  .regex(/^stellar:[0-9a-f]{64}:[A-Za-z0-9]{1,16}:(XLM|USDC|EURC)(-G[A-Z2-7]{55})?:C[A-Z2-7]{55}:7$/);
export function coinOf(assetId: string): FactCoin {
  const symbol = assetId.split(":")[3]?.split("-")[0];
  if (symbol !== "USDC" && symbol !== "XLM" && symbol !== "EURC") throw new RangeError("unknown coin");
  return symbol;
}

/** A canonical string of whole smallest units: no sign, no leading zero, no fraction, within i128. */
export const atomsSchema = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine((s) => !/^[0-9]{1,39}$/.test(s) || BigInt(s) <= I128_MAX, "exceeds i128");

/** What a figure is. The words are ours; no label is ever built from text a person wrote. */
export const FACT_LABELS = {
  GROUP_CASH: "group cash",
  GROUP_HELD: "group money held, cash and lent together",
  GROUP_LENT: "group money lent out",
  GROUP_SET_ASIDE: "group money set aside",
  GROUP_VALUE: "value of the group's money",
  GROUP_DEBT: "group debt",
  YOUR_SHARE: "your share of the group",
  YOUR_SHARE_VALUE: "what your share would give now",
  YOUR_BALANCE: "your balance",
  MEMBER_SHARE: "share of",
  WITHDRAWAL: "withdrawal",
  DEPOSIT: "deposit",
  /** How many are open. Its own label, so that no count of them is ever a record of a withdrawal. */
  WAITING_WITHDRAWALS: "withdrawals waiting",
  PAYMENT: "payment",
  REQUEST_AMOUNT: "amount somebody asks for",
  INVOICE_AMOUNT: "amount on an invoice",
  AGENT_MOVE: "move by the lending agent",
  RULE_IN_FORCE: "signed rule",
  RULE_PROPOSED: "proposed rule, not yet signed",
  RULE_SIGNATURES: "signatures on the rules",
  // Every price and rate read so far is of the test network: each says so.
  PRICE: "price, test money",
  LENDING_RATE: "lending rate, test money",
  POOL_CASH: "cash free in the pool, test money",
  POOL_FULL: "how much of the pool is lent out, test money",
  POOL_STATE: "state of the pool, test money",
  PREVIEW_RECEIVE: "estimate of what you would get",
  WORKED_OUT: "worked out from the figures above",
  YOU_WROTE: "you wrote",
  AVAILABILITY: "what works now",
} as const;
export type FactLabel = keyof typeof FACT_LABELS;
export const factLabelSchema = z.enum(Object.keys(FACT_LABELS) as [FactLabel, ...FactLabel[]]);

export const SOURCES = {
  LEDGER: "ledger",
  RECORDS: "Sync records",
  SIGNED_RULES: "signed rules",
  PRICE_FEED: "price feed",
  ASKER: "your message",
  CALCULATION: "worked out",
} as const;
export type Source = keyof typeof SOURCES;
export type SourceWord = (typeof SOURCES)[Source];
export const sourceSchema = z.enum(Object.keys(SOURCES) as [Source, ...Source[]]);
export const sourceWordSchema = z.enum(Object.values(SOURCES) as [SourceWord, ...SourceWord[]]);

/**
 * Why something is not done. Code prints these after the figure, so that whoever reads the line cannot take it for done,
 * whatever becomes of the words around it.
 */
export const PENDING_WORDS = {
  SIGNATURE: "waiting for your signature · not finished",
  NOT_SENT: "signed, not sent · not finished",
  UNCONFIRMED: "sent, not confirmed · don't send it again",
  MAY_STILL_HAPPEN: "ended, but may still happen · don't send it again",
  NOT_CONFIRMED: "not confirmed yet · not finished",
  OUTCOME_UNKNOWN: "outcome not known · not finished",
  NOT_PAID: "not paid yet · not finished",
  NOT_ON_LEDGER: "prepared, not on the ledger · not finished",
  NOT_ARRIVED: "not arrived · not finished",
  NEEDS_A_LOOK: "needs a look · not finished",
  OPEN: "not finished",
  PLANNED: "planned only · not done",
  CHECKED_ONLY: "passed the checks, which is not proof it happened · not done",
  NOTHING_DONE: "nothing was done · not done",
  REFUSED: "refused · not done",
  FAILED: "it failed · not done",
  RAN_OUT: "it ran out of time · not done",
  CANCELLED: "cancelled · not done",
  NOT_PAID_OUT: "ended without a payment · not done",
} as const;
export type Pending = keyof typeof PENDING_WORDS;
export const pendingSchema = z.enum(Object.keys(PENDING_WORDS) as [Pending, ...Pending[]]);

/** OK, STALE and UNFINISHED carry a value. */
export const UNKNOWN_STATES = ["UNKNOWN", "DISPUTED", "NOT_OFFERED", "SWITCHED_OFF", "NOT_ALLOWED", "NOT_READ"] as const;
export const FACT_STATES = ["OK", "STALE", "UNFINISHED", ...UNKNOWN_STATES] as const;
export type FactState = (typeof FACT_STATES)[number];

export const factValueSchema = z.union([
  z.strictObject({ kind: z.literal("MONEY"), atoms: atomsSchema }),
  /** Hundredths of a percent. A health factor is above 100 percent, so the top is not 100. */
  z.strictObject({ kind: z.literal("PERCENT"), bps: z.int().min(0).max(1_000_000) }),
  z.strictObject({ kind: z.literal("COUNT"), count: z.int().min(0).max(1_000_000_000) }),
  z.strictObject({ kind: z.literal("DAYS"), days: z.int().min(0).max(1_000_000) }),
  z.strictObject({ kind: z.literal("DATE"), at: timeSchema }),
  /** Words written by our code, such as a rule's name for a choice. Never words a person or the model wrote. */
  z.strictObject({ kind: z.literal("WORDS"), words: line(200) }),
  /** A whole sentence of ours. It is printed as it stands, with no label; "{name}" stands for the fact's person. */
  z.strictObject({ kind: z.literal("SENTENCE"), words: line(200) }),
]);
export type FactValue = z.infer<typeof factValueSchema>;

const factBase = {
  ref: factRefSchema,
  label: factLabelSchema,
  /** Named for money, also when the amount is not known. */
  assetId: assetIdSchema.nullable(),
  /** Whose figure, where the label needs a person. Code puts the name in. */
  person: personRefSchema.nullable(),
  source: sourceSchema,
  readAt: timeSchema.nullable(),
  ledger: ledgerSchema.nullable(),
};

export const knownFactSchema = z.strictObject({ ...factBase, state: z.enum(["OK", "STALE"]), value: factValueSchema, readAt: timeSchema })
  .refine((f) => f.value.kind !== "MONEY" || f.assetId !== null, "money without an asset");
/** Has a figure or our words for it, and is not done. Never a record that something happened, never added up. */
export const unfinishedFactSchema = z.strictObject({ ...factBase, state: z.literal("UNFINISHED"), pending: pendingSchema, value: factValueSchema, readAt: timeSchema })
  .refine((f) => f.value.kind !== "MONEY" || f.assetId !== null, "money without an asset");
export const unknownFactSchema = z.strictObject({ ...factBase, state: z.enum(UNKNOWN_STATES), value: z.null() });
export const factSchema = z.union([knownFactSchema, unfinishedFactSchema, unknownFactSchema]);
export type KnownFact = z.infer<typeof knownFactSchema>;
export type UnfinishedFact = z.infer<typeof unfinishedFactSchema>;
export type UnknownFact = z.infer<typeof unknownFactSchema>;
export type Fact = KnownFact | UnfinishedFact | UnknownFact;

/** 412.5 USDC is printed "412.50 USDC": at least two places, never rounded. */
export function printAmount(atoms: string, assetId: string): string {
  const [whole, fraction = ""] = formatAtoms(BigInt(atoms), COIN_DECIMALS).split(".");
  return `${whole}.${fraction.padEnd(2, "0")} ${coinOf(assetId)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (at: Date): string => `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}`;
const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** UTC. The day is added when it is not today's, so that an old figure never looks fresh. */
export function printTime(at: string, now: string): string {
  const t = new Date(at);
  const time = t.toISOString().slice(11, 16);
  return t.toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? time : `${day(t)} ${time}`;
}

function printValue(value: FactValue, assetId: string | null): string {
  switch (value.kind) {
    case "MONEY": return printAmount(value.atoms, assetId!);
    case "PERCENT": return `${formatAtoms(BigInt(value.bps), 2)}%`;
    case "COUNT": return String(value.count);
    case "DAYS": return value.days === 1 ? "1 day" : `${value.days} days`;
    case "DATE": return `${new Date(value.at).getUTCDate()} ${FULL_MONTHS[new Date(value.at).getUTCMonth()]} ${new Date(value.at).getUTCFullYear()}`;
    case "WORDS": case "SENTENCE": return value.words;
  }
}

const UNKNOWN_WORDS: Record<(typeof UNKNOWN_STATES)[number], string> = {
  UNKNOWN: "not known", DISPUTED: "sources disagree", NOT_OFFERED: "not offered", SWITCHED_OFF: "switched off", NOT_ALLOWED: "not shown", NOT_READ: "could not read back that far",
};

/** Structured fields for showing a figure to a person without parsing printed text. */
export interface FactDetail {
  readonly value: string;
  readonly what: string;
  readonly source: SourceWord;
  readonly at: string | null;
  readonly state: FactState;
  readonly pending?: Pending;
}

export function factDetail(fact: Fact, personName = ""): FactDetail {
  const sentence = fact.value?.kind === "SENTENCE";
  const what = sentence ? "" : FACT_LABELS[fact.label] + (fact.person !== null && personName !== "" ? ` ${personName}` : "")
    + (fact.value === null && fact.assetId !== null ? ` (${coinOf(fact.assetId)})` : "");
  const value = fact.value === null ? UNKNOWN_WORDS[fact.state as (typeof UNKNOWN_STATES)[number]]
    : sentence ? printValue(fact.value, fact.assetId).replace("{name}", () => personName || "a member") : printValue(fact.value, fact.assetId);
  return {
    value,
    what,
    source: SOURCES[fact.source],
    at: fact.readAt,
    state: fact.state,
    ...(fact.state === "UNFINISHED" ? { pending: fact.pending } : {}),
  };
}

function formatFact(fact: Fact, now: string, personName: string, utc: boolean): string {
  const detail = factDetail(fact, personName);
  const old = fact.state === "STALE" ? " (old)" : "";
  const pending = fact.state === "UNFINISHED" ? ` · ${PENDING_WORDS[fact.pending]}` : "";
  const when = fact.readAt === null ? "" : ` ${printTime(fact.readAt, now)}${utc ? " UTC" : ""}`;
  return `${detail.value}${detail.what ? ` · ${detail.what}` : ""} · ${detail.source}${when}${old}${pending}`;
}

/** The one printed form: "412.50 USDC · group cash · ledger 12:04". `personName` comes from our records. */
export function printFact(fact: Fact, now: string, personName = ""): string {
  return formatFact(fact, now, personName, false);
}

/** A FACT source ready to be stored and shown, with both the printed form and structured fields. */
export function shownFactSource(fact: Fact, now: string, personName = "") {
  return { kind: "FACT" as const, printed: printFact(fact, now, personName), ...factDetail(fact, personName) };
}

/** What Claude sees of a fact: the slot to write, what it is, and the printed form with UTC named. */
export const factForModelSchema = z.strictObject({ slot: factRefSchema, what: line(80), printed: line(400), state: z.enum(FACT_STATES) });
export type FactForModel = z.infer<typeof factForModelSchema>;
export const forModel = (fact: Fact, now: string): FactForModel =>
  ({ slot: fact.ref, what: FACT_LABELS[fact.label], printed: formatFact(fact, now, fact.person === null ? "" : slot(fact.person), true), state: fact.state });
