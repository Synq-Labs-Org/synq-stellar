/** The few on-chain reads and writes a channel needs, on the SDK version this package pins. */
import { randomBytes } from "node:crypto";
import {
  Account, Address, BASE_FEE, Contract, Keypair, Operation, StrKey, TransactionBuilder, hash, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { MppRefusal, PASSPHRASE } from "./quote.ts";

export interface Sent { readonly txHash: string; readonly ledger: number; readonly returnValue: xdr.ScVal | undefined }
/** Called with the signed transaction's hash before it is sent, so it can be persisted and reconciled. */
export type BeforeSend = (txHash: string, validUntilLedger: number) => Promise<void>;

export interface ChannelState {
  readonly wasmHash: string;
  readonly commitmentKey: string;
  readonly token: string;
  readonly from: string;
  readonly to: string;
  readonly refundWaitingPeriod: number;
  readonly balance: bigint;
  readonly withdrawn: bigint;
  readonly deposited: bigint;
  readonly closeEffectiveAtLedger: number | null;
  readonly latestLedger: number;
  /** Ledger after which the contract instance is archived unless its TTL is extended. */
  readonly liveUntilLedger: number;
}

export type Chain = ReturnType<typeof createChain>;

export function createChain(rpcUrl: string) {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://127.0.0.1") });
  const source = new Account(StrKey.encodeEd25519PublicKey(Buffer.alloc(32)), "0");

  async function simulate(contract: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
    const result = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(result) || !result.result) {
      throw new MppRefusal("SIMULATION_FAILED", { contract, fn, error: "error" in result ? result.error.slice(0, 300) : "no result" });
    }
    return scValToNative(result.result.retval);
  }

  // NOT `getLatestLedger`: stellar-sdk 15.1.0 (the newest the published @stellar/mpp 0.7.1 allows) cannot
  // decode a protocol 30 ledger header. `getHealth` carries the same sequence as plain JSON.
  const latestLedger = async (): Promise<number> => (await server.getHealth()).latestLedger;

  async function wait(txHash: string): Promise<Sent> {
    for (let i = 0; i < 60; i++) {
      const got = await server.getTransaction(txHash);
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return { txHash, ledger: got.ledger, returnValue: got.returnValue };
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) throw new MppRefusal("TX_FAILED", { txHash });
      await new Promise((r) => setTimeout(r, 1000));
    }
    // Unknown outcome: the caller reconciles this hash; it is never resubmitted blindly.
    throw new MppRefusal("TX_UNCONFIRMED", { txHash });
  }

  async function submit(signer: Keypair, operation: xdr.Operation, beforeSend?: BeforeSend): Promise<Sent> {
    const account = await server.getAccount(signer.publicKey());
    const built = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
      .addOperation(operation).setTimeout(90).build();
    const tx = await server.prepareTransaction(built);
    tx.sign(signer);
    const txHash = tx.hash().toString("hex");
    if (beforeSend) await beforeSend(txHash, (await latestLedger()) + 40);
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "PENDING") throw new MppRefusal("TX_REJECTED", { txHash, status: sent.status });
    return wait(txHash);
  }

  const invoke = (signer: Keypair, contract: string, fn: string, args: xdr.ScVal[], beforeSend?: BeforeSend) =>
    submit(signer, new Contract(contract).call(fn, ...args), beforeSend);

  return {
    server, simulate, submit, invoke, wait, latestLedger,

    async uploadWasm(signer: Keypair, wasm: Buffer): Promise<Sent> {
      return submit(signer, Operation.uploadContractWasm({ wasm }));
    },

    /** The channel id is fixed by (funder, salt), so it can be recorded before the deploy is sent. */
    planChannel(funder: string): { salt: Buffer; channel: string } {
      const salt = randomBytes(32);
      const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
        networkId: hashBuffer(PASSPHRASE),
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({ address: new Address(funder).toScAddress(), salt })),
      }));
      return { salt, channel: StrKey.encodeContract(hashBuffer(preimage.toXDR())) };
    },

    async deployChannel(funder: Keypair, p: {
      salt: Buffer; wasmHash: string; token: string; commitmentKey: string; to: string; capAtoms: bigint; waitingLedgers: number;
    }, beforeSend?: BeforeSend): Promise<Sent> {
      return submit(funder, Operation.createCustomContract({
        address: new Address(funder.publicKey()),
        wasmHash: Buffer.from(p.wasmHash, "hex"),
        salt: p.salt,
        constructorArgs: [
          new Address(p.token).toScVal(), new Address(funder.publicKey()).toScVal(),
          xdr.ScVal.scvBytes(StrKey.decodeEd25519PublicKey(p.commitmentKey)), new Address(p.to).toScVal(),
          nativeToScVal(p.capAtoms, { type: "i128" }), nativeToScVal(p.waitingLedgers, { type: "u32" }),
        ],
      }), beforeSend);
    },

    async tokenBalance(token: string, owner: string): Promise<bigint> {
      return (await simulate(token, "balance", new Address(owner).toScVal())) as bigint;
    },

    /** Every field is read from the chain; anything unreadable throws rather than defaulting to "open". */
    async channelState(channel: string): Promise<ChannelState> {
      const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
        contract: new Address(channel).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }));
      const response = await server.getLedgerEntries(key);
      const entry = response.entries[0];
      if (!entry || !entry.liveUntilLedgerSeq || entry.liveUntilLedgerSeq < response.latestLedger) {
        throw new MppRefusal("CHANNEL_MISSING_OR_ARCHIVED", { channel });
      }
      const instance = entry.val.contractData().val().instance();
      const storage = new Map<string, xdr.ScVal>();
      for (const item of instance.storage() ?? []) storage.set(String((scValToNative(item.key()) as unknown[])[0]), item.val());
      const commitment = storage.get("CommitmentKey");
      if (!commitment) throw new MppRefusal("NOT_A_CHANNEL", { channel });
      const closeAt = storage.get("CloseEffectiveAtLedger");
      const [token, from, to, waiting, balance, withdrawn, deposited] = await Promise.all(
        ["token", "from", "to", "refund_waiting_period", "balance", "withdrawn", "deposited"].map((fn) => simulate(channel, fn)));
      return {
        wasmHash: instance.executable().wasmHash().toString("hex"),
        commitmentKey: StrKey.encodeEd25519PublicKey(commitment.bytes()),
        token: token as string, from: from as string, to: to as string, refundWaitingPeriod: waiting as number,
        balance: balance as bigint, withdrawn: withdrawn as bigint, deposited: deposited as bigint,
        closeEffectiveAtLedger: closeAt ? closeAt.u32() : null,
        latestLedger: response.latestLedger,
        liveUntilLedger: entry.liveUntilLedgerSeq,
      };
    },
  };
}

function hashBuffer(input: string | Buffer): Buffer {
  return hash(Buffer.from(input));
}
