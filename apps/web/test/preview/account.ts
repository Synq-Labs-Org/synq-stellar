/**
 * EXAMPLE DATA for the browser preview only: the account page in each state, chosen with `?pk=`. Nothing here is real,
 * and the passkeys of this browser are replaced by a stand-in that signs nothing.
 */
import { TESTNET_NETWORK_ID } from "../../src/lib/network.ts";
import { TX, contract, json } from "../helpers.ts";

const state = new URLSearchParams(location.search).get("pk");
const id = (n: number): string => btoa(String.fromCharCode(...new Array(16).fill(n))).replace(/=+$/, "");
const key = (n: number): string => btoa(String.fromCharCode(4, ...new Array(64).fill(n))).replace(/=+$/, "");
const passkey = (n: number, ruleId: number | null, over: object = {}) => ({
  credentialId: id(n), role: n === 1 ? "OWNER" : "RECOVERY", kind: "PLATFORM", active: ruleId !== null, publicKey: key(n), ruleId,
  removed: false, current: n === 1, addable: ruleId === null, ...over,
});
const change = (kind: string, finality: string, over: object = {}) => ({
  operationId: "33333333-3333-4333-8333-333333333333", executionId: "44444444-4444-4444-8444-444444444444", kind, passkeyId: id(kind === "ADD_PASSKEY" ? 3 : 1),
  signerCredentialId: id(2), transaction: { state: finality === "CONFIRMED" ? "CONFIRMED" : finality, finality, txHash: TX, ...(finality === "CONFIRMED" ? { ledger: 6397600 } : {}) },
  settledFromChain: null, cannotSettle: false, ...over,
});
const one = [passkey(1, 0)], two = [passkey(1, 0), passkey(2, 1)], waiting = [passkey(1, 0), passkey(3, null)];
const lists: Record<string, [object[], object | null]> = {
  one: [one, null], two: [two, null], waiting: [waiting, null], adding: [one, null], review: [waiting, null], replace1: [two, null],
  replace2: [[...two, passkey(3, 2)], change("ADD_PASSKEY", "CONFIRMED")], unsettled: [waiting, change("ADD_PASSKEY", "UNKNOWN")],
  cannot: [waiting, change("ADD_PASSKEY", "UNKNOWN", { cannotSettle: true })], busy: [waiting, null], refused: [waiting, null],
  removed: [[passkey(1, null, { removed: true, addable: false, current: false }), passkey(2, 1, { current: true }), passkey(3, null, { addable: false })], change("REMOVE_PASSKEY", "CONFIRMED")],
  failed: [[...two, passkey(3, 2)], change("REMOVE_PASSKEY", "FAILED")], settled: [waiting, change("ADD_PASSKEY", "UNKNOWN", { settledFromChain: "NOT_APPLIED" })],
};
const refused = (code: string, field: string, status: number) => () => json({ error: { code, requestId: "example", field } }, status);
const operation = () => json({
  operationId: "33333333-3333-4333-8333-333333333333", kind: "ADD_PASSKEY", networkId: TESTNET_NETWORK_ID, contract: contract("A"), function: "add_context_rule",
  summary: `Add passkey ${id(3).slice(0, 8)} (recovery) to smart account ${contract("A")}, signed by passkey ${id(1).slice(0, 8)}`,
  credentialId: id(1), signingPayload: "ZXhhbXBsZQ", publicKey: {}, expiresAt: new Date(Date.now() + 120_000).toISOString(), rpId: "localhost",
  allowCredentials: [{ type: "public-key", id: id(1) }],
  authorization: { unsignedEntry: "AAAA", networkPassphrase: "Test SDF Network ; September 2015", contextRuleIds: [0] },
});

if (state) {
  const bytes = () => new Uint8Array(16).fill(3).buffer;
  const credential = async () => ({ rawId: bytes(), response: { clientDataJSON: bytes(), attestationObject: bytes(), authenticatorData: bytes(), signature: bytes() } });
  Object.defineProperty(navigator, "credentials", { value: { create: credential, get: credential } });
}

const day = 86_400_000;
const when = (days: number): string => new Date(Date.now() + days * day).toISOString();
/** The security page: ways to sign in and open sessions, all made up. */
const securityReplies: [RegExp, () => Response][] = [
  [/\/me\/login-methods$/, () => json({ email: { id: "11111111-1111-4111-8111-111111111111", masked: "a•••@example.test", verifiedAt: when(-20) },
    wallets: [{ id: "22222222-1111-4111-8111-222222222222", address: `G${"A".repeat(55)}`, verifiedAt: when(-4) }], passkeys: 2, confirmWith: ["PASSKEY"] })],
  [/\/me\/sessions$/, () => json({ sessions: [
    { id: "33333333-1111-4111-8111-333333333333", method: "PASSKEY", platform: "Chrome on macOS", createdAt: when(-1), expiresAt: when(6), current: true },
    { id: "44444444-1111-4111-8111-444444444444", method: "EMAIL", platform: null, createdAt: when(-9), expiresAt: when(1), current: false }] })],
];

export const accountReplies: [RegExp, () => Response][] = [...securityReplies, ...(state ? [
  [/\/account\/passkeys\/challenge$/, () => json({ challengeId: "33333333-3333-4333-8333-333333333333", expiresAt: new Date(Date.now() + 300_000).toISOString(),
    publicKey: { challenge: "AAAA", user: { id: "AAAA", name: "Example", displayName: "Example" }, excludeCredentials: [] } })],
  [/\/account\/passkeys$/, () => json({ smartAccount: contract("A"), passkeys: lists[state]![0], change: lists[state]![1] })],
  [/\/account\/recovery$/, state === "busy" ? refused("RATE_LIMITED", "PASSKEY_SERVER_BUSY", 429)
    : state === "refused" ? refused("REQUEST_INVALID", "PASSKEY_CHANGE_UNRESOLVED", 400) : operation],
] satisfies [RegExp, () => Response][] : [])];
