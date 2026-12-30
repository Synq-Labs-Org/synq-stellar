/**
 * LOCAL_UNIT. Nothing on the way out of a group may need the network node: every exit check succeeds while
 * currentLedger and fetch fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkAction, setAssetPins } from "../src/lib/asset-groups-check.ts";
import { problems as approvalProblems } from "../src/lib/approval.ts";
import { currentLedger } from "../src/lib/chain-read.ts";
import { nodeSilent } from "./ledger-fixture.ts";
import { ACTIONS, GROUP, MEMBER, NOW, payloadOf, PINS, treeOf } from "./asset-groups-fixtures.ts";
import { GROUP as APPROVAL_GROUP, prepared } from "./helpers.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));

beforeEach(() => {
  setAssetPins(PINS);
  nodeSilent();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("fetch must not be called for exits"); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("exits never ask the network node", () => {
  const exitActions = ["redeem_in_kind", "request_redeem", "cancel_redeem", "unwind_for_exit", "pause", "revoke_agent", "pay_out_former"] as const;

  it.each(exitActions)("asset-groups checkAction(%s) passes with the node silent", async (name) => {
    const action = ACTIONS[name];
    const checked = await checkAction(payloadOf(treeOf(name)), action, GROUP, MEMBER, NOW, "localhost");
    expect(checked.digest).toHaveLength(32);
    expect(currentLedger).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("approval.ts problems() is synchronous and needs no node", () => {
    const op = prepared(Date.now() + 600_000);
    const now = Date.now();
    const out = approvalProblems(op, { kind: "PAUSE", groupId: APPROVAL_GROUP }, now);
    expect(Array.isArray(out)).toBe(true);
    expect(currentLedger).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
