/** On-chain signer encoding and context-rule reads for the OpenZeppelin smart account 0.8.0. The chain is the truth. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

export interface PasskeyRef { readonly credentialId: string; readonly publicKey: Uint8Array }

export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const u32 = (n: number) => xdr.ScVal.scvU32(n);
export const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(key), val });

export const keyData = (passkey: PasskeyRef) => Buffer.concat([Buffer.from(passkey.publicKey), Buffer.from(passkey.credentialId, "base64url")]);

export const signerScVal = (verifier: string, passkey: PasskeyRef) =>
  xdr.ScVal.scvVec([sym("External"), nativeToScVal(Address.fromString(verifier)), xdr.ScVal.scvBytes(keyData(passkey))]);

export interface ContextRule {
  readonly id: number;
  readonly name: string;
  /** True for a Default rule with exactly one external signer and no policy: the only shape this package creates for members. */
  readonly ownerShaped: boolean;
  readonly verifier: string | null;
  readonly keyData: Buffer | null;
}

/**
 * Rule ids are never reused, so ids are scanned until the on-chain count is found. `archived` accepts what the network
 * answers for archived rules, which is what the account still holds: asking for passkeys must not depend on a restore.
 * `ledger` is the oldest one any of the answers came from.
 */
export async function readRules(client: ChainClient, account: string, minLedger = 0, archived = false): Promise<ContextRule[] & { ledger: number }> {
  let ledger = Number.MAX_SAFE_INTEGER;
  /** A node can answer from behind the ledger another answer named. */
  const read = async (fn: string, args: xdr.ScVal[] = []) => {
    const found = await readContract(client, account, fn, args, { archived });
    if (found.ledger < minLedger) throw new Refusal("READ_BEHIND", { account });
    ledger = Math.min(ledger, found.ledger);
    return found.value;
  };
  const count = Number(await read("get_context_rules_count"));
  const rules: ContextRule[] = [];
  for (let id = 0; rules.length < count; id++) {
    if (id >= 256) throw new Refusal("RULE_SCAN_INCOMPLETE", { account });
    let value: Record<string, unknown>;
    try {
      value = (await read("get_context_rule", [u32(id)])) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof Refusal && error.code === "READ_FAILED") continue;
      throw error;
    }
    const type = value.context_type as unknown[];
    const signers = value.signers as unknown[][];
    const policies = value.policies as unknown[];
    const signer = signers.length === 1 && signers[0]![0] === "External" ? signers[0]! : null;
    rules.push({
      id, name: String(value.name), ownerShaped: type[0] === "Default" && signer !== null && policies.length === 0 && value.valid_until == null,
      verifier: signer ? String(signer[1]) : null, keyData: signer ? Buffer.from(signer[2] as Uint8Array) : null,
    });
  }
  return Object.assign(rules, { ledger });
}

/** For a caller who needs only the rules: which ledger they came from is nothing to it. */
export type RulesReader = (client: ChainClient, account: string, minLedger?: number, archived?: boolean) => Promise<ContextRule[]>;

export const ruleOf = (rules: readonly ContextRule[], verifier: string, passkey: PasskeyRef) =>
  rules.find((r) => r.ownerShaped && r.verifier === verifier && r.keyData!.equals(keyData(passkey)));
