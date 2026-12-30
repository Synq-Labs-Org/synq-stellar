/**
 * What the entries the server sent actually say, in lines a person can read, for when the check refuses them. Nothing
 * here is trusted or signed; an entry that cannot be read says so.
 */
import type { Payload } from "./paymentCheck.ts";
import { decodeEntry, type Call, type Value } from "./signing.ts";

const text = (value: Value): string => {
  if (value.t === "map") return `{ ${value.v.map(([k, v]) => `${text(k)}: ${text(v)}`).join(", ")} }`;
  if (value.t === "vec") return `[ ${value.v.map(text).join(", ")} ]`;
  return "v" in value ? String(value.v) : value.t;
};
const calls = (call: Call, depth: number): string[] =>
  [`${"  ".repeat(depth)}${call.fn} on ${call.contract} (${call.args.map(text).join(", ")})`, ...call.sub.flatMap((s) => calls(s, depth + 1))];

export function decodedLines(payload: Payload): string[] {
  return payload.signers.flatMap((signer) => {
    if (!signer.unsignedEntry) return [`${signer.address}: no entry was sent.`];
    try {
      const entry = decodeEntry(signer.unsignedEntry);
      return [`Signed by ${entry.address}, usable until ledger ${entry.expiryLedger}`, ...calls(entry.root, 0)];
    } catch {
      return [`${signer.address}: the entry cannot be read.`];
    }
  });
}
