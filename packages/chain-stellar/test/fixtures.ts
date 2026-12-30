/**
 * LOCAL_UNIT fixtures. Nothing here touches a network: FixtureRpc is an in-process stand-in, its ids say
 * FIXTURE and none of its hashes or ledgers is evidence of anything.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Account, Address, Keypair, nativeToScVal, SorobanDataBuilder, StrKey, Transaction, xdr } from "@stellar/stellar-sdk";
import { Refusal, TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import {
  createChainClient, settlementFor, toWire, TRANSITIONS,
  type ExecutionRecord, type ExecutionStore, type Invocation, type RpcPort,
} from "../src/index.ts";

export { Address, Keypair, nativeToScVal, xdr };
export const fixtureContract = (name: string) => StrKey.encodeContract(createHash("sha256").update(name).digest());
export const address = (a: string) => nativeToScVal(Address.fromString(a));
export const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });

export function invocationXdr(node: Invocation): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(node.contract).toScAddress(), functionName: node.fn, args: [...node.args],
    })),
    subInvocations: (node.sub ?? []).map(invocationXdr),
  });
}

/** An unsigned address-credential entry, as a recording simulation returns it. */
export function addressEntry(signer: string, invocation: Invocation, nonce = 7n): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(signer).toScAddress(), nonce, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: invocationXdr(invocation),
  });
}

export function sourceEntry(invocation: Invocation): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocationXdr(invocation) });
}

/** A syntactically valid, meaningless signature value. */
export function presigned(signer: string, invocation: Invocation, nonce = 7n): string {
  const entry = addressEntry(signer, invocation, nonce);
  const c = entry.credentials.value as xdr.SorobanAddressCredentials;
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: c.address, nonce, signatureExpirationLedger: 5000, signature: nativeToScVal("fixture-signature"),
    })),
    rootInvocation: entry.rootInvocation,
  }).toXdr("base64");
}

export class FixtureRpc {
  passphrase = TESTNET_PASSPHRASE;
  now = 2_000_000_000;
  ledger = 1000;
  oldestCloseTime = 1_999_000_000;
  recorded: xdr.SorobanAuthorizationEntry[] = [];
  simulationError: string | null = null;
  minResourceFee = "5000";
  send: "ACCEPT" | "LOSE_RESPONSE" | "DROP" | "ERROR" = "ACCEPT";
  outcome: "SUCCESS" | "FAILED" = "SUCCESS";
  feeCharged = 3000n;
  sent: string[] = [];
  included = new Set<string>();
  simulations: string[] = [];
  /** The resource fee of extending entries' lifetimes: the rent. */
  rentFee = "0";

  asPort(): RpcPort {
    const port = {
      getNetwork: async () => ({ passphrase: this.passphrase, protocolVersion: "FIXTURE" }),
      getAccount: async (id: string) => new Account(id, String(100 + this.included.size)),
      /** Holds no entry unless a test gives it some. */
      getLedgerEntries: async () => ({ latestLedger: this.ledger, entries: [] as unknown[] }),
      getLatestLedger: async () => ({ id: "FIXTURE", sequence: this.ledger, closeTime: String(this.now) }),
      simulateTransaction: async (tx: Transaction, _resources: unknown, mode: string) => {
        if (tx.operations[0]?.type === "extendFootprintTtl") {
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], transactionData: new SorobanDataBuilder().setResourceFee(BigInt(this.rentFee)), minResourceFee: this.rentFee };
        }
        this.simulations.push(mode);
        const operation = tx.operations[0] as { auth?: xdr.SorobanAuthorizationEntry[] };
        // The RPC records entries only for a transaction that carries none, and says exactly this otherwise.
        if (mode === "record" && operation.auth?.length) {
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: "cannot set authMode to 'record' with an auth footprint" };
        }
        if (this.simulationError) return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], error: this.simulationError };
        return {
          _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], transactionData: new SorobanDataBuilder().setResourceFee(BigInt(this.minResourceFee)), minResourceFee: this.minResourceFee,
          result: { auth: mode === "record" ? this.recorded : (operation.auth ?? []), retval: xdr.ScVal.scvVoid() },
        };
      },
      sendTransaction: async (tx: Transaction) => {
        const hash = Buffer.from(tx.hash()).toString("hex");
        this.sent.push(hash);
        if (this.send === "DROP") throw new Error("FIXTURE connection reset before the request arrived");
        if (this.send === "ERROR") return { status: "ERROR", hash };
        this.included.add(hash);
        if (this.send === "LOSE_RESPONSE") throw new Error("FIXTURE response lost");
        return { status: "PENDING", hash };
      },
      getTransaction: async (hash: string) => ({
        txHash: hash, latestLedger: this.ledger, latestLedgerCloseTime: String(this.now), oldestLedger: 1, oldestLedgerCloseTime: String(this.oldestCloseTime),
        ...(this.included.has(hash)
          ? { status: this.outcome, ledger: this.ledger, resultXdr: { feeCharged: this.feeCharged }, returnValue: xdr.ScVal.scvVoid() }
          : { status: "NOT_FOUND" }),
      }),
    };
    return port as unknown as RpcPort;
  }

  client() {
    return createChainClient({ rpcUrl: "https://fixture.invalid", server: this.asPort() });
  }
}

const footprintFailure = () => JSON.parse(readFileSync(new URL("./recorded/footprint-failure.json", import.meta.url), "utf8")) as { diagnosticEventsXdr: string[]; resultXdr: string };

/** The first send fails on the ledger for its footprint; the next simulation sees one more write. */
export class FootprintRpc extends FixtureRpc {
  secondSend: "ACCEPT" | "ERROR" = "ACCEPT";

  override asPort(): RpcPort {
    const base = super.asPort();
    const recorded = footprintFailure();
    const result = xdr.TransactionResult.fromXdr(recorded.resultXdr, "base64");
    return {
      ...base,
      simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "record" | "enforce") => {
        const extra = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
          contract: Address.fromString(fixtureContract("data")).toScAddress(), key: xdr.ScVal.scvU32(1), durability: xdr.ContractDataDurability.persistent }));
        const data = new SorobanDataBuilder().setResourceFee(BigInt(this.minResourceFee)).setReadWrite(this.sent.length ? [extra] : []);
        return { ...await base.simulateTransaction(tx, resources, mode), transactionData: data };
      }) as RpcPort["simulateTransaction"],
      sendTransaction: async (tx: Transaction) => {
        if (this.sent.length) this.send = this.secondSend;
        return base.sendTransaction(tx);
      },
      getTransaction: (async (hash: string) => {
        const found = await base.getTransaction(hash);
        if (found.status === "NOT_FOUND" || hash !== this.sent[0]) return found;
        return {
          ...found, status: "FAILED", resultXdr: { feeCharged: this.feeCharged, result: result.result },
          diagnosticEventsXdr: recorded.diagnosticEventsXdr.map((d) => xdr.DiagnosticEvent.fromXdr(d, "base64")),
        };
      }) as RpcPort["getTransaction"],
    };
  }
}

/** LOCAL_UNIT store without persistence; the Postgres store is exercised by the integration tests. */
export function memoryStore(): ExecutionStore {
  const rows = new Map<string, ExecutionRecord>();
  const get = async (id: string) => rows.get(id)!;
  return {
    async open({ actionKey, kind, expected }) {
      const found = [...rows.values()].find((r) => r.actionKey === actionKey);
      if (found) return found;
      const row: ExecutionRecord = { id: randomUUID(), actionKey, kind, state: "PROPOSED", version: 0, attempts: 0, txHash: null, signedXdr: null, validUntil: null, expected, effect: null, denialCode: null };
      rows.set(row.id, row);
      return row;
    },
    get,
    async transition(id, fromVersion, to, patch = {}) {
      const row = await get(id);
      if (row.version !== fromVersion) throw new Refusal("STALE_EXECUTION");
      if (!TRANSITIONS[row.state].includes(to)) throw new Refusal("ILLEGAL_TRANSITION");
      settlementFor(row.state, to, 0n);
      const { attempt, ...fields } = patch;
      delete fields.reservation;
      const next = { ...row, ...fields, state: to, version: row.version + 1, attempts: row.attempts + (attempt ? 1 : 0) } as ExecutionRecord;
      rows.set(id, next);
      return next;
    },
    listUnresolved: async (source) => [...rows.values()].filter((r) => ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"].includes(r.state) && r.expected.source === source),
    withLane: (_source, fn) => fn(),
  };
}

/** A vault-like call whose authorization nests a token transfer. */
export function depositScenario() {
  const source = Keypair.random();
  const member = Keypair.random();
  const vault = fixtureContract("vault");
  const token = fixtureContract("token");
  const transfer: Invocation = { contract: token, fn: "transfer", args: [address(member.publicKey()), address(vault), i128(100n)] };
  const root: Invocation = { contract: vault, fn: "deposit", args: [address(member.publicKey()), i128(100n)], sub: [transfer] };
  return { source, member, vault, token, transfer, root, wire: toWire(root) };
}
