/* eslint-disable @typescript-eslint/no-explicit-any -- RPC shapes are passed through as they are between two processes. */
/**
 * LOCAL FAULT-INJECTION CHAIN, not a network and not the contracts. The test process holds the fixture chain and serves
 * it to worker processes over Node IPC, so that what was "submitted" survives a worker that is killed.
 */
import type { ChildProcess } from "node:child_process";
import type { RpcPort } from "../../../packages/chain-stellar/src/index.ts";
// The same build the packages load: XDR values from two builds of the SDK do not mix.
import { Account, Networks, SorobanDataBuilder, TransactionBuilder, xdr } from "../../../packages/chain-stellar/node_modules/@stellar/stellar-sdk/lib/esm/index.js";

type Json = Record<string, any>;
const toXdr = (v: any): string => v.toXdr("base64");

export interface Call { readonly pid: number; readonly method: string; readonly hash: string | null }

/** Server side: answers one worker's requests from `port` and records each call that concerns a transaction. */
export function serveChain(child: ChildProcess, port: RpcPort, calls: Call[], pending: () => boolean): void {
  const chain = port as any;
  child.on("message", (message: Json) => {
    if (message.type !== "rpc") return;
    const { id, method, args } = message;
    const answer = async (): Promise<unknown> => {
      if (method === "getNetwork" || method === "getLatestLedger") return chain[method]();
      if (method === "getAccount") {
        const account = await chain.getAccount(args[0]);
        return { id: account.accountId(), sequence: account.sequenceNumber() };
      }
      if (method === "getLedgerEntries") {
        const found = await chain.getLedgerEntries(xdr.LedgerKey.fromXdr(args[0], "base64"));
        return { latestLedger: found.latestLedger, count: found.entries.length };
      }
      if (method === "getTransaction") {
        calls.push({ pid: child.pid!, method, hash: args[0] });
        const found = await chain.getTransaction(args[0]);
        if (pending()) return { ...found, status: "NOT_FOUND", resultXdr: undefined, returnValue: undefined };
        return {
          ...found,
          ...(found.resultXdr ? { resultXdr: { feeCharged: found.resultXdr.feeCharged.toString() } } : {}),
          ...(found.returnValue ? { returnValue: toXdr(found.returnValue) } : {}),
        };
      }
      const tx = TransactionBuilder.fromXdr(args[0], Networks.TESTNET);
      if (method === "sendTransaction") {
        calls.push({ pid: child.pid!, method, hash: Buffer.from(tx.hash()).toString("hex") });
        return chain.sendTransaction(tx);
      }
      const result = await chain.simulateTransaction(tx, undefined, args[1]);
      return {
        ...result,
        transactionData: result.transactionData?.build ? toXdr(result.transactionData.build()) : null,
        result: result.result && { auth: result.result.auth.map(toXdr), retval: toXdr(result.result.retval) },
      };
    };
    answer().then(
      (value) => child.connected && child.send({ id, value }),
      (error: Error) => child.connected && child.send({ id, error: error.message }),
    );
  });
}

/** Client side, inside a worker process. */
export function chainOverIpc(): RpcPort {
  let next = 0;
  const waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  process.on("message", (message: Json) => {
    const waiter = waiting.get(message.id);
    if (!waiter) return;
    waiting.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error));
    else waiter.resolve(message.value);
  });
  const call = (method: string, ...args: unknown[]): Promise<any> => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    process.send!({ type: "rpc", id, method, args });
  });
  const port = {
    getNetwork: () => call("getNetwork"),
    getLatestLedger: () => call("getLatestLedger"),
    getAccount: async (address: string) => {
      const a = await call("getAccount", address);
      return new Account(a.id, a.sequence);
    },
    getLedgerEntries: async (key: any) => {
      const found = await call("getLedgerEntries", toXdr(key));
      return { latestLedger: found.latestLedger, entries: Array.from({ length: found.count }, () => ({})) };
    },
    getTransaction: async (hash: string) => {
      const found = await call("getTransaction", hash);
      return {
        ...found,
        ...(found.resultXdr ? { resultXdr: { feeCharged: BigInt(found.resultXdr.feeCharged) } } : {}),
        ...(found.returnValue ? { returnValue: xdr.ScVal.fromXdr(found.returnValue, "base64") } : {}),
      };
    },
    sendTransaction: (tx: any) => call("sendTransaction", toXdr(tx)),
    simulateTransaction: async (tx: any, _resources: unknown, mode: string) => {
      const r = await call("simulateTransaction", toXdr(tx), mode);
      return {
        ...r,
        transactionData: r.transactionData === null ? {} : new SorobanDataBuilder(r.transactionData),
        result: r.result && {
          auth: r.result.auth.map((a: string) => xdr.SorobanAuthorizationEntry.fromXdr(a, "base64")),
          retval: xdr.ScVal.fromXdr(r.result.retval, "base64"),
        },
      };
    },
  };
  return port as unknown as RpcPort;
}
