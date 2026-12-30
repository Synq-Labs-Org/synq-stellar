/**
 * The asker's own money and activity: private place only. Nothing is looked up on the chain from here, since looking
 * up a sent payment writes what it finds; what Sync has recorded is read, as the lists of those pages read it.
 */
import type { Pending, ToolInput } from "@sync-stellar/assistant/shapes";
import type { OpenIntentList, PaymentDto, PaymentRequestDto, SwapDto, TransferReceiptDto } from "@sync-stellar/schemas";
import {
  amount, ASSET_IDS, done, itemOf, money, read, recordLook, refuse, short, unknown, sentence, words,
  type About, type FactCoin, type Ctx, type Draft,
} from "./kit.ts";

const COINS: readonly FactCoin[] = ["USDC", "XLM", "EURC"];
const coinOfId = (assetId: string): FactCoin | null => COINS.find((c) => ASSET_IDS[c] === assetId) ?? null;
const held = (atoms: string, coin: FactCoin | null): string => (coin === null ? "an amount in another token" : amount(atoms, coin));

export async function myMoney(ctx: Ctx, input: ToolInput<"my_money">) {
  const include = new Set(input.include);
  const facts: Draft[] = [];
  if (include.has("ACCOUNT") || include.has("WALLETS")) {
    const got = await read(ctx, () => ctx.deps.ports.payments.balances(ctx.userId));
    if (!got.ok) {
      if (!include.has("GROUP_SHARES")) return refuse(got.code);
      facts.push(unknown(ctx, "YOUR_BALANCE"));
    } else {
      const { account, wallets } = got.value;
      const chain: About = { source: "LEDGER" };
      if (include.has("ACCOUNT")) {
        if (!account) facts.push(sentence(ctx, "YOUR_BALANCE", "You have no Sync account on the network yet.", { source: "RECORDS" }));
        else {
          for (const coin of COINS) {
            if (coin === "EURC" && (account.balances?.find((b) => b.asset === coin)?.atoms ?? "0") === "0") continue;
            // A coin that was not read is not known, never nothing.
            facts.push(money(ctx, "YOUR_BALANCE", coin, account.balances?.find((b) => b.asset === coin)?.atoms, chain));
          }
        }
      }
      if (include.has("WALLETS")) {
        if (wallets.length === 0) facts.push(sentence(ctx, "YOUR_BALANCE", "You have no linked wallet.", { source: "RECORDS" }));
        for (const wallet of wallets) {
          if (!wallet.balances) facts.push(unknown(ctx, "YOUR_BALANCE", chain));
          else for (const b of wallet.balances) facts.push(words(ctx, "YOUR_BALANCE", `linked wallet ${short(wallet.address)} holds ${amount(b.atoms, b.asset)}`, chain));
        }
      }
    }
  }
  // No fact can name a group, so shares of several would be figures nobody can tell apart.
  if (include.has("GROUP_SHARES")) facts.push(unknown(ctx, "YOUR_SHARE_VALUE", {}, "NOT_OFFERED"));
  return done(ctx, { facts });
}

/** Why a payment or swap is not done; nothing for a confirmed one, the only one that reads as done. */
function standing(state: PaymentDto["state"], closed: boolean): Pending | null {
  switch (state) {
    case "DRAFT": case "QUOTED": case "AWAITING_SIGNATURE": return "SIGNATURE";
    case "SIGNED": return "NOT_SENT";
    case "SUBMITTED": case "UNKNOWN": return "UNCONFIRMED";
    case "FAILED": return closed ? "FAILED" : "MAY_STILL_HAPPEN";
    case "EXPIRED": return closed ? "RAN_OUT" : "MAY_STILL_HAPPEN";
    case "CANCELLED": return closed ? "CANCELLED" : "MAY_STILL_HAPPEN";
    case "CONFIRMED": return null;
  }
}

function paymentFact(ctx: Ctx, p: PaymentDto): Draft {
  const label = p.kind === "GROUP_DEPOSIT" ? "DEPOSIT" : "PAYMENT";
  const person = p.payee.personId === null ? null : ctx.turn.names.person(p.payee.personId);
  const item = { kind: label === "DEPOSIT" ? "DEPOSIT" : "PAYMENT", id: p.id } as const;
  const pending = standing(p.state, p.closed);
  return money(ctx, label, p.asset, p.amountAtoms, { source: pending ? "RECORDS" : "LEDGER", person, at: p.createdAt, item, pending });
}

function swapFact(ctx: Ctx, s: SwapDto): Draft {
  const item = { kind: "SWAP", id: s.id } as const;
  const pending = standing(s.state, s.closed);
  const of = `swap of ${amount(s.amountAtoms, s.sell)} for ${s.buy}`;
  return words(ctx, "PAYMENT", pending ? of : `${of}, confirmed`, { source: pending ? "RECORDS" : "LEDGER", at: s.createdAt, item, pending });
}

/** A request that was paid is the only one that is done. */
const REQUEST_PENDING: Record<PaymentRequestDto["state"], Pending | null> = {
  open: "NOT_PAID", paying: "OPEN", attention: "NEEDS_A_LOOK", paid: null, declined: "REFUSED", cancelled: "CANCELLED", expired: "RAN_OUT",
};

function requestFact(ctx: Ctx, r: PaymentRequestDto): Draft {
  const item = { kind: "REQUEST", id: r.id } as const;
  // Somebody chose this figure: it is said in words, so that it is never added up or put into a form.
  const asked = held(r.amountAtoms, coinOfId(r.assetId));
  const pending = REQUEST_PENDING[r.state];
  return words(ctx, "REQUEST_AMOUNT", `${r.direction === "INCOMING" ? "asks you for" : "you asked for"} ${asked}${pending ? "" : ": paid"}`,
    { source: "RECORDS", person: ctx.turn.names.person(r.personId), at: r.createdAt, item, pending });
}

function receiptFact(ctx: Ctx, r: TransferReceiptDto): Draft {
  const item = { kind: "RECEIPT", id: r.id } as const;
  const about: About = {
    source: "LEDGER", at: r.confirmedAt, ledger: r.ledger, item,
    person: r.personId === null ? null : ctx.turn.names.person(r.personId),
  };
  // Which way it went has to be said, and only words can say it.
  return words(ctx, "PAYMENT", `${r.direction === "SENT" ? "you sent" : "you received"} ${held(r.amountAtoms, coinOfId(r.assetId))}`, about);
}

type Kind = ToolInput<"my_activity">["kind"];
const wants = (kind: Kind, of: Exclude<Kind, "ANY">): boolean => kind === "ANY" || kind === of;

interface Lists {
  payments?: readonly PaymentDto[] | undefined;
  swaps?: readonly SwapDto[] | undefined;
  requests?: readonly PaymentRequestDto[] | undefined;
  receipts?: readonly TransferReceiptDto[] | undefined;
}

/** Reads the lists wanted; one that fails leaves its own part unknown. */
async function lists(ctx: Ctx, want: { [K in keyof Lists]-?: boolean }) {
  const { payments, swaps, requests } = ctx.deps.ports;
  const [p, s, q, r] = await Promise.all([
    want.payments ? read(ctx, () => payments.list(ctx.userId)) : null,
    want.swaps ? read(ctx, () => swaps.list(ctx.userId)) : null,
    want.requests ? read(ctx, () => requests.list(ctx.userId, { limit: 50 })) : null,
    want.receipts ? read(ctx, () => requests.receipts(ctx.userId, { limit: 50 })) : null,
  ]);
  const found: Lists = {
    payments: p?.ok ? p.value.payments : undefined, swaps: s?.ok ? s.value.swaps : undefined,
    requests: q?.ok ? q.value.requests : undefined, receipts: r?.ok ? r.value.receipts : undefined,
  };
  const asked = [p, s, q, r].filter((x) => x !== null);
  const failed = asked.filter((x) => !x.ok);
  const missing: Draft[] = [
    ...(p && !p.ok ? [unknown(ctx, "PAYMENT")] : []), ...(s && !s.ok ? [unknown(ctx, "PAYMENT")] : []),
    ...(q && !q.ok ? [unknown(ctx, "REQUEST_AMOUNT")] : []), ...(r && !r.ok ? [unknown(ctx, "PAYMENT")] : []),
  ];
  return { found, missing, refusal: asked.length > 0 && failed.length === asked.length ? failed[0]!.code : null };
}

async function unfinished(ctx: Ctx, kind: Kind, limit: number) {
  const open = await read(ctx, () => ctx.deps.openIntents(ctx.userId, { limit: 100 }));
  if (!open.ok) return refuse(open.code);
  const of = (i: OpenIntentList["intents"][number]) => (i.kind === "SWAP" ? "SWAP" : i.kind === "GROUP_DEPOSIT" || i.kind === "FUNDING_DEPOSIT" ? "DEPOSIT" : "PAYMENT");
  const wanted = open.value.intents.filter((i) => wants(kind, of(i)));
  const shown = wanted.slice(0, limit);
  const { found } = await lists(ctx, {
    payments: shown.some((i) => i.kind === "PAYMENT" || i.kind === "GROUP_DEPOSIT"), swaps: shown.some((i) => i.kind === "SWAP"),
    requests: false, receipts: false,
  });
  const facts = shown.map((intent): Draft => {
    const payment = found.payments?.find((p) => p.id === intent.id);
    if (payment) return paymentFact(ctx, payment);
    const swap = found.swaps?.find((s) => s.id === intent.id);
    if (swap) return swapFact(ctx, swap);
    const label = of(intent) === "DEPOSIT" ? "DEPOSIT" : "PAYMENT";
    const what = intent.kind === "SWAP" ? "a swap" : intent.kind === "FUNDING_DEPOSIT" ? "a deposit from another chain"
      : intent.kind === "WALLET_SEND" ? "a payment from a linked wallet" : intent.kind === "GROUP_DEPOSIT" ? "a deposit to a group" : "a payment";
    // Its own record was not read here: only that it is not finished is known.
    return words(ctx, label, what, { source: "RECORDS", pending: "OPEN" });
  });
  const more = wanted.length > shown.length || open.value.next !== null;
  if (kind === "ANY") {
    recordLook(ctx, "MY_UNFINISHED", more ? "CUT" : "WHOLE", facts.length, {
      groupId: null,
      span: more ? "LIMITED" : "ALL",
    });
  }
  return done(ctx, { facts, more });
}

export async function myActivity(ctx: Ctx, input: ToolInput<"my_activity">) {
  const { kind, limit, ref } = input;
  // Requests are not among the unfinished actions. An empty list here would read as "no open request".
  const mode = input.mode === "UNFINISHED" && kind === "REQUEST" ? "RECENT" : input.mode;
  if (mode === "UNFINISHED" && kind === "RECEIPT") return refuse("TOOL_INPUT");
  if (mode === "UNFINISHED") return unfinished(ctx, kind, limit);
  if (mode === "ONE") {
    if (ref === "") return refuse("TOOL_INPUT");
    const item = itemOf(ctx.turn, ref);
    if (!item) return refuse("NOT_FOUND");
    const { found, refusal } = await lists(ctx, {
      payments: item.kind === "PAYMENT" || item.kind === "DEPOSIT", swaps: item.kind === "SWAP",
      requests: item.kind === "REQUEST", receipts: item.kind === "RECEIPT",
    });
    if (refusal) return refuse(refusal);
    const payment = found.payments?.find((p) => p.id === item.id);
    const swap = found.swaps?.find((s) => s.id === item.id);
    const request = found.requests?.find((r) => r.id === item.id);
    const receipt = found.receipts?.find((r) => r.id === item.id);
    const facts = payment ? [paymentFact(ctx, payment)] : swap ? [swapFact(ctx, swap)]
      : request ? [requestFact(ctx, request)] : receipt ? [receiptFact(ctx, receipt)] : null;
    return facts ? done(ctx, { facts }) : refuse("NOT_FOUND");
  }
  const { found, missing, refusal } = await lists(ctx, {
    payments: wants(kind, "PAYMENT") || kind === "DEPOSIT", swaps: wants(kind, "SWAP"),
    requests: wants(kind, "REQUEST"), receipts: wants(kind, "RECEIPT"),
  });
  if (refusal) return refuse(refusal);
  const dated: { at: string; draft: () => Draft }[] = [
    ...(found.payments ?? []).filter((p) => kind !== "DEPOSIT" || p.kind === "GROUP_DEPOSIT").map((p) => ({ at: p.createdAt, draft: () => paymentFact(ctx, p) })),
    ...(found.swaps ?? []).map((s) => ({ at: s.createdAt, draft: () => swapFact(ctx, s) })),
    ...(found.requests ?? []).map((r) => ({ at: r.createdAt, draft: () => requestFact(ctx, r) })),
    // Among everything, a payment sent is already there as a payment.
    ...(found.receipts ?? []).filter((r) => kind !== "ANY" || r.direction === "RECEIVED").map((r) => ({ at: r.confirmedAt, draft: () => receiptFact(ctx, r) })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const more = dated.length > limit;
  if (kind === "ANY" || kind === "REQUEST") {
    const reqCount = (found.requests ?? []).length;
    const cut = more || reqCount >= 50;
    recordLook(ctx, "MY_REQUESTS", found.requests === undefined ? "FAILED" : cut ? "CUT" : "WHOLE", reqCount, {
      groupId: null,
      span: cut ? "LIMITED" : "ALL",
    });
  }
  return done(ctx, { facts: [...missing, ...dated.slice(0, limit).map((d) => d.draft())], more });
}
