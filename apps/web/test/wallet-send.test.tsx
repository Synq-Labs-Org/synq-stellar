// @vitest-environment jsdom
/**
 * LOCAL_UNIT. What a wallet is asked to sign is read in the browser first. The transactions come from the Stellar SDK,
 * the server is a stub and the wallet is SIMULATED, so nothing here is evidence of either.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, Address, Asset, Keypair, Memo, nativeToScVal, Networks, Operation, StrKey, TransactionBuilder, xdr } from "../../../packages/identity/test/sdk.ts";
import { TOKENS, USDC_ISSUER } from "../src/lib/pins.ts";
import { setWalletLoader } from "../src/lib/walletAdapter.ts";
import { readWalletSend, type Expected } from "../src/lib/walletSend.ts";
import { WalletSend } from "../src/views/WalletSend.tsx";
import { json } from "./helpers.ts";

vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});

const WALLET = Keypair.random().publicKey(), OTHER = Keypair.random().publicKey();
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 7));
const usdc = new Asset("USDC", USDC_ISSUER);

interface Made { source?: string; fee?: string; seconds?: number; operations?: ReturnType<typeof Operation.payment>[]; memo?: boolean }
function made({ source = WALLET, fee = "10000", seconds = 300, operations, memo }: Made = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const builder = new TransactionBuilder(new Account(source, "4"), { fee, networkPassphrase: Networks.TESTNET, timebounds: { minTime: now, maxTime: now + seconds } });
  for (const operation of operations ?? [Operation.payment({ destination: OTHER, asset: Asset.native(), amount: "1.5000000" })]) builder.addOperation(operation);
  if (memo) builder.addMemo(Memo.text("hi"));
  return builder.build().toXdr();
}
const expected: Expected = { source: WALLET, destination: OTHER, asset: "XLM", atoms: "15000000", createAccount: false };
const pay = (over: { destination?: string; asset?: InstanceType<typeof Asset>; amount?: string; source?: string } = {}) =>
  Operation.payment({ destination: OTHER, asset: Asset.native(), amount: "1.5000000", ...over });

/** A transfer as the server builds it: the simulation's own authority and a resource declaration. */
function transfer(over: { token?: string; to?: string; atoms?: bigint; fn?: string; extra?: boolean } = {}): string {
  const args = [new Address(WALLET).toScVal(), new Address(over.to ?? ACCOUNT).toScVal(), nativeToScVal(over.atoms ?? 15_000_000n, { type: "i128" })];
  const call = new xdr.InvokeContractArgs({ contractAddress: new Address(over.token ?? TOKENS.XLM).toScAddress(), functionName: over.fn ?? "transfer", args });
  const invocation = (sub: xdr.SorobanAuthorizedInvocation[]) => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: sub,
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(over.extra ? [invocation([])] : []),
  });
  const operation = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [auth] });
  const now = Math.floor(Date.now() / 1000);
  return new TransactionBuilder(new Account(WALLET, "4"), { fee: "60000", networkPassphrase: Networks.TESTNET, timebounds: { minTime: now, maxTime: now + 300 } })
    .addOperation(operation)
    .setSorobanData(new xdr.SorobanTransactionData({
      ext: xdr.SorobanTransactionDataExt.v0(), resourceFee: 50_000n,
      resources: new xdr.SorobanResources({ footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }), instructions: 1, diskReadBytes: 1, writeBytes: 1 }),
    }))
    .build().toXdr();
}
const toAccount: Expected = { ...expected, destination: ACCOUNT };

describe("what a wallet is asked to sign", () => {
  it("is read: the payment, the USDC payment, an account opened and a transfer", () => {
    expect(readWalletSend(made(), expected)).toMatchObject({ operation: "PAYMENT", maxFeeStroops: 10_000n });
    expect(readWalletSend(made({ operations: [pay({ asset: usdc })] }), { ...expected, asset: "USDC" }).operation).toBe("PAYMENT");
    const open = made({ operations: [Operation.createAccount({ destination: OTHER, startingBalance: "1.5000000" })] });
    expect(readWalletSend(open, { ...expected, createAccount: true }).operation).toBe("CREATE_ACCOUNT");
    expect(() => readWalletSend(open, expected)).toThrow("PAYLOAD_MISMATCH");
    expect(readWalletSend(transfer(), toAccount)).toMatchObject({ operation: "TRANSFER", maxFeeStroops: 110_000n });
  });

  it.each([
    ["another recipient", () => made({ operations: [pay({ destination: WALLET })] }), expected],
    ["another amount", () => made({ operations: [pay({ amount: "1.5000001" })] }), expected],
    ["another asset", () => made({ operations: [pay({ asset: usdc })] }), expected],
    ["a USDC of another issuer", () => made({ operations: [pay({ asset: new Asset("USDC", OTHER) })] }), { ...expected, asset: "USDC" }],
    ["another paying account", () => made({ source: OTHER }), expected],
    ["a source of its own on the operation", () => made({ operations: [pay({ source: OTHER })] }), expected],
    ["a second operation", () => made({ operations: [pay(), pay()] }), expected],
    ["a memo", () => made({ memo: true }), expected],
    ["a high fee", () => made({ fee: "10001" }), expected],
    ["a long time limit", () => made({ seconds: 3600 }), expected],
    ["an account merge", () => made({ operations: [Operation.accountMerge({ destination: OTHER }) as never] }), expected],
    ["another token", () => transfer({ token: TOKENS.USDC }), toAccount],
    ["another function", () => transfer({ fn: "approve" }), toAccount],
    ["another transfer recipient", () => transfer({ to: StrKey.encodeContract(Buffer.alloc(32, 8)) }), toAccount],
    ["another transfer amount", () => transfer({ atoms: 15_000_001n }), toAccount],
    ["a call under the transfer", () => transfer({ extra: true }), toAccount],
    ["a classic payment to a contract account", () => made(), toAccount],
    ["not a transaction", () => "AAAA", expected],
  ] as [string, () => string, Expected][])("is refused with %s", (_name, build, wanted) => {
    expect(() => readWalletSend(build(), wanted)).toThrow(/PAYLOAD_MISMATCH/);
  });

  it("is refused once its time is past, or already signed", () => {
    const tx = made();
    expect(() => readWalletSend(tx, expected, Date.now() + 301_000)).toThrow("expired");
    const signed = TransactionBuilder.fromXdr(tx, Networks.TESTNET);
    signed.sign(Keypair.random());
    expect(() => readWalletSend(signed.toXdr(), expected)).toThrow("PAYLOAD_MISMATCH");
  });
});

describe("the payment screen for a wallet (simulated)", () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });
  const view = (unsignedXdr: string | null, over: object = {}) => ({
    id: "ab".repeat(32), state: "BUILT", reason: null, source: WALLET, destination: OTHER, personId: null, asset: "XLM", amountAtoms: "15000000",
    operation: "PAYMENT", maxFeeStroops: "10000", chargedStroops: null, expiresAt: new Date(Date.now() + 3e5).toISOString(), txHash: "cd".repeat(32),
    unsignedXdr, mayStillLand: true, ...over,
  });
  function stub(current: () => object, submit: () => Response) {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      return init.method === "POST" ? submit() : json(current());
    }));
    return calls;
  }
  const signer = () => {
    const sign = vi.fn(async () => "c2lnbmVk");
    setWalletLoader(async () => ({
      name: "Simulated wallet", connect: async () => ({ address: WALLET, networkPassphrase: Networks.TESTNET }),
      signMessage: async () => "", signAuthEntry: async () => "", signTransaction: sign,
    }));
    return sign;
  };
  const show = () => render(<WalletSend send={{ id: "ab".repeat(32), expected }} onClose={() => {}} />);

  it("offers nothing to sign when the server built something else, and never reaches the wallet", async () => {
    const sign = signer();
    stub(() => view(made({ operations: [pay({ amount: "99.0000000" })] })), () => json({}));
    show();
    await screen.findByText(/is not the payment shown/);
    expect(screen.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
    expect(sign).not.toHaveBeenCalled();
  });

  it("says a lost answer may still go through, and offers no second signature", async () => {
    const sign = signer();
    const calls = stub(() => view(made()), () => json({ error: { code: "INTERNAL", requestId: "r" } }, 500));
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Sign in your wallet" }));
    await screen.findByText("May still go through.");
    expect(screen.queryByRole("button", { name: "Sign in your wallet" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Nothing (moved|was paid)/);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  });

  it.each([
    ["confirmed", { state: "CONFIRMED", mayStillLand: false }, /Confirmed\. Read back from the ledger/],
    ["expired for good", { state: "EXPIRED", mayStillLand: false }, /Nothing was paid/],
    ["cancelled with a signed copy perhaps out", { state: "CANCELLED", mayStillLand: true }, /could still go through/],
    ["unknown", { state: "UNKNOWN", mayStillLand: true }, /May still go through/],
  ] as [string, object, RegExp][])("reads %s", async (_name, over, said) => {
    stub(() => view(null, over), () => json({}));
    show();
    await screen.findByRole("heading", { name: "Payment from your wallet" });
    await vi.waitFor(() => expect(document.body.textContent).toMatch(said));
    if ((over as { mayStillLand: boolean }).mayStillLand) expect(document.body.textContent).not.toContain("Nothing was paid");
  });
});
