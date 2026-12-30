/**
 * Fixed histories with every input and the model's answer, for the Rust tests to replay. All numbers are decimal
 * strings. `UPDATE_VECTORS=1 npx vitest run packages/capital/test/vectors.test.ts` rewrites the file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as m from "../src/index.ts";
import { HASH, NOW, UNIT, feeds, mixedTerms, pool, terms, world } from "./world.ts";

type Step = [op: string, args: Record<string, unknown>, set?: (w: m.World) => void];

const who = (member: string, opId: string, payer = member) =>
  ({ payer, member, minShares: 1n, mandateHash: HASH, deadline: NOW + 10_000_000n, opId });
const dep = (member: string, asset: m.Asset, amount: bigint, opId: string, allowPriced = true, payer = member): Step =>
  ["deposit", { ...who(member, opId, payer), asset, amount, allowPriced }];
const ratio = (member: string, usdc: bigint, xlm: bigint, opId: string): Step =>
  ["deposit_ratio", { ...who(member, opId), maxIn: [usdc, xlm] }];
const exit = (member: string, shares: bigint, opId: string, forfeit: string[] = []): Step =>
  ["redeem_in_kind", { member, shares, minOut: [0n, 0n], forfeit, opId }];
const request = (member: string, id: string, shares: bigint, minOut: m.Pair = [0n, 0n]): Step =>
  ["request_redeem", { member, request: { id, shares, minOut, deadline: NOW + 500n } }];
const process = (member: string, id: string): Step => ["process_redemption", { member, id }];
const unwind = (member: string, id: string, pool: string, asset: m.Asset): Step =>
  ["unwind_for_exit", { member, id, pool, asset }];
const cancel = (caller: string, member: string, id: string): Step => ["cancel_redeem", { caller, member, id }];
const excess = (member: string, id: string): Step => ["release_excess", { member, id }];
/** The synthetic token contracts, as the kernel and mandate vectors use. A ticket names the token, never an index. */
const TOKENS = [
  "CAGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAZTCD",
  "CAGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ242B",
] as const;
const supply = (pool: string, asset: m.Asset, amount: bigint, minEffect = 0n): Step =>
  ["supply", { pool, asset: TOKENS[asset], amount, minEffect }];
const withdraw = (pool: string, asset: m.Asset, amount: bigint, minEffect = amount): Step =>
  ["withdraw", { pool, asset: TOKENS[asset], amount, minEffect }];
const expense = (asset: m.Asset, amount: bigint): Step => ["expense", { asset: TOKENS[asset], amount }];
const indexOf = (token: string): m.Asset => {
  const i = TOKENS.indexOf(token as (typeof TOKENS)[number]);
  if (i !== 0 && i !== 1) throw new Error(token);
  return i;
};
const proposeTerms = (member: string, next: m.Terms): Step =>
  ["propose", { member, terms: next, approvalDeadline: NOW + 2_592_000n }];
const approveBy = (member: string, hash: string): Step => ["approve", { member, hash }];
const activate = (hash: string): Step => ["activate", { hash }];
const pauseBy = (member: string): Step => ["pause", { member }];
const payFormer = (caller: string, holder: string): Step => ["pay_out_former", { caller, holder }];

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the arguments are whatever the named call takes
function apply(w: m.World, op: string, a: any): m.Result<unknown> {
  switch (op) {
    case "deposit": return m.deposit(w, a);
    case "deposit_ratio": return m.depositRatio(w, a);
    case "redeem_in_kind": return m.redeemInKind(w, a.member, a.shares, a.minOut, a.forfeit, a.opId);
    case "request_redeem": return m.requestRedeem(w, a.member, a.request);
    case "process_redemption": return m.processRedemption(w, a.member, a.id);
    case "unwind_for_exit": return m.unwindForExit(w, a.member, a.id, a.pool, a.asset);
    case "release_excess": return m.releaseExcess(w, a.member, a.id);
    case "cancel_redeem": return m.cancelRedeem(w, a.caller, a.member, a.id);
    case "supply": return m.agentSupply(w, a.pool, indexOf(a.asset), a.amount, a.minEffect);
    case "withdraw": return m.agentWithdraw(w, a.pool, indexOf(a.asset), a.amount, a.minEffect);
    case "expense": return m.payExpense(w, indexOf(a.asset), a.amount);
    case "propose": return m.propose(w, a.member, a.terms, a.approvalDeadline);
    case "approve": return m.approve(w, a.member, a.hash);
    case "activate": return m.activate(w, a.hash);
    case "pause": return m.pause(w, a.member);
    case "pay_out_former": return m.payOutFormer(w, a.caller, a.holder);
    case "register_intent": return m.registerIntent(w, a.intent, a.nonce, a.minAmount);
    case "cancel_intent": return m.cancelIntent(w, a.member, a.id);
    case "deposit_from": return m.depositFrom(w, a.receiver, a.id, a.amount);
    case "intent_live": return { world: w, out: m.intentLive(w, a.id) };
    default: throw new Error(op);
  }
}

const U = UNIT;
const env = (args: Record<string, unknown>, set: (w: m.World) => void): Step => ["environment", args, set];
const reserve = (w: m.World, id: string, asset: m.Asset) => w.vault.pools.find((p) => p.id === id && p.asset === asset)!;
const rate = (id: string, asset: m.Asset, r: bigint) =>
  env({ pool: id, asset, rate: r }, (w) => { reserve(w, id, asset).rate = r; });
const liquidity = (id: string, asset: m.Asset, l: bigint) =>
  env({ pool: id, asset, liquidity: l }, (w) => { reserve(w, id, asset).liquidity = l; });
const unreadable = (id: string, asset: m.Asset) =>
  env({ pool: id, asset, unreadable: true }, (w) => { reserve(w, id, asset).unreadable = true; });
const at = (secs: bigint, r = 2_500_000n, c = r, ageR = 60n, ageC = 600n) => {
  const now = NOW + secs;
  const f = feeds(r, c, now, ageR, ageC);
  return env({ now, feeds: f }, (w) => { w.now = now; w.feeds = f; });
};
const token = (asset: m.Asset, delta: bigint) =>
  env({ asset, balanceChange: delta }, (w) => { w.vault.balance[asset] += delta; });
const block = (who_: string) => env({ blocked: who_ }, (w) => { w.blocked.add(who_); });
const wallet = (who_: string, usdc: bigint) => env({ wallet: who_, usdc }, (w) => { w.wallets.set(who_, [usdc, 0n]); });

const cap = (bps: bigint) => ({ bps, amount: 1_000_000n * U });
const limit = {
  minLiquidBps: 1_000n, expenseMaxOp: 100n * U, expenseMaxPeriod: 150n * U, maxAction: 1_000n * U,
  agentBudget: 2_500n * U, maxPeriodSpend: 1_800n * U,
};
const tight = (mode: m.Mode) => terms(mode, { asset: [limit, limit] });
const intent = (member: string, receiver: string, nonce: string, over: Partial<m.Intent> = {}) => ({
  intent: {
    id: m.intentId(member, receiver, nonce), member, receiver, maxAmount: 50n * U, minShares: 40n * U,
    mandateHash: HASH, expiresAt: NOW + 1_000n, ...over,
  },
  nonce,
  minAmount: 45n * U,
});
const RID = m.intentId("alice", "rcv", "n1");

const scenarios: {
  name: string; mode: m.Mode; allow: boolean; terms?: m.Terms; pools?: [string, m.Asset][]; steps: Step[];
}[] = [
  {
    name: "usdc-shares-b-tokens-and-last-out", mode: "USDC_ONLY", allow: false, steps: [
      dep("alice", 0, 9_999_999n, "a0"), dep("alice", 0, 100n * U, "a1"), token(0, 1_000n * U), dep("bob", 0, 9_999n, "b0"),
      dep("bob", 0, 50n * U, "b1"), dep("bob", 0, 50n * U, "b1"), dep("alice", 1, U, "a2"), rate("p", 0, 1_250_000_000_000n),
      supply("p", 0, 3n), supply("p", 0, 100n * U, 100n * U + 1n), supply("p", 0, 100n * U + 3n), rate("p", 0, 1_033_333_333_333n),
      dep("carol", 0, 7_777_777n, "c1", false, "dave"), exit("alice", 33n * U + 1n, "a3"), exit("bob", 50n * U, "b2"),
      rate("p", 0, 350_000_000_000n), exit("carol", 7_000_000n, "c2"), withdraw("p", 0, 7n), exit("alice", 66n * U + 9_999_999n, "a4"),
      exit("carol", 100n, "c3"), dep("bob", 0, 100n * U, "b3"),
    ],
  },
  {
    name: "usdc-last-exit-burns-the-position", mode: "USDC_ONLY", allow: false, steps: [
      dep("alice", 0, 100n * U, "a1"), supply("p", 0, 10n), rate("p", 0, 350_000_000_000n), exit("alice", 100n * U, "a2"),
      dep("bob", 0, 100n * U, "b1"), supply("p", 0, 2n), rate("p", 0, 340_000_000_000n), exit("bob", 100n * U, "b2"),
      dep("carol", 0, U, "c1"),
    ],
  },
  {
    name: "usdc-exits-cash-queue-unwind", mode: "USDC_ONLY", allow: false, steps: [
      dep("alice", 0, 1_800n * U, "a1"), dep("bob", 0, 200n * U, "b1"), supply("p", 0, 1_600n * U), liquidity("p", 0, 0n),
      exit("bob", 100n * U, "b2"), exit("alice", 1_800n * U, "a2"), request("alice", "r1", 900n * U), request("alice", "r1", U),
      request("alice", "r2", 901n * U), process("alice", "r1"), unwind("alice", "r1", "p", 0), liquidity("p", 0, 500n * U),
      unwind("alice", "r1", "p", 0), supply("p", 0, U), exit("bob", 100n * U, "b3"), supply("p", 0, 100n * U),
      rate("p", 0, 800_000_000_000n), excess("alice", "r1"), liquidity("p", 0, 1_000n * U), unwind("alice", "r1", "p", 0),
      unwind("alice", "r1", "p", 0), rate("p", 0, 500_000_000_000n), excess("alice", "r1"), cancel("bob", "alice", "r1"),
      process("alice", "r1"), process("alice", "r1"), request("alice", "r3", 500n * U), liquidity("p", 0, 0n), exit("alice", U, "a3"), exit("alice", U, "a4", ["p/0"]),
      at(501n), process("alice", "r3"), cancel("bob", "alice", "r3"),
    ],
  },
  {
    name: "xlm-reserved-cash-clawback-and-forfeit", mode: "XLM_ONLY", allow: false, steps: [
      dep("alice", 1, 100n * U, "a1"), dep("bob", 1, 100n * U, "b1"), supply("p", 1, 180n * U), supply("p", 1, 160n * U),
      liquidity("p", 1, 100n * U), request("alice", "r1", 100n * U), unwind("alice", "r1", "p", 1), exit("bob", 100n * U, "b2"),
      exit("bob", 10n * U, "b25", ["RESERVED_XLM"]),
      exit("bob", 100n * U, "b3", ["RESERVED_XLM", "FREE_XLM"]), liquidity("p", 1, 0n),
      exit("bob", 50n * U, "b4", ["RESERVED_XLM"]), exit("bob", 10n * U, "b5", ["p/1", "RESERVED_XLM"]), token(1, -50n * U),
      process("alice", "r1"), exit("bob", 10n * U, "b6", ["p/1"]),
    ],
  },
  {
    name: "mixed-genesis-both-and-contributions-within-caps", mode: "MIXED", allow: true, steps: [
      ratio("alice", 500n * U, 0n, "a0"), ratio("alice", 500n * U, 2_000n * U, "a1"), at(0n),
      ratio("bob", 500n * U, 2_000n * U, "b1"), ratio("carol", 1_000n * U, 4_000n * U, "c1"),
      dep("dave", 1, 400n * U, "d1", false), dep("dave", 1, 39n * U, "d2"), dep("dave", 1, 400n * U, "d3"),
      at(100n, 2_600_000n, 2_550_000n), dep("bob", 0, 100n * U, "b2"), at(200n, 3_500_000n), exit("dave", 30n * U, "d4"),
      at(300n, 2_600_000n, 2_500_000n), dep("carol", 0, 10n * U, "c2"), at(400n, 2_500_000n, 2_500_000n, 601n),
      dep("carol", 0, 20n * U, "c3"), at(500n, 2_500_000n, 2_500_000n, 60n, 14_401n), dep("carol", 0, 20n * U, "c4"),
    ],
  },
  {
    name: "mixed-one-asset-contribution", mode: "MIXED", allow: true, steps: [
      dep("alice", 1, 4_000n * U, "a1"), at(0n), dep("bob", 0, 100n * U, "b1"), ratio("carol", 10n * U, 1_000n * U, "c1"),
      exit("alice", 4_000n * U, "a2"), ratio("dave", 50n * U, 0n, "d1"),
    ],
  },
  {
    name: "mixed-caps-per-member-day-and-life", mode: "MIXED", allow: true,
    terms: terms("MIXED", { mixed: mixedTerms({ caps: { op: cap(200n), member: cap(300n), period: cap(500n), lifeBps: 700n } }) }),
    steps: [
      ratio("alice", 1_000n * U, 4_000n * U, "a1"), at(0n), dep("bob", 0, 45n * U, "b0"), dep("bob", 0, 20n * U, "b1"),
      dep("bob", 0, 11n * U, "b2"), dep("bob", 0, 11n * U, "b3"), dep("carol", 0, 40n * U, "c1"), dep("dave", 0, 40n * U, "d1"),
      at(86_399n), dep("dave", 0, 40n * U, "d2"), at(86_400n), dep("dave", 0, 40n * U, "d3"), dep("carol", 0, 40n * U, "c2"),
    ],
  },
  {
    name: "usdc-authority-limits", mode: "USDC_ONLY", allow: false, terms: tight("USDC_ONLY"), steps: [
      dep("alice", 0, 5_000n * U, "a1"), supply("p", 0, 1_000n * U + 1n), supply("p", 0, 0n), supply("p", 0, 1_000n * U),
      supply("p", 0, 800n * U + 1n), supply("p", 0, 800n * U), expense(0, U), withdraw("p", 0, 1_000n * U + 1n),
      withdraw("p", 0, 1_000n * U, 1_000n * U + 1n), withdraw("p", 0, 1_000n * U, 0n),
      withdraw("p", 0, 1_000n * U, 1_000n * U - 1n), withdraw("p", 0, 1_000n * U), at(86_399n), supply("p", 0, U), at(86_400n),
      supply("p", 0, 100n * U + 1n), expense(0, 101n * U), expense(0, 100n * U), expense(0, 51n * U), expense(0, 50n * U),
      supply("p", 0, 600n * U), supply("p", 0, 449n * U), at(15_552_000n), supply("p", 0, U), withdraw("p", 0, U),
    ],
  },
  {
    name: "usdc-expense-paid-in-ticket", mode: "USDC_ONLY", allow: false, terms: tight("USDC_ONLY"), steps: [
      expense(0, U), pauseBy("alice"), proposeTerms("alice", { ...tight("USDC_ONLY"), hash: "mandate-2" }),
      approveBy("alice", "mandate-2"), approveBy("bob", "mandate-2"), approveBy("carol", "mandate-2"),
      approveBy("dave", "mandate-2"), activate("mandate-2"), ["deposit", { ...who("alice", "a1"), mandateHash: "mandate-2", asset: 0, amount: 1_000n * U, allowPriced: false }],
      expense(0, 101n * U), expense(0, 100n * U), expense(0, 51n * U), token(0, -100n * U), supply("p", 0, 390n * U),
      expense(0, 41n * U), expense(0, 31n * U), at(86_400n), block("payee"), expense(0, U), rate("p", 0, 750_000_000_000n),
      expense(0, U), exit("alice", 1_000n * U, "a2"),
    ],
  },
  {
    name: "mixed-one-pool-two-reserves", mode: "MIXED", allow: true, pools: [["p", 0], ["p", 1]], steps: [
      ratio("alice", 100n * U, 400n * U, "a1"), ratio("bob", 100n * U, 400n * U, "b1"), supply("p", 0, 150n * U),
      supply("p", 1, 600n * U), withdraw("p", 1, 10n * U), liquidity("p", 1, 0n), exit("alice", 100n * U, "a2"),
      exit("alice", 10n * U, "a3", ["p/1"]), request("bob", "r1", 100n * U), unwind("bob", "r1", "p", 0),
      unwind("bob", "r1", "p", 1), liquidity("p", 1, 1_000n * U), unwind("bob", "r1", "p", 1), process("bob", "r1"),
      unreadable("p", 1), exit("alice", 10n * U, "a4"), exit("alice", 10n * U, "a5", ["p/1"]),
    ],
  },
  {
    name: "usdc-new-terms-and-outside-holder", mode: "USDC_ONLY", allow: false, steps: [
      dep("alice", 0, 10n * U, "a1"), dep("bob", 0, 10n * U, "b1"), dep("carol", 0, 10n * U, "c1"),
      proposeTerms("alice", terms("USDC_ONLY", { hash: "mandate-2", members: ["alice", "bob"] })), approveBy("alice", "mandate-2"),
      approveBy("bob", "mandate-2"), at(604_800n), activate("mandate-2"), approveBy("carol", "mandate-2"), activate("mandate-2"), pauseBy("carol"),
      pauseBy("dave"), proposeTerms("alice", terms("USDC_ONLY", { hash: "mandate-3", members: ["alice", "bob"] })),
      approveBy("alice", "mandate-3"), approveBy("bob", "mandate-3"), approveBy("dave", "mandate-3"), activate("mandate-3"), at(1_209_599n),
      activate("mandate-3"), at(1_209_600n), activate("mandate-3"), exit("carol", 10n * U, "c2"),
    ],
  },
  {
    name: "usdc-former-holder-and-expenses", mode: "USDC_ONLY", allow: false, steps: [
      dep("alice", 0, 30n * U, "a1"), dep("bob", 0, 30n * U, "b1"), dep("carol", 0, 10n * U, "c1"),
      proposeTerms("alice", terms("USDC_ONLY", { hash: "mandate-2", members: ["alice", "bob"] })), approveBy("alice", "mandate-2"),
      approveBy("bob", "mandate-2"), approveBy("carol", "mandate-2"), activate("mandate-2"), expense(0, U),
      payFormer("alice", "carol"),
      proposeTerms("alice", terms("USDC_ONLY", { hash: "mandate-3", members: ["alice", "bob"] })), approveBy("alice", "mandate-3"),
      approveBy("bob", "mandate-3"), at(604_800n), activate("mandate-3"), expense(0, U), payFormer("alice", "carol"),
      at(1_209_599n), payFormer("carol", "carol"), payFormer("alice", "bob"), payFormer("alice", "dave"),
      payFormer("alice", "carol"), at(1_209_600n), supply("p", 0, 35n * U), liquidity("p", 0, 0n), payFormer("alice", "carol"),
      liquidity("p", 0, 100n * U), block("carol"), payFormer("alice", "carol"),
      env({ unblocked: "carol" }, (w) => { w.blocked.delete("carol"); }),
      ["request_redeem", { member: "carol", request: { id: "q", shares: U, minOut: [0n, 0n], deadline: NOW + 1_209_700n } }],
      payFormer("alice", "carol"), process("carol", "q"), pauseBy("bob"), payFormer("bob", "carol"), payFormer("bob", "carol"),
    ],
  },
  {
    name: "mixed-priced-refused-for-unsigned-holder", mode: "MIXED", allow: true, steps: [
      ratio("alice", 1_000n * U, 4_000n * U, "a1"), ratio("carol", 100n * U, 400n * U, "c1"), at(0n),
      proposeTerms("alice", terms("MIXED", { hash: "mandate-2", members: ["alice", "bob"] })), approveBy("alice", "mandate-2"),
      approveBy("bob", "mandate-2"), approveBy("carol", "mandate-2"), activate("mandate-2"),
      proposeTerms("alice", terms("MIXED", { hash: "mandate-3", members: ["alice", "bob"] })), approveBy("alice", "mandate-3"),
      approveBy("bob", "mandate-3"), at(604_800n), activate("mandate-3"),
      ["deposit", { ...who("bob", "b1"), mandateHash: "mandate-3", asset: 0, amount: 20n * U, allowPriced: true }],
      ["deposit_ratio", { ...who("bob", "b2"), mandateHash: "mandate-3", maxIn: [10n * U, 40n * U] }], exit("carol", U, "c2"),
      at(1_209_600n), payFormer("alice", "carol"),
      ["deposit", { ...who("bob", "b3"), mandateHash: "mandate-3", asset: 0, amount: 20n * U, allowPriced: true }],
    ],
  },
  {
    name: "usdc-no-supply-without-shares", mode: "USDC_ONLY", allow: false, steps: [
      dep("alice", 0, U, "a1"), exit("alice", U, "a2"), supply("p", 0, U),
    ],
  },
  {
    name: "mixed-priced-life-across-versions", mode: "MIXED", allow: true,
    terms: terms("MIXED", { mixed: mixedTerms({ caps: { op: cap(1_000n), member: cap(1_000n), period: cap(1_000n), lifeBps: 1_000n } }) }),
    steps: [
      ratio("alice", 1_000n * U, 4_000n * U, "a1"), at(0n), dep("bob", 0, 200n * U, "b1"), at(86_400n),
      proposeTerms("alice", terms("MIXED", { hash: "mandate-2", mixed: mixedTerms({ caps: { op: cap(1_000n), member: cap(1_000n), period: cap(1_000n), lifeBps: 1_000n } }) })), approveBy("alice", "mandate-2"), approveBy("bob", "mandate-2"),
      approveBy("carol", "mandate-2"), approveBy("dave", "mandate-2"), activate("mandate-2"),
      ["deposit", { ...who("carol", "c1"), mandateHash: "mandate-2", asset: 0, amount: 200n * U, allowPriced: true }],
      ["deposit", { ...who("carol", "c2"), mandateHash: "mandate-2", asset: 0, amount: 20n * U, allowPriced: true }],
    ],
  },
  {
    name: "usdc-receiver-intents", mode: "USDC_ONLY", allow: false, steps: [
      wallet("rcv", 200n * U), ["register_intent", intent("alice", "rcv", "n1", { member: "bob" })],
      ["register_intent", intent("alice", "rcv", "n1", { minShares: 9_999n })],
      ["register_intent", intent("alice", "rcv", "n1", { minShares: 45n * U + 1n })], ["register_intent", intent("alice", "rcv", "n1")],
      ["register_intent", intent("alice", "rcv", "n1")], ["intent_live", { id: RID }],
      ["deposit_from", { receiver: "other", id: RID, amount: U }], ["deposit_from", { receiver: "rcv", id: RID, amount: 51n * U }],
      ["deposit_from", { receiver: "rcv", id: RID, amount: 39n * U }], ["deposit_from", { receiver: "rcv", id: RID, amount: 50n * U }],
      ["deposit_from", { receiver: "rcv", id: RID, amount: U }], ["intent_live", { id: RID }],
      ["register_intent", intent("bob", "rcv", "n2")], ["cancel_intent", { member: "alice", id: m.intentId("bob", "rcv", "n2") }],
      ["cancel_intent", { member: "bob", id: m.intentId("bob", "rcv", "n2") }], ["intent_live", { id: m.intentId("bob", "rcv", "n2") }],
      ["register_intent", intent("carol", "rcv", "n3")], pauseBy("alice"), ["intent_live", { id: m.intentId("carol", "rcv", "n3") }],
    ],
  },
];

const text = (value: unknown) => `${JSON.stringify(value, (_, v) => {
  if (typeof v === "bigint" || typeof v === "number") return v.toString();
  if (v instanceof Map) return Object.fromEntries(v);
  return v instanceof Set ? [...v] : v;
}, 1)}\n`;

function record(s: (typeof scenarios)[number]) {
  let w = world(s.mode, {
    allow: s.allow, ...(s.terms ? { terms: s.terms } : {}), ...(s.pools ? { pools: s.pools.map(([id, a]) => pool(id, a)) } : {}),
  });
  const initial = { now: w.now, feeds: w.feeds, terms: w.vault.terms, pools: w.vault.pools, minFirst: w.vault.minFirst, wallets: w.wallets, tokens: TOKENS };
  const steps = s.steps.map(([op, args, set]) => {
    let out: unknown, error: string | undefined;
    if (set) {
      w = structuredClone(w);
      set(w);
    } else {
      try {
        ({ world: w, out } = apply(w, op, args));
      } catch (e) {
        if (!(e instanceof m.Refused)) throw e;
        error = e.code;
      }
    }
    const v = w.vault;
    return {
      op, args, ...(error ? { error } : set ? {} : { out: out ?? null }),
      after: {
        free: v.free, balance: v.balance, earmarked: v.earmarked, totalShares: v.totalShares, locked: v.locked,
        shares: v.shares, bTokens: Object.fromEntries(v.pools.map((p) => [m.poolLeg(p.id, p.asset), p.bTokens])), priced: v.priced,
        pricedLifePpm: v.pricedLifePpm, agentSpent: v.agentSpent, paused: v.paused, mandate: v.terms.hash,
        approved: [...v.approved].sort(), activatedAt: v.activatedAt,
      },
    };
  });
  return { name: s.name, mode: s.mode, allowPricedDeposit: s.allow, initial, steps };
}

describe("vectors for the contract tests", () => {
  const file = new URL("../vectors/asset-vault.json", import.meta.url);
  const results = scenarios.map(record);
  const now = text({ about: "Model answers of docs/ASSET_VAULT.md; amounts in atoms. A fixture, not chain evidence.", scenarios: results });
  if (globalThis.process.env.UPDATE_VECTORS === "1") writeFileSync(file, now);
  if (globalThis.process.env.SHOW_VECTORS === "1") {
    for (const r of results) {
      console.log(`${r.name}\n${r.steps.map((s, i) => `${i} ${s.op} ${"error" in s ? s.error : text("out" in s ? s.out : "").replace(/\s+/g, "")}`).join("\n")}`);
    }
  }
  it("match the model", () => expect(readFileSync(file, "utf8")).toBe(now));
});
