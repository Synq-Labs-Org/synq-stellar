/**
 * Sponsored creation of a group's own contracts, in the shape of @sync-stellar/sponsor's account deployment: the code
 * hash must be one of the pins, the salt and constructor arguments are built by the server, the bytes are persisted
 * before they are sent, and nothing in flight is sent again. There is no generic deploy.
 */
import { Account, Address, Operation, rpc, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  beforeSend, createPipeline, minTimeOf, readContractIdentity, safeDiagnostic, type ChainClient, type EnvelopeSigner, type ExecutionRecord, type ExecutionState, type ExecutionStore,
} from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { contractIdFor, type Quota } from "@sync-stellar/sponsor";

export interface ContractDeployerDeps {
  readonly client: ChainClient;
  readonly store: ExecutionStore;
  readonly signer: EnvelopeSigner;
  readonly allowedWasm: readonly string[];
  readonly maxFeeStroops: bigint;
  readonly quotas: { readonly perSession: Quota; readonly perAccount: Quota; readonly global: Quota };
  readonly poll?: { attempts: number; intervalMs: number };
  /** Quota rows are counted per pool. */
  readonly pool?: string;
}

export interface ContractRequest {
  readonly sessionId: string;
  readonly accountId: string;
  readonly groupId: string;
  readonly wasmHash: string;
  readonly salt: Buffer;
  readonly constructorArgs: readonly xdr.ScVal[];
}

export interface ContractResult { readonly address: string; readonly exists: boolean; readonly record: ExecutionRecord | null }

export const contractActionPrefix = (address: string): string => `contract:${address}:`;

export function createContractDeployer(deps: ContractDeployerDeps) {
  const { client, store, signer } = deps;
  const passphrase = client.network.passphrase;
  const quotaPool = deps.pool ?? "group";
  const pipeline = createPipeline({ client, store, envelopeSigner: signer, ...(deps.poll ? { poll: deps.poll } : {}) });

  const addressOf = (salt: Buffer): string => contractIdFor(passphrase, signer.publicKey, salt);

  /** True when the address holds the expected code; false when it holds nothing; refused when it holds other code. */
  async function exists(address: string, wasmHash: string): Promise<boolean> {
    try {
      const found = await readContractIdentity(client, address);
      if (found.wasmHash !== wasmHash) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "group.wasm" });
      return true;
    } catch (error) {
      if (error instanceof Refusal && error.code === "CONTRACT_NOT_FOUND") return false;
      throw error;
    }
  }

  /** Creates the contract unless the chain already has it. A returned record may still be pending or unknown. */
  async function deploy(request: ContractRequest, attempt: number): Promise<ContractResult> {
    if (!deps.allowedWasm.includes(request.wasmHash)) throw new Refusal("SPONSOR_WASM_NOT_ALLOWED");
    const address = addressOf(request.salt);
    if (await exists(address, request.wasmHash)) return { address, exists: true, record: null };
    const source = signer.publicKey;
    const opened = await store.open({
      actionKey: `${contractActionPrefix(address)}${attempt}`, kind: "CONTRACT_DEPLOY", groupId: request.groupId,
      expected: { source, contractId: address, wasmHash: request.wasmHash, constructorArgs: request.constructorArgs.map((a) => a.toXdr("base64")) },
    });
    // The first attempt's arguments stand: a different constructor cannot take over its key.
    for (const other of await store.listUnresolved(source)) await pipeline.reconcileById(other.id);
    const record = await store.withLane(source, async () => {
      const current = await store.get(opened.id);
      if (current.state === "SIGNED_PERSISTED") return submit(current);
      if (!["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"].includes(current.state)) return current;
      // Past its time bound a transaction can no longer be included, so it holds no sequence number.
      const open = await store.listUnresolved(source);
      if (open.length) {
        const { closeTime } = await (await client.rpc()).getLatestLedger();
        if (open.some((other) => !(Number(closeTime) > other.validUntil!))) throw new Refusal("SEQUENCE_LANE_BUSY");
      }
      return prepare(current, request);
    });
    if (record.state === "REJECTED") throw new Refusal(record.denialCode ?? "SPONSOR_REFUSED", { executionId: record.id });
    return { address, exists: await exists(address, request.wasmHash), record };
  }

  async function prepare(start: ExecutionRecord, request: ContractRequest): Promise<ExecutionRecord> {
    let record = start;
    const order: ExecutionState[] = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];
    const step = async (to: ExecutionState) => {
      if (order.indexOf(record.state) < order.indexOf(to)) record = await store.transition(record.id, record.version, to);
    };
    try {
      await step("VALIDATED");
      await step("RESERVED");
      const server = await client.rpc();
      const account = await server.getAccount(signer.publicKey);
      const now = Number((await server.getLatestLedger()).closeTime);
      const create = (auth: xdr.SorobanAuthorizationEntry[]) =>
        new TransactionBuilder(new Account(signer.publicKey, account.sequenceNumber()), { fee: "1000", networkPassphrase: passphrase, timebounds: { minTime: minTimeOf(record, now), maxTime: now + 120 } })
          .addOperation(Operation.createCustomContract({
            address: Address.fromString(signer.publicKey), wasmHash: Buffer.from(request.wasmHash, "hex"), salt: request.salt,
            constructorArgs: [...request.constructorArgs], auth,
          })).build();
      const bare = create([]);
      const simulation = await server.simulateTransaction(bare, undefined, "record");
      if (rpc.Api.isSimulationError(simulation)) throw new Refusal("SIMULATION_FAILED", { error: safeDiagnostic(simulation.error) });
      if (rpc.Api.isSimulationRestore(simulation)) throw new Refusal("RESTORE_REQUIRED");
      const auth = simulation.result?.auth ?? [];
      assertOnlyThisCreation(auth, bare);
      const unsigned = rpc.assembleTransaction(create(auth), simulation).build();
      const fee = BigInt(unsigned.fee);
      if (fee > deps.maxFeeStroops) throw new Refusal("FEE_CAP_EXCEEDED", { feeStroops: fee.toString() });
      record = await store.transition(record.id, record.version, "SIMULATED", {
        effect: { simulatedLedger: simulation.latestLedger, maxFeeStroops: fee.toString() },
        reservation: { feeStroops: fee, scopes: [
          { kind: "SESSION", id: `${quotaPool}:${request.sessionId}`, ...deps.quotas.perSession },
          { kind: "ACCOUNT", id: `${quotaPool}:${request.accountId}`, ...deps.quotas.perAccount },
          { kind: "GLOBAL", id: quotaPool, ...deps.quotas.global },
        ] },
      });
      const signature = await signer.signEnvelope(unsigned.toXdr(), passphrase);
      unsigned.addSignature(signer.publicKey, Buffer.from(signature).toString("base64"));
      record = await store.transition(record.id, record.version, "SIGNED_PERSISTED", {
        txHash: Buffer.from(unsigned.hash()).toString("hex"), signedXdr: unsigned.toXdr(), validUntil: now + 120,
      });
    } catch (error) {
      if (error instanceof Refusal && error.code !== "STALE_EXECUTION" && error.code !== "ILLEGAL_TRANSITION") {
        return store.transition(record.id, record.version, "REJECTED", { denialCode: error.code, effect: error.detail });
      }
      throw error;
    }
    return submit(record);
  }

  function assertOnlyThisCreation(auth: readonly xdr.SorobanAuthorizationEntry[], tx: Transaction) {
    const operation = tx.operations[0];
    const func = operation?.type === "invokeHostFunction" ? operation.func : undefined;
    for (const item of auth) {
      const fn = item.rootInvocation.function;
      if (item.credentials.type !== "sorobanCredentialsSourceAccount" || item.rootInvocation.subInvocations.length
        || fn.type !== "sorobanAuthorizedFunctionTypeCreateContractV2HostFn" || func?.type !== "hostFunctionTypeCreateContractV2"
        || Buffer.from(fn.createContractV2HostFn.toXdr()).toString("hex") !== Buffer.from(func.createContractV2.toXdr()).toString("hex")) {
        throw new Refusal("AUTH_MISMATCH");
      }
    }
  }

  async function submit(record: ExecutionRecord): Promise<ExecutionRecord> {
    const { server, tx, marked } = await beforeSend(store, record, async () => {
      const server = await client.rpc();
      const tx = TransactionBuilder.fromXdr(record.signedXdr!, passphrase) as Transaction;
      if (Number((await server.getLatestLedger()).closeTime) > record.validUntil!) {
        return { server, tx, marked: await store.transition(record.id, record.version, "FAILED", { denialCode: "EXPIRED_UNSENT" }) };
      }
      return { server, tx, marked: await store.transition(record.id, record.version, "SUBMITTED", { attempt: true }) };
    });
    if (marked.state !== "SUBMITTED") return marked;
    const current = marked;
    try {
      await server.sendTransaction(tx);
    } catch {
      return store.transition(current.id, current.version, "UNKNOWN", { denialCode: "SEND_NO_RESPONSE" });
    }
    const { attempts, intervalMs } = deps.poll ?? { attempts: 30, intervalMs: 1000 };
    for (let i = 0; i < attempts; i++) {
      const found = await server.getTransaction(current.txHash!).catch(() => null);
      // Anything else, a malformed answer included, says nothing about the transaction.
      if (found?.status === rpc.Api.GetTransactionStatus.SUCCESS || found?.status === rpc.Api.GetTransactionStatus.FAILED) {
        const effect = { ledger: found.ledger, feeCharged: found.resultXdr.feeCharged.toString() };
        return found.status === rpc.Api.GetTransactionStatus.SUCCESS
          ? store.transition(current.id, current.version, "CONFIRMED", { effect, denialCode: null })
          : store.transition(current.id, current.version, "FAILED", { effect, denialCode: "TX_FAILED" });
      }
      await new Promise((done) => setTimeout(done, intervalMs));
    }
    return store.transition(current.id, current.version, "UNKNOWN", { denialCode: "POLL_TIMEOUT" });
  }

  return { addressOf, exists, deploy, reconcile: (executionId: string) => pipeline.reconcileById(executionId) };
}

export type ContractDeployer = ReturnType<typeof createContractDeployer>;
