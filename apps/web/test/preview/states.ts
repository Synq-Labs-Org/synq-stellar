/**
 * EXAMPLE DATA for the browser preview only: the rare states of each screen, switched on with `?state=name,name`.
 * Everything here is made up; no server, no chain. The signing payloads below were computed once from made-up
 * calls, so that the review screen's own checks pass in the preview. They open nothing anywhere.
 */
import type { Mandate } from "@sync-stellar/schemas";
import { GROUP, HASH, OTHER, TX, contract, json, mandate, prepared, refusal } from "../helpers.ts";

const [ada, ravi, mei] = ["a", "b", "c"].map((c) => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`) as [string, string, string];
const at = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
export const states = new Set((new URLSearchParams(location.search).get("state") ?? "").split(",").filter(Boolean));
const on = (name: string): boolean => states.has(name);

/** The page reads the list first; what follows is the answer to "Compile". */
let asked = 0;
const signable = {"plain":{"invocation":{"contract":"CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ","function":"approve","args":[{"name":"member","type":"address","value":"CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"},{"name":"hash","type":"bytes32","value":"abababababababababababababababababababababababababababababababab"}],"subInvocations":[]},"signingPayload":"wo95YlbmCwRQOQvbsh-wqOwqvHbyGDAM4prY9LM48UQ","authorization":{"unsignedEntry":"AAAAAQAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAf/////////5AAATiAAAAAEAAAAAAAAAAQICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAAAAB2FwcHJvdmUAAAAAAgAAABIAAAABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEAAAANAAAAIKurq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urAAAAAA==","networkPassphrase":"Test SDF Network ; September 2015","contextRuleIds":[2]}},"nested":{"invocation":{"contract":"CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ","function":"approve","args":[{"name":"member","type":"address","value":"CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"},{"name":"hash","type":"bytes32","value":"abababababababababababababababababababababababababababababababab"}],"subInvocations":[{"contract":"CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3","function":"transfer","args":[{"name":"from","type":"address","value":"CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526"},{"name":"to","type":"address","value":"CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW"},{"name":"amount","type":"i128","value":"1000000000"}]}]},"signingPayload":"PU3cL_1ay8xC4WOZCK7ltbOdz7NFqp5EPQ30W-ZRCLM","authorization":{"unsignedEntry":"AAAAAQAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAf/////////5AAATiAAAAAEAAAAAAAAAAQICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAAAAB2FwcHJvdmUAAAAAAgAAABIAAAABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEAAAANAAAAIKurq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urAAAAAQAAAAAAAAABAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMAAAAIdHJhbnNmZXIAAAADAAAAEgAAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAABIAAAABBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQAAAAKAAAAAAAAAAAAAAAAO5rKAAAAAAA=","networkPassphrase":"Test SDF Network ; September 2015","contextRuleIds":[2,2]}}};

type Reply = [RegExp, () => Response | Promise<Response>];
const never = (): Promise<Response> => new Promise(() => {});
/** Every read but what draws the page's frame: the session, the groups, the group and its events. */
const EVERY_READ = /^(?!.*(auth\/session$|\/v1\/groups$|\/v1\/groups\/[^/]+$|\/events$))/;

const vault = (over: object = {}, quality = "OK") => () => json({ groupId: GROUP, quality, evidence: "LOCAL_UNIT", pending: [], confirmed: {
  ledger: 6397674, observedAt: at(0.2), navAtoms: "12486500000", liquidAtoms: "3120000000", reservedExitAtoms: "500000000",
  totalShares: "12400000000", myShares: "4200000000", myLockedShares: "0", ...over } });
const shares = (total: string | null, a: string, b: string, c: string) => () => json({ groupId: GROUP, evidence: "LOCAL_UNIT", totalShares: total,
  members: [{ userId: ada, shares: a }, { userId: ravi, shares: b }, { userId: mei, shares: c }] });
const strategies = (over: object) => () => json({ evidence: "LOCAL_UNIT", idleAtoms: "12486500000", totalAtoms: "12486500000", debtAtoms: "0", debts: [],
  withdrawalsBlocked: false, unknownExposureAtoms: "0", shared: [], holdings: [], ...over });

const version = (state: Mandate["state"], deadline = 86_400_000): Mandate => ({ ...mandate(Date.now() + deadline, state), id: HASH, version: 3 });
const mandates = (...list: Mandate[]): Reply => [/mandates$/, () => json({ mandates: list })];

/** A prepared approval the review screen accepts, then changed as the state asks. */
function approval(): Response {
  const which = on("review-subcalls") ? signable.nested : signable.plain;
  return json(prepared(Date.now() + (on("review-expired") ? -1000 : 240_000), {
    ...which as object, rpId: "localhost", allowCredentials: [{ type: "public-key", id: "AQI" }],
    summary: `Approve as ${contract("E")}\nMandate hash: ${HASH}\nLargest single action: 100.0000001 (1000000001 atoms at 7 decimals)`,
    ...(on("review-blocked") ? { networkId: "ff".repeat(32) } : {}),
  }));
}
const sent = (finality: "PENDING" | "FAILED") => () => json({ operationId: "33333333-3333-4333-8333-333333333333", groupId: GROUP,
  executionId: "44444444-4444-4444-8444-444444444444", transaction: finality === "PENDING"
    ? { finality, state: "SUBMITTED", txHash: TX } : { finality, state: "FAILED", txHash: TX } });

const stream = (events: object[]) => () => new Response(new ReadableStream({
  start: (c) => c.enqueue(new TextEncoder().encode(events.map((e) => `id: ${(e as { seq: string }).seq}\ndata: ${JSON.stringify(e)}\n\n`).join(""))) }));

const withdrawal = (requestId: string, reason: string | null, over: object = {}) => ({
  requestId, memberId: ada, mine: true, state: "OPEN", reason, estimatedAtoms: "500000000", setAsideAtoms: "0", payoutAtoms: null,
  unwindFrom: null, txHash: null, deadline: at(-6000), updatedAt: at(4), ...over });
const WITHDRAWALS = [
  withdrawal("20", "READY_TO_PAY"), withdrawal("19", "READY_TO_UNWIND", { setAsideAtoms: "200000000" }), withdrawal("18", "EXPIRED", { deadline: at(10) }),
  withdrawal("17", "MEMBER_SIGNATURE_NEEDED", { unwindFrom: contract("F") }), withdrawal("16", "POOL_ILLIQUID"), withdrawal("15", "CASH_HELD_FOR_OTHER_EXITS"),
  withdrawal("14", "BELOW_MIN_OUT"), withdrawal("13", "NOTHING_TO_PAY", { estimatedAtoms: "0" }), withdrawal("12", "VAULT_UNPRICED", { estimatedAtoms: null }),
  withdrawal("11", "TRANSACTION_UNRESOLVED"), withdrawal("10", "LAST_ATTEMPT_FAILED"), withdrawal("9", "READY_TO_SELL"),
  withdrawal("8", "SALE_SIGNATURE_NEEDED", { unwindFrom: contract("H") }), withdrawal("7", "SALE_UNAVAILABLE"), withdrawal("6", "SALE_UNKNOWN"),
  withdrawal("5", null), withdrawal("4", null, { state: "PAID", payoutAtoms: "100000000", txHash: TX }),
  withdrawal("3", null, { state: "PAID", txHash: TX }), withdrawal("2", null, { state: "CANCELLED" }), withdrawal("1", null, { state: "CLOSED" }),
];

const LONG = "Alexandra Konstantinopoulou-Vanderbilt";
const LONG_GROUP = "The Lisbon and Porto summer travelling fund";

const table: Record<string, Reply[]> = {
  loading: [[EVERY_READ, never]],
  error: [[EVERY_READ, () => refusal("INTERNAL", 500)]],
  unavailable: [[EVERY_READ, () => refusal("CAPABILITY_UNAVAILABLE", 503)]],
  "group-error": [[/\/v1\/groups\/[^/]+$/, () => refusal("INTERNAL", 500)]],
  reconnecting: [[/events$/, () => refusal("INTERNAL", 500)]],
  "no-contracts": [[/vault$|vault\/shares$|strategies$/, () => refusal("NOT_DEPLOYED", 409)], mandates()],
  "map-empty": [[/vault$/, vault({ navAtoms: "0", liquidAtoms: "0", reservedExitAtoms: "0", totalShares: "0", myShares: "0" })],
    [/vault\/shares$/, shares("0", "0", "0", "0")], [/strategies$/, strategies({ idleAtoms: "0", totalAtoms: "0" })], [/proposal$/, () => json({ proposal: null })]],
  "map-stale": [[/vault$/, vault({}, "STALE")]],
  "map-unpriced": [[/vault$/, vault({ navAtoms: null })], [/strategies$/, strategies({ idleAtoms: "3120000000", totalAtoms: null, withdrawalsBlocked: true, holdings: [
    { id: "pt", name: "Spectra principal token", contract: contract("K"), kind: "FIXED", valueAtoms: null, rateBps: 640, maturity: null, fees: null,
      exitNowAtoms: null, exitNote: "Exits at maturity.", receipt: { symbol: "PT-USDC", decimals: 7 }, developerLiquidity: true,
      priceProblem: "The price is out of date." }] })]],
  "vault-empty": [[/vault$/, vault({ navAtoms: "0", liquidAtoms: "0", reservedExitAtoms: "0", totalShares: "0", myShares: "0" })], [/redemptions$/, () => json({ redemptions: [] })],
    [/market$/, () => json({ groupId: GROUP, snapshotId: null, quality: "MISSING", ageSeconds: null, observations: [], rates: [] })]],
  "vault-unpriced": [[/vault$/, vault({ navAtoms: null })]],
  "vault-bad": [[/vault$/, vault({}, "DIVERGENT")]],
  "vault-unread": [[/vault$/, () => json({ groupId: GROUP, quality: "MISSING", evidence: "LOCAL_UNIT", confirmed: null, pending: [] })]],
  withdrawals: [[/redemptions$/, () => json({ redemptions: [...WITHDRAWALS].reverse() })]],
  "shares-missing": [[/vault\/shares$/, () => refusal("READ_UNAVAILABLE", 503)]],
  "shares-mismatch": [[/vault\/shares$/, shares("100", "90", "90", "90")]],
  "shares-unknown": [[/vault\/shares$/, shares(null, "4200000000", "3200000000", "5000000000")]],

  "mandate-none": [mandates()],
  "mandate-draft": [mandates(version("DRAFT"))],
  "mandate-approved": [mandates(version("APPROVED"))],
  "mandate-active": [mandates(version("ACTIVE"))],
  "mandate-paused": [mandates(version("PAUSED"))],
  "mandate-expired": [mandates(version("AWAITING_APPROVAL", -60_000))],
  conflicts: [[/groups\/[^/]+\/mandates$/, () => (asked++ ? json({ outcome: "CONFLICTS", conflicts: [
    { type: "MISSING_CONFIRMATION", members: [mei] },
    { type: "UNRESOLVED_FIELD", members: [ravi], field: "maxExitDays" },
    { type: "INCOMPATIBLE_VALUES", members: [ada, ravi], field: "minLiquidBps", values: [{ userId: ada, value: 8000 }, { userId: ravi, value: 1000 }] },
    { type: "PROTOCOL_NOT_OBSERVED", members: [ada], protocol: "soroswap", reason: "no pool read" }] }) : json({ mandates: [] }))]],
  "setup-new": [[/deployment$/, () => json({ status: "NOT_STARTED", mandate: null, authority: null, vault: null, asset: null, founders: [], contracts: [] })]],
  "setup-pending": [[/deployment$/, () => json({ status: "PENDING", mandate: contract("A"), authority: contract("B"), vault: null, asset: null, founders: [], contracts: [
    { role: "mandate", address: contract("A"), transaction: { finality: "CONFIRMED", state: "CONFIRMED", txHash: TX, ledger: 6397000 } },
    { role: "authority", address: contract("B"), transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX } }] })]],

  "review-failed": [[/signature$/, sent("FAILED")]],
  "review-sent": [[/signature$/, sent("PENDING")]],
  "review-sending": [[/signature$/, never]],
  "review-uncertain": [[/signature$/, () => refusal("INTERNAL", 500)]],
  "review-refused": [[/signature$/, () => refusal("QUOTA_EXCEEDED", 429)]],

  "no-deposits": [],
  "bridge-open": [[/capabilities$/, () => json({ capabilities: [{ capability: "funding.cctp", status: "ENABLED" }] })]],

  "strategies-empty": [[/strategies$/, strategies({})], [/recurring-buys$/, () => json({ offer: null, refused: "NO_MANDATE", buys: [] })],
    [/agent\/runs$/, () => json({ runs: [] })], [/proposal$/, () => json({ proposal: null })],
    [/market$/, () => json({ groupId: GROUP, snapshotId: null, quality: "MISSING", ageSeconds: null, observations: [], rates: [] })]],
  "activity-empty": [[/events$/, stream([])]],

  "no-groups": [[/\/v1\/groups$/, () => json({ groups: [] })]],
  "no-account": [[/\/v1\/account$/, () => json({ smartAccount: null, passkeys: [], deployment: null })]],
  "signin-fail": [[/auth\/challenge$/, () => refusal("AUTH_FAILED", 401)]],
  "signin-unsupported": [[/auth\/challenge$/, () => json({ challengeId: "33333333-3333-4333-8333-333333333333", publicKey: { challenge: "AQI" }, expiresAt: at(-5) })]],
  "session-error": [[/auth\/session$/, () => refusal("INTERNAL", 500)]],
  "session-loading": [[/auth\/session$/, never]],
  "long-names": [
    [/\/v1\/groups$/, () => json({ groups: [{ id: GROUP, chainGroupId: HASH, name: LONG_GROUP, createdBy: ada }, { id: OTHER, chainGroupId: HASH, name: "Studio savings", createdBy: ada }] })],
    [/\/v1\/groups\/[^/]+$/, () => json({ group: { id: GROUP, chainGroupId: HASH, name: LONG_GROUP, createdBy: ada }, members: [
      { userId: ada, displayName: "Ada Example", role: "CREATOR", smartAccount: contract("A") },
      { userId: ravi, displayName: LONG, role: "MEMBER", smartAccount: contract("B") },
      { userId: mei, displayName: "Maximiliana Featherstonehaugh", role: "MEMBER", smartAccount: null }] })]],
};

export const stateReplies: Reply[] = [
  ...[...states].flatMap((name) => table[name] ?? []),
  // Signing states need a mandate open for approval and an operation the review accepts.
  ...([...states].some((s) => s.startsWith("review-")) ? [mandates(version("AWAITING_APPROVAL")), [/approval$/, approval] as Reply] : []),
];

/** What the preview must change in the browser itself for a state. */
export function prepareBrowser(): void {
  if (on("signin-unsupported")) Object.defineProperty(window, "PublicKeyCredential", { value: undefined, configurable: true });
  // A made-up passkey answer, so that the screens after signing can be looked at. Nothing is signed.
  else if ([...states].some((s) => s.startsWith("review-"))) {
    const bytes = new Uint8Array([1, 2]).buffer;
    navigator.credentials.get = async () => ({ rawId: bytes, response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes } }) as unknown as Credential;
  }
  sessionStorage.clear();
  if (on("signed")) {
    const operation = (operationId: string, kind: string, transaction: unknown) =>
      ({ operationId, groupId: GROUP, kind, subject: null, executionId: null, transaction, at: at(2) });
    sessionStorage.setItem("sync.operations", JSON.stringify([
      operation("a", "REDEEM_REQUEST", null), operation("b", "DEPOSIT", { finality: "PENDING", state: "SUBMITTED", txHash: TX })]));
  }
}
