/** Read-only decoding shared by the runner and the verifier. */
import { readFileSync } from "node:fs";
import { Address, rpc, scValToNative, StrKey, TransactionBuilder } from "../../packages/identity/test/sdk.ts";

export const ROOT = new URL("../../", import.meta.url);

/** Release hashes come from contracts/README.md at run time. */
export function releaseHashes() {
  const text = readFileSync(new URL("contracts/README.md", ROOT), "utf8");
  const of = (file: string) => {
    const found = new RegExp(`\\|\\s*${file}\\.wasm\\s*\\|[^|]*\\|\\s*\`([0-9a-f]{64})\``).exec(text);
    if (!found) throw new Error(`contracts/README.md has no hash for ${file}`);
    return found[1]!;
  };
  return { mandate: of("sync_mandate"), authority: of("sync_authority"), vault: of("sync_group_vault"), receiver: of("sync_deposit_receiver") };
}

export interface TxFacts {
  label: string; hash: string; status: "SUCCESS" | "FAILED"; ledger: number; createdAt: number; feeCharged: string;
  contractErrors: string[];
  /** Contract events of a successful transaction. */
  events: { contract: string; topics: unknown[]; data: unknown }[];
  calls: { contract: string; fn: string }[];
}

const plain = (v: unknown): unknown => v instanceof Uint8Array ? Buffer.from(v).toString("hex")
  : typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.map(plain)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;

export function decodeFacts(label: string, hash: string, found: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse, passphrase: string): TxFacts {
  const errors = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") {
      const e = v as { type?: unknown; code?: unknown };
      if (typeof e.type === "string" && e.code !== undefined) errors.add(`${e.type}:${String(e.code)}`);
    }
  };
  if (found.status === "FAILED") {
    for (const d of found.diagnosticEventsXdr ?? []) [...d.event.body.v0.topics, d.event.body.v0.data].forEach((x) => walk(scValToNative(x)));
  }
  const events = found.status === "SUCCESS" ? (found.events?.contractEventsXdr ?? []).flat().map((e) => ({
    contract: StrKey.encodeContract(Buffer.from(e.contractId!.toXdr())),
    topics: e.body.v0.topics.map((t) => plain(scValToNative(t))), data: plain(scValToNative(e.body.v0.data)),
  })) : [];
  const tx = TransactionBuilder.fromXdr(found.envelopeXdr, passphrase);
  const calls = ("innerTransaction" in tx ? tx.innerTransaction : tx).operations.map((op) => {
    if (op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract") {
      const c = op.func.invokeContract;
      return { contract: Address.fromScAddress(c.contractAddress).toString(), fn: c.functionName.toString() };
    }
    return { contract: "", fn: op.type };
  });
  return {
    label, hash, status: found.status, ledger: found.ledger, createdAt: found.createdAt, feeCharged: found.resultXdr.feeCharged.toString(),
    contractErrors: [...errors].sort(), events, calls,
  };
}
