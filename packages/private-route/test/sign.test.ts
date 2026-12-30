import { Account, Address, Asset, Keypair, nativeToScVal, Operation, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  checkSigned, checkTransaction, invocationOf, prepareCall, requestId, shownCall, signCall, TEST_DOLLAR, TEST_DOLLAR_CONTRACT, WITHDRAW_ALL, XLM_CONTRACT,
  type RouteCall,
} from "../src/index.ts";
import { CIRCLE, CONTEXT, contract, GROUP, me, PASSPHRASE, recorded, recordedFor, relayer, seed } from "./fixtures.ts";

const ADDRESS = me.publicKey();
const SEEN = { relayer: relayer.publicKey(), latestLedger: 1000, passphrase: PASSPHRASE };
const H = "e".repeat(64);
const deposit: RouteCall = { kind: "deposit", group: GROUP, coin: "XLM", amount: 50_000_000n, minShares: 1n, mandateHash: H, deadline: 2_000_000_000n, opId: H };
const prepared = prepareCall(ADDRESS, deposit, CONTEXT);
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

describe("the listed calls", () => {
  it("pins testnet's two coins", () => {
    expect(Asset.native().contractId(PASSPHRASE)).toBe(XLM_CONTRACT);
    expect(TEST_DOLLAR.contractId(PASSPHRASE)).toBe(TEST_DOLLAR_CONTRACT);
  });

  it("always names the one-time address as member and payer", () => {
    expect(shownCall(prepared).args.slice(0, 2).map((a) => a.value)).toEqual([ADDRESS, ADDRESS]);
    expect(shownCall(prepared).subInvocations?.[0]?.args.map((a) => a.value)).toEqual([ADDRESS, GROUP.addresses.vault, "50000000"]);
  });

  it("covers every group call, with a signature for all but activation", () => {
    const calls: RouteCall[] = [
      { kind: "propose", group: GROUP, params: xdr.ScVal.scvVoid() }, { kind: "approve", group: GROUP, hash: H }, { kind: "activate", group: GROUP, hash: H }, deposit,
      { kind: "deposit_ratio", group: GROUP, maxUsdc: 0n, maxXlm: 5n, take: [0n, 5n], minShares: 1n, mandateHash: H, deadline: 9n, opId: H },
      { kind: "request_redeem", group: GROUP, shares: 1n, minUsdc: 0n, minXlm: 0n, deadline: 9n, opId: requestId(seed(1), 0) },
      { kind: "cancel_redeem", group: GROUP, id: H }, { kind: "unwind_for_exit", group: GROUP, id: H, pool: contract(5), asset: "XLM" },
      { kind: "redeem_in_kind", group: GROUP, shares: 1n, minUsdc: 0n, minXlm: 0n, forfeit: [], opId: H },
      { kind: "pay_out_former", group: GROUP, holder: contract(6) }, { kind: "pause", group: GROUP }, { kind: "revoke_agent", group: GROUP },
    ];
    for (const call of calls) expect(prepareCall(ADDRESS, call, CONTEXT).signer, call.kind).toBe(call.kind === "activate" ? null : ADDRESS);
  });

  it("refuses anything else, bad figures and Circle's USDC", () => {
    const refused = (call: unknown) => expect(() => prepareCall(ADDRESS, call as RouteCall, CONTEXT)).toThrow("REQUEST_INVALID");
    refused({ kind: "transfer", group: GROUP, to: contract(1), amount: 1n });
    refused({ ...deposit, amount: 0n });
    refused({ ...deposit, amount: -1n });
    refused({ ...deposit, mandateHash: "ff" });
    refused({ ...deposit, coin: "DOLLAR" });
    refused({ kind: "lend", coin: "DOLLAR", amount: 1n });
    refused({ kind: "pay_in", coin: "XLM", amount: 1n << 64n, oc: H, sealed: new Uint8Array(176) });
    refused({ kind: "pay_in", coin: "XLM", amount: 1n, oc: H, sealed: new Uint8Array(175) });
    expect(GROUP.usdc).toBe(CIRCLE);
    expect(() => prepareCall(ADDRESS, { kind: "pay_in", coin: "XLM", amount: 1n, oc: H, sealed: new Uint8Array(176) }, { ...CONTEXT, privatePool: null })).toThrow("REQUEST_INVALID");
  });

  it("lends without collateral and takes all back with nothing left", () => {
    const request = (kind: "lend" | "withdraw", amount: bigint | "all") => {
      const p = prepareCall(ADDRESS, { kind, coin: "XLM", amount } as RouteCall, CONTEXT);
      return { p, request: (scValToNative(p.args[3]!.val) as Record<string, unknown>[])[0] };
    };
    expect(request("lend", 10n).request).toEqual({ address: XLM_CONTRACT, amount: 10n, request_type: 0 });
    expect(request("lend", 10n).p.transfers).toHaveLength(1);
    expect(request("withdraw", "all").request).toEqual({ address: XLM_CONTRACT, amount: WITHDRAW_ALL, request_type: 1 });
    expect(request("withdraw", "all").p.transfers).toEqual([]);
  });

  it("pays back with exactly one transfer into the private pool", () => {
    const p = prepareCall(ADDRESS, { kind: "pay_in", coin: "DOLLAR", amount: 7n, oc: H, sealed: new Uint8Array(176) }, CONTEXT);
    expect(p.fn).toBe("pay_in");
    expect(p.args.map((a) => a.type)).toEqual(["address", "u32", "u64", "bytes32", "scval"]);
    expect(p.transfers).toEqual([{ token: TEST_DOLLAR_CONTRACT, from: ADDRESS, to: CONTEXT.privatePool!.address, amount: 7n }]);
  });
});

describe("signing", () => {
  const call = invocationOf(prepared);
  const transfer = call.sub![0]!;
  const sign = (entries: xdr.SorobanAuthorizationEntry[], p = prepared) => signCall(p, me, entries, SEEN);

  it("signs the listed call, and the relayer accepts it", async () => {
    const signed = await sign(recordedFor(prepared));
    expect(() => checkSigned(signed, prepared, SEEN)).not.toThrow();
  });

  it.each([[2500, 240], [5000, 120], [6000, 100]])("signs for five minutes at %i ms a ledger, and the relayer accepts up to ten", async (ledgerMs, ledgers) => {
    const seen = { ...SEEN, ledgerMs };
    const signed = await signCall(prepared, me, recordedFor(prepared), seen);
    const life = () => checkSigned(signed, prepared, seen);
    expect(life).not.toThrow();
    // The same entry read by a relayer that counts a slower network is judged too long only past ten minutes.
    expect(() => checkSigned(signed, prepared, { ...seen, latestLedger: seen.latestLedger - ledgers - 1 })).toThrow();
  });

  it.each([
    ["a changed argument", [recorded(ADDRESS, { ...call, args: [...call.args.slice(0, 3), i128(60_000_000n), ...call.args.slice(4)] })]],
    ["another contract", [recorded(ADDRESS, { ...call, contract: contract(8) })]],
    ["another function", [recorded(ADDRESS, { ...call, fn: "redeem_in_kind" })]],
    ["a changed transfer", [recorded(ADDRESS, { ...call, sub: [{ ...transfer, args: [transfer.args[0]!, Address.fromString(contract(8)).toScVal(), transfer.args[2]!] }] })]],
    ["an extra nested call", [recorded(ADDRESS, { ...call, sub: [transfer, transfer] })]],
    ["a call nested under the transfer", [recorded(ADDRESS, { ...call, sub: [{ ...transfer, sub: [transfer] }] })]],
    ["a second entry", [recorded(ADDRESS, call), recorded(ADDRESS, transfer)]],
    ["no entry", []],
    ["somebody else's entry", [recorded(Keypair.random().publicKey(), call)]],
    ["the relayer's own authority", [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: recorded(ADDRESS, call).rootInvocation })]],
  ])("refuses %s", async (_name, entries) => {
    await expect(sign(entries)).rejects.toThrow("AUTH_MISMATCH");
  });

  it("refuses the address as its own relayer and a key that is not the address's", async () => {
    await expect(signCall(prepared, me, recordedFor(prepared), { ...SEEN, relayer: ADDRESS })).rejects.toThrow("REQUEST_INVALID");
    await expect(signCall(prepared, relayer, recordedFor(prepared), SEEN)).rejects.toThrow("REQUEST_INVALID");
  });

  it("refuses an expired, a too lasting and a forged signature", async () => {
    const signed = await sign(recordedFor(prepared));
    expect(() => checkSigned(signed, prepared, { ...SEEN, latestLedger: 1060 })).toThrow("REQUEST_INVALID");
    expect(() => checkSigned(signed, prepared, { ...SEEN, latestLedger: 100 })).toThrow("REQUEST_INVALID");
    expect(() => checkSigned(recordedFor(prepared), prepared, SEEN)).toThrow("REQUEST_INVALID");
    expect(() => checkSigned(signed, prepared, { ...SEEN, passphrase: "Public Global Stellar Network ; September 2015" })).toThrow("REQUEST_INVALID");
    const moved = xdr.SorobanAuthorizationEntry.fromXdr(signed[0]!.toXdr("base64"), "base64");
    const other = prepareCall(ADDRESS, { ...deposit, amount: 1n }, CONTEXT);
    const transplanted = new xdr.SorobanAuthorizationEntry({ credentials: moved.credentials, rootInvocation: recordedFor(other)[0]!.rootInvocation });
    expect(() => checkSigned([transplanted], other, SEEN)).toThrow("REQUEST_INVALID");
  });

  it("lets the relayer sign only that one call, from its own account", async () => {
    const auth = await sign(recordedFor(prepared));
    const tx = (source: string, args = prepared.args.map((a) => a.val), extra = false) => {
      const b = new TransactionBuilder(new Account(source, "1"), { fee: "1000", networkPassphrase: PASSPHRASE })
        .addOperation(Operation.invokeContractFunction({ contract: prepared.contract, function: prepared.fn, args, auth }));
      if (extra) b.addOperation(Operation.payment({ destination: ADDRESS, asset: Asset.native(), amount: "1" }));
      return b.setTimeout(60).build();
    };
    expect(() => checkTransaction(tx(relayer.publicKey()), prepared, SEEN)).not.toThrow();
    expect(() => checkTransaction(tx(ADDRESS), prepared, SEEN)).toThrow("REQUEST_INVALID");
    expect(() => checkTransaction(tx(relayer.publicKey(), [...prepared.args.map((a) => a.val).slice(1)]), prepared, SEEN)).toThrow("REQUEST_INVALID");
    expect(() => checkTransaction(tx(relayer.publicKey(), undefined, true), prepared, SEEN)).toThrow("REQUEST_INVALID");
  });

  it("needs nothing from anybody to activate, and accepts no entry for it", async () => {
    const activate = prepareCall(ADDRESS, { kind: "activate", group: GROUP, hash: H }, CONTEXT);
    await expect(signCall(activate, me, [], SEEN)).resolves.toEqual([]);
    await expect(signCall(activate, me, recordedFor(prepared), SEEN)).rejects.toThrow("AUTH_MISMATCH");
  });
});
