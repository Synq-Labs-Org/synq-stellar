/**
 * The provider drops after a transaction is signed and stored, and before it is sent. EMULATOR passkeys and a
 * LOCAL_UNIT chain fixture, the real server and a temporary local database.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import type { FundingPort, OperationRequest, VaultPort } from "../../../apps/api/src/ports.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import type { ChainClient, RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { addressEntry, address, i128 } from "../../../packages/chain-stellar/test/fixtures.ts";
import { Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { fixtureContract, LocalChain } from "./local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "./support.ts";

const vault = fixtureContract("vault");
const asset = fixtureContract("asset");
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: Awaited<ReturnType<typeof buildServer>>;
let http: ReturnType<typeof httpClient>;
let owner: Member;
let account: string;
let groupId: string;
const chain = new LocalChain();
const fault = { drop: false };
const requests: { redeem?: OperationRequest; deposit?: OperationRequest } = {};

const count = async (sql: string) => Number((await db.pool.query<{ n: string }>(sql)).rows[0]!.n);
const HELD = "SELECT count(*) AS n FROM executions WHERE state = 'SIGNED_PERSISTED'";

/** The fixture chain's client, which loses its provider once, right after a signed transaction is stored. */
function client(): ChainClient {
  const inner = chain.client();
  return {
    ...inner,
    async rpc() {
      const port = await inner.rpc();
      return {
        ...port,
        async getLatestLedger() {
          if (fault.drop && await count(HELD)) {
            fault.drop = false;
            throw new Error("FIXTURE provider dropped");
          }
          return port.getLatestLedger();
        },
        // The fixture records the root call only; a deposit also carries the member's token transfer.
        async simulateTransaction(tx: Transaction, resources: undefined, mode: "record" | "enforce") {
          const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
          const invoke = call.type === "hostFunctionTypeInvokeContract" ? call.invokeContract : null;
          if (mode !== "record" || invoke?.functionName.toString() !== "deposit") return port.simulateTransaction(tx, resources, mode);
          const simulated = await port.simulateTransaction(tx, resources, mode);
          const entry = addressEntry(account, {
            contract: vault, fn: "deposit", args: [...invoke.args],
            sub: [{ contract: asset, fn: "transfer", args: [address(account), address(vault), i128(100n)] }],
          }, BigInt(chain.ledger++));
          return { ...simulated, result: { ...(simulated as unknown as { result: object }).result, auth: [entry] } };
        },
      } as RpcPort;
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

/** Prepares, signs with the passkey and submits, each time under a new idempotency key. */
async function ask(path: string, body: unknown) {
  const prepared = await http(owner.cookie, "POST", path, body);
  expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
  const signature = owner.device.get(prepared.body.credentialId, prepared.body.signingPayload);
  return http(owner.cookie, "POST", `/v1/operations/${prepared.body.operationId}/signature`, signature);
}

describe.each([
  ["a deposit", () => `/v1/funding/${randomUUID()}/operation`, {}],
  ["a withdrawal request", () => `/v1/vaults/${groupId}/redeem`, { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 }],
] as const)("%s whose provider drops between the store and the send", (_name, path, body) => {
  it("is told failed, and a retry under a new key lands once", async () => {
    const before = chain.included.size;
    fault.drop = true;
    const first = await ask(path(), body);
    expect(first.status).toBe(500);
    expect(chain.included.size).toBe(before);
    const retry = await ask(path(), body);
    expect(retry.body.transaction?.finality, JSON.stringify(retry.body)).toBe("CONFIRMED");
    expect(chain.included.size - before).toBe(1);
    expect(await count(HELD)).toBe(0);
  });
});

describe("the same drop when the row cannot be closed either (database lost)", () => {
  it("answers with no outcome, keeps the key, and a retry closes the earlier row before sending", async () => {
    await db.pool.query(`CREATE FUNCTION refuse_close() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FIXTURE database lost'; END $$;
      CREATE TRIGGER refuse_close BEFORE UPDATE ON executions FOR EACH ROW WHEN (NEW.denial_code = 'NEVER_SENT') EXECUTE FUNCTION refuse_close()`);
    const before = chain.included.size;
    const prepared = await http(owner.cookie, "POST", `/v1/vaults/${groupId}/redeem`, { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 });
    const signature = owner.device.get(prepared.body.credentialId, prepared.body.signingPayload);
    const send = () => http(owner.cookie, "POST", `/v1/operations/${prepared.body.operationId}/signature`, signature, { "idempotency-key": "lost-send-key" });
    fault.drop = true;
    expect((await send()).status).toBe(500);
    expect(await count(HELD)).toBe(1);
    expect((await send()).body.error.code).toBe("IDEMPOTENCY_OUTCOME_UNKNOWN");
    await db.pool.query("DROP TRIGGER refuse_close ON executions");
    const retry = await ask(`/v1/vaults/${groupId}/redeem`, { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 });
    expect(retry.body.transaction?.finality, JSON.stringify(retry.body)).toBe("CONFIRMED");
    expect(chain.included.size - before).toBe(1);
    expect(await count(HELD)).toBe(0);
  });
});

describe("an account deployment whose provider drops between the store and the send", () => {
  it("is told failed, and a retry under a new key creates the account at once, once", async () => {
    const member = await signUp(http, "d");
    const before = chain.included.size;
    fault.drop = true;
    expect((await http(member.cookie, "POST", "/v1/account/deployment", {})).status).toBe(500);
    const retry = await http(member.cookie, "POST", "/v1/account/deployment", {});
    expect(retry.body.transaction?.finality, JSON.stringify(retry.body)).toBe("CONFIRMED");
    expect(chain.included.size - before).toBe(1);
    expect(await count(HELD)).toBe(0);
  });
});
