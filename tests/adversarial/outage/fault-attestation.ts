/** FAULT INJECTION. Stands in for Circle's attestation service over local HTTP. Nothing it says is Circle's. */
import { createIrisClient, IRIS_SANDBOX } from "../../../plugins/cctp/src/index.ts";
import { faultServer, type Fault } from "./fault-server.ts";

export interface Reply { status?: number; body: unknown }

/**
 * The real client only talks to the sandbox host and refuses an answer that came from anywhere else. Its requests go to the
 * stand-in instead, and each answer reports the address that was asked for. Status, headers and the live body are untouched.
 */
export const standInFetch = (standInUrl: string): typeof fetch => async (input, init) => {
  const response = await fetch(String(input).replace(IRIS_SANDBOX, standInUrl), init);
  Object.defineProperty(response, "url", { value: String(input) });
  return response;
};

export async function faultAttestation() {
  const state: { fault?: Fault; reply: (sourceTx: string) => Reply; requests: number } = { reply: () => ({ status: 404, body: {} }), requests: 0 };
  const server = await faultServer(async (req) => {
    const reply = state.reply(new URL(req.url!, "http://localhost").searchParams.get("transactionHash")!);
    return { status: reply.status ?? 200, body: typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body) };
  }, () => { state.requests++; return state.fault; });
  return { ...server, state, client: createIrisClient({ fetch: standInFetch(server.url), timeoutMs: 300 }) };
}
