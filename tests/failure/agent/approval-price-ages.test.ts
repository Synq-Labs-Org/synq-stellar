/**
 * The approval check of rules bytes. The price ages are fixed server figures that are never part of
 * the readable terms DTO; decoding allows any value within the contract's upper bounds, and the proposal path checks
 * the exact figures. The approval path must refuse bytes whose fixed price ages are not those exact figures.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assetNodeEntries, GROUP, HOLDER, MEMBER, NOW, PINS, u64 } from "../../../apps/web/test/asset-groups-fixtures.ts";
import { AGENT, firstParams, price, vec } from "../../../apps/web/test/asset-groups-terms-fixtures.ts";
import { json } from "../../../apps/web/test/helpers.ts";
import { setAssetPins } from "../../../apps/web/src/lib/asset-groups-check.ts";
import { setAgentPublicKey } from "../../../apps/web/src/lib/pins.ts";
import { checkApproval } from "../../../apps/web/src/lib/asset-groups-terms.ts";

let nodeFetch: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setAssetPins(PINS);
  setAgentPublicKey(AGENT);
  nodeFetch = vi.fn(async () => json(assetNodeEntries(GROUP)));
  vi.stubGlobal("fetch", nodeFetch);
});
afterEach(() => { setAgentPublicKey(null); vi.unstubAllGlobals(); });

function approvalWith(field: "reflector_max_age" | "xlm_max_age" | "usdc_max_age", value: number) {
  const params = firstParams({ fields: { price: vec([price({ [field]: u64(value) })]) } });
  const bytes = Buffer.from(params.toXdr());
  const hash = createHash("sha256").update(bytes).digest("hex");
  const told = {
    hash, paramsXdr: bytes.toString("hex"), version: 1, mode: "MIXED" as const,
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
  return { told, hash };
}

describe("approving rules with altered fixed price ages", () => {
  it.each([
    ["reflector_max_age", 300],
    ["xlm_max_age", 1],
    ["usdc_max_age", 1],
  ] as const)("refuses an approval whose %s differs from the fixed server figure", async (field, value) => {
    const { told, hash } = approvalWith(field, value);
    await expect(checkApproval(told.paramsXdr, hash, told, "MIXED", GROUP, NOW)).rejects.toThrow(/price limits/);
  });

  it("still accepts the same bytes with the fixed price ages", async () => {
    const params = firstParams();
    const bytes = Buffer.from(params.toXdr());
    const hash = createHash("sha256").update(bytes).digest("hex");
    const { told } = approvalWith("reflector_max_age", 600);
    const control = { ...told, hash, paramsXdr: bytes.toString("hex") };
    await expect(checkApproval(control.paramsXdr, hash, control, "MIXED", GROUP, NOW)).resolves.toBeTruthy();
  });
});
