import { describe, expect, it } from "vitest";
import { USDC, XLM } from "@sync-stellar/registry";
import { decideRoute, requireRoute, type Terms } from "../src/index.ts";
import { accountAt, clean, contractAt, createAndPay, facts, KEY_DATA, fundedDeposit, hex, MEMBER, payment, vaultDeposit, WALLET } from "./fixtures.ts";

const on = { relayed: true };
const classic = payment({ payer: { kind: "CLASSIC_G", address: WALLET }, recipient: { kind: "CLASSIC_G", address: accountAt("other"), bindingVersion: 1 }, feeMode: "SELF_XLM" });
const reasons = (terms: Terms, route: string, f = facts(), flags = on) => decideRoute(clean(terms), f, flags).refused.find((r) => r.route === route)?.reasons ?? [];

describe("routing", () => {
  it("picks the one route that fits", () => {
    expect(requireRoute(payment(), facts(), on)).toBe("ROUTER_PAY");
    expect(requireRoute(classic, facts({ payer: "LINKED_WALLET" }), on)).toBe("CLASSIC_SELF_PAID");
    expect(requireRoute(clean(vaultDeposit()), facts(), on)).toBe("ROUTER_DEPOSIT");
    expect(requireRoute(clean(fundedDeposit()), facts({ payer: "LINKED_WALLET" }), on)).toBe("ROUTER_FUNDED_DEPOSIT");
  });

  it("is the same answer every time, with reasons for every other route", () => {
    const first = decideRoute(payment(), facts(), on);
    expect(decideRoute(payment(), facts(), on)).toEqual(first);
    expect(first.refused.map((r) => r.route)).toEqual(["CLASSIC_SELF_PAID", "ROUTER_CREATE_AND_PAY", "ROUTER_DEPOSIT", "ROUTER_FUNDED_DEPOSIT", "STELLAR_SWAP", "CROSS_CHAIN"]);
    expect(first.refused.every((r) => r.reasons.length > 0)).toBe(true);
  });

  it("answers a swap or another chain with a typed not available, and never converts on its own", () => {
    expect(() => requireRoute(payment({ outputAssetId: XLM.id }), facts(), on)).toThrowError(expect.objectContaining({ code: "ROUTE_NOT_AVAILABLE", detail: { route: "STELLAR_SWAP" } }));
    expect(() => requireRoute(payment({ destinationNetworkId: "eip155:84532" }), facts(), on)).toThrowError(expect.objectContaining({ code: "ROUTE_NOT_AVAILABLE", detail: { route: "CROSS_CHAIN" } }));
  });

  it("creates an account only at the address the pinned factory derives from the member's key", () => {
    const created = facts({ payer: "NEW_ACCOUNT" });
    expect(requireRoute(clean(createAndPay()), created, on)).toBe("ROUTER_CREATE_AND_PAY");
    const at = (over: Record<string, unknown>, f = created) => reasons(createAndPay(over), "ROUTER_CREATE_AND_PAY", f);
    expect(at({ payer: { kind: "CONTRACT_C", address: contractAt("chosen by someone") } })).toContain("PREDICTED_ADDRESS_MISMATCH");
    expect(at({ keyData: KEY_DATA.replace(/..$/, "00") })).toContain("PREDICTED_ADDRESS_MISMATCH");
    expect(at({ factory: contractAt("another factory") })).toContain("FACTORY_NOT_PINNED");
    expect(at({}, facts())).toContain("PAYER_KIND");
    expect(reasons(payment(), "ROUTER_PAY", created)).toContain("PAYER_KIND");
  });

  it("says why", () => {
    expect(reasons(payment(), "ROUTER_PAY", facts({ payer: "UNVERIFIED" }))).toContain("PAYER_NOT_VERIFIED");
    expect(reasons(payment(), "ROUTER_PAY", facts({ payer: "LINKED_WALLET" }))).toContain("PAYER_KIND");
    expect(reasons(payment(), "ROUTER_PAY", facts({ recipient: { bindingVersion: 2, canReceive: true } }))).toContain("RECIPIENT_CHANGED");
    expect(reasons(payment(), "ROUTER_PAY", facts({ recipient: { bindingVersion: 1, canReceive: false } }))).toContain("RECIPIENT_NOT_ACTIVATED");
    expect(reasons(payment(), "ROUTER_PAY", facts({ router: null }))).toContain("ROUTER_NOT_DEPLOYED");
    expect(reasons(payment(), "ROUTER_PAY", facts(), { relayed: false })).toContain("ROUTE_DISABLED");
    expect(reasons(payment({ networkId: hex("mainnet"), destinationNetworkId: hex("mainnet") }), "ROUTER_PAY")).toContain("NETWORK_MISMATCH");
    expect(reasons(payment({ recipient: { kind: "CONTRACT_C", address: MEMBER, bindingVersion: 1 } }), "ROUTER_PAY")).toContain("SAME_ADDRESS");
    expect(reasons(payment({ inputAssetId: USDC.id.replace(":7", ":6"), outputAssetId: USDC.id.replace(":7", ":6") }), "ROUTER_PAY")).toContain("ASSET_NOT_SUPPORTED");
    expect(reasons(vaultDeposit({ inputAssetId: XLM.id, outputAssetId: XLM.id }), "ROUTER_DEPOSIT")).toContain("VAULT_ASSET");
    expect(reasons(vaultDeposit(), "ROUTER_DEPOSIT", facts({ memberIsActorAccount: false }))).toContain("MEMBER_NOT_VERIFIED");
    expect(reasons(vaultDeposit(), "ROUTER_DEPOSIT", facts({ vault: null }))).toContain("VAULT_UNKNOWN");
  });
});
