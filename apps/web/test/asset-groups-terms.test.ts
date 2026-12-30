/** LOCAL_UNIT. A proposal of rules is compared field by field with what is on screen before the passkey is asked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { assetOperationSchema, type AssetOperation } from "@sync-stellar/schemas";
import { Refused, setAssetPins } from "../src/lib/asset-groups-check.ts";
import { checkApproval, checkProposal, NO_TERMS_TEXT, readTerms, type ShownTerms } from "../src/lib/asset-groups-terms.ts";
import { setAgentPublicKey } from "../src/lib/pins.ts";
import { address, assetNodeEntries, bytes, GROUP, HOLDER, MEMBER, NOW, OTHER_CONTRACT, PINS, POOL, u32, u64 } from "./asset-groups-fixtures.ts";
import { AGENT, firstParams, limit, map, price, proposal, vec, writtenHash } from "./asset-groups-terms-fixtures.ts";
import { json } from "./helpers.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

let nodeFetch: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setAssetPins(PINS);
  setAgentPublicKey(AGENT);
  nodeFetch = vi.fn(async () => json(assetNodeEntries(GROUP)));
  vi.stubGlobal("fetch", nodeFetch);
});
afterEach(() => { setAgentPublicKey(null); vi.unstubAllGlobals(); });
const shown: ShownTerms = {
  mode: "MIXED", after: 0, members: [MEMBER, HOLDER], limits: null, pools: [], payee: null, periodSeconds: 86_400, approvalDays: 14, expiresDays: 365, price: null,
};
const consent = {
  signatureExpirationLedger: 2000, deadline: null, operationId: null, amounts: null, maxAmounts: null, sharesAtoms: null, minSharesAtoms: null,
  minAmounts: null, rulesHash: null, allowPriced: null,
};
const prepared = (...args: Parameters<typeof proposal>): AssetOperation => assetOperationSchema.parse({ ...proposal(...args), consent });
const check = (operation: AssetOperation, terms = shown) => checkProposal(operation, terms, GROUP, MEMBER, NOW);

describe("a proposal of rules", () => {
  beforeEach(() => { Object.defineProperty(globalThis, "location", { configurable: true, value: { hostname: "localhost" } }); });

  it("passes when every field is the one shown, and asks the passkey for the digest computed here", async () => {
    const operation = prepared(firstParams());
    const request = await check(operation);
    expect(Buffer.from(request.challenge as Uint8Array).toString("base64url")).toBe(operation.signingPayload);
  });

  it.each([
    ["another member", { members: [MEMBER, OTHER_CONTRACT] }, /members/],
    ["a member too many", { members: [MEMBER, HOLDER, OTHER_CONTRACT] }, /members/],
    ["a member too few", { members: [MEMBER] }, /members/],
    ["no version at all", { version: 0n }, /cannot be read/],
    ["another vault", { fields: { vault: address(OTHER_CONTRACT) } }, /another group's vault/],
    ["another coin", { fields: { xlm: address(OTHER_CONTRACT) } }, /other coins/],
    ["another kind of group", { fields: { mode: u32(0), price: vec([]) } }, /what the group holds/],
    ["an agent allowed to act", { fields: { assets: vec([limit(1n), limit()]) } }, /agent may do/],
    ["a lending pool", { fields: { pools: vec([map({ pool: address(POOL), wasm_hash: bytes("55".repeat(32)), asset: u32(0), max_exposure_bps: u32(100) })]) } }, /lending pools/],
    ["an expense payee", { fields: { expense_payee: vec([address(HOLDER)]) } }, /expenses/],
    ["another period", { fields: { period_secs: u64(90_000) } }, /period/],
    ["adding at a price turned on", { fields: { price: vec([price({ priced_deposit: xdr.ScVal.scvBool(true) })]) } }, /at a price/],
    ["a longer time to sign", { fields: { approval_deadline: u64(NOW / 1000 + 20 * 86_400) } }, /time to sign/],
    ["rules that last longer", { fields: { expires_at: u64(NOW / 1000 + 366 * 86_400 + 3600) } }, /last/],
    ["a field this app does not know", { fields: { extra: u32(1) } }, /cannot be read/],
  ] as const)("refuses %s", async (_name, over, words) => {
    await expect(check(prepared(firstParams(over as Parameters<typeof firstParams>[0])))).rejects.toThrow(words);
  });

  it("refuses rules that are not a later version than the ones in force", async () => {
    await expect(check(prepared(firstParams()), { ...shown, after: 1 })).rejects.toThrow(/new version/);
  });
  it("refuses an entry that differs from the call described", async () => {
    await expect(check(prepared(firstParams(), { entry: firstParams({ members: [MEMBER] }) }))).rejects.toThrow(/PAYLOAD_MISMATCH|differs/);
  });
  it("compares the price limits of a removal", async () => {
    const terms: ShownTerms = {
      ...shown, price: {
        pricedDeposit: false, haircutBps: 200, maxDivergenceBps: 200, minRate: "1", maxRate: "100000000", op: { bps: 200, amountAtoms: "1" },
        member: { bps: 300, amountAtoms: "1" }, period: { bps: 500, amountAtoms: "1" }, lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
      },
    };
    await expect(check(prepared(firstParams()), terms)).resolves.toBeTruthy();
    await expect(check(prepared(firstParams({ fields: { price: vec([price({ haircut_bps: u32(2000) })]) } })), terms)).rejects.toThrow(/price limits/);
  });
  it("refuses written terms nobody entered", async () => {
    const slipped = firstParams({ fields: { terms_hash: bytes(writtenHash("Mei gets everything")) } });
    await expect(check(prepared(slipped))).rejects.toThrow(/written terms are not the ones you entered/);
    await expect(check(prepared(slipped), { ...shown, termsText: "Mei gets everything" })).resolves.toBeTruthy();
  });
  it("knows the server's words for having no written terms", () => {
    const server = readFileSync(new URL("../../../packages/asset-groups/src/terms.ts", import.meta.url), "utf8");
    expect(server).toContain(`NO_TERMS_TEXT = ${JSON.stringify(NO_TERMS_TEXT)}`);
  });
  it("refuses bytes that are not whole", () => {
    expect(() => readTerms(() => new Uint8Array([0, 0, 0, 3, 0, 0, 0, 1, 0]))).toThrow(/cannot be read/);
    expect(() => readTerms(() => new Uint8Array([0, 0, 0, 99]))).toThrow(/cannot be read/);
  });

  it("refuses to propose or approve when the agent pin is missing or the rules name another agent", async () => {
    const otherAgent = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11)).publicKey();
    setAgentPublicKey(null);
    await expect(check(prepared(firstParams()))).rejects.toThrow(/agent rules cannot be approved in this build/i);
    setAgentPublicKey(otherAgent);
    await expect(check(prepared(firstParams()))).rejects.toThrow(/another agent/);

    const encodedBytes = Buffer.from(firstParams().toXdr());
    const hash = createHash("sha256").update(encodedBytes).digest("hex");
    const told = {
      hash, paramsXdr: encodedBytes.toString("hex"), version: 1, mode: "MIXED" as const,
      members: [{ address: MEMBER, userId: null, approved: false }, { address: HOLDER, userId: null, approved: false }],
      limits: {
        USDC: { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" },
        XLM: { maxActionAtoms: "0", maxPeriodSpendAtoms: "0", agentBudgetAtoms: "0", minLiquidBps: 0, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" },
      },
      pools: [], expensePayee: null, periodSeconds: 86_400, agent: AGENT,
      price: {
        pricedDeposit: false, haircutBps: 200, maxDivergenceBps: 200, minRate: "1", maxRate: "100000000",
        op: { bps: 200, amountAtoms: "1" }, member: { bps: 300, amountAtoms: "1" }, period: { bps: 500, amountAtoms: "1" },
        lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
      },
      approvalDeadline: new Date(NOW + 14 * 86_400_000).toISOString(),
      expiresAt: new Date(NOW + 365 * 86_400_000).toISOString(),
      agentExpiresAt: new Date(NOW + 365 * 86_400_000).toISOString(),
      termsText: null, summary: "", changes: null,
    };
    setAgentPublicKey(null);
    await expect(checkApproval(told.paramsXdr, hash, told, "MIXED", GROUP, NOW)).rejects.toThrow(/agent rules cannot be approved in this build/i);
    setAgentPublicKey(otherAgent);
    await expect(checkApproval(told.paramsXdr, hash, told, "MIXED", GROUP, NOW)).rejects.toThrow(/another agent/);
  });

  it("refuses to propose when the node is unreachable or shows broken wiring", async () => {
    nodeFetch.mockRejectedValue(new TypeError("down"));
    const failure = await check(prepared(firstParams())).then(() => null, (e: unknown) => e);
    expect(failure).toBeInstanceOf(Refused);
    expect((failure as Refused).retryable).toBe(true);
    nodeFetch.mockImplementation(async () => json(assetNodeEntries(GROUP, { authorityCode: "99".repeat(32) })));
    await expect(check(prepared(firstParams()))).rejects.toThrow(/reviewed/);
    nodeFetch.mockImplementation(async () => json(assetNodeEntries(GROUP, { authorityPair: [GROUP.mandate, POOL] })));
    await expect(check(prepared(firstParams()))).rejects.toThrow(/name each other/);
  });
});
