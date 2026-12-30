/**
 * Sponsored smart-account creation, the one contract creation the sponsor pays for. A caller supplies a passkey and
 * nothing else that reaches the chain: the code hash and verifier are pinned by policy, the constructor arguments and
 * salt are derived here, and it has its own quota and fee cap. There is no generic deploy. Where a pinned account
 * factory is named, the account is made by that factory's `create`, so that it is at the address the factory gives the
 * passkey whoever pays for it.
 */
import { createHash } from "node:crypto";
import { Account, Address, hash, nativeToScVal, Operation, rpc, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  beforeSend, createPipeline, minTimeOf, safeDiagnostic, type ChainClient, type EnvelopeSigner, type ExecutionRecord, type ExecutionState, type ExecutionStore, type PipelineDeps,
} from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Quota } from "./index.ts";

export interface DeploymentPolicy {
  /** The only account code that may be created. */
  readonly accountWasmHash: string;
  readonly webauthnVerifier: string;
  readonly maxFeeStroops: bigint;
  /** Counted apart from sponsored calls. */
  readonly perSession: Quota;
  readonly perAccount: Quota;
  readonly global: Quota;
}

export interface DeploymentRequest {
  /** Taken from the authenticated session, never from the request body. */
  readonly sessionId: string;
  readonly accountId: string;
  /** Idempotency key within the account. */
  readonly requestKey: string;
  readonly wasmHash: string;
  readonly passkey: { readonly credentialId: string; readonly publicKey: Uint8Array };
  /** The pinned account factory. Absent, the sponsor creates the account itself, at another address. */
  readonly factory?: string;
  /** The address the member was shown. Anything else is refused before a row is written. */
  readonly address?: string;
}

export interface DeploymentDeps {
  readonly client: ChainClient;
  readonly store: ExecutionStore;
  readonly signer: EnvelopeSigner;
  readonly policy: DeploymentPolicy;
  readonly poll?: PipelineDeps["poll"];
}

/** The states in which nothing has been signed yet. */
export const UNSIGNED: readonly ExecutionState[] = ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"];

export const deploymentActionPrefix = (accountId: string) => `deploy:${accountId}:`;

export function contractIdFor(passphrase: string, deployer: string, salt: Buffer): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: hash(Buffer.from(passphrase)),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(deployer).toScAddress(), salt })),
  }));
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

export function createDeploymentSponsor(deps: DeploymentDeps) {
  const { client, store, signer, policy } = deps;
  const passphrase = client.network.passphrase;
  const pipeline = createPipeline({ client, store, envelopeSigner: signer, ...(deps.poll ? { poll: deps.poll } : {}) });

  /** Anything in flight from this source is looked up by hash first, never resent. */
  async function lookUp(): Promise<void> {
    for (const other of await store.listUnresolved(signer.publicKey)) await pipeline.reconcileById(other.id);
  }

  /** Finishes an attempt that already has a signature, exactly as it was made: sends the stored bytes if they never left. */
  async function resume(executionId: string): Promise<ExecutionRecord> {
    await lookUp();
    return store.withLane(signer.publicKey, async () => {
      const current = await store.get(executionId);
      return current.state === "SIGNED_PERSISTED" ? submit(current) : current;
    });
  }

  /** Every refusal is thrown with nothing sent. A sent transaction is returned as a record, whatever its state. */
  async function deploy(request: DeploymentRequest): Promise<{ record: ExecutionRecord; contractId: string }> {
    if (request.wasmHash !== policy.accountWasmHash) throw new Refusal("SPONSOR_WASM_NOT_ALLOWED");
    const id = Buffer.from(request.passkey.credentialId, "base64url");
    const publicKey = Buffer.from(request.passkey.publicKey);
    // 191 = the account's 256 byte key_data limit minus the 65 byte key.
    if (publicKey.length !== 65 || publicKey[0] !== 4 || id.length === 0 || id.length > 191) throw new Refusal("SPONSOR_PASSKEY_MALFORMED");
    const keyData = Buffer.concat([publicKey, id]);
    const factory = request.factory;
    // The factory salts with the whole of the key data; without one the salt is the credential's.
    const salt = createHash("sha256").update(factory ? keyData : id).digest();
    const signerArg = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("External"), nativeToScVal(Address.fromString(policy.webauthnVerifier)), xdr.ScVal.scvBytes(keyData),
    ]);
    const constructorArgs = [xdr.ScVal.scvVec([signerArg]), xdr.ScVal.scvMap([])];

    await client.rpc();
    const source = signer.publicKey;
    const contractId = contractIdFor(passphrase, factory ?? source, salt);
    if (request.address !== undefined && request.address !== contractId) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "ADDRESS_MISMATCH" });
    const expected = {
      source, contractId, wasmHash: policy.accountWasmHash, constructorArgs: constructorArgs.map((a) => a.toXdr("base64")),
      ...(factory ? { factory } : {}),
    };
    const opened = await store.open({ actionKey: `${deploymentActionPrefix(request.accountId)}${request.requestKey}`, kind: "ACCOUNT_DEPLOY", expected });
    if (opened.expected.contractId !== contractId || opened.expected.wasmHash !== policy.accountWasmHash) {
      // Opened under another way of creating and never signed: it is closed, so that the next attempt is a new one.
      if (opened.expected.factory !== factory && UNSIGNED.includes(opened.state)) {
        await store.transition(opened.id, opened.version, "REJECTED", { denialCode: "ACTION_KEY_CONFLICT" });
      }
      throw new Refusal("ACTION_KEY_CONFLICT");
    }
    await lookUp();
    const record = await store.withLane(source, async () => {
      const current = await store.get(opened.id);
      if (current.state === "SIGNED_PERSISTED") return submit(current);
      if (!UNSIGNED.includes(current.state)) return current;
      // Past its time bound a transaction can no longer be included, so it holds no sequence number.
      const open = await store.listUnresolved(source);
      if (open.length) {
        const { closeTime } = await (await client.rpc()).getLatestLedger();
        if (open.some((other) => !(Number(closeTime) > other.validUntil!))) throw new Refusal("SEQUENCE_LANE_BUSY");
      }
      return prepare(current, request, salt, constructorArgs, keyData, contractId);
    });
    if (record.state === "REJECTED") throw new Refusal(record.denialCode ?? "SPONSOR_REFUSED", { executionId: record.id });
    return { record, contractId };
  }

  async function prepare(
    start: ExecutionRecord, request: DeploymentRequest, salt: Buffer, constructorArgs: xdr.ScVal[], keyData: Buffer, contractId: string,
  ): Promise<ExecutionRecord> {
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
          .addOperation(request.factory
            ? Operation.invokeContractFunction({ contract: request.factory, function: "create", args: [xdr.ScVal.scvBytes(keyData)], auth })
            : Operation.createCustomContract({
              address: Address.fromString(signer.publicKey), wasmHash: Buffer.from(policy.accountWasmHash, "hex"), salt, constructorArgs, auth,
            })).build();
      const bare = create([]);
      const simulation = await server.simulateTransaction(bare, undefined, "record");
      if (rpc.Api.isSimulationError(simulation)) throw new Refusal("SIMULATION_FAILED", { error: safeDiagnostic(simulation.error) });
      if (rpc.Api.isSimulationRestore(simulation)) throw new Refusal("RESTORE_REQUIRED");
      const auth = simulation.result?.auth ?? [];
      if (request.factory) {
        // The factory asks nobody's authority, and must say it makes the account at the address derived here.
        if (auth.length) throw new Refusal("AUTH_MISMATCH");
        const made = simulation.result?.retval;
        if (!made || made.type !== "scvAddress" || Address.fromScVal(made).toString() !== contractId) {
          throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "ADDRESS_MISMATCH" });
        }
      } else assertOnlyThisCreation(auth, bare);
      const unsigned = rpc.assembleTransaction(create(auth), simulation).build();
      const fee = BigInt(unsigned.fee);
      if (fee > policy.maxFeeStroops) throw new Refusal("FEE_CAP_EXCEEDED", { feeStroops: fee.toString() });
      record = await store.transition(record.id, record.version, "SIMULATED", {
        effect: { simulatedLedger: simulation.latestLedger, maxFeeStroops: fee.toString() },
        reservation: { feeStroops: fee, scopes: [
          { kind: "SESSION", id: `deploy:${request.sessionId}`, ...policy.perSession },
          { kind: "ACCOUNT", id: `deploy:${request.accountId}`, ...policy.perAccount },
          { kind: "GLOBAL", id: "deploy", ...policy.global },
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

  /** The one authorization a creation may carry: the source account's, for exactly the requested host function. */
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
    let current = marked;
    try {
      // The reply is not trusted either way: the outcome is read by hash.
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
    current = await store.transition(current.id, current.version, "UNKNOWN", { denialCode: "POLL_TIMEOUT" });
    return current;
  }

  return {
    address: signer.publicKey,
    deploy,
    resume,
    /** Looks an in-flight deployment up by hash. Never submits. */
    reconcile: (executionId: string) => pipeline.reconcileById(executionId),
  };
}

export type DeploymentSponsor = ReturnType<typeof createDeploymentSponsor>;
