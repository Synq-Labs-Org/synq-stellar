/**
 * EXAMPLE DATA for the browser preview of a group's page and its orbit, over the app preview's own replies: nothing here
 * is real. Open /test/preview/orbit.html, with `?orbit=` for other shapes: calm, six, many, asset, asset-usdc, gone (no access).
 * `?state=` still works (states.ts).
 */
import { GROUP, contract, json, refusal } from "../helpers.ts";

await import("./main.tsx");

const shapes = new Set((new URLSearchParams(location.search).get("orbit") ?? "").split(",").filter(Boolean));
const at = new Date(Date.now() - 30 * 60_000).toISOString();
type Reply = [RegExp, () => Response];

const holding = (id: string, name: string, c: string, value: string, over: object = {}) => ({
  id, name, contract: contract(c), kind: "VARIABLE", valueAtoms: value, rateBps: 410, maturity: null, fees: null, exitNowAtoms: null,
  exitNote: "Exits while the pool has cash.", receipt: null, developerLiquidity: false, ...over,
});
const strategies = (holdings: ReturnType<typeof holding>[], idle: string) => () => {
  const total = holdings.reduce((sum, h) => sum + BigInt(h.valueAtoms), BigInt(idle));
  return json({ evidence: "LOCAL_UNIT", idleAtoms: idle, totalAtoms: String(total), debtAtoms: "0", debts: [], withdrawalsBlocked: false,
    unknownExposureAtoms: "0", shared: [], holdings });
};
const vaultOf = (nav: string, liquid: string) => () => json({ groupId: GROUP, quality: "OK", evidence: "LOCAL_UNIT", pending: [], confirmed: {
  ledger: 6397674, observedAt: at, navAtoms: nav, liquidAtoms: liquid, reservedExitAtoms: "0", totalShares: "12400000000", myShares: "4200000000", myLockedShares: "0" } });

const move = (strategy: string, c: string, amountAtoms: string) => ({ action: "ENTER", pool: contract(c), strategy, amountAtoms, developerLiquidity: true });
const proposalOf = (...moves: ReturnType<typeof move>[]) => () => json({ proposal: {
  runId: "example-run", createdAt: at, evidence: "LOCAL_UNIT", state: "PROPOSED", reasons: ["HIGHER_NET_YIELD"], moves } });

const calm: Reply[] = [
  [/vault$/, vaultOf("12486500000", "3120000000")],
  [/recurring-buys$/, () => json({ offer: null, refused: null, buys: [] })],
  [/redemptions$/, () => json({ redemptions: [] })],
  [/proposal$/, proposalOf(move("Spectra", "K", "1000000000"))],
];
const five = [
  holding("blend", "Blend USDC pool", "F", "6000000000", { rateBps: 800 }),
  holding("defindex", "DeFindex vault", "G", "3366500000", { developerLiquidity: true }),
  holding("pt", "Spectra principal token", "K", "1500000000", { kind: "FIXED", rateBps: 640, developerLiquidity: true }),
  holding("soro", "Soroswap XLM and USDC pair", "M", "900000000", { kind: "SPOT", rateBps: null }),
  holding("aqua", "Aquarius pool", "N", "450000000", { rateBps: 120 }),
];
const six: Reply[] = [
  [/strategies$/, strategies(five, "3120000000")],
  [/vault$/, vaultOf("15336500000", "3120000000")],
  [/proposal$/, proposalOf(move("Spectra", "K", "1000000000"), move("Blend USDC pool", "F", "500000000"))],
];
const many: Reply[] = [
  [/strategies$/, strategies([...five, holding("h6", "Phoenix pool", "P", "300000000"), holding("h7", "Upshift vault", "Q", "200000000")], "3120000000")],
  [/vault$/, vaultOf("15836500000", "3120000000")],
];

const assetGroup = (mode: "MIXED" | "USDC"): Reply[] => [
  [/asset-vault$/, () => json({ groupId: GROUP, status: "READY", newDepositsEnabled: true, mode, baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1,
    assets: [], founders: [], pricedDepositDeployed: false, contracts: [] })],
  [/balances$/, () => json({ groupId: GROUP, ledger: 1234, mode, baseAsset: "USDC", totalShares: "1000000000", lockedShares: "0",
    assets: [
      { asset: "USDC", heldAtoms: "1000000000", cashAtoms: "600000000", reservedExitAtoms: "20000000", inPoolsAtoms: "400000000" },
      ...(mode === "MIXED" ? [{ asset: "XLM", heldAtoms: "4000000000", cashAtoms: "4000000000", reservedExitAtoms: "0", inPoolsAtoms: "0" }] : []),
    ],
    positions: [], me: { sharesAtoms: "100000000", lockedSharesAtoms: "0", claim: { usdcAtoms: "100000000", xlmAtoms: mode === "MIXED" ? "400000000" : "0" } },
    value: { status: "OK", asset: "USDC", lowAtoms: "2000000000", highAtoms: "2100000000", prices: [] } })],
  [/terms$/, () => json({ vault: { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true }, active: null, proposal: null })],
  [/holders$/, () => json({ holders: [] })],
  [/withdrawals$/, () => json({ withdrawals: [] })],
];

const over: Reply[] = [
  ...(shapes.has("gone") ? [[/groups\/[^/]+$/, () => refusal("GROUP_NOT_FOUND", 404)] as Reply] : []),
  ...(shapes.has("six") ? six : []), ...(shapes.has("many") ? many : []), ...(shapes.has("calm") ? calm : []),
  ...(shapes.has("asset") ? assetGroup("MIXED") : []), ...(shapes.has("asset-usdc") ? assetGroup("USDC") : []),
];
// The calm example stands for the group whose orb is the halo one, to hold against the design's own picture. The app
// preview knows its group by another id, so the two are swapped on the way out and back.
const HALO = "11111111-1111-4111-8111-111111111115";
const halo = shapes.has("calm");

const inner = window.fetch;
window.fetch = async (input, init) => {
  const url = halo ? String(input).replaceAll(HALO, GROUP) : String(input);
  const path = new URL(url, location.origin).pathname;
  const reply = over.find(([pattern]) => pattern.test(path))?.[1]() ?? await inner(url, init);
  if (!halo) return reply;
  // Piece by piece: the event stream stays open, so it cannot be read to its end first.
  const swap = new TransformStream<string, string>({ transform: (piece, out) => out.enqueue(piece.replaceAll(GROUP, HALO)) });
  const body = reply.body?.pipeThrough(new TextDecoderStream()).pipeThrough(swap).pipeThrough(new TextEncoderStream()) ?? null;
  return new Response(body, { status: reply.status, headers: reply.headers });
};
if (halo) location.hash = location.hash.replace(GROUP, HALO);
