/**
 * The whole app over EXAMPLE DATA: every name, amount, address and transaction below is made up, for looking at it in a browser. Never part of the app build; no server, no chain.
 * `?signin` shows the sign-in page; `?state=` shows rare states (states.ts). Run `pnpm --filter @sync-stellar/web dev` and open /test/preview/index.html.
 */
import "@fontsource-variable/geist";
import "../../src/styles.css";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App.tsx";
import { accountReplies } from "./account.ts";
import { businessReplies } from "./business.ts";
import { GROUP, HASH, OTHER, TX, contract, json, mandate, prepared, refusal } from "../helpers.ts";
import { decisionReplies } from "./decisions.ts";
import { proposal, runs } from "./examples.ts";
import { followed, moneyReplies } from "./money.ts";
import { onboardingReplies, onboardingRoute } from "./onboarding.ts";
import { ownMoneyReplies, prepareOwnMoney } from "./own-money.ts";
import { pageReplies } from "./pages.ts";
import { shellReplies } from "./shell.ts";
import { peopleReplies } from "./people.ts";
import { prepareBrowser, stateReplies, states } from "./states.ts";

const [ada, ravi, mei] = ["a", "b", "c"].map((c) => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`) as [string, string, string];
const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const group = (id: string, name: string) => ({ id, chainGroupId: HASH, name, createdBy: ada });
const transaction = (state: string, finality: string) => ({ state, finality, txHash: TX });

const events = ([
  [ada, "MEMBER_JOINED", {}, 300],
  [ada, "MESSAGE", { text: "Morning! I'd like us to park the trip money somewhere sensible until June." }, 290],
  [ravi, "MESSAGE", { text: "Same. Nothing risky, and I need to be able to get out within a week." }, 284],
  [mei, "MESSAGE", { text: "Keep at least 20% in cash please." }, 280],
  [ravi, "PREFERENCES_CONFIRMED", {}, 240],
  [ada, "MANDATE_ACTIVE", {}, 180],
  [mei, "SHARES_CREDITED", { intentId: HASH, memberId: mei, amountAtoms: "5000000000", shares: "5000000000", txHash: TX }, 120],
  [ravi, "FUNDING_STATE", { intentId: HASH, memberId: ravi, state: "SOURCE_CONFIRMED", amountAtoms: "2500000000" }, 20],
  [ada, "MESSAGE", { text: "Mei's 500 is in. Ravi, yours is on its way." }, 12],
  [ada, "TX_STATE", { executionId: "44444444-4444-4444-8444-444444444444", action: "ENTER", transaction: TX, state: "CONFIRMED", finality: "CONFIRMED", txHash: TX, ledger: 6397600 }, 8],
  [ada, "TX_STATE", { executionId: "55555555-5555-4555-8555-555555555555", action: "AGENT_EXECUTE", transaction: "ef".repeat(32), state: "UNKNOWN", finality: "UNKNOWN", txHash: "ef".repeat(32), ledger: null }, 3],
] as const).map(([actor, kind, payload, ago], i) => ({
  schemaVersion: 1, id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, groupId: GROUP, seq: String(i + 1), actor, kind,
  occurredAt: at(ago), correlationId: null, visibility: "GROUP", payload,
}));

// Example replies. All are labelled LOCAL_UNIT, so the screens announce them as example data.
const replies: [RegExp, () => Response | Promise<Response>][] = [
  ...shellReplies,
  ...onboardingReplies,
  ...(await businessReplies()),
  ...ownMoneyReplies,
  ...peopleReplies,
  ...stateReplies,
  ...accountReplies,
  ...moneyReplies,
  ...decisionReplies,
  ...pageReplies,
  [/\/v1\/account$/, () => json({ smartAccount: contract("A"), passkeys: [], deployment: null })],
  [/vault\/shares$/, () => json({ groupId: GROUP, evidence: "LOCAL_UNIT", totalShares: "12400000000", members: [
    { userId: ada, shares: "4200000000" }, { userId: ravi, shares: "3200000000" }, { userId: mei, shares: "5000000000" }] })],
  [/strategies$/, () => json({ evidence: "LOCAL_UNIT", idleAtoms: "3120000000", totalAtoms: "12486500000", debtAtoms: "0", debts: [],
    withdrawalsBlocked: false, unknownExposureAtoms: "0", shared: [], holdings: [
      { id: "blend", name: "Blend USDC pool", contract: contract("F"), kind: "VARIABLE", valueAtoms: "6000000000", rateBps: 800, maturity: null, fees: null,
        exitNowAtoms: "6000000000", exitNote: "Exits while the pool has cash.", receipt: { symbol: "bUSDC", decimals: 7 }, developerLiquidity: false },
      { id: "defindex", name: "DeFindex vault", contract: contract("G"), kind: "VARIABLE", valueAtoms: "3366500000", rateBps: 410, maturity: null, fees: null,
        exitNowAtoms: null, exitNote: "Exits when the vault has cash.", receipt: { symbol: "dfUSDC", decimals: 7 }, developerLiquidity: true }] })],
  [/proposal$/, () => json({ proposal })],
  [/recurring-buys$/, () => json({ offer: null, refused: null, buys: [{ id: "66666666-6666-4666-8666-666666666666", groupId: GROUP, termsHash: HASH,
    status: "PROPOSED", reason: null, proposedBy: ravi, createdAt: at(60), approvedBy: [ravi], spentAtoms: "0", nextOpensAt: null, history: [],
    terms: { version: 1, id: "66666666-6666-4666-8666-666666666666", groupId: GROUP, networkId: HASH, vault: contract("D"), mandateHash: HASH, epoch: 0,
      venue: contract("H"), venueWasmHash: HASH, token: contract("J"), tokenSymbol: "XLM", tokenDecimals: 7, liquidity: "developer-controlled",
      amountPerPurchaseAtoms: "50000000", periodSecs: 86400, purchases: 10, budgetAtoms: "500000000", maxSlippageBps: 200,
      endsAt: Math.floor(Date.now() / 1000) + 30 * 86400, members: [ada, ravi, mei] } }] })],
  [/auth\/session$/, () => (location.search.includes("signin") ? refusal("UNAUTHENTICATED", 401) : json({ user: { id: ada, displayName: "Ada Example" }, expiresAt: at(-600) }))],
  [/groups$/, () => json({ groups: [group(GROUP, "Lisbon trip fund"), group(OTHER, "Studio savings")] })],
  [/groups\/[^/]+$/, () => json({ group: group(GROUP, "Lisbon trip fund"), members: [
    { userId: ada, displayName: "Ada Example", role: "CREATOR", smartAccount: contract("A") },
    { userId: ravi, displayName: "Ravi Example", role: "MEMBER", smartAccount: contract("B") },
    { userId: mei, displayName: "Mei Example", role: "MEMBER", smartAccount: null }] })],
  [/events$/, () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(events.map((e) => `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`).join(""))) }))],
  [/vault$/, () => json({ groupId: GROUP, quality: "OK", evidence: "LOCAL_UNIT", pending: [transaction("SUBMITTED", "PENDING")], confirmed: {
    ledger: 6397674, observedAt: at(0.2), navAtoms: "12486500000", liquidAtoms: "3120000000", reservedExitAtoms: "500000000",
    totalShares: "12400000000", myShares: "4200000000", myLockedShares: "0" } })],
  [/market$/, () => json({ groupId: GROUP, snapshotId: HASH, quality: "OK", ageSeconds: 12, observations: [
    { source: "Reflector", pair: "USDC/USD", evidence: "LOCAL_UNIT", developerLiquidity: false, quality: "OK", priceAtoms: "9998000", decimals: 7, ledger: 6397670, observedAt: at(0.2) },
    { source: "Chainlink", pair: "USDC/USD", evidence: "LOCAL_UNIT", developerLiquidity: false, quality: "STALE", reason: "older than 300 seconds" }], rates: [
    { id: "blend-usdc", pool: contract("F"), evidence: "LOCAL_UNIT", developerLiquidity: false, quality: "OK", type: "APR", rateWad: "80000000000000000", ledger: 6397670, observedAt: at(0.2) }] })],
  [/redemptions$/, () => json({ redemptions: [{ requestId: "6", memberId: ravi, mine: false, state: "PAID", reason: null, estimatedAtoms: "200000000",
    setAsideAtoms: "0", payoutAtoms: "200150000", unwindFrom: null, txHash: TX, deadline: at(-3000), updatedAt: at(500) }, { requestId: "7", memberId: ada, mine: true, state: "OPEN", reason: "MEMBER_SIGNATURE_NEEDED", estimatedAtoms: "500000000",
    setAsideAtoms: "0", payoutAtoms: null, unwindFrom: null, txHash: null, deadline: at(-6000), updatedAt: at(4) }] })],
  [/mandates$/, () => json({ mandates: [mandate(Date.now() + 86_400_000)] })],
  [/deployment$/, () => json({ status: "READY", mandate: contract("A"), authority: contract("B"), vault: contract("D"), asset: contract("E"), founders: [], contracts: [] })],
  [/agent\/runs$/, () => json({ runs })],
  [/preferences$/, () => json({ preference: null })],
  [/approval$/, () => json(prepared(Date.now() + 240_000))],
  [/capabilities$/, () => json({ capabilities: [["invoices", "ENABLED"], ["Funding", "ENABLED"], ["Agent", "ENABLED"], ["funding.cctp", "BLOCKED_PROVIDER"]].map(([capability, status]) => ({ capability, status })) })],
  [/healthz$/, () => json({ status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" } })],
];
localStorage.setItem(`sync.intents.${ada}.${GROUP}`, JSON.stringify(states.has("no-deposits") ? [] : followed));
prepareBrowser();
prepareOwnMoney();
window.fetch = async (input) => {
  Object.assign(window, { asked: String(input) });
  const path = new URL(String(input), location.origin).pathname;
  return replies.find(([pattern]) => pattern.test(path))?.[1]() ?? refusal("CAPABILITY_UNAVAILABLE", 503);
};
const forcedRoute = onboardingRoute();
if (forcedRoute) location.hash = forcedRoute;
else if (!location.hash) location.hash = `#/g/${GROUP}/chat`;
createRoot(document.getElementById("root")!).render(<App />);
