/**
 * Over HTTP: a send that this server could not confirm reaches the network after all, so the next approval of the same
 * kind is refused until the member acknowledges it. EMULATOR passkeys, the real server and a temporary local database.
 * SIMULATED: the chain is a LOCAL_UNIT fixture, the late delivery is played by this test, and the events and envelopes
 * the server looks the transaction up in are kept by this test. Nothing here is live evidence.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import type { FundingPort, OperationRequest, VaultPort } from "../../../apps/api/src/ports.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import type { ChainClient, RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { addressEntry, address, i128 } from "../../../packages/chain-stellar/test/fixtures.ts";
import { Address, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { fixtureContract, LocalChain } from "./local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "./support.ts";

const vault = fixtureContract("vault");
const asset = fixtureContract("asset");
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: Awaited<ReturnType<typeof buildServer>>;
let http: ReturnType<typeof httpClient>;
let owner: Member;
let other: Member;
let account: string;
let groupId: string;
const chain = new LocalChain();
const requests: { redeem?: OperationRequest; deposit?: OperationRequest } = {};
/** The last transaction handed to the network, and those the network has executed, by hash. */
let handed: Transaction;
const executed = new Map<string, { tx: Transaction; contract: string; fn: string; ledger: number }>();

const invoked = (tx: Transaction) => {
  const func = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
  return func.type === "hostFunctionTypeInvokeContract" ? func.invokeContract : null;
};

/** The fixture chain's client, which also keeps what the server reads back: events and envelopes. */
function client(): ChainClient {
  const inner = chain.client();
  return {
    ...inner,
    async rpc() {
      const port = await inner.rpc();
      return {
        ...port,
        async sendTransaction(tx: Transaction) {
          handed = tx;
          const sent = await port.sendTransaction(tx);
          const call = invoked(tx);
          const hash = Buffer.from(tx.hash()).toString("hex");
          if (call) executed.set(hash, { tx, contract: Address.fromScAddress(call.contractAddress).toString(), fn: call.functionName.toString(), ledger: chain.ledger });
          return sent;
        },
        getHealth: async () => ({ status: "healthy", oldestLedger: 1, latestLedger: chain.ledger }),
        getEvents: async (query: { filters: { contractIds: string[] }[] }) => ({
          latestLedger: chain.ledger, cursor: `${BigInt(chain.ledger) << 32n}-0`,
          events: [...executed].filter(([, t]) => query.filters[0]!.contractIds.includes(t.contract)).map(([txHash, t]) => (
            { id: `${txHash}-0`, contractId: t.contract, ledger: t.ledger, txHash, topic: [xdr.ScVal.scvSymbol(t.fn)], value: xdr.ScVal.scvVoid() })),
        }),
        async getTransaction(hash: string) {
          const found = await port.getTransaction(hash);
          return executed.has(hash) ? { ...found, envelopeXdr: executed.get(hash)!.tx.toEnvelope() } : found;
        },
        // The fixture records the root call only; a deposit also carries the member's token transfer.
        async simulateTransaction(tx: Transaction, resources: undefined, mode: "record" | "enforce") {
          const call = invoked(tx);
          const simulated = await port.simulateTransaction(tx, resources, mode);
          if (mode !== "record" || call?.functionName.toString() !== "deposit") return simulated;
          const entry = addressEntry(account, {
            contract: vault, fn: "deposit", args: [...call.args],
            sub: [{ contract: asset, fn: "transfer", args: [address(account), address(vault), i128(100n)] }],
          }, BigInt(chain.ledger++));
          return { ...simulated, result: { ...(simulated as unknown as { result: object }).result, auth: [entry] } };
        },
      } as unknown as RpcPort;
    },
  };
}

beforeAll(async () => {
  db = await temporaryDatabase();
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const { ports } = composePorts({
    pool: db.pool, client: client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, limits: DEFAULT_LIMITS, poll: { attempts: 2, intervalMs: 1 },
  });
  app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: process.env.LOG ? { level: "error" } : false,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous },
    ports: {
      ...ports,
      vault: { redeemRequest: async () => requests.redeem! } as unknown as VaultPort,
      funding: { operationRequest: async () => requests.deposit! } as unknown as FundingPort,
    },
  });
  http = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  owner = await signUp(http, "o");
  other = await signUp(http, "p");
  await http(owner.cookie, "POST", "/v1/account/deployment", {});
  account = (await http(owner.cookie, "GET", "/v1/account")).body.smartAccount as string;
  groupId = (await http(owner.cookie, "POST", "/v1/groups", { name: "ops" })).body.id as string;
  await db.pool.query("UPDATE groups SET mandate = $2, authority = $3, vault = $4 WHERE id = $1", [groupId, fixtureContract("mandate"), fixtureContract("authority"), vault]);
  await db.pool.query("INSERT INTO group_contracts (group_id, mandate, authority, vault, asset, founders) VALUES ($1,$2,$3,$4,$5,$6)",
    [groupId, fixtureContract("mandate"), fixtureContract("authority"), vault, asset, [account]]);
  const arg = (name: string, type: "address" | "i128", value: string) => ({ name, type, value });
  requests.redeem = {
    kind: "REDEEM_REQUEST", groupId, summary: "FIXTURE withdrawal request",
    invocation: { contract: vault, function: "request_redeem", args: [arg("member", "address", account), arg("shares", "i128", "5")], subInvocations: [] },
  };
  requests.deposit = {
    kind: "DEPOSIT", groupId, summary: "FIXTURE deposit",
    invocation: {
      contract: vault, function: "deposit", args: [arg("member", "address", account), arg("amount", "i128", "100")],
      subInvocations: [{ contract: asset, function: "transfer", args: [arg("from", "address", account), arg("to", "address", vault), arg("amount", "i128", "100")] }],
    },
  };
}, 60_000);
afterAll(async () => { await app.close(); await db.drop(); }, 60_000);

const submit = (prepared: { credentialId: string; signingPayload: string; operationId: string }) =>
  http(owner.cookie, "POST", `/v1/operations/${prepared.operationId}/signature`, owner.device.get(prepared.credentialId, prepared.signingPayload));

describe.each([
  ["a deposit", "deposit", () => `/v1/funding/${randomUUID()}/operation`, {}],
  ["a withdrawal request (an exit)", "request_redeem", () => `/v1/vaults/${groupId}/redeem`, { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 }],
] as const)("%s that lands after the server could not confirm it", (_name, fn, path, body) => {
  it("is refused with 409 until acknowledged, then prepared and sent anew", async () => {
    const before = chain.included.size;
    const first = await http(owner.cookie, "POST", path(), body);
    chain.send = "DROP";
    const unknown = await submit(first.body);
    chain.send = "ACCEPT";
    expect(unknown.body.transaction?.finality, JSON.stringify(unknown.body)).toBe("UNKNOWN");
    expect(chain.included.size).toBe(before);
    // SIMULATED late delivery of the very transaction the server sent.
    await (await client().rpc()).sendTransaction(handed);
    const hash = Buffer.from(handed.hash()).toString("hex");

    const told = await http(owner.cookie, "POST", path(), body);
    expect([told.status, told.body.error?.code, told.body.error?.field]).toEqual([409, "EARLIER_APPROVAL_APPLIED", `${fn}.${hash.slice(0, 40)}`]);
    expect((await http(owner.cookie, "POST", path(), body)).status).toBe(409);

    const acknowledge = (member: Member) => http(member.cookie, "POST", "/v1/approvals/acknowledgement", { earlier: told.body.error.field });
    expect((await acknowledge(other)).status).toBe(404);
    expect((await http(owner.cookie, "POST", path(), body)).status).toBe(409);
    expect((await acknowledge(owner)).body).toEqual({ ok: true });

    const next = await http(owner.cookie, "POST", path(), body);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    // Acknowledging approved nothing: only the new signature sends anything.
    expect(chain.included.size - before).toBe(1);
    expect((await submit(next.body)).body.transaction?.finality).toBe("CONFIRMED");
    expect(chain.included.size - before).toBe(2);
  });
});
