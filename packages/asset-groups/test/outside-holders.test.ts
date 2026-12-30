/** LOCAL_UNIT. Who holds shares, is left out of proposed rules, and whether each has signed them. */
import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../chain-stellar/src/index.ts";
import { chainReads } from "../src/index.ts";

const id = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const [VAULT, MANDATE, IN, SIGNED, MISSING] = [id(1), id(2), id(3), id(4), id(5)];

const client = (broken = false) => createChainClient({
  rpcUrl: "https://fixture.invalid",
  server: {
    getNetwork: async () => ({ passphrase: "Test SDF Network ; September 2015" }),
    simulateTransaction: async (tx: { operations: { func: xdr.HostFunction }[] }) => {
      const call = (tx.operations[0]!.func as Extract<xdr.HostFunction, { type: "hostFunctionTypeInvokeContract" }>).invokeContract;
      const fn = call.functionName.toString();
      if (broken && fn === "approved") return { _parsed: true, id: "F", latestLedger: 1, events: [], error: "HostError: no" };
      const retval = fn === "holders" ? xdr.ScVal.scvVec([IN, SIGNED, MISSING].map((a) => Address.fromString(a).toScVal()))
        : xdr.ScVal.scvBool(Address.fromScVal(call.args[1]!).toString() === SIGNED);
      return { _parsed: true, id: "F", latestLedger: 1, events: [], minResourceFee: "1", transactionData: {}, result: { auth: [], retval } };
    },
  } as unknown as RpcPort,
});

describe("holders left out of proposed rules", () => {
  it("says of each whether the signature is there", async () => {
    expect(await chainReads.readOutsideHolders(client(), { mandate: MANDATE, vault: VAULT }, "ab".repeat(32), [IN]))
      .toEqual([{ address: SIGNED, approved: true }, { address: MISSING, approved: false }]);
  });

  it("is not known, never nobody, when a signature cannot be read", async () => {
    expect(await chainReads.readOutsideHolders(client(true), { mandate: MANDATE, vault: VAULT }, "ab".repeat(32), [IN])).toBeNull();
  });
});
