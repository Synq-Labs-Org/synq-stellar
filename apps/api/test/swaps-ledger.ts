/**
 * LOCAL_UNIT. The payment fixture ledger with a fixture of contracts/asset-swap on it: it takes what a sent call really
 * says, moves the two transfers the member signed, pays what the fixture pool gives and keeps a receipt under the
 * member and the request ID. The pool's reads are the recorded ones of plugins/aquarius, with estimates from one fixed
 * rate. Signatures are not verified. Nothing here is a network.
 */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, scValToNative, xdr, type Transaction } from "@stellar/stellar-sdk";
import type { Invocation, RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { addressEntry } from "../../../packages/chain-stellar/test/fixtures.ts";
import type { AquariusRpc } from "../../../plugins/aquarius/src/index.ts";
import { AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, TOKEN0, TOKEN1 } from "../../../plugins/aquarius/src/pins.ts";
import { fixtureServer, type ServerPatch } from "../../../plugins/aquarius/test/fixture-server.ts";
import type { SwapPrices } from "../../../packages/swaps/src/index.ts";
import { FEE_TO, PaymentLedger } from "./payments-ledger.ts";

export const SWAP = "CDZKPBKHZ2H7S7MI45TYNNQRPGPHEJSXHIVA3NE65ZFO5TKRITIUIVSD";
export const SWAP_WASM = "cc".repeat(32);
/** USDC atoms the fixture pool gives for one XLM atom, in millionths. */
const RATE = 114_000n;

const address = (a: string) => nativeToScVal(Address.fromString(a));
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));

/** What the pool gives: USDC is token 0, XLM token 1. */
export const poolPays = (inIndex: number, amount: bigint): bigint => (inIndex === 1 ? amount * RATE / 1_000_000n : amount * 1_000_000n / RATE) * 997n / 1000n;

export class SwapLedger extends PaymentLedger {
  /** What the pool delivers, when it should differ from its quote. */
  delivers: (quoted: bigint) => bigint = (quoted) => quoted;
  /** Turned on, the contract is not honest: it keeps what it is given and pays less than signed. */
  cheats = false;
  readonly executed: { member: string; id: string; fee: bigint; out: bigint }[] = [];

  private swapRead(fn: string, args: xdr.ScVal[]): xdr.ScVal {
    if (fn === "config") {
      return map({
        pool: address(AQUARIUS_POOL), token0: address(TOKEN0), token1: address(TOKEN1), pool_code: bytes(CONCENTRATED_RELEASE_HASH), fee_to: address(FEE_TO),
        fee_caps: xdr.ScVal.scvMap([[TOKEN0, 10_000_000n], [TOKEN1, 50_000_000n]].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
          .map(([t, cap]) => new xdr.ScMapEntry({ key: address(String(t)), val: i128(cap as bigint) }))),
      });
    }
    const [member, id] = args.map((a) => scValToNative(a) as unknown) as [string, Uint8Array];
    const found = this.receipts.get(`${member}:${Buffer.from(id).toString("hex")}`);
    return found ? map({ request: bytes(found.request), ledger: xdr.ScVal.scvU32(found.ledger), amount_out: i128(BigInt(found.sharesAtoms)) }) : xdr.ScVal.scvVoid();
  }

  private swapRecorded(args: xdr.ScVal[]): xdr.SorobanAuthorizationEntry {
    const [member, , , inIndex, , exactIn, , , , feeIndex, fee] = args.map((a) => scValToNative(a) as unknown) as
      [string, string, Uint8Array, number, number, bigint, bigint, bigint, bigint, number, bigint];
    const tokens = [TOKEN0, TOKEN1];
    const transfer = (token: string, to: string, amount: bigint): Invocation => ({ contract: token, fn: "transfer", args: [address(member), address(to), i128(amount)] });
    const sub = [transfer(tokens[inIndex]!, SWAP, exactIn), ...(fee > 0n ? [transfer(tokens[feeIndex]!, FEE_TO, fee)] : [])];
    return addressEntry(member, { contract: SWAP, fn: "swap", args, sub });
  }

  /** The contract's own rules; anything against them leaves the transaction failed and moves nothing. */
  private swapExecute(args: xdr.ScVal[], txHash: string): void {
    const [member, recipient, request, inIndex, outIndex, exactIn, minOut, maxOut, expiry, feeIndex, fee] = args.map((a) => scValToNative(a) as unknown) as
      [string, string, Uint8Array, number, number, bigint, bigint, bigint, bigint, number, bigint];
    const tokens = [TOKEN0, TOKEN1];
    const id = Buffer.from(request).toString("hex");
    const key = `${member}:${id}`;
    const out = this.delivers(poolPays(inIndex, exactIn));
    const held = (token: string, holder: string) => this.balances.get(`${token}:${holder}`) ?? 0n;
    const move = (token: string, from: string, to: string, atoms: bigint) => {
      this.balances.set(`${token}:${from}`, held(token, from) - atoms);
      this.balances.set(`${token}:${to}`, held(token, to) + atoms);
      return { token, from, to, atoms: String(atoms) };
    };
    const fails = this.outcome !== "SUCCESS" || this.receipts.has(key) || BigInt(this.now) > expiry
      || (!this.cheats && (out < minOut || out > maxOut))
      || held(tokens[inIndex]!, member) < exactIn + (feeIndex === inIndex ? fee : 0n) || held(tokens[feeIndex]!, member) < fee;
    if (fails) {
      this.ran.set(txHash, { status: "FAILED", ledger: this.ledger, transfers: [], shares: null });
      return;
    }
    const transfers = [
      move(tokens[inIndex]!, member, SWAP, exactIn), move(tokens[feeIndex]!, member, FEE_TO, fee),
      move(tokens[inIndex]!, SWAP, AQUARIUS_POOL, exactIn), move(tokens[outIndex]!, AQUARIUS_POOL, SWAP, out), move(tokens[outIndex]!, SWAP, recipient, out),
    ];
    const hash = createHash("sha256").update(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("swap"), ...args]).toXdr()).digest("hex");
    this.receipts.set(key, { request: hash, ledger: this.ledger, sharesAtoms: String(out), txHash });
    this.ran.set(txHash, { status: "SUCCESS", ledger: this.ledger, transfers, shares: String(out) });
    this.executed.push({ member, id, fee, out });
  }

  override asPort(): RpcPort {
    const port = super.asPort() as unknown as Record<string, (...a: unknown[]) => Promise<Record<string, unknown>>>;
    const invoked = (tx: Transaction) => {
      const call = (tx.operations[0] as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
      return { contract: Address.fromScAddress(call.contractAddress).toString(), fn: String(call.functionName), args: [...call.args] };
    };
    return {
      ...port,
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const own = keys.filter((key) => key.type === "contractData" && key.contractData.key.type === "scvLedgerKeyContractInstance"
          && Address.fromScAddress(key.contractData.contract).toString() === SWAP);
        if (!own.length) return port.getLedgerEntries!(...keys);
        return { latestLedger: this.ledger, entries: own.map((key) => ({ key, liveUntilLedgerSeq: this.ledger + 1000, val: { type: "contractData", contractData: { val: {
          type: "scvContractInstance", instance: { executable: { type: "contractExecutableWasm", wasmHash: { toXdr: () => Buffer.from(SWAP_WASM, "hex") } }, storage: [] },
        } } } })) };
      },
      simulateTransaction: async (tx: Transaction, resources: unknown, mode: string) => {
        if (tx.operations[0]?.type === "extendFootprintTtl") return port.simulateTransaction!(tx, resources, mode);
        const { contract, fn, args } = invoked(tx);
        if (contract === SWAP && mode === undefined && (fn === "config" || fn === "receipt")) {
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "1", transactionData: {}, result: { auth: [], retval: this.swapRead(fn, args) } };
        }
        if (mode === "record" && contract === SWAP) this.recorded = [this.swapRecorded(args)];
        return port.simulateTransaction!(tx, resources, mode);
      },
      sendTransaction: async (tx: Transaction) => {
        const { contract, args } = invoked(tx);
        const hash = Buffer.from(tx.hash()).toString("hex");
        try {
          return await port.sendTransaction!(tx);
        } finally {
          if (contract === SWAP && this.included.has(hash)) this.swapExecute(args, hash);
        }
      },
      getEvents: async (request: { startLedger: number; filters: { contractIds: string[]; topics: string[][] }[] }) => {
        if (request.filters[0]!.contractIds[0] !== SWAP) return port.getEvents!(request);
        const [, member, id] = request.filters[0]!.topics[0]!;
        const read = (value: string) => scValToNative(xdr.ScVal.fromXdr(value, "base64")) as unknown;
        const found = this.receipts.get(`${read(member!) as string}:${Buffer.from(read(id!) as Uint8Array).toString("hex")}`);
        return { events: found ? [{ txHash: found.txHash }] : [] };
      },
    } as unknown as RpcPort;
  }
}

/** The pool as the Aquarius client reads it, at the ledger's time. `patch` breaks it. */
export function fixturePool(ledger: SwapLedger, patch: () => ServerPatch = () => ({})): AquariusRpc {
  const server = (): AquariusRpc => fixtureServer({ latest: { sequence: ledger.ledger, closeTime: ledger.now }, ...patch() });
  return {
    getNetwork: () => server().getNetwork(),
    getLatestLedger: () => server().getLatestLedger(),
    getContractData: (...args: Parameters<AquariusRpc["getContractData"]>) => server().getContractData(...args),
    simulateTransaction: async (tx: Parameters<AquariusRpc["simulateTransaction"]>[0]) => {
      const call = (tx as unknown as { operations: { func: { invokeContract: { functionName: unknown; args: xdr.ScVal[] } } }[] }).operations[0]!.func.invokeContract;
      if (String(call.functionName) !== "estimate_swap" || patch().rpcDown) return server().simulateTransaction(tx);
      const [inIndex, , amount] = call.args.map((a) => scValToNative(a) as unknown) as [number, number, bigint];
      return { result: { retval: nativeToScVal(poolPays(inIndex, amount), { type: "u128" }) }, latestLedger: ledger.ledger } as never;
    },
  } as AquariusRpc;
}

/** Both sources agreeing with the fixture pool's rate; `skew` moves Chainlink's XLM price, `age` ages both. */
export function swapPrices(now: number, { skewBps = 0n, age = 0, moveBps = 0n } = {}): SwapPrices {
  const feedTime = BigInt(now - age);
  const at = BigInt(now);
  const set = (decimals: number, extra: bigint) => ({
    xlmUsd: { atoms: RATE * 10n ** BigInt(decimals - 6) * (10_000n + moveBps + extra) / 10_000n, decimals, feedTime },
    usdcUsd: { atoms: 10n ** BigInt(decimals), decimals, feedTime },
    observedTime: at, ledgerTime: at,
  });
  return { reflector: set(14, 0n), chainlink: set(18, skewBps) };
}
