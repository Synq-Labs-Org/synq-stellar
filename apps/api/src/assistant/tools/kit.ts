/**
 * What every tool is built from: the ports it reads, one way to read them inside the turn's time, one check of who is
 * asking, and one way to make facts and put a result together. No tool here writes anything.
 */
import {
  atomsSchema, forModel, hasHidden, LIMITS, makeRef, printAmount, REASONS,
  type Coin, type Fact, type FactCoin, type FactLabel, type FactRef, type FactState, type FactValue, type LookKind, type LookScope, type LookStatus, type MessageRef, type PassageRef,
  type Pending, type PersonRef, type ReasonCode, type Source, type ToolResult, type UntrustedMessage,
} from "@sync-stellar/assistant/shapes";
import type { TurnNames } from "@sync-stellar/assistant/pack";
import { Refusal } from "@sync-stellar/domain";
import { ASSETS, EURC } from "@sync-stellar/registry";
import type { OpenIntentList } from "@sync-stellar/schemas";
import { unavailableAssetGroups } from "../../asset-groups.ts";
import type { Ports } from "../../ports.ts";
import type { MarketRecords } from "../market-records.ts";
import {
  unavailableAgent, unavailableMarket, unavailablePayments, unavailableRequests, unavailableStrategy, unavailableSwaps,
  unavailableVault,
} from "../../unavailable.ts";
import type { Marks } from "@sync-stellar/assistant/postgres";
import type { DraftStore } from "../drafts/store.ts";
import type { Lending } from "../pool.ts";
import type { PoolReaders } from "../pools.ts";
import type { ToolTurn } from "../port.ts";
import type { Passages } from "./passages.ts";

type Optional = "assetGroups" | "vault" | "strategy" | "market" | "agent" | "payments" | "requests" | "swaps";

export interface Contact { readonly userId: string; readonly username: string | null; readonly displayName: string }

/** One answer shows six, and one of them may be the line between test money and the real market. */
export const MOST_CARDS = 5;

export interface ToolDeps {
  /**
   * The ports the routes use, so that what Sync says and what a page shows come from the same function. One that the
   * server was not given answers as its route does without it.
   */
  readonly ports: Pick<Ports, "conversation" | "mandate"> & Partial<Pick<Ports, Optional>>;
  /** The asker's own contacts, as the People page lists them. */
  readonly people: (userId: string) => Promise<{ readonly contacts: readonly Contact[] }>;
  /** The asker's own unfinished payments and deposits, as `/v1/open-intents` answers. */
  readonly openIntents: (userId: string, page: { limit?: number }) => Promise<OpenIntentList>;
  /** What `/v1/capabilities` answers. */
  readonly capabilities: Ports["capabilities"]["list"];
  readonly passages: Passages;
  /** Where drafts are kept. Without it no form is filled. */
  readonly drafts?: DraftStore | undefined;
  /** Marks and what the model pointed at. Without it neither is kept. */
  readonly marks?: Marks | undefined;
  /** The reviewed lending pool's own figures. Without it they are not known. */
  readonly lending?: Lending | undefined;
  /** Read-only readers for our two pinned test pools. Without them `pool_facts` is not set up. */
  readonly pools?: PoolReaders | undefined;
  /** What the collector wrote about the real market. Without it no card of it can be made. */
  readonly records?: MarketRecords | undefined;
  /** The longest one read may take before its part is "not known". Under the time of a whole tool call. */
  readonly readMs?: number;
  readonly now?: () => Date;
}

/** The deps with every port in place. */
export type Wired = Omit<ToolDeps, "ports"> & { readonly ports: Pick<Ports, "conversation" | "mandate" | Optional> };
export const wire = (deps: ToolDeps): Wired => ({
  ...deps,
  ports: {
    conversation: deps.ports.conversation, mandate: deps.ports.mandate,
    assetGroups: deps.ports.assetGroups ?? unavailableAssetGroups, vault: deps.ports.vault ?? unavailableVault,
    strategy: deps.ports.strategy ?? unavailableStrategy, market: deps.ports.market ?? unavailableMarket,
    agent: deps.ports.agent ?? unavailableAgent, payments: deps.ports.payments ?? unavailablePayments,
    requests: deps.ports.requests ?? unavailableRequests, swaps: deps.ports.swaps ?? unavailableSwaps,
  },
});

export interface Ctx {
  readonly deps: Wired;
  readonly turn: ToolTurn;
  readonly now: Date;
  /** The asker and the group as the turn's own record says, never as any input says. */
  readonly userId: string;
  readonly groupId: string | null;
}

export class Stop extends Error {
  readonly code: ReasonCode;
  constructor(code: ReasonCode) {
    super(code);
    this.code = code;
  }
}

const CODES: Record<string, ReasonCode> = {
  GROUP_NOT_FOUND: "NOT_FOUND", RESOURCE_NOT_FOUND: "NOT_FOUND",
  NOT_DEPLOYED: "NOT_SET_UP", MEMBER_ACCOUNT_MISSING: "NOT_SET_UP", CAPABILITY_UNAVAILABLE: "NOT_SET_UP",
};
/** Only a code of ours leaves an error: never its message or its detail. */
const codeOf = (error: unknown): ReasonCode =>
  error instanceof Stop ? error.code : (error instanceof Refusal ? CODES[error.code] : undefined) ?? "READ_UNAVAILABLE";

export type Got<T> = { readonly ok: true; readonly value: T }
  /** `refusal`: the code of a refusal the source itself gave. */
  | { readonly ok: false; readonly code: ReasonCode; readonly refusal?: string | undefined };

/** What one read needs: how long it may take, and the call it belongs to. */
export interface Reader { readonly deps: { readonly readMs?: number | undefined }; readonly turn: { readonly signal: AbortSignal } }

/** One read of a source. A source that fails or is slow leaves its own part unknown and the rest as it is. */
export async function read<T>(ctx: Reader, from: () => Promise<T>): Promise<Got<T>> {
  const { signal } = ctx.turn;
  if (signal.aborted) return { ok: false, code: "READ_UNAVAILABLE" };
  let timer: NodeJS.Timeout | undefined;
  let give: (() => void) | undefined;
  const late = new Promise<Got<T>>((resolve) => {
    give = () => resolve({ ok: false, code: "READ_UNAVAILABLE" });
    timer = setTimeout(give, ctx.deps.readMs ?? 3_500);
    signal.addEventListener("abort", give, { once: true });
  });
  const asked = (async (): Promise<Got<T>> => {
    try {
      return { ok: true, value: await from() };
    } catch (error) {
      return { ok: false, code: codeOf(error), refusal: error instanceof Refusal ? error.code : undefined };
    }
  })();
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", give!);
  }
}

export async function must<T>(ctx: Reader, from: () => Promise<T>): Promise<T> {
  const got = await read(ctx, from);
  if (!got.ok) throw new Stop(got.code);
  return got.value;
}

/**
 * The asker may still ask, about this group, at this moment: the turn's own record says who and where (and only while
 * it runs and consent holds), and the group is opened by the same function its routes use. A stranger, a former
 * member and somebody else's group are refused alike.
 */
export async function gate(deps: Wired, turn: ToolTurn): Promise<Ctx> {
  const base = { deps, turn };
  const open = await must(base, () => turn.reads.openTurn(turn.id));
  if (!open || open.asker !== turn.asker || open.groupId !== turn.groupId) throw new Stop("NOT_FOUND");
  const place = open.kind === "PRIVATE" && open.groupId !== null ? "PRIVATE_ABOUT_GROUP" : open.kind;
  if (place !== turn.place) throw new Stop("NOT_FOUND");
  if (open.groupId !== null) await must(base, () => deps.ports.conversation.getGroup(open.asker, open.groupId!));
  return { deps, turn, now: deps.now?.() ?? new Date(), userId: open.asker, groupId: open.groupId };
}

/**
 * For the ready-made answers, which have no running turn and must work with every switch off: the asker is the one our
 * session or their own message names, and membership is checked as the group's routes check it.
 */
export async function ownGate(deps: Wired, turn: ToolTurn): Promise<Ctx> {
  if (turn.groupId !== null) await must({ deps, turn }, () => deps.ports.conversation.getGroup(turn.asker, turn.groupId!));
  return { deps, turn, now: deps.now?.() ?? new Date(), userId: turn.asker, groupId: turn.groupId };
}

export const groupOf = (ctx: Ctx): string => {
  if (ctx.groupId === null) throw new Stop("NOT_OFFERED");
  return ctx.groupId;
};

/* ---- facts ---- */

export const ASSET_IDS = Object.fromEntries([...ASSETS, EURC].map((a) => [a.symbol, a.id])) as Record<FactCoin, string>;

export type Unnamed = Parameters<TurnNames["fact"]>[0];
/** A fact, and what it is about for a later call of the same turn. */
export interface Draft { readonly fact: Unnamed; readonly item?: Item }
export interface Item { readonly kind: "PAYMENT" | "SWAP" | "REQUEST" | "RECEIPT" | "DEPOSIT"; readonly id: string }

export interface About {
  readonly source: Source;
  readonly coin?: FactCoin | undefined;
  readonly person?: PersonRef | null | undefined;
  readonly at?: Date | string | null | undefined;
  readonly ledger?: number | null | undefined;
  readonly stale?: boolean;
  /** Why it is not done. A fact with this is printed with it and is never `OK`. */
  readonly pending?: Pending | null | undefined;
  readonly item?: Item;
}

function known(ctx: Ctx, label: FactLabel, value: FactValue, about: About): Draft {
  const at = about.at ? new Date(about.at) : ctx.now;
  const state = about.pending ? { state: "UNFINISHED" as const, pending: about.pending } : { state: about.stale ? "STALE" as const : "OK" as const };
  return {
    fact: {
      label, value, ...state, source: about.source,
      assetId: about.coin ? ASSET_IDS[about.coin] : null, person: about.person ?? null,
      readAt: (Number.isNaN(at.getTime()) ? ctx.now : at).toISOString(), ledger: about.ledger || null,
    },
    ...(about.item ? { item: about.item } : {}),
  };
}

export function unknown(
  ctx: Ctx, label: FactLabel, about: Partial<About> = {}, state: Exclude<FactState, "OK" | "STALE" | "UNFINISHED"> = "UNKNOWN",
): Draft {
  return {
    fact: {
      label, value: null, state, source: about.source ?? "RECORDS", assetId: about.coin ? ASSET_IDS[about.coin] : null,
      person: about.person ?? null, readAt: ctx.now.toISOString(), ledger: null,
    },
    ...(about.item ? { item: about.item } : {}),
  };
}

/** Whole smallest units. Anything that is not exactly that is "not known", never a zero. */
export function money(ctx: Ctx, label: FactLabel, coin: FactCoin, atoms: string | bigint | null | undefined, about: About): Draft {
  const parsed = atomsSchema.safeParse(atoms === null || atoms === undefined ? "" : String(atoms));
  return parsed.success ? known(ctx, label, { kind: "MONEY", atoms: parsed.data }, { ...about, coin }) : unknown(ctx, label, { ...about, coin });
}

/** Our own words, made one visible line. */
export function oneLine(text: string, max = 200): string {
  const shown = [...text].map((c) => (hasHidden(c) ? " " : c)).join("").replace(/\s+/g, " ").trim();
  return shown.length <= max ? shown || "-" : `${shown.slice(0, max - 1)}…`;
}
export const words = (ctx: Ctx, label: FactLabel, said: string, about: About): Draft =>
  known(ctx, label, { kind: "WORDS", words: oneLine(said) }, about);
/** A whole sentence of ours, printed as it stands. "{name}" in it stands for `about.person`. */
export const sentence = (ctx: Ctx, label: FactLabel, said: string, about: About): Draft =>
  known(ctx, label, { kind: "SENTENCE", words: oneLine(said) }, about);
export const percent = (ctx: Ctx, label: FactLabel, bps: number, about: About): Draft =>
  Number.isInteger(bps) && bps >= 0 && bps <= 1_000_000 ? known(ctx, label, { kind: "PERCENT", bps }, about) : unknown(ctx, label, about);
export const count = (ctx: Ctx, label: FactLabel, n: number, about: About): Draft => known(ctx, label, { kind: "COUNT", count: n }, about);
export const days = (ctx: Ctx, label: FactLabel, n: number, about: About): Draft => known(ctx, label, { kind: "DAYS", days: n }, about);

/** An amount with its coin, inside words. */
export const amount = (atoms: string | bigint, coin: FactCoin): string => printAmount(String(atoms), ASSET_IDS[coin]);

/** Addresses are only ever shown shortened. */
export const short = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;

/* ---- the result ---- */

/** What each fact of a turn was about, so that a later call may point at it. Kept only while the turn's names are. */
const ITEMS = new WeakMap<TurnNames, Map<FactRef, Item>>();
export const itemOf = (turn: ToolTurn, ref: FactRef): Item | undefined => ITEMS.get(turn.names)?.get(ref);

export interface Parts {
  readonly facts?: readonly Draft[];
  readonly people?: readonly { readonly person: PersonRef; readonly exact: boolean }[];
  readonly more?: boolean;
  /** Already named by the tool that made them, which keeps them within what a result may hold. */
  readonly messages?: readonly UntrustedMessage[];
  readonly passages?: readonly { readonly ref: PassageRef; readonly title: string; readonly text: string }[];
}

export const MOST_FACTS = 64;
/** A stand-in for a ref while a result is measured: as long as any ref can be. */
export const sizeRef = <K extends "FACT" | "MESSAGE" | "PASSAGE">(ctx: Ctx, kind: K) => makeRef(kind, ctx.turn.names.salt, 20 ** 4 - 1);

/** Trims to what a result may hold, then names: a fact that is left out never gets a name. */
export function done(ctx: Ctx, parts: Parts): ToolResult {
  if (ctx.turn.signal.aborted) throw new Stop("READ_UNAVAILABLE");
  const drafts = [...(parts.facts ?? [])];
  let more = parts.more ?? false;
  if (drafts.length > MOST_FACTS) {
    drafts.length = MOST_FACTS;
    more = true;
  }
  const rest = { messages: [...(parts.messages ?? [])], passages: [...(parts.passages ?? [])], people: [...(parts.people ?? [])], draft: null };
  const now = ctx.now.toISOString();
  const measured = sizeRef(ctx, "FACT") as FactRef;
  const sizes = drafts.map((d) => JSON.stringify(forModel({ ...d.fact, ref: measured } as Fact, now)).length + 1);
  let size = JSON.stringify({ ok: true, facts: [], ...rest, more: true }).length + sizes.reduce((a, b) => a + b, 0);
  while (size > LIMITS.toolResultLetters && drafts.length > 0) {
    drafts.pop();
    size -= sizes.pop()!;
    more = true;
  }
  if (more && ctx.turn.looks) {
    for (let i = 0; i < ctx.turn.looks.length; i++) {
      const entry = ctx.turn.looks[i]!;
      if (entry.status === "WHOLE") ctx.turn.looks[i] = { ...entry, status: "CUT", span: "LIMITED" };
    }
  }
  let items = ITEMS.get(ctx.turn.names);
  if (!items) ITEMS.set(ctx.turn.names, (items = new Map()));
  const facts = drafts.map((d) => {
    const named = ctx.turn.names.fact(d.fact);
    if (d.item) items.set(named.ref, d.item);
    return forModel(named, now);
  });
  return { ok: true, facts, ...rest, more };
}

export const recordLook = (
  ctx: Ctx, kind: LookKind, status: LookStatus, count: number,
  options: { readonly groupId?: string | null; readonly span?: "ALL" | "LIMITED"; readonly scope?: LookScope; readonly messages?: number } = {},
): void => {
  ctx.turn.looks?.push({
    kind,
    groupId: options.groupId === undefined ? ctx.groupId : options.groupId,
    span: options.span ?? "ALL",
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    status,
    readAt: ctx.now.toISOString(),
    count,
    ...(options.messages === undefined ? {} : { messages: options.messages }),
  });
};

export const refuse = (code: ReasonCode): ToolResult => ({ ok: false, code, say: REASONS[code] });
export const failure = (error: unknown): ToolResult => refuse(codeOf(error));
export type { Coin, FactCoin, MessageRef };
