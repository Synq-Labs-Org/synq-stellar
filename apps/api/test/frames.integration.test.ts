/** No response of the API may be shown inside another page, and the release contracts are checked before payments start. */
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { verifiedPayments, paymentsFromEnv, type PaymentsOptions } from "../src/payments/config.ts";
import { call, createActor, createDatabase, testServer, type Actor } from "./support.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, PaymentLedger, ROUTER, ROUTER_WASM } from "./payments-ledger.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: Awaited<ReturnType<typeof testServer>>;
let alice: Actor;
beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool);
  alice = await createActor(db.pool, "Alice");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe("framing", () => {
  it("is refused on answers, refusals, unknown routes, malformed URLs and the event stream", async () => {
    const group = (await call(app, alice, "POST", "/v1/groups", { name: "Frames" })).json().id as string;
    const answers = [
      await call(app, alice, "GET", "/v1/me"), await call(app, null, "GET", "/v1/me"), await call(app, null, "GET", "/healthz"),
      await call(app, alice, "GET", "/v1/nothing"), await call(app, alice, "GET", "/v1/%E0%A4%A"),
      await call(app, alice, "POST", "/v1/groups", { name: "x" }, { origin: "https://elsewhere.invalid" }),
    ];
    for (const answer of answers) {
      expect([answer.statusCode, answer.headers["content-security-policy"], answer.headers["x-frame-options"]])
        .toEqual([answer.statusCode, "frame-ancestors 'none'", "DENY"]);
    }
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as { port: number };
    const stop = new AbortController();
    const stream = await fetch(`http://127.0.0.1:${port}/v1/groups/${group}/events`, { headers: { cookie: `sync_session=${alice.token}`, accept: "text/event-stream" }, signal: stop.signal });
    expect([stream.headers.get("content-security-policy"), stream.headers.get("x-frame-options")]).toEqual(["frame-ancestors 'none'", "DENY"]);
    stop.abort();
  });
});

describe("the release contracts", () => {
  const options = (over: Partial<PaymentsOptions["deployment"]> = {}): PaymentsOptions => ({
    deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO, ...over },
    relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
    flags: { engine: true, relayed: true, activation: true, deposits: true, requests: true },
  });
  it("start payments only when the chain holds exactly them", async () => {
    const client = new PaymentLedger().client();
    const lines: string[] = [];
    const good = options();
    expect(await verifiedPayments(client, good, (l) => lines.push(l))).toBe(good);
    for (const over of [{ routerWasmHash: "cc".repeat(32) }, { factoryWasmHash: "cc".repeat(32) }, { feeRecipient: Keypair.random().publicKey() }]) {
      expect(await verifiedPayments(client, options(over), (l) => lines.push(l))).toBeNull();
    }
    expect(lines).toHaveLength(3);
  });
  it("are off without a relayer key, which must be nobody else's and is taken out of the environment", () => {
    expect(paymentsFromEnv({}, [])).toBeNull();
    const key = Keypair.random();
    const env: NodeJS.ProcessEnv = { RELAYER_SECRET_KEY: key.secret() };
    expect(() => paymentsFromEnv(env, [key.publicKey()])).toThrow("ENV_INVALID");
    expect(env.RELAYER_SECRET_KEY).toBeUndefined();
    expect(paymentsFromEnv({ RELAYER_SECRET_KEY: key.secret() }, [])!.flags).toEqual({ engine: false, relayed: false, activation: false, deposits: false, requests: false });
  });
});
