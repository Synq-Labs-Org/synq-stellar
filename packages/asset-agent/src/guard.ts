/**
 * The agent's key is only reachable through these signers. They sign one exact call of one contract, with no
 * sub-invocation, so no token can move from any account and no other function can be reached.
 */
import { Address, Keypair, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { keypairAuthSigner, keypairEnvelopeSigner, type AuthSigner, type EnvelopeSigner } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

export interface GuardConfig {
  readonly agent: Keypair;
  /** Fee and sequence account. */
  readonly source: Keypair;
  readonly passphrase: string;
  readonly contract: string;
  readonly fn: "execute" | "open_root";
  readonly args: readonly xdr.ScVal[];
  /** Asked again just before each signature: throws if the terms have since been paused, revoked or replaced. */
  readonly stillAllowed: () => Promise<void>;
}

const wire = (args: readonly xdr.ScVal[]) => args.map((a) => a.toXdr("base64")).join(",");

export function guardedSigners(config: GuardConfig): { envelope: EnvelopeSigner; auth: AuthSigner } {
  const agent = keypairAuthSigner(config.agent);
  const envelope = keypairEnvelopeSigner(config.source);
  const check = (contract: xdr.ScAddress, fn: string, args: readonly xdr.ScVal[]) => {
    if (Address.fromScAddress(contract).toString() !== config.contract || fn !== config.fn || wire(args) !== wire(config.args)) {
      throw new Refusal("SIGN_REFUSED", { field: "call" });
    }
  };
  const checkTree = (node: xdr.SorobanAuthorizedInvocation) => {
    const fn = node.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || node.subInvocations.length !== 0) throw new Refusal("SIGN_REFUSED", { field: "auth" });
    check(fn.contractFn.contractAddress, fn.contractFn.functionName.toString(), fn.contractFn.args);
  };
  return {
    auth: {
      address: agent.address,
      async signAuthEntry(entryXdr, validUntilLedger, passphrase) {
        if (passphrase !== config.passphrase) throw new Refusal("NETWORK_MISMATCH");
        checkTree(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64").rootInvocation);
        await config.stillAllowed();
        return agent.signAuthEntry(entryXdr, validUntilLedger, passphrase);
      },
    },
    envelope: {
      publicKey: envelope.publicKey,
      async signEnvelope(txXdr, passphrase) {
        if (passphrase !== config.passphrase) throw new Refusal("NETWORK_MISMATCH");
        const tx = TransactionBuilder.fromXdr(txXdr, passphrase);
        const op = tx instanceof Transaction && tx.source === envelope.publicKey && tx.operations.length === 1 ? tx.operations[0] : undefined;
        if (op?.type !== "invokeHostFunction" || op.source || op.func.type !== "hostFunctionTypeInvokeContract") {
          throw new Refusal("SIGN_REFUSED", { field: "operation" });
        }
        check(op.func.invokeContract.contractAddress, op.func.invokeContract.functionName.toString(), op.func.invokeContract.args);
        for (const entry of op.auth ?? []) checkTree(entry.rootInvocation);
        await config.stillAllowed();
        return envelope.signEnvelope(txXdr, passphrase);
      },
    },
  };
}
