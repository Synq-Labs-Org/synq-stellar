// @vitest-environment jsdom
/**
 * LOCAL_UNIT. Group CCTP funding calls are rebuilt in the browser and compared field by field against what the server
 * returns; the honest calls are cross-checked against plugins/cctp's independent encoder.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DepositIntent, FundingBurn } from "@sync-stellar/schemas";
import { buildApproveCall, buildBurnCall, encodeBurnCalldata, decodeBurnCalldata } from "../../../plugins/cctp/src/evm.ts";
import { checkFundingBurn, expectedFundingCalls, Funding } from "../src/views/Funding.tsx";
import { GROUP, json } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));

const INTENT_ID = "ab".repeat(32);
const RECEIVER = "CDRRVNSDYRHXUDWIES2Z2EMU2YG2YM2CADMELZQ5FUUJ3KQPBB7KJ6NR";
const OTHER_C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const MEMBER = "CDG6JBJXZIWCQCCP6VQIE3IOMOELPRL2KFEXU3FVN44XFCPFF72BXTJ6";
const MANDATE = "cd".repeat(32);

const intent: DepositIntent = {
  intentId: INTENT_ID,
  groupId: GROUP,
  route: "CCTP",
  receiver: RECEIVER,
  muxId: null,
  expectedAtoms: "50000000", // 5 USDC (7 decimals) = 5_000_000 CCTP units (6 decimals)
  minSharesAtoms: "49000000",
  feeAtoms: "0",
  mandateHash: MANDATE,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  member: MEMBER,
  expectedSharesAtoms: "50000000",
};

const honest = (): FundingBurn => {
  const e = { amount: 5_000_000n, receiver: RECEIVER, intentId: INTENT_ID, maxFee: 0n, feeCap: 0n };
  const approve = buildApproveCall(e);
  const burn = buildBurnCall(e);
  return {
    approve: { chainId: approve.chainId, to: approve.to, data: approve.data, value: approve.value.toString() },
    burn: { chainId: burn.chainId, to: burn.to, data: burn.data, value: burn.value.toString() },
  };
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("checkFundingBurn rebuilds and checks CCTP calls", () => {
  it("accepts the exact calls produced by plugins/cctp's independent encoder", () => {
    const result = checkFundingBurn(honest(), intent);
    expect(result.problems).toEqual([]);
    expect(result.calls).toEqual(expectedFundingCalls(intent).calls);
  });

  it("rejects every altered field in approve, burn, envelope, and intent", () => {
    const base = honest();
    const fields = decodeBurnCalldata(base.burn.data);
    const swapBurn = (over: Partial<typeof fields>): FundingBurn => ({
      ...base,
      burn: { ...base.burn, data: encodeBurnCalldata({ ...fields, ...over }) },
    });

    const badCalls: [string, unknown][] = [
      ["missing object", null],
      ["extra top-level key", { ...base, extra: true }],
      ["missing burn", { approve: base.approve }],
      ["approve chainId", { ...base, approve: { ...base.approve, chainId: 1 } }],
      ["approve to", { ...base, approve: { ...base.approve, to: "0x0000000000000000000000000000000000000001" } }],
      ["approve value", { ...base, approve: { ...base.approve, value: "1" } }],
      ["approve extra key", { ...base, approve: { ...base.approve, extra: "x" } }],
      ["approve unlimited allowance", { ...base, approve: { ...base.approve, data: `${base.approve.data.slice(0, 74)}${"f".repeat(64)}` } }],
      ["approve wrong spender", { ...base, approve: { ...base.approve, data: `0x095ea7b3${"0".repeat(63)}1${base.approve.data.slice(74)}` } }],
      ["burn chainId", { ...base, burn: { ...base.burn, chainId: 1 } }],
      ["burn to", { ...base, burn: { ...base.burn, to: "0x0000000000000000000000000000000000000001" } }],
      ["burn value", { ...base, burn: { ...base.burn, value: "1" } }],
      ["burn extra key", { ...base, burn: { ...base.burn, extra: "x" } }],
      ["burn amount", swapBurn({ amount: 5_000_001n })],
      ["burn destination domain", swapBurn({ destinationDomain: 26 })],
      ["burn mint recipient", swapBurn({ mintRecipient: `0x${"11".repeat(32)}` })],
      ["burn token", swapBurn({ burnToken: "0x0000000000000000000000000000000000000001" })],
      ["burn destination caller", swapBurn({ destinationCaller: `0x${"11".repeat(32)}` })],
      ["burn maxFee", swapBurn({ maxFee: 1n })],
      ["burn finality", swapBurn({ minFinalityThreshold: 1000 })],
      ["burn hook receiver", swapBurn({ hookData: `0x${"0".repeat(56)}${(56).toString(16).padStart(8, "0")}${Buffer.from(OTHER_C).toString("hex")}${INTENT_ID}` })],
      ["burn hook intentId", swapBurn({ hookData: `0x${"0".repeat(56)}${(56).toString(16).padStart(8, "0")}${Buffer.from(RECEIVER).toString("hex")}${"ee".repeat(32)}` })],
      ["burn trailing bytes", { ...base, burn: { ...base.burn, data: `${base.burn.data}${"0".repeat(64)}` } }],
      ["burn uppercase hex", { ...base, burn: { ...base.burn, data: base.burn.data.toUpperCase().replace("0X", "0x") } }],
    ];
    for (const [label, mutated] of badCalls) {
      const checked = checkFundingBurn(mutated, intent);
      expect(checked.calls, label).toBeNull();
      expect(checked.problems.length, label).toBeGreaterThan(0);
    }

    const badIntents: [string, Partial<DepositIntent>][] = [
      ["non-CCTP route", { route: "NATIVE" }],
      ["non-contract receiver", { receiver: "G" + RECEIVER.slice(1) }],
      ["bad intentId", { intentId: "not-hex" }],
      ["non-multiple-of-10 amount", { expectedAtoms: "50000001" }],
      ["non-zero fee", { feeAtoms: "10" }],
      ["null fee", { feeAtoms: null }],
    ];
    for (const [label, over] of badIntents) {
      const checked = checkFundingBurn(base, { ...intent, ...over });
      expect(checked.calls, label).toBeNull();
      expect(checked.problems.length, label).toBeGreaterThan(0);
    }
  });

  it("in the Funding screen, refuses tampered calls and prints nothing", async () => {
    localStorage.setItem(`sync.intents.me.${GROUP}`, JSON.stringify([{ intentId: INTENT_ID, intent }]));
    const tampered = { ...honest(), burn: { ...honest().burn, to: "0x0000000000000000000000000000000000000001" } };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/capabilities")) return json({ capabilities: [] });
      if (url.endsWith("/burn")) return json(tampered);
      if (url.includes("/funding/")) {
        return json({
          intentId: INTENT_ID, groupId: GROUP, route: "CCTP", flags: [], sourceTxHash: null, destinationTxHash: null,
          updatedAt: new Date().toISOString(), funded: false, state: "READY", intent,
        });
      }
      return json({});
    }));
    render(<Funding groupId={GROUP} me="me" />);
    await userEvent.click(await screen.findByRole("button", { name: "Show the source chain calls (once)" }));
    await screen.findByText(/Do not send these calls/);
    expect(document.querySelector("pre.summary")).toBeNull();
  });

  it("in the Funding screen, renders the checked calls when they match", async () => {
    localStorage.setItem(`sync.intents.me.${GROUP}`, JSON.stringify([{ intentId: INTENT_ID, intent }]));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/capabilities")) return json({ capabilities: [] });
      if (url.endsWith("/burn")) return json(honest());
      if (url.includes("/funding/")) {
        return json({
          intentId: INTENT_ID, groupId: GROUP, route: "CCTP", flags: [], sourceTxHash: null, destinationTxHash: null,
          updatedAt: new Date().toISOString(), funded: false, state: "READY", intent,
        });
      }
      return json({});
    }));
    render(<Funding groupId={GROUP} me="me" />);
    await userEvent.click(await screen.findByRole("button", { name: "Show the source chain calls (once)" }));
    const pre = await screen.findByText((_c, el) => el?.tagName === "PRE");
    expect(JSON.parse(pre.textContent!)).toEqual(expectedFundingCalls(intent).calls);
  });
});
