/** LOCAL_UNIT. Regression test: deposit refuses a vault address whose code and wiring are not verified on the node. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkAction, Refused, setAssetPins, type Action } from "../src/lib/asset-groups-check.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { assetNodeEntries, ACTIONS, GROUP, MEMBER, NOW, OTHER_CONTRACT, payloadOf, PINS, transfer, treeOf } from "./asset-groups-fixtures.ts";
import { json } from "./helpers.ts";

afterEach(() => vi.unstubAllGlobals());

describe("vault address verification on the node", () => {
  it("refuses a transfer to a contract the server calls the vault when the node shows another contract or broken wiring", async () => {
    setAssetPins(PINS);
    const thief = OTHER_CONTRACT;
    const honest = treeOf("deposit");
    const tree = { ...honest, contract: thief, sub: [transfer(TOKENS.USDC, 500_000_000n, MEMBER, thief)] };
    // The server repeats the pinned hashes, while the node shows a different contract hash at the thief's address.
    vi.stubGlobal("fetch", vi.fn(async () => json(assetNodeEntries({ ...GROUP, vault: thief }, { vaultCode: "99".repeat(32) }))));
    await expect(checkAction(payloadOf(tree), ACTIONS.deposit as Action, { ...GROUP, vault: thief }, MEMBER, NOW, "localhost"))
      .rejects.toThrow(Refused);
  });
});
