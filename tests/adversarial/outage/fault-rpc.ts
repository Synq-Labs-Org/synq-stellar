/**
 * FAULT INJECTION. Soroban JSON-RPC over local HTTP in front of an in-process fixture chain, so the real SDK client
 * parses real wire bytes. Ledgers, hashes and results are invented.
 */
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { rpc, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, xdr } from "../../../packages/identity/test/sdk.ts";
import { faultServer, type Fault } from "./fault-server.ts";

const PASSPHRASE = "Test SDF Network ; September 2015";
const zeros = (n: number) => Buffer.alloc(n).toString("base64");
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigInt64BE(n); return b; };

const result = (fee: bigint, ok: boolean) => Buffer.concat([u64(fee), u32(ok ? 0 : -1), u32(0), u32(0)]).toString("base64");
/** TransactionMeta v3 carrying only a return value. */
const meta = (value: xdr.ScVal) =>
  Buffer.concat([u32(3), u32(0), u32(0), u32(0), u32(0), u32(1), u32(0), u32(0), Buffer.from(value.toXdr()), u32(0)]).toString("base64");
const accountEntry = (id: string, sequence: string) => Buffer.concat([
  u32(0), u32(0), StrKey.decodeEd25519PublicKey(id), u64(0n), u64(BigInt(sequence)), u32(0), u32(0), u32(0), u32(0), Buffer.from([1, 0, 0, 0]), u32(0), u32(0),
]).toString("base64");

export interface Call { method: string; mode?: string }
export interface Rule {
  /** Which fault this call meets, if any. */
  fault?: (call: Call) => Fault | undefined;
  /** Which node of a load-balanced endpoint answers this call. */
  node?: (call: Call) => RpcPort | undefined;
}

export async function faultRpc(main: RpcPort) {
  const state: Rule & { requests: string[] } = { requests: [] };
  const envelopes = new Map<string, string>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- wire JSON
  async function answer(method: string, params: any, node: any): Promise<unknown> {
    switch (method) {
      case "getNetwork": return { passphrase: (await node.getNetwork()).passphrase, protocolVersion: "22" };
      case "getHealth": return { status: "healthy", latestLedger: (await node.getLatestLedger()).sequence, oldestLedger: 1 };
      case "getLatestLedger": {
        const l = await node.getLatestLedger();
        return { id: "FIXTURE", sequence: l.sequence, protocolVersion: 22, closeTime: l.closeTime, headerXdr: zeros(324), metadataXdr: zeros(4 + 32 + 324 + 4 + 36 + 12) };
      }
      case "getLedgerEntries": {
        const key = xdr.LedgerKey.fromXdr(params.keys[0], "base64");
        const sequence = (await node.getLatestLedger()).sequence;
        if (key.type === "account") {
          const id = StrKey.encodeEd25519PublicKey(Buffer.from(key.account.accountId.toXdr().subarray(4)));
          return { latestLedger: sequence, entries: [{ key: params.keys[0], xdr: accountEntry(id, (await node.getAccount(id)).sequenceNumber()), lastModifiedLedgerSeq: 1 }] };
        }
        const found = await node.getLedgerEntries(key);
        const filler = accountEntry(StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0");
        return { latestLedger: found.latestLedger, entries: found.entries.map(() => ({ key: params.keys[0], xdr: filler, lastModifiedLedgerSeq: 1 })) };
      }
      case "simulateTransaction": {
        const r = await node.simulateTransaction(TransactionBuilder.fromXdr(params.transaction, PASSPHRASE), undefined, params.authMode);
        if (r.error) return { latestLedger: r.latestLedger, error: r.error };
        const data = typeof r.transactionData?.build === "function" ? r.transactionData : new SorobanDataBuilder();
        return {
          latestLedger: r.latestLedger, events: [], minResourceFee: r.minResourceFee, transactionData: data.build().toXdr("base64"),
          results: [{ auth: r.result.auth.map((a: xdr.SorobanAuthorizationEntry) => a.toXdr("base64")), xdr: r.result.retval.toXdr("base64") }],
        };
      }
      case "sendTransaction": {
        const tx = TransactionBuilder.fromXdr(params.transaction, PASSPHRASE) as Transaction;
        envelopes.set(Buffer.from(tx.hash()).toString("hex"), params.transaction);
        const sent = await node.sendTransaction(tx);
        const l = await node.getLatestLedger();
        return { status: sent.status, hash: sent.hash, latestLedger: l.sequence, latestLedgerCloseTime: l.closeTime };
      }
      case "getTransaction": {
        const found = await node.getTransaction(params.hash);
        const { status, latestLedger, latestLedgerCloseTime, oldestLedger, oldestLedgerCloseTime } = found;
        const base = { status, txHash: params.hash, latestLedger, latestLedgerCloseTime, oldestLedger, oldestLedgerCloseTime };
        if (status === "NOT_FOUND") return base;
        return {
          ...base, ledger: found.ledger, createdAt: 0, applicationOrder: 1, feeBump: false, envelopeXdr: envelopes.get(params.hash),
          resultXdr: result(found.resultXdr.feeCharged, status === "SUCCESS"), resultMetaXdr: meta(found.returnValue ?? xdr.ScVal.scvVoid()),
        };
      }
      default: throw new Error(`no such method ${method}`);
    }
  }

  const read = (body: string) => JSON.parse(body) as { method: string; params: { authMode?: string } | null };
  const callOf = (body: string): Call => {
    const { method, params } = read(body);
    return { method, ...(params?.authMode ? { mode: params.authMode } : {}) };
  };
  const server = await faultServer(async (_req, body) => {
    const call = callOf(body);
    const fault = state.fault?.(call);
    const value = fault === "empty" ? {} : await answer(call.method, read(body).params, state.node?.(call) ?? main);
    return { status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: value }) };
  }, (_req, body) => {
    const call = callOf(body);
    state.requests.push(call.method);
    return state.fault?.(call);
  });

  return {
    ...server,
    state,
    /** How many times the client actually sent a transaction, whatever became of it. */
    sends: () => state.requests.filter((m) => m === "sendTransaction").length,
    heal() { delete state.fault; delete state.node; },
    /** The real SDK client; only its timeout is shortened from the 20 s default. */
    client: () => createChainClient({ rpcUrl: server.url, server: new rpc.Server(server.url, { allowHttp: true, timeout: 700 }) }),
  };
}

export type FaultRpc = Awaited<ReturnType<typeof faultRpc>>;
