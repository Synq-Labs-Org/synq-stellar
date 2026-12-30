// LOCAL_UNIT. Every transaction and number below is a local FIXTURE built in this file. Nothing here was returned by
// the hosted DeFindex SDK or API, and no network is contacted.
import { Account, Asset, Keypair, Operation, StrKey, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { fromXdrInvocation, toWire, type Invocation } from "@sync-stellar/chain-stellar";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { describe, expect, it } from "vitest";
import {
  CIRCLE_USDC, MANIFEST, VAULT, checkHostedTransaction, depositArgs, expectedAuth, exposureReports, lockFees, netTotal,
  sharesForDeposit, valueOfShares, withdrawArgs, type Composition, type HostedResponse, type Requested,
} from "../src/index.ts";

const source = Keypair.random().publicKey();
const attacker = Keypair.random().publicKey();
const otherContract = StrKey.encodeContract(Buffer.alloc(32, 7));
const NOW = 2_000_000_000n;
const AMOUNT = 100_000_000n;

const args = depositArgs(AMOUNT, source);
const want: Requested = {
  source, contract: VAULT.address, fn: "deposit", args,
  auth: expectedAuth(source, VAULT.address, "deposit", args, { asset: CIRCLE_USDC, amount: AMOUNT }),
  maxFee: 5_000_000n, now: NOW, maxTtlSecs: 300n,
};

interface Shape {
  passphrase?: string; txSource?: string; contract?: string; fn?: string; args?: readonly xdr.ScVal[];
  auth?: Invocation[]; fee?: string; maxTime?: bigint; extraOp?: boolean; sign?: Keypair; opSource?: string;
}

const address = (a: string) => nativeToScVal(a, { type: "address" });
const transfer = (to: string, amount = AMOUNT, asset = CIRCLE_USDC): Invocation =>
  ({ contract: asset, fn: "transfer", args: [address(source), address(to), nativeToScVal(amount, { type: "i128" })] });
const honest: Invocation = { contract: VAULT.address, fn: "deposit", args, sub: [transfer(VAULT.address)] };

const entry = (node: Invocation): xdr.SorobanAuthorizationEntry => {
  const build = (n: Invocation): xdr.SorobanAuthorizedInvocation => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: address(n.contract).type === "scvAddress" ? (address(n.contract) as { address: xdr.ScAddress }).address : (() => { throw new Error("fixture"); })(),
      functionName: n.fn, args: [...n.args],
    })),
    subInvocations: (n.sub ?? []).map(build),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: build(node),
  });
};

function fixture(s: Shape = {}): HostedResponse {
  const builder = new TransactionBuilder(new Account(s.txSource ?? source, "41"), {
    fee: s.fee ?? "1000000", networkPassphrase: TESTNET_PASSPHRASE,
    timebounds: { minTime: "0", maxTime: String(s.maxTime ?? NOW + 120n) },
  }).addOperation(Operation.invokeContractFunction({
    contract: s.contract ?? VAULT.address, function: s.fn ?? "deposit", args: [...(s.args ?? args)],
    auth: (s.auth ?? [honest]).map(entry), ...(s.opSource ? { source: s.opSource } : {}),
  }));
  if (s.extraOp) builder.addOperation(Operation.payment({ destination: attacker, asset: Asset.native(), amount: "1" }));
  const tx = builder.build();
  if (s.sign) tx.sign(s.sign);
  return { xdr: tx.toXDR(), networkPassphrase: s.passphrase ?? TESTNET_PASSPHRASE };
}

const code = (response: HostedResponse): string => {
  try {
    checkHostedTransaction(response, want);
    return "ACCEPTED";
  } catch (error) {
    if (error instanceof Refusal) return error.code;
    throw error;
  }
};

describe("P09-T06 a transaction from the hosted SDK is checked before signing", () => {
  it("accepts exactly the requested call", () => {
    expect(code(fixture())).toBe("ACCEPTED");
    expect(fromXdrInvocation(entry(honest).rootInvocation)).toEqual(toWire(honest));
  });

  it.each<[string, Shape, string]>([
    ["another network", { passphrase: "Public Global Stellar Network ; September 2015" }, "HOSTED_NETWORK_MISMATCH"],
    ["another source", { txSource: attacker }, "HOSTED_SOURCE_MISMATCH"],
    ["another operation source", { opSource: attacker }, "HOSTED_SOURCE_MISMATCH"],
    ["another contract", { contract: otherContract }, "HOSTED_CONTRACT_MISMATCH"],
    ["another function", { fn: "set_manager" }, "HOSTED_FUNCTION_MISMATCH"],
    ["a larger amount", { args: depositArgs(AMOUNT * 10n, source) }, "HOSTED_ARGS_MISMATCH"],
    ["another depositor", { args: depositArgs(AMOUNT, attacker) }, "HOSTED_ARGS_MISMATCH"],
    ["invest switched off", { args: depositArgs(AMOUNT, source, false) }, "HOSTED_ARGS_MISMATCH"],
    ["an extra argument", { args: [...args, nativeToScVal(true)] }, "HOSTED_ARGS_MISMATCH"],
    ["a second operation", { extraOp: true }, "HOSTED_OPERATION_COUNT"],
    ["an extra nested transfer", { auth: [{ ...honest, sub: [transfer(VAULT.address), transfer(attacker)] }] }, "AUTH_MISMATCH"],
    ["a redirected transfer", { auth: [{ ...honest, sub: [transfer(attacker)] }] }, "AUTH_MISMATCH"],
    ["a larger nested transfer", { auth: [{ ...honest, sub: [transfer(VAULT.address, AMOUNT + 1n)] }] }, "AUTH_MISMATCH"],
    ["a second authorization", { auth: [honest, transfer(attacker)] }, "AUTH_MISMATCH"],
    ["no authorization", { auth: [] }, "AUTH_MISMATCH"],
    ["a high fee", { fee: "100000000" }, "HOSTED_FEE_TOO_HIGH"],
    ["a long expiry", { maxTime: NOW + 86_400n }, "HOSTED_BAD_TIMEBOUNDS"],
    ["no expiry", { maxTime: 0n }, "HOSTED_BAD_TIMEBOUNDS"],
    ["a signature already attached", { sign: Keypair.random() }, "HOSTED_ALREADY_SIGNED"],
  ])("refuses %s", (_name, shape, expected) => {
    expect(code(fixture(shape))).toBe(expected);
  });

  it("refuses bytes that are not a transaction, a fee bump and another operation type", () => {
    expect(code({ xdr: "AAAAnot-xdr", networkPassphrase: TESTNET_PASSPHRASE })).toBe("HOSTED_UNDECODABLE");
    const inner = TransactionBuilder.fromXDR(fixture().xdr, TESTNET_PASSPHRASE);
    const bump = TransactionBuilder.buildFeeBumpTransaction(attacker, "2000000", inner as never, TESTNET_PASSPHRASE);
    expect(code({ xdr: bump.toXDR(), networkPassphrase: TESTNET_PASSPHRASE })).toBe("HOSTED_FEE_BUMP");
    const pay = new TransactionBuilder(new Account(source, "41"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
      .addOperation(Operation.payment({ destination: attacker, asset: Asset.native(), amount: "1" }))
      .setTimeout(0).build();
    expect(code({ xdr: pay.toXDR(), networkPassphrase: TESTNET_PASSPHRASE })).toBe("HOSTED_BAD_TIMEBOUNDS");
  });

  it("a withdrawal may not authorize any transfer out of our account", () => {
    const out = withdrawArgs(5n, 1n, source);
    const auth = expectedAuth(source, VAULT.address, "withdraw", out, null);
    const request = { ...want, fn: "withdraw" as const, args: out, auth };
    const call: Invocation = { contract: VAULT.address, fn: "withdraw", args: out };
    expect(() => checkHostedTransaction(fixture({ fn: "withdraw", args: out, auth: [call] }), request)).not.toThrow();
    expect(() => checkHostedTransaction(fixture({ fn: "withdraw", args: out, auth: [{ ...call, sub: [transfer(attacker)] }] }), request))
      .toThrow("AUTH_MISMATCH");
  });
});

describe("P09-T03 fees are reflected once", () => {
  const vaultFee = 1_000n;
  const holdings = { idle: 1_000n, strategyBalance: 1_100_000n };
  const report = { prevBalance: 1_000_000n, gainsOrLosses: 0n, lockedFee: 0n };

  it("takes the vault fee on the gain only, with the protocol cut inside it", () => {
    const net = netTotal(holdings, report, vaultFee);
    expect(net).toBe(1_000n + 1_100_000n - 10_000n);
    expect(valueOfShares(500n, net, 1_000n)).toBe(net / 2n);
  });

  it("does not charge again once locked, or after the fee is paid out", () => {
    const locked = lockFees(report, holdings.strategyBalance, vaultFee);
    expect(netTotal(holdings, locked, vaultFee)).toBe(netTotal(holdings, report, vaultFee));
    const paid = { prevBalance: holdings.strategyBalance - locked.lockedFee, gainsOrLosses: 0n, lockedFee: 0n };
    expect(netTotal({ ...holdings, strategyBalance: paid.prevBalance }, paid, vaultFee)).toBe(netTotal(holdings, report, vaultFee));
  });

  it("charges nothing on a loss and refuses fees above the balance", () => {
    expect(netTotal({ idle: 0n, strategyBalance: 900_000n }, report, vaultFee)).toBe(900_000n);
    expect(() => netTotal({ idle: 0n, strategyBalance: 1n }, { ...report, lockedFee: 2n, prevBalance: 1n }, vaultFee))
      .toThrow("WRONG_LOCKED_FEES");
  });

  it("quotes shares rounded down", () => {
    expect(sharesForDeposit(100n, 3_000n, 1_000n)).toBe(33n);
    expect(() => sharesForDeposit(1n, 3_000n, 1_000n)).toThrow("ZERO_AMOUNT");
  });
});

describe("exposure reports", () => {
  const composition: Composition = {
    venue: { address: "venue", wasmHash: "v" },
    assetIssuer: "issuer",
    externalVault: {
      address: "external", wasmHash: "e", admins: ["manager", "manager"],
      holdings: { idle: 1n, strategies: [{ address: "strategy", wasmHash: "s", invested: 999_999n, pool: "pool", keeper: "manager" }] },
    },
  };

  it("never understates the strategy share or exceeds the whole", () => {
    const [venue, external, strategy] = exposureReports(composition, []);
    expect(venue!.underlying).toEqual([{ node: "external", shareBps: 10_000 }]);
    expect(external!.underlying).toEqual([{ node: "strategy", shareBps: 10_000 }]);
    expect(external!.dependencies.filter((d) => d.kind === "ADMIN")).toHaveLength(1);
    expect(strategy!.underlying).toEqual([{ node: "pool", shareBps: 10_000 }]);
  });

  it("says unknown, not empty, when the composition cannot be read", () => {
    const x = composition.externalVault;
    expect(exposureReports({ ...composition, externalVault: { ...x, holdings: null } }, [])[1]!.underlying).toBeNull();
    const unread = { ...x.holdings!, strategies: [{ ...x.holdings!.strategies[0]!, pool: null }] };
    expect(exposureReports({ ...composition, externalVault: { ...x, holdings: unread } }, [])[2]!.underlying).toBeNull();
  });

  it("the manifest says the vault is developer-managed and offers only ENTER and EXIT", () => {
    expect(MANIFEST.actions).toEqual(["ENTER", "EXIT"]);
    expect(MANIFEST.contracts.filter((c) => c.role.includes("developer-managed"))).toHaveLength(2);
  });
});
