/** LOCAL_UNIT. Every altered field of a group action stops before the passkey is asked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actionNeedsNode, checkAction, Refused, setAssetPins, type Action, type Payload } from "../src/lib/asset-groups-check.ts";
import { NODE_URL } from "../src/lib/chain-read.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { ACTIONS, address, assetNodeEntries, bytes, GROUP, HOLDER, i128, MEMBER, NOW, OTHER_CONTRACT, payloadOf, PINS, POOL, SECONDS, transfer, treeOf, u32, u64, VAULT, type Tree } from "./asset-groups-fixtures.ts";
import { json } from "./helpers.ts";

let nodeFetch: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setAssetPins(PINS);
  nodeFetch = vi.fn(async () => json(assetNodeEntries(GROUP)));
  vi.stubGlobal("fetch", nodeFetch);
});
afterEach(() => vi.unstubAllGlobals());
const names = Object.keys(ACTIONS) as Action["fn"][];
const check = (action: Action, payload: Payload, group = GROUP) => checkAction(payload, action, group, MEMBER, NOW, "localhost");
const refuses = async (action: Action, payload: Payload, words?: RegExp, group = GROUP) => {
  const failure = await check(action, payload, group).then(() => null, (e: unknown) => e);
  expect(failure).toBeInstanceOf(Refused);
  if (words) expect((failure as Refused).problems.join(" ")).toMatch(words);
};
const altered = (name: Action["fn"], change: (t: Tree) => Tree) => refuses(ACTIONS[name], payloadOf(change(treeOf(name))));
const arg = (name: Action["fn"], at: number, value: Tree["args"][number]) => altered(name, (t) => ({ ...t, args: t.args.map((a, i) => (i === at ? value : a)) }));

describe("an honest request", () => {
  it.each(names)("passes and lists exactly what is signed: %s", async (name) => {
    const checked = await check(ACTIONS[name], payloadOf(treeOf(name)));
    expect(checked.exact.map(([label]) => label)).toEqual(expect.arrayContaining(["Contract", "Function", "Contract code"]));
    expect(checked.digest).toHaveLength(32);
  });
});

describe("any one difference refuses", () => {
  it.each(names)("another contract: %s", (name) => altered(name, (t) => ({ ...t, contract: OTHER_CONTRACT })));
  it.each(names)("another function: %s", (name) => altered(name, (t) => ({ ...t, fn: "activate" })));
  it("another set of rules being approved", () => arg("approve", 1, bytes("55".repeat(32))));
  it.each(names)("another member as first value: %s", (name) => arg(name, 0, address(HOLDER)));
  it.each(names)("an extra value: %s", (name) => altered(name, (t) => ({ ...t, args: [...t.args, i128(1n)] })));
  it.each(names)("an extra call below: %s", (name) => altered(name, (t) => ({ ...t, sub: [...t.sub, transfer(TOKENS.USDC, 1n)] })));
  it.each(names)("every value in turn, %s", async (name) => {
    const tree = treeOf(name);
    for (let at = 0; at < tree.args.length; at++) await arg(name, at, i128(123_456_789n));
  });

  it("the deposit's coin, amount, lowest shares, rules, deadline, reference and price switch", async () => {
    await arg("deposit", 2, u32(1));
    await arg("deposit", 3, i128(500_000_001n));
    await arg("deposit", 4, i128(1n));
    await arg("deposit", 5, bytes("55".repeat(32)));
    await arg("deposit", 6, u64(SECONDS + 601));
    await arg("deposit", 7, bytes("55".repeat(32)));
  });
  it("the wrong asset: XLM moved for a USDC deposit", () => altered("deposit", (t) => ({ ...t, sub: [transfer(TOKENS.XLM, 500_000_000n)] })));
  it("a changed transfer amount", () => altered("deposit", (t) => ({ ...t, sub: [transfer(TOKENS.USDC, 500_000_001n)] })));
  it("a transfer to another place", () => altered("deposit", (t) => ({ ...t, sub: [transfer(TOKENS.USDC, 500_000_000n, MEMBER, OTHER_CONTRACT)] })));
  it("a missing transfer", () => altered("deposit_ratio", (t) => ({ ...t, sub: t.sub.slice(0, 1) })));
  it("the two transfers swapped", () => altered("deposit_ratio", (t) => ({ ...t, sub: [...t.sub].reverse() })));
  it("more of one coin than shown, within the most offered", () => altered("deposit_ratio", (t) => ({ ...t, sub: [t.sub[0]!, transfer(TOKENS.XLM, 2_000_000_000n)] })));
  it("a changed lowest payout", () => arg("request_redeem", 3, i128(0n)));
  it("an extra coin given up", () => arg("redeem_in_kind", 4, treeOf("redeem_in_kind").args[1]!));
  it("another pool", () => arg("unwind_for_exit", 2, address(OTHER_CONTRACT)));
  it("another former member", () => arg("pay_out_former", 1, address(MEMBER)));

  it("the wrong group: the same request for another group's vault", () => refuses(ACTIONS.deposit, payloadOf(treeOf("deposit")), /contract called/i, { ...GROUP, vault: OTHER_CONTRACT }));
  it("a swapped contract address on the server's side", () => altered("deposit", (t) => ({ ...t, contract: OTHER_CONTRACT, sub: [transfer(TOKENS.USDC, 500_000_000n, MEMBER, OTHER_CONTRACT)] })));
  it("swapped vault code", () => refuses(ACTIONS.deposit, payloadOf(treeOf("deposit")), /reviewed/, { ...GROUP, vaultCode: "99".repeat(32) }));
  it("swapped rules code", () => refuses(ACTIONS.pause, payloadOf(treeOf("pause")), /reviewed/, { ...GROUP, mandateCode: "99".repeat(32) }));
  it("swapped authority code", () => refuses(ACTIONS.pause, payloadOf(treeOf("pause")), /reviewed/, { ...GROUP, authorityCode: "99".repeat(32) }));
  it("no code pinned in the build", async () => { setAssetPins(null); await refuses(ACTIONS.pause, payloadOf(treeOf("pause")), /signs nothing/); });
  it("a duplicate nested transfer", () => altered("deposit", (t) => ({ ...t, sub: [t.sub[0]!, t.sub[0]!] })));
  it("a deeper nested call under a transfer", () => altered("deposit", (t) => ({ ...t, sub: [{ ...t.sub[0]!, sub: [transfer(TOKENS.USDC, 1n)] }] })));

  it.each(["deposit", "deposit_ratio", "approve"] as const)("refuses %s when the node gives no answer, and marks it retryable", async (name) => {
    nodeFetch.mockRejectedValue(new TypeError("node down"));
    const failure = await check(ACTIONS[name], payloadOf(treeOf(name))).then(() => null, (e: unknown) => e);
    expect(failure).toBeInstanceOf(Refused);
    expect((failure as Refused).retryable).toBe(true);
    expect((failure as Refused).problems.join(" ")).toMatch(/network could not be asked/);
  });

  it.each(["redeem_in_kind", "request_redeem", "cancel_redeem", "unwind_for_exit", "pay_out_former", "pause", "revoke_agent"] as const)(
    "does not ask the node for %s, so exits and stops work while the node is unreachable", async (name) => {
      nodeFetch.mockRejectedValue(new TypeError("node down"));
      expect(actionNeedsNode(name)).toBe(false);
      await expect(check(ACTIONS[name], payloadOf(treeOf(name)))).resolves.toBeTruthy();
      expect(nodeFetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["wrong vault code on chain", { vaultCode: "99".repeat(32) }, /reviewed/],
    ["wrong mandate code on chain", { mandateCode: "99".repeat(32) }, /reviewed/],
    ["wrong authority code on chain", { authorityCode: "99".repeat(32) }, /reviewed/],
    ["vault pointing to another mandate", { vaultLinks: { mandate: OTHER_CONTRACT, authority: GROUP.authority, usdc: TOKENS.USDC, xlm: TOKENS.XLM } }, /name each other/],
    ["vault pointing to another authority", { vaultLinks: { mandate: GROUP.mandate, authority: POOL, usdc: TOKENS.USDC, xlm: TOKENS.XLM } }, /name each other/],
    ["vault pointing to another USDC token", { vaultLinks: { mandate: GROUP.mandate, authority: GROUP.authority, usdc: POOL, xlm: TOKENS.XLM } }, /name each other/],
    ["mandate pointing to another vault", { mandateLinks: { vault: POOL, authority: GROUP.authority, usdc: TOKENS.USDC, xlm: TOKENS.XLM } }, /name each other/],
    ["authority pointing to another vault", { authorityPair: [GROUP.mandate, POOL] as [string, string] }, /name each other/],
  ] as const)("refuses a deposit when the node shows %s", async (_name, over, words) => {
    nodeFetch.mockImplementation(async (url: string) => {
      expect(url).toBe(NODE_URL);
      return json(assetNodeEntries(GROUP, over));
    });
    await refuses(ACTIONS.deposit, payloadOf(treeOf("deposit")), words);
  });

  it("an expired deadline", () => refuses({ ...ACTIONS.deposit, deadline: SECONDS }, payloadOf(treeOf("deposit")), /deadline has passed/));
  it("a deadline far in the future", () => refuses({ ...ACTIONS.deposit, deadline: SECONDS + 7200 }, payloadOf(treeOf("deposit")), /further away/));
  it("a queued withdrawal open longer than 30 days", () => refuses({ ...ACTIONS.request_redeem, deadline: SECONDS + 31 * 86_400 }, payloadOf(treeOf("request_redeem")), /further away/));
  it("taking more than the most offered", () => refuses({ ...ACTIONS.deposit_ratio, take: [500_000_001n, 1n] }, payloadOf(treeOf("deposit_ratio")), /More would be taken/));
  it("an expired request", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), expiresAt: new Date(NOW).toISOString() }, /expired/));
  it("an approval that would live too long", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), expiresAt: new Date(NOW + 3_600_000).toISOString() }, /too long/));
  it("another network", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), networkPassphrase: "Public Global Stellar Network ; September 2015" }));
  it("another signing account", () => refuses(ACTIONS.pause, payloadOf(treeOf("pause"), { signer: HOLDER }), /another account/));
  it("another expiry ledger", () => refuses(ACTIONS.pause, payloadOf(treeOf("pause"), { expiry: 2001 }), /ledger/));
  it("a challenge for another request", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), challenge: payloadOf(treeOf("revoke_agent")).challenge }, /challenge/));
  it("another site", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), rpId: "evil.example" }, /another site/));
  it("other rule numbers than signed", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), contextRuleIds: [1] }));
  it("bytes that cannot be read", () => refuses(ACTIONS.pause, { ...payloadOf(treeOf("pause")), unsignedEntry: "AAAA" }, /cannot be read/));
  it("keeps the addresses apart", () => expect(new Set([VAULT, POOL, OTHER_CONTRACT]).size).toBe(3));
});
