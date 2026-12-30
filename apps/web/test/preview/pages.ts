/**
 * EXAMPLE DATA for the browser preview only, switched on with `?pages`: every state of the strategies and activity pages.
 * Every name, amount, address and transaction here is made up.
 */
import { GROUP, HASH, contract, json } from "../helpers.ts";

const [ada, ravi, mei] = ["a", "b", "c"].map((c) => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`) as [string, string, string];
const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const tx = (c: string): string => c.repeat(64);
const id = (n: number): string => `${String(n).repeat(8)}-4444-4444-8444-${String(n).repeat(12)}`;
const now = Math.floor(Date.now() / 1000);
const DAY = 1440;

const state = (n: number, action: string, s: string, finality: string, hash: string | null, more = {}) =>
  [ada, "TX_STATE", { executionId: id(n), action, transaction: hash, txHash: hash, state: s, finality, ledger: finality === "CONFIRMED" ? 6397600 : null, ...more }] as const;
const events = ([
  [mei, "MEMBER_JOINED", {}, 9 * DAY],
  [ada, "SHARES_CREDITED", { intentId: HASH, memberId: ada, amountAtoms: "1200000000", shares: "1200000000", txHash: tx("1") }, 3 * DAY],
  [...state(1, "MANDATE_ACTIVATE", "CONFIRMED", "CONFIRMED", tx("2")), DAY + 20],
  [...state(2, "MANDATE_APPROVAL", "UNKNOWN", "UNKNOWN", null), DAY + 10],
  [...state(3, "REDEMPTION_PAY", "FAILED", "FAILED", tx("3")), DAY],
  [...state(6, "AGENT_EXECUTE", "FAILED", "FAILED", null, { expired: true }), DAY - 5],
  [ravi, "REDEEM_STATE", { requestId: "6", memberId: ravi, state: "CANCELLED", amountAtoms: null, txHash: tx("7") }, 200],
  [ravi, "FUNDING_STATE", { intentId: HASH, memberId: ravi, state: "SOURCE_CONFIRMED", amountAtoms: "2500000000" }, 40],
  [...state(4, "AGENT_EXECUTE", "CONFIRMED", "CONFIRMED", tx("4")), 9],
  [...state(5, "AGENT_EXECUTE", "SUBMITTED", "PENDING", tx("5")), 6],
  [ada, "PLAN_DENIED", { executionId: id(7) }, 2],
] as const).map(([actor, kind, payload, ago], i) => ({
  schemaVersion: 1, id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, groupId: GROUP, seq: String(i + 1), actor, kind,
  occurredAt: at(ago), correlationId: null, visibility: "GROUP", payload,
}));

const holding = (o: object) => ({ rateBps: 410, maturity: null, fees: null, exitNowAtoms: null, developerLiquidity: false, receipt: { symbol: "bUSDC", decimals: 7 }, exitNote: "Exits while the pool has cash.", ...o });
const terms = (n: number, purchases: number) => ({
  version: 1, id: id(n), groupId: GROUP, networkId: HASH, vault: contract("D"), mandateHash: HASH, epoch: 0, venue: contract("H"), venueWasmHash: HASH,
  token: contract("J"), tokenSymbol: "XLM", tokenDecimals: 7, liquidity: "developer-controlled", amountPerPurchaseAtoms: "50000000", periodSecs: 86400,
  purchases, budgetAtoms: String(50_000_000 * purchases), maxSlippageBps: 200, endsAt: now + 30 * 86400, members: [ada, ravi, mei],
});
const slot = (n: number, s: string, reason: string | null, hash: string | null, received: string | null = null) => ({ slot: n, state: s, reason, txHash: hash, receivedAtoms: received });
const buy = (n: number, status: string, purchases: number, history: object[], o = {}) => ({
  id: id(n), groupId: GROUP, termsHash: HASH, status, reason: null, proposedBy: ravi, createdAt: at(60), approvedBy: [ravi, ada, mei], spentAtoms: "100000000",
  nextOpensAt: null, history, terms: terms(n, purchases), ...o,
});

/**
 * Groups that hold USDC, XLM or both, switched on with `?assets=MIXED` (or USDC, XLM). The signed rules are the test
 * fixtures' bytes, so the preview reads them as the app would.
 */
const assets = new URLSearchParams(location.search).get("assets");
const mode = assets === "MIXED" ? "MIXED" : `${assets}_ONLY`;
const RULES = { hash: "d473d4ca7b0e57040344b89df71507a1786f967fbc1c31e68efae027bd1c9ce5", paramsXdr:
  "0000001100000001000000140000000f000000056167656e74000000000000120000000000000000fd1724385aa0c75b64fb78cd602fa1d991fdebf76b13c58ed702eac835e9f6180000000f000000106167656e745f657870697265735f617400000005000000006d0e3cc00000000f00000011617070726f76616c5f646561646c696e6500000000000005000000006b3f7e400000000f0000000661737365747300000000001000000001000000020000001100000001000000060000000f0000000c6167656e745f6275646765740000000a000000000000000000000000000000000000000f0000000e657870656e73655f6d61785f6f7000000000000a000000000000000000000000000000000000000f00000012657870656e73655f6d61785f706572696f6400000000000a000000000000000000000000000000000000000f0000000a6d61785f616374696f6e00000000000a000000000000000000000000000000000000000f000000106d61785f706572696f645f7370656e640000000a000000000000000000000000000000000000000f0000000e6d696e5f6c69717569645f627073000000000003000000000000001100000001000000060000000f0000000c6167656e745f6275646765740000000a000000000000000000000000000000000000000f0000000e657870656e73655f6d61785f6f7000000000000a000000000000000000000000000000000000000f00000012657870656e73655f6d61785f706572696f6400000000000a000000000000000000000000000000000000000f0000000a6d61785f616374696f6e00000000000a000000000000000000000000000000000000000f000000106d61785f706572696f645f7370656e640000000a000000000000000000000000000000000000000f0000000e6d696e5f6c69717569645f627073000000000003000000000000000f00000009617574686f72697479000000000000120000000106060606060606060606060606060606060606060606060606060606060606060000000f0000000d657870656e73655f70617965650000000000001000000001000000000000000f0000000a657870697265735f6174000000000005000000006d0e3cc00000000f0000000867726f75705f69640000000d0000002066666666666666666666666666666666666666666666666666666666666666660000000f000000076d656d626572730000000010000000010000000200000012000000010101010101010101010101010101010101010101010101010101010101010101000000120000000102020202020202020202020202020202020202020202020202020202020202020000000f000000046d6f646500000003000000020000000f0000000a6e6574776f726b5f696400000000000d00000020cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd4720000000f0000000b706572696f645f73656373000000000500000000000151800000000f00000005706f6f6c730000000000001000000001000000000000000f00000005707269636500000000000010000000010000000100000011000000010000000e0000000f0000000b686169726375745f6270730000000003000000c80000000f000000086c6966655f62707300000003000005dc0000000f000000126d61785f646976657267656e63655f627073000000000003000000c80000000f000000086d61785f726174650000000a00000000000000000000000005f5e1000000000f000000066d656d62657200000000001100000001000000020000000f00000006616d6f756e7400000000000a000000000000000000000000000000010000000f0000000362707300000000030000012c0000000f000000086d696e5f726174650000000a000000000000000000000000000000010000000f000000026f7000000000001100000001000000020000000f00000006616d6f756e7400000000000a000000000000000000000000000000010000000f000000036270730000000003000000c80000000f00000006706572696f6400000000001100000001000000020000000f00000006616d6f756e7400000000000a000000000000000000000000000000010000000f000000036270730000000003000001f40000000f0000000e7072696365645f6465706f736974000000000000000000000000000f000000117265666c6563746f725f6d61785f6167650000000000000500000000000002580000000f0000000c757364635f6d61785f616765000000050000000000015f900000000f0000000b786c6d5f6d61785f616765000000000500000000000038400000000f0000000b786c6d5f6d61785f6270730000000003000027100000000f0000000b786c6d5f6d696e5f6270730000000003000000000000000f00000006736368656d61000000000003000000010000000f0000000a7465726d735f6861736800000000000d0000002077777777777777777777777777777777777777777777777777777777777777770000000f000000047573646300000012000000015045cd5ec0729a768fd5ad02505852df4f028dce830e5ac52209ba48483b2f010000000f000000057661756c74000000000000120000000103030303030303030303030303030303030303030303030303030303030303030000000f0000000776657273696f6e0000000003000000010000000f00000003786c6d000000001200000001d7928b72c2703ccfeaf7eb9ff4ef4d504a55a8b979fc9b450ea2c842b4d1ce61" };
const ADDRESS = { me: "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526", other: "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ", vault: "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3", mandate: "CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW", authority: "CADAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMSST", pool: "CACQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQLC2U" };
const TOKEN = { USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" };
const zero = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const version = (number: number, approved: boolean) => ({
  ...RULES, version: number, mode: "MIXED", members: [{ address: ADDRESS.me, userId: ada, approved: true }, { address: ADDRESS.other, userId: ravi, approved }],
  limits: { USDC: zero, XLM: zero }, pools: [], expensePayee: null, price: null, periodSeconds: 86_400, agent: "GAVM3LNRJGJIEZH3TTTRUPKOJ22DSYFUKSROZ432YGQQYUECZZ4CQUSR",
  approvalDeadline: at(-14 * DAY), expiresAt: at(-365 * DAY), agentExpiresAt: at(-365 * DAY), termsText: null, summary: "Members: 2", changes: null,
});
const coin = (asset: string, held: number, pooled: number) => ({ asset, heldAtoms: String(held), cashAtoms: String(held - pooled), reservedExitAtoms: asset === "USDC" ? "500000000" : "0", inPoolsAtoms: String(pooled) });
const coins = assets === "USDC" ? [coin("USDC", 12486500000, 4000000000)] : assets === "XLM" ? [coin("XLM", 40000000000, 0)]
  : [coin("USDC", 12486500000, 4000000000), coin("XLM", 40000000000, 0)];
// `?assets=NEW`: a group made to hold them whose contracts are not set up, seen by its maker.
if (assets === "NEW") localStorage.setItem(`sync.asset-setup:${GROUP}`, JSON.stringify({ mode: "MIXED" }));
const notStarted: [RegExp, () => Response][] = [[/asset-vault$/, () => json({ groupId: GROUP, status: "NOT_STARTED", newDepositsEnabled: true, mode: null, baseAsset: null,
  interfaceVersion: null, registryVersion: null, assets: [], founders: [], pricedDepositDeployed: false, contracts: [] })]];
const assetReplies: [RegExp, () => Response][] = !assets ? [] : assets === "NEW" ? notStarted : [
  [/asset-groups\/held$/, () => json({ groups: [{ groupId: GROUP, name: "Old flat", checked: true }] })],
  [/asset-vault$/, () => json({ groupId: GROUP, status: "READY", newDepositsEnabled: true, mode, baseAsset: assets === "XLM" ? "XLM" : "USDC", interfaceVersion: 1, registryVersion: 1,
    assets: coins.map((c) => ({ asset: c.asset, contract: TOKEN[c.asset as "USDC"] })), founders: [ADDRESS.me, ADDRESS.other], pricedDepositDeployed: false,
    contracts: [["vault", ADDRESS.vault], ["mandate", ADDRESS.mandate], ["authority", ADDRESS.authority]].map(([role, address]) => ({ role, address, wasmHash: HASH, transaction: null })) })],
  [/asset-vault\/balances$/, () => json({ groupId: GROUP, ledger: 6397674, mode, baseAsset: assets === "XLM" ? "XLM" : "USDC", totalShares: "12400000000", lockedShares: "0",
    assets: coins, positions: assets === "XLM" ? [] : [{ pool: ADDRESS.pool, asset: "USDC" }],
    me: { sharesAtoms: "4200000000", lockedSharesAtoms: "200000000", claim: { usdcAtoms: assets === "XLM" ? "0" : "4229300000", xlmAtoms: assets === "USDC" ? "0" : "13548000000" } },
    value: assets === "MIXED" ? { status: "OK", asset: "USDC", lowAtoms: "22000000000", highAtoms: "22800000000", prices: [{ source: "REFLECTOR", pair: "XLM/USD", contract: ADDRESS.authority, time: at(1) }] }
      : { status: "OK", asset: assets, lowAtoms: coins[0]!.heldAtoms, highAtoms: coins[0]!.heldAtoms, prices: [] } })],
  [/asset-vault\/terms$/, () => json({ vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true },
    active: { ...version(1, true), paused: false, agentRevoked: false, epoch: 0, activeSince: at(3 * DAY) }, proposal: version(2, false) })],
  [/asset-vault\/holders$/, () => json({ holders: [
    { address: ADDRESS.me, userId: ada, sharesAtoms: "4200000000", member: true, approved: true, payableAt: null },
    { address: ADDRESS.pool, userId: mei, sharesAtoms: "8200000000", member: false, approved: false, payableAt: at(-2 * DAY) }] })],
  [/asset-vault\/deposit-preview$/, () => json({ sharesAtoms: "1000000000", takes: { usdcAtoms: "1000000000", xlmAtoms: "3200000000" }, priced: false, band: null, valueAtoms: null, heldAtoms: null })],
  [/asset-vault\/exit-preview$/, () => json({ sharesAtoms: "4000000000", claim: { usdcAtoms: "4028000000", xlmAtoms: assets === "USDC" ? "0" : "12903000000" } })],
  [/asset-vault\/withdrawals$/, () => json({ withdrawals: [
    { requestId: "1a".repeat(32), member: ADDRESS.me, mine: true, state: "OPEN", reason: "MEMBER_UNWIND_NEEDED", sharesAtoms: "200000000", minUsdcAtoms: "190000000", minXlmAtoms: "0",
      deadline: at(-5 * DAY), amounts: [{ asset: coins[0]!.asset, status: "WAITING", atoms: "201000000" }], setAside: null, txHash: null, updatedAt: at(5) },
    { requestId: "2b".repeat(32), member: ADDRESS.me, mine: true, state: "PAID", reason: null, sharesAtoms: "100000000", minUsdcAtoms: "90000000", minXlmAtoms: "0",
      deadline: at(-DAY), amounts: [{ asset: coins[0]!.asset, status: "PAID", atoms: "100500000" }], setAside: null, txHash: tx("8"), updatedAt: at(300) }] })],
  [/groups\/[^/]+$/, () => json({ group: { id: GROUP, chainGroupId: HASH, name: "Lisbon trip fund", createdBy: ada }, members: [
    { userId: ada, displayName: "Ada Example", role: "CREATOR", smartAccount: ADDRESS.me },
    { userId: ravi, displayName: "Ravi Example", role: "MEMBER", smartAccount: ADDRESS.other },
    { userId: mei, displayName: "Mei Example", role: "MEMBER", smartAccount: ADDRESS.pool }] })],
];

const strategyReplies: [RegExp, () => Response][] = !location.search.includes("pages") ? [] : [
  [/in-kind$/, () => json({ vault: contract("D"), account: contract("A"), freeShares: "4200000000", lockedShares: "0", baseAtoms: "1250000000", refused: null, tokens: [
    { receipt: contract("F"), symbol: "bUSDC", decimals: 7, amountAtoms: "287000000", movable: true },
    { receipt: contract("K"), symbol: "PT-USDC", decimals: 7, amountAtoms: "100000000", movable: false }] })],
  [/events$/, () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(events.map((e) => `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`).join(""))) }))],
  [/strategies$/, () => json({ evidence: "LOCAL_UNIT", idleAtoms: "1250000000", totalAtoms: null, debtAtoms: "50000000", withdrawalsBlocked: true,
    debts: [{ contract: contract("F"), amountAtoms: "50000000", otherAsset: false }], unknownExposureAtoms: "400000000",
    shared: [{ name: "Blend USDC pool", valueAtoms: "1250000000", through: ["Blend lending pool", "DeFindex vault"] }], holdings: [
      holding({ id: "pt", name: "Spectra principal token", contract: contract("K"), kind: "FIXED", valueAtoms: null, rateBps: 640, maturity: now + 90 * 86400,
        developerLiquidity: true, priceProblem: "The price is out of date.", receipt: { symbol: "PT-USDC", decimals: 7 } }),
      holding({ id: "blend", name: "Blend lending pool", contract: contract("F"), kind: "VARIABLE", valueAtoms: "850000000", exitNowAtoms: "850000000" }),
      holding({ id: "dfx", name: "DeFindex vault", contract: contract("G"), kind: "VARIABLE", valueAtoms: "400000000", rateBps: null, exitNowAtoms: "400000000", receipt: { symbol: "dfUSDC", decimals: 7 } }),
    ] })],
  [/recurring-buys$/, () => json({ refused: null, offer: { venue: contract("H"), token: contract("J"), tokenSymbol: "XLM", tokenDecimals: 7, liquidity: "developer-controlled",
    maxAmountAtoms: "100000000", maxBudgetAtoms: "500000000", maxSlippageBps: 200, latestEndsAt: now + 60 * 86400, minPeriodSecs: 600 }, buys: [
    buy(1, "ACTIVE", 5, [slot(0, "FILLED", null, tx("a"), "210000000"), slot(1, "CLAIMED", null, null), slot(2, "FAILED", "PRICE_IMPACT", tx("b")), slot(3, "SKIPPED", "MISSED", null)], { nextOpensAt: now + 3600 }),
    buy(2, "PROPOSED", 4, [], { approvedBy: [ravi], spentAtoms: "0" }),
    buy(3, "STOPPED", 3, [slot(0, "FILLED", null, tx("c"), "205000000"), slot(1, "FILLED", null, tx("d"), "198000000")], { reason: "STOPPED_BY_MEMBER" }),
  ] })],
  [/market$/, () => json({ groupId: GROUP, snapshotId: HASH, quality: "OK", ageSeconds: 12, observations: [], rates: [
    { id: "blend-usdc", pool: contract("F"), evidence: "LOCAL_UNIT", developerLiquidity: false, quality: "OK", type: "APR", rateWad: "41000000000000000", ledger: 6397670, observedAt: at(1) },
    { id: "blend-xlm", pool: contract("M"), evidence: "LOCAL_UNIT", developerLiquidity: true, quality: "STALE", reason: "older than 300 seconds" }] })],
  [/agent\/runs$/, () => json({ runs: [
    { runId: id(7), groupId: GROUP, createdAt: at(30), planner: "example rules", verdict: "ALLOW", reasons: ["HIGHER_NET_YIELD"], summary: "", executionId: null, evidence: "LOCAL_UNIT",
      record: { planner: { kind: "DETERMINISTIC_RULES" } } },
    { runId: id(8), groupId: GROUP, createdAt: at(DAY), planner: "example rules", verdict: "HOLD", reasons: ["NO_POSITIVE_NET_RATE"], summary: "", executionId: null, evidence: "LOCAL_UNIT",
      record: { planner: { kind: "DETERMINISTIC_RULES" }, capabilities: [{ id: "paid-research", required: true, status: "UNAVAILABLE", reasons: ["NOT_CONFIGURED"] }] } }] })],
];

export const pageReplies: [RegExp, () => Response][] = [...assetReplies, ...strategyReplies];
