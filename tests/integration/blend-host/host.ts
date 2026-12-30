/**
 * The local host of contracts/tests/tests/upstream_serve.rs (release Sync WASM, real Blend v2 pool WASM, real SAC,
 * price-mock oracle), and an RPC in front of it so that product code reads and sends as it would through testnet's.
 * LOCAL_UPSTREAM. The RPC itself, its hashes and its resource figures are invented; signatures are not verified (the
 * host is given exactly the authorization each transaction carries).
 *
 * `SYNC_BLEND_SERVER` is the built test binary:
 * `cargo test --release -p sync-tests --features upstream --test upstream_blend --no-run`, with `SYNC_WASM_DIR` set
 * when it runs.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { createChainClient, type ChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { Account, Address, SorobanDataBuilder, TESTNET_PASSPHRASE, xdr, type Transaction } from "./deps.ts";

export const SERVER = process.env.SYNC_BLEND_SERVER;
export const WASM_DIR = process.env.SYNC_WASM_DIR;
export const available = Boolean(SERVER && existsSync(SERVER) && WASM_DIR);
export const UNIT = 10_000_000n;

export interface Info {
  vault: string; mandate: string; authority: string; asset: string; other: string; pool: string; members: string[];
  wasm: { mandate: string; authority: string; vault: string; pool: string };
}
export interface Outcome { ok: boolean; value?: string; code?: number; detail?: string }
export interface State {
  now: number;
  valuation: { idle: string; positions: string; debt: string; nav: string; totalShares: string; reservedExits: string } | null;
  requests: { id: number; shares: string; earmarked: string }[];
  shares: string[]; locked: string[]; wallets: string[]; walletsOther: string[];
  vaultBalance: string; vaultOther: string; poolCash: string;
  bSupply: string; bCollateral: string; dBase: string; dOther: string; bRate: string; dRate: string; dRateOther: string;
  conserved: [boolean, boolean];
}

interface Invoked { ok: boolean; code?: number; detail?: string; retval?: string; events?: { contract: string; topics: string[]; value: string }[] }

export class BlendHost {
  private child: ChildProcessWithoutNullStreams;
  private waiting: ((answer: unknown) => void)[] = [];
  private stderr = "";

  constructor() {
    this.child = spawn(SERVER!, ["upstream_serve::serve", "--exact", "--ignored", "--nocapture"], { env: { ...process.env, RUST_BACKTRACE: "0" } });
    this.child.stderr.on("data", (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-4000); });
    this.child.on("exit", () => this.waiting.splice(0).forEach((done) => done(new Error(`the host exited: ${this.stderr}`))));
    createInterface({ input: this.child.stdout }).on("line", (line) => { if (line.startsWith("@@")) this.waiting.shift()!(JSON.parse(line.slice(2))); });
  }

  ask<T = Outcome>(request: Record<string, unknown>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.waiting.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer as T)));
      this.child.stdin.write(`${JSON.stringify(request, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}\n`);
    });
  }

  world(options: { members: number; debt: "base" | "foreign" | null; minLiquidBps: number; maxExposureBps: number; time?: number }) {
    return this.ask<Info>({ cmd: "world", ...options });
  }
  state(requests: number[] = []) { return this.ask<State>({ cmd: "state", requests }); }
  stop() { this.child.kill(); }

  /** A chain client whose RPC is this host. `sends` lists every call that was sent, with its outcome. */
  chain(): { client: ChainClient; sends: { fn: string; ok: boolean; code?: number }[] } {
    const sends: { fn: string; ok: boolean; code?: number }[] = [];
    const results = new Map<string, { answer: Invoked; ledger: number; time: number }>();
    const events: { id: string; contract: string; ledger: number; txHash: string; topics: string[]; value: string }[] = [];
    let sequence = 100;
    const ledger = () => this.ask<{ sequence: number; time: number }>({ cmd: "ledger" });
    const call = (tx: Transaction) => {
      const op = tx.operations[0] as unknown as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
      const f = op.func.value as xdr.InvokeContractArgs;
      return {
        contract: Address.fromScAddress(f.contractAddress).toString(), fn: f.functionName.toString(),
        args: f.args.map((a) => a.toXdr("base64")), auth: (op.auth ?? []).map((a) => a.toXdr("base64")), entries: op.auth ?? [],
      };
    };
    const port = {
      getNetwork: async () => ({ passphrase: TESTNET_PASSPHRASE, protocolVersion: "LOCAL" }),
      getAccount: async (id: string) => new Account(id, String(sequence)),
      getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: (await ledger()).sequence }),
      getLatestLedger: async () => { const l = await ledger(); return { id: "LOCAL", sequence: l.sequence, closeTime: String(l.time) }; },
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const found = await this.ask<{ key: string; val: string }[]>({ cmd: "entries", keys: keys.map((k) => k.toXdr("base64")) });
        return { latestLedger: (await ledger()).sequence, entries: found.map((e) => ({ key: xdr.LedgerKey.fromXdr(e.key, "base64"), val: xdr.LedgerEntryData.fromXdr(e.val, "base64"), lastModifiedLedgerSeq: 0 })) };
      },
      simulateTransaction: async (tx: Transaction) => {
        const { entries, ...request } = call(tx);
        const answer = await this.ask<Invoked>({ cmd: "sim", ...request });
        const base = { _parsed: true, id: "LOCAL", latestLedger: (await ledger()).sequence, events: [] };
        if (!answer.ok) return { ...base, error: `HostError: Error(Contract, #${answer.code}) ${answer.detail ?? ""}` };
        return { ...base, transactionData: new SorobanDataBuilder(), minResourceFee: "100", result: { auth: entries, retval: xdr.ScVal.fromXdr(answer.retval!, "base64") } };
      },
      sendTransaction: async (tx: Transaction) => {
        const { contract, fn, args, auth } = call(tx);
        const request = { contract, fn, args, auth };
        const hash = Buffer.from(tx.hash()).toString("hex");
        const at = await ledger();
        const answer = await this.ask<Invoked>({ cmd: "send", ...request });
        sequence++;
        results.set(hash, { answer, ledger: at.sequence, time: at.time });
        sends.push({ fn: request.fn, ok: answer.ok, ...(answer.ok ? {} : { code: answer.code }) });
        (answer.events ?? []).forEach((e, n) => events.push({
          id: `${(BigInt(at.sequence) << 32n).toString().padStart(19, "0")}-${String(n).padStart(10, "0")}`, ledger: at.sequence, txHash: hash, ...e,
        }));
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => {
        const found = results.get(hash);
        const now = await ledger();
        const base = { txHash: hash, latestLedger: now.sequence, latestLedgerCloseTime: String(now.time), oldestLedger: 1, oldestLedgerCloseTime: "0" };
        if (!found) return { ...base, status: "NOT_FOUND" };
        return { ...base, status: found.answer.ok ? "SUCCESS" : "FAILED", ledger: found.ledger, resultXdr: { feeCharged: 100n },
          ...(found.answer.ok ? { returnValue: xdr.ScVal.fromXdr(found.answer.retval!, "base64") } : {}) };
      },
      getEvents: async (q: { filters: { contractIds: string[] }[]; startLedger?: number; cursor?: string }) => {
        const matched = events.filter((e) => q.filters[0]!.contractIds.includes(e.contract) && (q.cursor ? e.id > q.cursor : e.ledger >= q.startLedger!));
        return {
          events: matched.map((e) => ({ id: e.id, contractId: { toString: () => e.contract }, ledger: e.ledger, txHash: e.txHash,
            topic: e.topics.map((t) => xdr.ScVal.fromXdr(t, "base64")), value: xdr.ScVal.fromXdr(e.value, "base64") })),
          cursor: matched.at(-1)?.id ?? q.cursor ?? `${(BigInt(q.startLedger!) << 32n).toString().padStart(19, "0")}-0000000000`,
        };
      },
    } as unknown as RpcPort;
    return { sends, client: createChainClient({ rpcUrl: "https://local-host.invalid", server: port, evidence: "LOCAL_UPSTREAM" }) };
  }
}
