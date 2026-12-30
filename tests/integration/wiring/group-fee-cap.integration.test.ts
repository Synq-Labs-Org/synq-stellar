/**
 * What the ceiling on a group's three contracts does, through the composed server. LOCAL_UNIT: the chain is a FIXTURE
 * that asks whatever fee a test says, the database is real Postgres.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import type { ChainClient, RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { Keypair, SorobanDataBuilder, type Transaction, type xdr } from "../../../packages/identity/test/sdk.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { MarketReader } from "../../../apps/api/src/market.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../identity-api/support.ts";
import { GroupChain } from "./group-chain.ts";

type Role = "mandate" | "authority" | "vault";

class DearChain extends GroupChain {
  /** The resource fee asked to create each contract. */
  asked: Partial<Record<Role, bigint>> = {};
  override client(): ChainClient {
    const inner = super.client();
    return { ...inner, rpc: async () => {
      const server = await inner.rpc();
      return { ...server, simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "enforce") => {
        const answer = await server.simulateTransaction(tx, resources, mode);
        const { func } = tx.operations[0] as unknown as { func: xdr.HostFunction };
        if (func.type !== "hostFunctionTypeCreateContractV2") return answer;
        const wasm = Buffer.from((func.createContractV2.executable as unknown as { wasmHash: { toXdr(): Uint8Array } }).wasmHash.toXdr()).toString("hex");
        // A member's account is created the same way, and keeps the usual fee.
        const role = Object.entries(GROUP_WASM_PINS).find(([, pin]) => pin === wasm)?.[0] as Role | undefined;
        const fee = role && this.asked[role];
        return fee === undefined ? answer : { ...answer, minResourceFee: fee.toString(), transactionData: new SorobanDataBuilder().setResourceFee(fee) };
      }) as unknown as RpcPort["simulateTransaction"] };
    } };
  }
}

const market = { evidence: "LOCAL_UNIT", developerDeployed: [], pools: async () => [], read: async () => { throw new Error("FIXTURE has no market"); } } as unknown as MarketReader;

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let app: Awaited<ReturnType<typeof buildServer>>;
let http: ReturnType<typeof httpClient>;
const chain = new DearChain();

beforeAll(async () => {
  db = await temporaryDatabase();
  const composed = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
    groups: { agent: Keypair.random().publicKey(), market },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports: composed.ports, ...(composed.deployment ? { deployment: composed.deployment } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous },
  });
  http = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}, 90_000);
afterAll(async () => {
  await app.close();
  await db.drop();
}, 90_000);

const post = (m: Member, path: string, body: unknown = {}) => http(m.cookie, "POST", path, body, { "idempotency-key": randomUUID() });
async function founder(name: string) {
  const member = await signUp(http, name);
  expect((await post(member, "/v1/account/deployment")).status).toBe(200);
  const groupId = (await post(member, "/v1/groups", { name })).body.id as string;
  const view = async () => (await http(member.cookie, "GET", `/v1/groups/${groupId}/deployment`)).body;
  return { setUp: () => post(member, `/v1/groups/${groupId}/deployment`), view };
}
const ORDINARY = DEFAULT_LIMITS.calls.maxFeeStroops;
const CEILING = DEFAULT_LIMITS.group.maxFeeStroops;

describe("the fee ceiling of a group's contracts", () => {
  it("is above the ordinary one, so a group that costs more than an ordinary call is made whole", async () => {
    chain.asked = { mandate: ORDINARY * 2n, authority: ORDINARY * 2n, vault: ORDINARY * 2n };
    const who = await founder("Ada");
    const before = chain.sent.length;
    expect(await who.setUp()).toMatchObject({ status: 200, body: { status: "READY" } });
    expect(chain.sent.length - before).toBe(3);
  }, 60_000);

  it("refuses a group that costs more with nothing sent", async () => {
    chain.asked = { mandate: CEILING + 1n, authority: CEILING + 1n, vault: CEILING + 1n };
    const who = await founder("Ben");
    const before = chain.sent.length;
    expect((await who.setUp()).body).toMatchObject({ error: { code: "FEE_CEILING_EXCEEDED" } });
    expect(chain.sent.length).toBe(before);
    expect(await who.view()).toMatchObject({ status: "PENDING", vault: null, mandate: null });
  }, 60_000);

  it("leaves a group whose last contract is too dear unusable, and finishes it later with only that one", async () => {
    chain.asked = { vault: CEILING + 1n };
    const who = await founder("Cleo");
    const before = chain.sent.length;
    expect((await who.setUp()).body).toMatchObject({ error: { code: "FEE_CEILING_EXCEEDED" } });
    expect(chain.sent.length - before).toBe(2);
    expect(await who.view()).toMatchObject({ status: "PENDING", vault: null, mandate: null });
    chain.asked = {};
    expect(await who.setUp()).toMatchObject({ status: 200, body: { status: "READY" } });
    expect(chain.sent.length - before).toBe(3);
  }, 60_000);
});
