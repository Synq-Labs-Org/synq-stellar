/** A deployed fixture group (LOCAL_UNIT chain): lease opening, mandate reads from a lagging node, approval errors. */
import { xdr } from "../../../packages/identity/test/sdk.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createApprovals, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { syncMandates } from "../../../packages/ledger/src/index.ts";
import { openLeases } from "../../../workers/execution/src/index.ts";
import { ORIGIN, sponsorSigner } from "../identity-api/support.ts";
import { createWorld, type World } from "../tenancy/world.ts";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 90_000);
afterAll(async () => { await w.close(); }, 60_000);

const fixture = () => w.chain.client().rpc();
const clientWith = async (over: Partial<RpcPort>) => createChainClient({ rpcUrl: "https://fixture.invalid", server: { ...(await fixture()), ...over } });

describe("lease opening", () => {
  it("resumes a row that a provider fault left unsent", async () => {
    await w.pool.query("DELETE FROM group_leases");
    await w.pool.query("DELETE FROM executions WHERE kind = 'LEASE_OPEN'");
    const down = (async () => { throw new Error("FAULT INJECTION"); }) as RpcPort["getAccount"];
    await openLeases({ ...w.worker, client: await clientWith({ getAccount: down }) });
    await openLeases(w.worker);
    expect((await w.pool.query("SELECT 1 FROM group_leases")).rowCount).toBe(1);
    expect((await w.pool.query("SELECT 1 FROM executions WHERE kind = 'LEASE_OPEN'")).rowCount).toBe(1);
  });
});

describe("a mandate a lagging node does not show", () => {
  it("is not rejected for good", async () => {
    await w.pool.query("UPDATE mandates SET state = 'AWAITING_APPROVAL' WHERE hash = $1", [w.activeMandate]);
    const port = await fixture();
    const simulate = (async (tx: Parameters<RpcPort["simulateTransaction"]>[0], ...rest: unknown[]) => {
      const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
      const answer = await (port.simulateTransaction as (...a: unknown[]) => Promise<{ result: object }>)(tx, ...rest);
      return ["proposal", "active"].includes(call.functionName.toString()) ? { ...answer, result: { auth: [], retval: xdr.ScVal.scvVoid() } } : answer;
    }) as RpcPort["simulateTransaction"];
    const state = async () => (await w.pool.query("SELECT state FROM mandates WHERE hash = $1", [w.activeMandate])).rows[0].state as string;
    await syncMandates(w.pool, await clientWith({ simulateTransaction: simulate }), w.groupId);
    expect(await state()).toBe("REJECTED");
    await syncMandates(w.pool, w.chain.client(), w.groupId);
    expect(await state()).toBe("ACTIVE");
  });
});

describe("a failed simulation of a member's call", () => {
  it("reports only host error names", async () => {
    const failing = (async () => ({ _parsed: true, id: "F", latestLedger: 1, events: [], error: "Error(Auth, InvalidAction) https://rpc.example/KEY" })) as unknown as RpcPort["simulateTransaction"];
    const port = await fixture();
    const approvals = createApprovals({
      pool: w.pool, ...TESTNET_SMART_ACCOUNT, allowEmulator: true, sponsorAddress: sponsorSigner.publicKey,
      relyingParty: { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] },
      client: await clientWith({ simulateTransaction: (async (...a: Parameters<RpcPort["simulateTransaction"]>) => {
        const call = (a[0].operations[0] as unknown as { func: xdr.HostFunction }).func.value as xdr.InvokeContractArgs;
        return call.functionName.toString() === "pause" ? failing(...a) : port.simulateTransaction(...a);
      }) as RpcPort["simulateTransaction"] }),
    });
    const { rows } = await w.pool.query<{ mandate: string }>("SELECT mandate FROM groups WHERE id = $1", [w.groupId]);
    await expect(approvals.prepare({ userId: w.alice.id, credentialId: w.alice.passkey, contract: rows[0]!.mandate, fn: "pause", args: [] }, ORIGIN))
      .rejects.toMatchObject({ detail: { error: "Error(Auth, InvalidAction)" } });
  });
});
