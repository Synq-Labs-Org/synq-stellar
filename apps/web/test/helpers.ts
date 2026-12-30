/** Fixtures for unit tests only. Nothing here is imported by the app. */
import type { Mandate, PreparedOperation } from "@sync-stellar/schemas";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";

export const GROUP = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";
export const HASH = "ab".repeat(32);
export const TX = "cd".repeat(32);
export const contract = (c: string): string => `C${c.repeat(55)}`;

export const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const refusal = (code: string, status: number, field?: string): Response => json({ error: { code, ...(field ? { field } : {}), requestId: "r1" } }, status);

export const chatEvent = (seq: string, kind = "MESSAGE", payload: unknown = { text: `m${seq}` }) => ({
  schemaVersion: 1, id: `00000000-0000-4000-8000-${seq.padStart(12, "0")}`, groupId: GROUP, seq, actor: "u1", kind,
  occurredAt: "2026-12-23T10:00:00.000Z", correlationId: null, visibility: "GROUP", payload,
});

export function mandate(deadlineMs: number, state: Mandate["state"] = "AWAITING_APPROVAL"): Mandate {
  const at = String(Math.floor(deadlineMs / 1000));
  return {
    id: HASH, groupId: GROUP, version: 3, state, summary: `Mandate version 3\nMandate hash: ${HASH}`, createdAt: "2026-12-23T10:00:00.000Z",
    params: {
      version: 3, groupId: HASH, networkId: TESTNET_NETWORK_ID, vault: contract("A"), authority: contract("B"), asset: contract("D"),
      members: [contract("E")], pools: [{ pool: contract("F"), wasmHash: HASH, maxExposureBps: 5000 }], debt: null,
      minLiquidBps: 2000, maxAction: "1000000001", maxPeriodSpend: "5000000000", periodSecs: "86400", agentBudget: "50000000",
      agent: contract("G"), agentExpiresAt: at, oracleMaxAge: "300", oracleMaxDevBps: 200, approvalDeadline: at, expiresAt: at, termsHash: HASH,
    },
    terms: { schema: 1, objective: "INCOME", horizonDays: 90, maxExitDays: 7, assets: [contract("D")], protocols: ["blend"], sourceMessageIds: [] },
  };
}

export function prepared(expiresMs: number, extra: Partial<PreparedOperation> = {}): PreparedOperation {
  return {
    operationId: "33333333-3333-4333-8333-333333333333", kind: "MANDATE_APPROVAL", groupId: GROUP, networkId: TESTNET_NETWORK_ID,
    invocation: {
      contract: contract("H"), function: "approve", subInvocations: [],
      args: [{ name: "member", type: "address", value: contract("E") }, { name: "hash", type: "bytes32", value: HASH }],
    },
    summary: `Approve as ${contract("E")}\nMandate hash: ${HASH}\nLargest single action: 100.0000001 (1000000001 atoms at 7 decimals)`,
    signingPayload: "c2lnbi1leGFjdGx5LXRoaXM", expiresAt: new Date(expiresMs).toISOString(), ...extra,
  };
}

export const signature = { credentialId: "a", clientDataJSON: "b", authenticatorData: "c", signature: "d" };
