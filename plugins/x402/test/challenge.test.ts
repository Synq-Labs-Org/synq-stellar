/** P12-T03, LOCAL_UNIT: a challenge that differs in any bound field is refused; a purse refuses before any request. */
import { Keypair } from "@stellar/stellar-sdk";
import { createResearchPurse, TESTNET_USDC, type Quote, type ServiceGrant } from "@sync-stellar/research-purse";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { describe, expect, it } from "vitest";
import { validateChallenge, type ResearchService } from "../src/index.ts";

const payTo = Keypair.random().publicKey();
const service: ResearchService = {
  serviceId: "s", resource: "https://data.example/v1", recipient: payTo, asset: TESTNET_USDC, priceAtoms: 100n,
  maxTimeoutSeconds: 60, requiredIds: [],
};
const entry = {
  scheme: "exact", network: "stellar:testnet" as const, asset: TESTNET_USDC, amount: "100", payTo, maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};
const header = (accept: object, resource = service.resource) =>
  encodePaymentRequiredHeader({ x402Version: 2, resource: { url: resource }, accepts: [{ ...entry, ...accept }] });

describe("challenge validation", () => {
  it("keeps only the matching entry", () => {
    expect(validateChallenge(header({}), service).accepts).toEqual([entry]);
  });
  for (const [field, value] of [
    ["network", { network: "stellar:pubnet" }], ["asset", { asset: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }],
    ["payTo", { payTo: Keypair.random().publicKey() }], ["amount", { amount: "101" }], ["amount", { amount: "99" }],
    ["maxTimeoutSeconds", { maxTimeoutSeconds: 61 }], ["areFeesSponsored", { extra: {} }],
  ] as const) {
    it(`refuses a different ${field}: ${JSON.stringify(value).slice(0, 40)}`, () => {
      expect(() => validateChallenge(header(value), service)).toThrow(expect.objectContaining({ code: "CHALLENGE_MISMATCH", detail: { field, service: "s" } }));
    });
  }
  it("refuses another resource, a missing header and garbage", () => {
    for (const h of [header({}, "https://evil.example/v1"), undefined, "!!!", "x".repeat(20_000)]) {
      expect(() => validateChallenge(h, service)).toThrow(expect.objectContaining({ code: "CHALLENGE_MISMATCH" }));
    }
  });
});

describe("P12-T03 purse allowlist check (no database, no network)", () => {
  const grant: ServiceGrant = {
    id: "s", resource: service.resource, method: "GET", modes: ["X402"], network: "stellar:testnet", asset: TESTNET_USDC,
    recipient: payTo, maxPerCall: 100n, expiresAt: new Date(2_000), developerRun: true,
  };
  const purse = createResearchPurse({
    id: "p", account: Keypair.random().publicKey(), pool: null as never, grants: [grant], asset: TESTNET_USDC,
    limits: { perCall: 100n, perPeriod: 100n, periodSeconds: 1, total: 100n }, readBalance: async () => 0n, now: () => new Date(1_000),
  });
  const quote: Quote = {
    resource: service.resource, method: "GET", network: "stellar:testnet", asset: TESTNET_USDC, recipient: payTo, amount: 100n,
    expiresAt: new Date(1_500),
  };
  it("admits the exact quote and refuses every other one", () => {
    expect(purse.check("X402", quote).id).toBe("s");
    const refused: [Partial<Quote>, string][] = [
      [{ resource: `${service.resource}?a=1` }, "SERVICE_NOT_ALLOWED"], [{ recipient: Keypair.random().publicKey() }, "QUOTE_MISMATCH"],
      [{ asset: "C".repeat(56) }, "QUOTE_MISMATCH"], [{ network: "stellar:pubnet" }, "QUOTE_MISMATCH"], [{ amount: 101n }, "OVER_PER_CALL_CAP"],
      [{ amount: 0n }, "QUOTE_MISMATCH"], [{ expiresAt: new Date(1_000) }, "QUOTE_EXPIRED"],
    ];
    for (const [change, code] of refused) {
      expect(() => purse.check("X402", { ...quote, ...change })).toThrow(expect.objectContaining({ code }));
    }
    expect(() => purse.check("MPP_SESSION", quote)).toThrow(expect.objectContaining({ code: "SERVICE_NOT_ALLOWED" }));
  });
});
