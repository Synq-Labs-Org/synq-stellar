/**
 * The key is only reachable through these two signers, and both refuse anything that is not exactly
 * `vault.execute` of a ticket the processor has admitted.
 */
import { Address, Keypair, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { keypairAuthSigner, keypairEnvelopeSigner, type AuthSigner, type EnvelopeSigner } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { verifyTicket, type MovePlan, type Ticket } from "@sync-stellar/kernel";
import { decodeTicketArgs } from "./ticket-call.ts";

export interface Admitted { readonly ticket: Ticket; readonly plan: MovePlan }

export interface GuardConfig {
  readonly agent: Keypair;
  /** Fee and sequence account. */
  readonly source: Keypair;
  readonly networkId: string;
  readonly passphrase: string;
  readonly vault: string;
  /** The ticket being processed for this action, set after every check passed. */
  readonly admitted: Admitted;
}

export function guardedSigners(config: GuardConfig): { envelope: EnvelopeSigner; auth: AuthSigner } {
  const { ticket, plan } = config.admitted;

  function check(contract: string, fn: string, args: readonly xdr.ScVal[]): void {
    if (contract !== config.vault || fn !== "execute" || args.length !== 1) throw new Refusal("SIGN_REFUSED", { field: "call" });
    const decoded = decodeTicketArgs(args[0]!);
    const field = (name: string) => decoded.find((a) => a.name === name)?.value;
    verifyTicket(ticket, plan, {
      networkId: config.networkId, contract, function: fn, args: decoded,
      expiresAt: field("deadline") as bigint, nonce: field("nonce") as string, snapshotHash: field("snapshot_hash") as string,
    });
  }

  function checkTree(node: xdr.SorobanAuthorizedInvocation): void {
    const fn = node.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn" || node.subInvocations.length !== 0) throw new Refusal("SIGN_REFUSED", { field: "auth" });
    check(Address.fromScAddress(fn.contractFn.contractAddress).toString(), fn.contractFn.functionName.toString(), fn.contractFn.args);
  }

  const agentAuth = keypairAuthSigner(config.agent);
  const envelope = keypairEnvelopeSigner(config.source);
  return {
    auth: {
      address: agentAuth.address,
      async signAuthEntry(entryXdr, validUntilLedger, passphrase) {
        if (passphrase !== config.passphrase) throw new Refusal("NETWORK_MISMATCH");
        checkTree(xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64").rootInvocation);
        return agentAuth.signAuthEntry(entryXdr, validUntilLedger, passphrase);
      },
    },
    envelope: {
      publicKey: envelope.publicKey,
      async signEnvelope(txXdr, passphrase) {
        if (passphrase !== config.passphrase) throw new Refusal("NETWORK_MISMATCH");
        const tx = TransactionBuilder.fromXdr(txXdr, passphrase);
        const op = tx instanceof Transaction && tx.operations.length === 1 ? tx.operations[0] : undefined;
        if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Refusal("SIGN_REFUSED", { field: "operation" });
        const call = op.func.invokeContract;
        check(Address.fromScAddress(call.contractAddress).toString(), call.functionName.toString(), call.args);
        for (const entry of op.auth ?? []) checkTree(entry.rootInvocation);
        return envelope.signEnvelope(txXdr, passphrase);
      },
    },
  };
}
