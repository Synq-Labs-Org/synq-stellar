/**
 * LOCAL_UNIT fixtures: an in-process RPC that answers the mandate read, the nonce entry and recording simulation.
 * Nothing here is a network, a deployment or evidence of one.
 */
import { Address, Keypair, nativeToScVal, scValToNative, Transaction, xdr } from "@stellar/stellar-sdk";
import { addressEntry, FixtureRpc, fixtureContract, sourceEntry } from "../../../packages/chain-stellar/test/fixtures.ts";
import type { RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import type { KernelInputs } from "../../../packages/ledger/src/outbox.ts";
import { evaluate, type Decision, type MovePlan } from "../../../packages/kernel/src/index.ts";
import { addr, hex, mandate, rootLease, snapshot, vaultState } from "../../../packages/kernel/test/fixtures.ts";

export { fixtureContract, Keypair, xdr };
export const CONTRACTS = { vault: fixtureContract("vault"), mandate: fixtureContract("mandate"), authority: fixtureContract("authority") };
export const POOL = fixtureContract("pool");
export const ASSET = fixtureContract("asset");

export class VaultRpc extends FixtureRpc {
  usedNonces = new Set<string>();
  effect = 60n;
  mandateNow = { hash: hex("3"), epoch: 1, paused: false, agent_revoked: false };
  readonly agent: string;
  readonly networkId: string;
  private pending = new Map<string, string>();

  constructor(agent: string, networkId: string) {
    super();
    this.agent = agent;
    this.networkId = networkId;
  }

  private activeScVal(): xdr.ScVal {
    const m = this.mandateNow;
    return nativeToScVal({
      hash: Buffer.from(m.hash, "hex"), epoch: nativeToScVal(m.epoch, { type: "u32" }), paused: m.paused, agent_revoked: m.agent_revoked,
      params: {
        vault: Address.fromString(CONTRACTS.vault), authority: Address.fromString(CONTRACTS.authority), agent: Address.fromString(this.agent),
        network_id: Buffer.from(this.networkId, "hex"), expires_at: BigInt(this.now + 100_000), agent_expires_at: BigInt(this.now + 100_000),
      },
    });
  }

  override asPort(): RpcPort {
    const base = super.asPort();
    const invoke = (tx: Transaction) => {
      const op = tx.operations[0] as { func: xdr.HostFunction; auth?: xdr.SorobanAuthorizationEntry[] };
      return { call: op.func.value as xdr.InvokeContractArgs, auth: op.auth ?? [] };
    };
    const nonceOf = (value: xdr.ScVal) => {
      const entry = (value as Extract<xdr.ScVal, { type: "scvMap" }>).map!.find((e) => (e.key as Extract<xdr.ScVal, { type: "scvSymbol" }>).sym.toString() === "nonce")!;
      return Buffer.from(scValToNative(entry.val) as Uint8Array).toString("hex");
    };
    return {
      ...base,
      simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "record" | "enforce") => {
        const { call } = invoke(tx);
        const fn = call.functionName.toString();
        if (fn === "active") return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], transactionData: {}, minResourceFee: "0", result: { auth: [], retval: this.activeScVal() } };
        if (mode === "record") {
          const invocation = { contract: Address.fromScAddress(call.contractAddress).toString(), fn, args: call.args };
          this.recorded = [tx.source === this.agent ? sourceEntry(invocation) : addressEntry(this.agent, invocation)];
        }
        return base.simulateTransaction(tx, resources, mode);
      }) as RpcPort["simulateTransaction"],
      sendTransaction: (async (tx: Transaction) => {
        const nonce = nonceOf(invoke(tx).call.args[0]!);
        this.pending.set(Buffer.from(tx.hash()).toString("hex"), nonce);
        try {
          return await base.sendTransaction(tx);
        } finally {
          if (this.included.has(Buffer.from(tx.hash()).toString("hex")) && this.outcome === "SUCCESS") this.usedNonces.add(nonce);
        }
      }) as RpcPort["sendTransaction"],
      getTransaction: (async (hash: string) => {
        const found = await base.getTransaction(hash);
        return found.status === "SUCCESS" ? { ...found, returnValue: nativeToScVal(this.effect, { type: "i128" }) } : found;
      }) as RpcPort["getTransaction"],
      getLedgerEntries: (async (key: xdr.LedgerKey) => {
        const data = (key.value as xdr.LedgerKeyContractData).key as Extract<xdr.ScVal, { type: "scvVec" }>;
        const nonce = Buffer.from(scValToNative(data.vec![2]!) as Uint8Array).toString("hex");
        return { latestLedger: this.ledger, entries: this.usedNonces.has(nonce) ? [{}] : [] };
      }) as unknown as RpcPort["getLedgerEntries"],
    } as RpcPort;
  }
}

export const NETWORK_ID = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
export const SNAPSHOT_ID = hex("6");

/** A plan and the decision the real kernel reaches for it, against fixture vault state. */
export function allowed(agent: string, now: number, over: Partial<MovePlan> = {}): { plan: MovePlan; decision: Decision; inputs: KernelInputs } {
  const plan: MovePlan = {
    schemaVersion: 1, action: "SUPPLY", networkId: NETWORK_ID, vault: CONTRACTS.vault, mandateHash: hex("3"), epoch: 1, snapshotHash: SNAPSHOT_ID,
    deadline: BigInt(now + 600), agent, leaseId: 1n, pool: POOL, asset: ASSET, amount: 60n, minEffect: 59n, nonce: hex("7"), ...over,
  };
  const t = BigInt(now);
  const pools = [{ pool: POOL, wasmHash: hex("2"), maxExposureBps: 8_000 }];
  const m = mandate({ networkId: NETWORK_ID, vault: CONTRACTS.vault, authority: CONTRACTS.authority, asset: ASSET, agent, pools, agentExpiresAt: t + 90_000n, expiresAt: t + 90_000n });
  // ENTER and EXIT are only allowed where the address was read as a venue.
  const venue = plan.action === "ENTER" || plan.action === "EXIT";
  const positions = plan.action === "EXIT" ? [{ pool: POOL, value: plan.amount }] : [];
  const inputs: KernelInputs = {
    mandate: m, vault: vaultState({ networkId: NETWORK_ID, vault: CONTRACTS.vault, positions }),
    lease: [rootLease({ holder: agent, pools: [POOL], expiresAt: t + 90_000n, ...(venue ? { actions: 255 } : {}) })],
    snapshot: snapshot({ networkId: NETWORK_ID, expiresAt: t + 90_000n, oracle: { code: "OK", maxAge: 120n, maxDevBps: 200, oldestFeedTime: t }, pools: [{ pool: POOL, wasmHash: hex("2"), open: true, ...(venue ? { kind: "VENUE" as const } : {}) }] }),
  };
  const decision = evaluate(plan, inputs.mandate, inputs.vault, inputs.lease, inputs.snapshot, { time: t, ledger: 500 });
  return { plan, decision, inputs };
}
export { addr, hex };
