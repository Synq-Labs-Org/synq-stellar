import { describe, expect, it } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import { XLM } from "@sync-stellar/registry";
import { paymentSignedSchema } from "@sync-stellar/schemas";
import {
  authNonce, checkAuthorisation, compareWithSimulation, contextsOf, effectsMatch, expectedTransfers, signedSummary, toExpectedAuth,
  type Authorisation, type Node, type PaymentIntent, type Terms,
} from "../src/index.ts";
import { addressEntry } from "../../chain-stellar/test/fixtures.ts";
import { accountAt, contractAt, fixtureRouter, createAndPay, fundedDeposit, hex, intent, payment, vaultDeposit } from "./fixtures.ts";

const SHAPES: [string, Terms][] = [["payment", payment()], ["account creation and payment", createAndPay()], ["vault deposit", vaultDeposit()], ["funded deposit", fundedDeposit()]];
const describe_ = (i: PaymentIntent) => fixtureRouter.describe(i);
const check = (i: PaymentIntent, d: Authorisation) => checkAuthorisation(i, d, fixtureRouter);
const simulated = (d: Authorisation) => toExpectedAuth(d).map((a) => addressEntry(a.address, a.invocation));

/** The description with the node at `path` below the first entry's root replaced. */
function rewrite(d: Authorisation, change: (sub: Node[]) => Node[], entry = 0): Authorisation {
  return { ...d, entries: d.entries.map((e, i) => (i === entry ? { ...e, root: { ...e.root, sub: change([...e.root.sub]) } } : e)) };
}

describe.each(SHAPES)("the authorisation of a %s", (_name, terms) => {
  const i = intent(terms);
  const d = describe_(i);

  it.each(["USDC", "XLM"] as const)("shows what is signed under the keys the API promises, fee in %s", (mode) => {
    const fee = { ...i.fee, mode, assetId: mode === "XLM" ? XLM.id : i.fee.assetId };
    expect(() => paymentSignedSchema.parse(signedSummary(describe_({ ...i, fee }).call))).not.toThrow();
  });

  it("moves exactly the intent's money and matches its simulation entry by entry", () => {
    expect(() => check(i, d)).not.toThrow();
    const results = compareWithSimulation(d, simulated(d), accountAt("source"));
    expect(results.map((r) => r.result)).toEqual(d.entries.map(() => "MATCH"));
  });

  it("refuses an extra, altered or missing movement", () => {
    const extra: Node = { contract: XLM.contract, fn: "transfer", args: [{ type: "address", value: d.entries[0]!.signer }, { type: "address", value: accountAt("thief") }, { type: "i128", value: "1" }], sub: [] };
    expect(() => check(i, rewrite(d, (s) => [...s, extra]))).toThrow("AUTHORISATION_INVALID");
    expect(() => check(i, rewrite(d, (s) => [...s, { ...extra, fn: "approve" }]))).toThrow("AUTHORISATION_INVALID");
    expect(() => check(i, rewrite(d, (s) => s.slice(0, -1)))).toThrow("AUTHORISATION_INVALID");
    expect(() => check(i, rewrite(d, (s) => [...s, s.at(-1)!]))).toThrow("AUTHORISATION_INVALID");
    expect(() => check(i, { ...d, entries: [...d.entries, { signer: accountAt("agent"), root: d.entries[0]!.root }] })).toThrow("AUTHORISATION_INVALID");
    expect(() => check(i, { ...d, call: { ...d.call, contract: contractAt("other router") } })).toThrow("AUTHORISATION_INVALID");
  });

  // The person's fee maximum and the server's clock are not arguments on chain: the intent hash covers those.
  it("refuses the approval of an intent that differs in any field the chain is told", () => {
    const signed = simulated(d);
    const changes: Partial<PaymentIntent>[] = [
      { fee: { ...i.fee, atoms: "25001" } }, { fee: { ...i.fee, assetId: XLM.id, mode: "XLM" } }, { expiresLedger: i.expiresLedger + 1 },
      { intentId: hex("other") },
      { terms: { ...i.terms, amountAtoms: "50000001" } },
      { terms: { ...i.terms, recipient: { ...i.terms.recipient, address: contractAt("mallory") } } },
      { terms: { ...i.terms, payer: { kind: "CONTRACT_C", address: contractAt("someone else") } } },
    ];
    for (const change of changes) {
      const other = { ...i, ...change } as PaymentIntent;
      const results = compareWithSimulation(describe_(other), signed, accountAt("source"));
      expect(results.some((r) => r.result !== "MATCH"), JSON.stringify(change)).toBe(true);
    }
  });

  it("names what is missing or unexpected", () => {
    const entries = simulated(d);
    expect(compareWithSimulation(d, entries.slice(1), accountAt("source"))[0]!.result).toBe("MISSING");
    const stranger = addressEntry(accountAt("stranger"), toExpectedAuth(d)[0]!.invocation);
    expect(compareWithSimulation(d, [...entries, stranger], accountAt("source")).at(-1)).toEqual({ signer: accountAt("stranger"), result: "UNEXPECTED" });
  });

  it("counts a result as success only with exactly these transfers", () => {
    const transfers = expectedTransfers(i);
    const deposit = terms.kind === "VAULT_DEPOSIT" || terms.kind === "FUNDED_DEPOSIT";
    const returnedAtoms = deposit ? "40000000" : null;
    expect(effectsMatch(i, { transfers, returnedAtoms })).toBe(true);
    expect(effectsMatch(i, { transfers: transfers.slice(1), returnedAtoms })).toBe(false);
    expect(effectsMatch(i, { transfers: [...transfers, transfers[0]!], returnedAtoms })).toBe(false);
    expect(effectsMatch(i, { transfers: transfers.map((t, n) => (n ? t : { ...t, atoms: "1" })), returnedAtoms })).toBe(false);
    if (deposit) expect(effectsMatch(i, { transfers, returnedAtoms: "39999999" })).toBe(false);
  });
});

it("keeps the entries' encoding stable", () => {
  const d = describe_(intent());
  expect(() => simulated(d).map((e) => xdr.SorobanAuthorizationEntry.fromXdr(e.toXdr("base64"), "base64"))).not.toThrow();
});

it("counts one context for every node, and gives an intent's signers one nonce of its own", () => {
  expect(describe_(intent()).entries.map((e) => contextsOf(e.root))).toEqual([3]);
  expect(describe_(intent(vaultDeposit())).entries.map((e) => contextsOf(e.root))).toEqual([4]);
  expect(describe_(intent(fundedDeposit())).entries.map((e) => contextsOf(e.root))).toEqual([3, 3]);
  expect(authNonce(hex("a"))).toBe(authNonce(hex("a")));
  expect(authNonce(hex("a"))).not.toBe(authNonce(hex("b")));
  expect(authNonce(hex("a")) >= 0n && authNonce(hex("a")) < 1n << 63n).toBe(true);
});

it("refuses a fee above the contract's ceiling and a function other than the route's", () => {
  const dear = intent(payment(), { fee: { ...intent().fee, atoms: "10000001" } });
  expect(() => check(dear, describe_(dear))).toThrow("AUTHORISATION_INVALID");
  const d = describe_(intent());
  expect(() => check(intent(), { ...d, call: { ...d.call, fn: "deposit" }, entries: d.entries.map((e) => ({ ...e, root: { ...e.root, fn: "deposit" } })) })).toThrow("AUTHORISATION_INVALID");
});
