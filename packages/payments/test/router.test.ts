/** LOCAL_UNIT: the real router's description against the same checks the fixture's passes. No chain is read. */
import { describe, expect, it } from "vitest";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { checkAuthorisation, createRouterPort, transfersOf, type Terms } from "../src/index.ts";
import { accountAt, contractAt, createAndPay, FACTORY, FEE_TO, fixtureRouter, fundedDeposit, intent, payment, ROUTER, vaultDeposit } from "./fixtures.ts";

const port = createRouterPort({ router: ROUTER, accountFactory: FACTORY, feeRecipient: FEE_TO });

describe("the payment router's description", () => {
  it.each<[string, Terms]>([["pay", payment()], ["create_and_pay", createAndPay()], ["deposit", vaultDeposit()], ["fund_and_deposit", fundedDeposit()]])(
    "%s passes the engine's checks and is the shape the contract fixture runs", (fn, terms) => {
      const i = intent(terms);
      const d = port.describe(i);
      expect(d.call.fn).toBe(fn);
      expect(() => checkAuthorisation(i, d, port)).not.toThrow();
      expect(d).toEqual(fixtureRouter.describe(i));
    });
});

describe("the transfers of a transaction", () => {
  const token = contractAt("token");
  const event = (name: string, data: xdr.ScVal) => new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(), contractId: Address.fromString(token).toScAddress().value as never, type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
      topics: [xdr.ScVal.scvSymbol(name), nativeToScVal(Address.fromString(contractAt("from"))), nativeToScVal(Address.fromString(accountAt("to")))], data,
    })),
  });
  it("reads amounts given bare or with a destination memo, and nothing but transfers", () => {
    const bare = nativeToScVal(5n, { type: "i128" });
    const muxed = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: bare })]);
    const moved = { token, from: contractAt("from"), to: accountAt("to"), atoms: "5" };
    expect(transfersOf([event("transfer", bare), event("approve", bare), event("transfer", muxed)])).toEqual([moved, moved]);
  });
  it("refuses a transfer whose amount it cannot read, rather than leave it out", () => {
    expect(() => transfersOf([event("transfer", xdr.ScVal.scvVoid())])).toThrow();
  });
});
