/**
 * LOCAL_UNIT. What the screen tests of groups that hold USDC, XLM or both share: a stubbed server, a simulated passkey
 * and real XDR from asset-groups-fixtures.ts, so that the check before signing runs as it does in the browser. A test
 * file that uses it mocks the ledger package and sets Node's byte arrays itself: both must happen before any import.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { assetOperationSchema, type AssetGroupDto, type AssetOperation } from "@sync-stellar/schemas";
import { setAssetPins, type Payload } from "../src/lib/asset-groups-check.ts";
import { NODE_URL } from "../src/lib/chain-read.ts";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { clearOperations } from "../src/lib/operations.ts";
import { setAgentPublicKey, TOKENS } from "../src/lib/pins.ts";
import { AssetGroupPage, type Part } from "../src/views/asset-groups/Page.tsx";
import {
  address, assetNodeEntries, bytes, HOLDER, i128, MANDATE, MEMBER, NOW, OTHER_CONTRACT, payloadOf, PINS, POOL, SECONDS, treeOf, VAULT, type Tree,
} from "./asset-groups-fixtures.ts";
import { createHash } from "node:crypto";
import { AGENT, firstParams, proposal } from "./asset-groups-terms-fixtures.ts";
import { GROUP, json, refusal } from "./helpers.ts";

const ME = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BO = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";
const OP = "44".repeat(32);
const RULES = "33".repeat(32);
const HASH = "55".repeat(32);
const at = (seconds: number): string => new Date((SECONDS + seconds) * 1000).toISOString();
const people = [{ userId: ME, displayName: "Ada", smartAccount: MEMBER }, { userId: BO, displayName: "Bo", smartAccount: HOLDER }];
const names = (id: string): string => people.find((p) => p.userId === id)?.displayName ?? "Unknown";

const group = (over: Partial<AssetGroupDto> = {}): AssetGroupDto => ({
  groupId: GROUP, status: "READY", newDepositsEnabled: true, mode: "MIXED", baseAsset: "USDC", interfaceVersion: 1, registryVersion: 1,
  assets: [{ asset: "USDC", contract: TOKENS.USDC }, { asset: "XLM", contract: TOKENS.XLM }], founders: [MEMBER, HOLDER], pricedDepositDeployed: false,
  contracts: [
    { role: "vault", address: VAULT, wasmHash: PINS.vaultCode, transaction: null },
    { role: "mandate", address: MANDATE, wasmHash: PINS.mandateCode, transaction: null },
    { role: "authority", address: OTHER_CONTRACT, wasmHash: PINS.authorityCode, transaction: null },
  ], ...over,
});
const balances = () => ({
  groupId: GROUP, ledger: 1234, mode: "MIXED", baseAsset: "USDC", totalShares: "1000000000", lockedShares: "0",
  assets: [
    { asset: "USDC", heldAtoms: "1000000000", cashAtoms: "600000000", reservedExitAtoms: "0", inPoolsAtoms: "400000000" },
    { asset: "XLM", heldAtoms: "4000000000", cashAtoms: "4000000000", reservedExitAtoms: "0", inPoolsAtoms: "0" },
  ],
  positions: [{ pool: POOL, asset: "USDC" }],
  me: { sharesAtoms: "100000000", lockedSharesAtoms: "0", claim: { usdcAtoms: "100000000", xlmAtoms: "400000000" } },
  value: { status: "OK", asset: "USDC", lowAtoms: "2000000000", highAtoms: "2100000000", prices: [{ source: "REFLECTOR", pair: "XLM/USD", contract: OTHER_CONTRACT, time: at(-30) }] },
});
const limits = { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const priceShown = {
  pricedDeposit: false, haircutBps: 200, maxDivergenceBps: 200, minRate: "1", maxRate: "100000000", op: { bps: 200, amountAtoms: "1" },
  member: { bps: 300, amountAtoms: "1" }, period: { bps: 500, amountAtoms: "1" }, lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
};
/** A stored version: its bytes, their hash, and the server's readable reading of the same. */
function version(number: number, over: Record<string, unknown> = {}, bytesOver: Parameters<typeof firstParams>[0] = {}) {
  const xdrBytes = Buffer.from(firstParams({ version: BigInt(number), ...bytesOver }).toXdr());
  return {
    hash: createHash("sha256").update(xdrBytes).digest("hex"), paramsXdr: xdrBytes.toString("hex"), version: number, mode: "MIXED" as const,
    members: [{ address: MEMBER, userId: ME, approved: true }, { address: HOLDER, userId: BO, approved: true }],
    limits: { USDC: limits, XLM: limits }, pools: [], expensePayee: null, price: priceShown, periodSeconds: 86_400, agent: AGENT,
    approvalDeadline: at(14 * 86_400), expiresAt: at(365 * 86_400), agentExpiresAt: at(365 * 86_400), termsText: null, summary: "Members: 2", changes: null, ...over,
  };
}
const active = { ...version(1), paused: false, agentRevoked: false, epoch: 1, activeSince: at(-86_400) };

type Consent = AssetOperation["consent"];
const nothing: Consent = {
  signatureExpirationLedger: 2000, deadline: null, operationId: null, amounts: null, maxAmounts: null, sharesAtoms: null,
  minSharesAtoms: null, minAmounts: null, rulesHash: null, allowPriced: null,
};
function operation(kind: AssetOperation["kind"], tree: Tree, consent: Partial<Consent> = {}, over: Partial<AssetOperation> = {}): AssetOperation {
  const made: Payload = payloadOf(tree);
  return assetOperationSchema.parse({
    operationId: "33333333-3333-4333-8333-333333333333", kind, groupId: GROUP, networkId: TESTNET_NETWORK_ID,
    invocation: { contract: tree.contract, function: tree.fn, args: [], subInvocations: [] }, summary: "Server words",
    signingPayload: made.challenge, expiresAt: made.expiresAt, rpId: "localhost", credentialId: "AQID",
    allowCredentials: [{ type: "public-key", id: "AQID" }],
    authorization: { unsignedEntry: made.unsignedEntry, contextRuleIds: made.contextRuleIds, networkPassphrase: made.networkPassphrase },
    consent: { ...nothing, ...consent }, terms: null, ...over,
  });
}

/** The price sources and switch of a one-coin vault, as the server reads them. */
const SOURCES = { pricedDepositSwitch: false, priceSources: [], matchesRegistry: true };

const asked: { method: string; path: string; body: unknown; headers?: unknown }[] = [];
const replies: [string, RegExp, () => Response | Promise<Response>][] = [];
const on = (method: string, path: RegExp, reply: () => Response | Promise<Response>) => replies.unshift([method, path, reply]);
const posted = (path: RegExp) => asked.filter((a) => a.method === "POST" && path.test(a.path));
const passkey = vi.fn();
const ledger: { finality: "PENDING" | "CONFIRMED" } = { finality: "PENDING" };
const transaction = () => (ledger.finality === "CONFIRMED" ? { finality: ledger.finality, state: "CONFIRMED", txHash: HASH, ledger: 9 } : { finality: ledger.finality, state: "SUBMITTED", txHash: HASH });
const sent = { operationId: "33333333-3333-4333-8333-333333333333", groupId: GROUP, executionId: "77777777-7777-4777-8777-777777777777" };

/** The stubbed server and the simulated passkey, around each test of the file that calls this. */
function useScreens(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    setAssetPins(PINS);
    setAgentPublicKey(AGENT);
    ledger.finality = "PENDING";
    asked.length = 0;
    replies.length = 0;
    on("GET", /\/balances$/, () => json(balances()));
    // The calls in these fixtures are bound to RULES, so the listed version carries that reference.
    on("GET", /\/terms$/, () => json({ vault: SOURCES, active: { ...active, hash: RULES }, proposal: null }));
    on("GET", /\/holders$/, () => json({ holders: [{ address: MEMBER, userId: ME, sharesAtoms: "100000000", member: true, approved: true, payableAt: null }] }));
    on("GET", /\/withdrawals$/, () => json({ withdrawals: [] }));
    on("GET", /\/exit-preview/, () => json({ sharesAtoms: "100000000", claim: { usdcAtoms: "2", xlmAtoms: "3" } }));
    on("GET", /\/deposit-preview/, () => json({ sharesAtoms: "492462312", takes: { usdcAtoms: "500000000", xlmAtoms: "1900000000" }, priced: false, band: null, valueAtoms: null, heldAtoms: null }));
    on("POST", /\/signature$/, () => json({ ...sent, transaction: transaction() }));
    on("GET", /\/executions\//, () => json({ ...sent, kind: "X", transaction: transaction(), denialCode: null, effect: null, updatedAt: at(0) }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (url === NODE_URL) {
        const found = replies.find(([m, path]) => m === method && path.test(url));
        return found ? found[2]() : json(assetNodeEntries());
      }
      asked.push({ method, path: url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers });
      const found = replies.find(([m, path]) => m === method && path.test(url));
      return found ? found[2]() : refusal("NOT_FOUND", 404);
    }));
    passkey.mockReset();
    passkey.mockResolvedValue({ rawId: new Uint8Array([1, 2, 3]).buffer, response: { clientDataJSON: new ArrayBuffer(1), authenticatorData: new ArrayBuffer(1), signature: new ArrayBuffer(1) } });
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(navigator, "credentials", { configurable: true, value: { get: passkey } });
  });
  afterEach(() => {
    cleanup();
    clearOperations();
    setAgentPublicKey(null);
    sessionStorage.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    location.hash = "";
  });
}

const user = () => userEvent.setup();
const page = (part: Part, over: Partial<AssetGroupDto> = {}, title = "Lisbon") =>
  render(<AssetGroupPage groupId={GROUP} group={group(over)} part={part} name={title} people={people} me={ME} names={names} onSetUp={() => {}} />);
const click = async (name: string | RegExp) => user().click(await screen.findByRole("button", { name }));
const approveButton = () => screen.findByRole("button", { name: "Approve with passkey" });
const enabled = async () => waitFor(async () => expect((await approveButton()).hasAttribute("disabled")).toBe(false));

const proposalOperation = (params: ReturnType<typeof firstParams>): AssetOperation => {
  const made = proposal(params);
  return assetOperationSchema.parse({ ...made, consent: { ...nothing } });
};
const exitTree = (minUsdc = 1n, minXlm = 2n, shares = 100_000_000n): Tree => ({ ...treeOf("redeem_in_kind"), args: [address(MEMBER), i128(shares), i128(minUsdc), i128(minXlm), treeOf("cancel_redeem").args[0]!, bytes(OP)] });
const emptyVec = async () => (await import("../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js")).xdr.ScVal.scvVec([]);
const exitConsent = { operationId: OP, sharesAtoms: "100000000", minAmounts: { usdcAtoms: "1", xlmAtoms: "2" } };

export { ME, BO, OP, RULES, HASH, at, people, names, group, balances, limits, priceShown, version, active, nothing, operation, SOURCES, asked, replies, on, posted, passkey, ledger, transaction, sent, useScreens, user, page, click, approveButton, enabled, proposalOperation, exitTree, emptyVec, exitConsent };
export type { Consent };
