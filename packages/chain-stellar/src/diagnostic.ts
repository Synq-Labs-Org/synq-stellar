import type { rpc } from "@stellar/stellar-sdk";

const TYPES = "Contract|WasmVm|Context|Storage|Object|Crypto|Events|Budget|Value|Auth";
const CODES = "ArithDomain|IndexBounds|InvalidInput|MissingValue|ExistingValue|ExceededLimit|InvalidAction|InternalError|UnexpectedType|UnexpectedSize";
const HOST_ERROR = new RegExp(`Error\\((?:${TYPES}), (?:#\\d{1,10}|${CODES})\\)`, "g");

/**
 * What may be kept or shown of an RPC error text. It echoes call arguments, and can carry signatures, XDR and URLs,
 * so only the host's own error names survive, from a fixed vocabulary.
 */
export function safeDiagnostic(text: string): string {
  const found = [...new Set(text.match(HOST_ERROR))].slice(0, 3);
  return found.length ? found.join(" ") : "unclassified";
}

/**
 * Why a FAILED transaction failed, from the node's own result and diagnostic events. A transaction that ran out of its
 * declared footprint or resources was not refused by any contract: the same call may succeed as a new attempt.
 * Anything not clearly one of these is TX_FAILED.
 */
export function ledgerFailureCode(found: rpc.Api.GetFailedTransactionResponse): "FOOTPRINT_EXCEEDED" | "RESOURCES_EXCEEDED" | "TX_FAILED" {
  const result = found.resultXdr?.result;
  const operation = result?.type === "txFailed" ? result.results[0] : undefined;
  const invoked = operation?.type === "opInner" && operation.tr.type === "invokeHostFunction" ? operation.tr.invokeHostFunctionResult.type : undefined;
  if (invoked === "invokeHostFunctionResourceLimitExceeded") return "RESOURCES_EXCEEDED";
  if (invoked !== "invokeHostFunctionTrapped") return "TX_FAILED";
  // Contracts cannot write diagnostic events of this topic: theirs are of the contract type, or under "log".
  const last = found.diagnosticEventsXdr?.filter((d) => d.event.type.name === "diagnostic"
    && d.event.body.v0.topics[0]?.type === "scvSymbol" && d.event.body.v0.topics[0].sym.toString() === "host_fn_failed").at(-1);
  const error = last?.event.body.v0.topics[1];
  return error?.type === "scvError" && error.error.type === "sceStorage" && error.error.code.name === "scecExceededLimit" ? "FOOTPRINT_EXCEEDED" : "TX_FAILED";
}
