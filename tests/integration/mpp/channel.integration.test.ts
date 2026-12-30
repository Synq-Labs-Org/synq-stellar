/**
 * P12-T02 locally: the real channel wasm on a real local stellar-core, the published SDK, the real research purse
 * on real Postgres. LOCAL_UPSTREAM; the asset is a local fixture. Skipped when the local network is not running.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createResearchPurse } from "../../../packages/research-purse/src/index.ts";
import {
  CHANNEL_WASM_HASH, Challenge, Credential, Keypair, NETWORK, ServerMppx as Mppx, upstreamChannelServer as sdkChannel, commitmentBytes, createMeteredService, createPayer, fileStore, listen, nativeToScVal,
  xdr, type ServiceQuote,
} from "../../../plugins/mpp/src/index.ts";
import { localUp, localWorld, type LocalWorld } from "./local-network.ts";

const PRICE = 100_000n; // 0.01
const CAP = 5n * PRICE;
const up = await localUp();

describe.skipIf(!up)("MPP channel session on a local network", () => {
  let world: LocalWorld;
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let funder: Keypair, recipient: Keypair, stranger: Keypair;
  let quote: ServiceQuote;
  let purse: ReturnType<typeof createResearchPurse>;
  let service: ReturnType<typeof createMeteredService>;
  let http: Awaited<ReturnType<typeof listen>>;
  let dir: string;
  let down = false;
  let crashNext = false;
  let produced = 0;
  const commitmentKey = Keypair.random();
  const sent: Array<{ url: string; headers: Record<string, string> }> = [];
  let dropNext = false;

  const startService = () => createMeteredService({
    quote, chain: world.chain, rpcUrl: world.rpcUrl, store: fileStore(`${dir}/service.json`), challengeSecret: "local-test-only",
    recipient, produce: async () => ({ n: ++produced }),
    checkpoint: () => { if (crashNext) { crashNext = false; throw new Error("simulated crash"); } },
  });

  const recordingFetch: typeof fetch = async (input, init) => {
    const headers = Object.fromEntries(new Headers(init?.headers));
    sent.push({ url: String(input), headers });
    const response = await fetch(input, init);
    if (dropNext && headers.authorization) { dropNext = false; await response.arrayBuffer(); throw new Error("response lost"); }
    return response;
  };

  const payer = () => createPayer({
    quote, chain: world.chain, purse, funder, commitmentKey, store: fileStore(`${dir}/payer.json`), fetch: recordingFetch,
  });

  /** A voucher for `amount` on a fresh challenge, bypassing the client's own checks. */
  async function raw(channel: string, amount: bigint, requestId: string, key = commitmentKey, onChallenge?: string) {
    const headers = { "x-channel": channel, "x-request-id": requestId };
    let authenticate = onChallenge;
    if (!authenticate) authenticate = (await fetch(`${quote.origin}${quote.path}`, { headers })).headers.get("www-authenticate")!;
    const challenge = Challenge.deserialize(authenticate);
    const signature = key.sign(commitmentBytes(channel, amount)).toString("hex");
    const authorization = Credential.serialize({ challenge, payload: { action: "voucher", amount: amount.toString(), signature } });
    const response = await fetch(`${quote.origin}${quote.path}`, { headers: { ...headers, authorization } });
    return { status: response.status, body: await response.text(), authenticate };
  }

  const bal = (who: Keypair) => world.chain.tokenBalance(world.token, who.publicKey());
  const redeemArgs = (channel: string, amount: bigint, signer = commitmentKey, bytes = commitmentBytes(channel, amount)) =>
    [nativeToScVal(amount, { type: "i128" }), xdr.ScVal.scvBytes(signer.sign(bytes))];

  beforeAll(async () => {
    world = await localWorld();
    db = await temporaryDatabase();
    dir = mkdtempSync(`${tmpdir()}/mpp-test-`);
    funder = await world.account(1000n * 10_000_000n);
    recipient = await world.account();
    stranger = await world.account();
    http = await listen((request) => (down ? Promise.resolve(new Response("down", { status: 503 })) : service.fetch(request)));
    quote = {
      serviceId: "sync-testnet-ledger-report", origin: http.origin, path: "/v1/ledger-report", network: NETWORK, asset: world.token,
      recipient: recipient.publicKey(), unitPriceAtoms: PRICE, maxSessionCapAtoms: 100n * PRICE, channelWasmHash: CHANNEL_WASM_HASH,
      minRefundWaitingLedgers: 8, expiresAt: new Date(Date.now() + 3_600_000), developerRun: true,
    };
    purse = createResearchPurse({
      id: "mpp-local", account: funder.publicKey(), pool: db.pool, asset: world.token,
      grants: [{
        id: quote.serviceId, resource: `${quote.origin}${quote.path}`, method: "GET", modes: ["MPP_SESSION"], network: NETWORK,
        asset: world.token, recipient: quote.recipient, maxPerCall: PRICE, expiresAt: quote.expiresAt, developerRun: true,
        session: { unitPriceAtoms: PRICE, channelWasmHash: CHANNEL_WASM_HASH, minRefundWaitingLedgers: 8, maxDeposit: 100n * PRICE },
      }],
      limits: { perCall: PRICE, perSession: 20n * PRICE, perPeriod: 200n * PRICE, periodSeconds: 86_400, total: 200n * PRICE },
      readBalance: (asset) => world.chain.tokenBalance(asset, funder.publicKey()),
    });
    service = startService();
  }, 120_000);

  afterAll(async () => {
    await http?.close();
    world?.close();
    await db?.drop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  let main = "";
  let other = "";

  it("opens a capped channel bound to the quote and builds the same commitment bytes as the contract", async () => {
    const before = await bal(funder);
    const session = await payer().open("mpp:local:main", CAP, 20);
    main = session.channel;
    const state = await world.chain.channelState(main);
    expect(state).toMatchObject({
      wasmHash: CHANNEL_WASM_HASH, token: world.token, from: funder.publicKey(), to: recipient.publicKey(),
      commitmentKey: commitmentKey.publicKey(), deposited: CAP, balance: CAP, withdrawn: 0n, closeEffectiveAtLedger: null,
    });
    expect(before - (await bal(funder))).toBe(CAP);
    expect((await purse.get("mpp:local:main"))?.state).toBe("PAYING");
    const onChain = await world.chain.simulate(main, "prepare_commitment", nativeToScVal(12_345n, { type: "i128" }));
    expect(Buffer.from(onChain as Uint8Array).equals(commitmentBytes(main, 12_345n))).toBe(true);
  }, 90_000);

  it("refuses a session over the cap, to another recipient, or for a changed quote", async () => {
    await expect(payer().open("mpp:local:toobig", 101n * PRICE, 20)).rejects.toThrow("CAP_OVER_ALLOWED");
    await expect(payer().open("mpp:local:overpurse", 21n * PRICE, 20)).rejects.toThrow(/OVER_SESSION_CAP/);
    await expect(createPayer({
      quote: { ...quote, recipient: stranger.publicKey() }, chain: world.chain, purse, funder, commitmentKey,
      store: fileStore(`${dir}/payer.json`),
    }).call("mpp:local:main", "req-changed-quote")).rejects.toThrow("QUOTE_CHANGED");
    await expect(payer().open("mpp:local:shortwait", CAP, 2)).rejects.toThrow("WAITING_PERIOD_TOO_SHORT");
  });

  it("frees the purse reservation when the channel cannot be created", async () => {
    const anyWasm = createResearchPurse({
      id: "mpp-local", account: funder.publicKey(), pool: db.pool, asset: world.token,
      grants: [{
        id: quote.serviceId, resource: `${quote.origin}${quote.path}`, method: "GET", modes: ["MPP_SESSION"], network: NETWORK,
        asset: world.token, recipient: quote.recipient, maxPerCall: PRICE, expiresAt: quote.expiresAt, developerRun: true,
        session: { unitPriceAtoms: PRICE, channelWasmHash: "00".repeat(32), minRefundWaitingLedgers: 8, maxDeposit: 100n * PRICE },
      }],
      limits: { perCall: PRICE, perSession: 20n * PRICE, perPeriod: 200n * PRICE, periodSeconds: 86_400, total: 200n * PRICE },
      readBalance: (asset) => world.chain.tokenBalance(asset, funder.publicKey()),
    });
    const broken = createPayer({
      // Allowed by the purse, never uploaded to the network.
      quote: { ...quote, channelWasmHash: "00".repeat(32) }, chain: world.chain, purse: anyWasm, funder, commitmentKey, store: fileStore(`${dir}/payer.json`),
    });
    await expect(broken.open("mpp:local:nowasm", PRICE, 20)).rejects.toThrow();
    expect((await purse.get("mpp:local:nowasm"))?.state).toBe("RELEASED");
  }, 60_000);

  it("resumes an interrupted open without depositing twice", async () => {
    const before = await bal(funder);
    down = true;
    await expect(payer().open("mpp:local:reopen", PRICE, 20)).rejects.toThrow("REGISTER_REFUSED");
    down = false;
    await expect(payer().open("mpp:local:reopen", PRICE, 20)).rejects.toThrow("SESSION_EXISTS");
    await payer().resumeOpen("mpp:local:reopen");
    await payer().call("mpp:local:reopen", "req-reopen-01");
    expect(before - (await bal(funder))).toBe(PRICE);
  }, 90_000);

  it("meters calls with strictly higher commitments and refuses lower, repeated, skipped or forged ones", async () => {
    const p = payer();
    await p.call("mpp:local:main", "req-00000001");
    await p.call("mpp:local:main", "req-00000002");
    expect(await service.accepted(main)).toBe(2n * PRICE);
    const paidHeader = sent.findLast((s) => s.headers.authorization)!.headers;

    // the same id again is served from the payer's own record, with no request at all
    const count = sent.length;
    await p.call("mpp:local:main", "req-00000002");
    expect(sent.length).toBe(count);
    // the same credential under another id
    const replay = await fetch(`${quote.origin}${quote.path}`, { headers: { ...paidHeader, "x-request-id": "req-replayed1" } });
    expect(replay.status).toBe(409);
    expect(await replay.text()).toContain("AMOUNT_ALREADY_CLAIMED");
    // the same credential under the same id: delivered again, nothing charged
    const before = produced;
    const again = await fetch(`${quote.origin}${quote.path}`, { headers: paidHeader });
    expect(again.status).toBe(200);
    expect(produced).toBe(before);

    for (const [amount, id] of [[PRICE, "req-lower001"], [2n * PRICE, "req-equal001"], [2n * PRICE + 1n, "req-atom0001"], [4n * PRICE, "req-skip0001"]] as const) {
      expect((await raw(main, amount, id)).status).toBe(409);
    }
    const forged = await raw(main, 3n * PRICE, "req-forged01", Keypair.random());
    expect(forged.body).toContain("SIGNATURE_INVALID");
    expect(await service.accepted(main)).toBe(2n * PRICE);
  }, 90_000);

  it("does not accept one challenge twice", async () => {
    const first = await raw(main, 3n * PRICE, "req-00000003");
    expect(first.status).toBe(200);
    const reuse = await raw(main, 4n * PRICE, "req-reuse001", commitmentKey, first.authenticate);
    expect(reuse.status).toBe(402);
    expect(await service.accepted(main)).toBe(3n * PRICE);
    // the payer's record is behind (that call was made by hand); it catches up by re-signing the same amount
    await expect(payer().call("mpp:local:main", "req-client-4")).rejects.toThrow(/AMOUNT_ALREADY_CLAIMED/);
    const store = fileStore(`${dir}/payer.json`);
    const record = await store.get("payer:session:mpp:local:main");
    await store.put("payer:session:mpp:local:main", { ...record, pending: null, paidAtoms: (3n * PRICE).toString() });
  }, 60_000);

  it("resumes after a crash on either side without paying twice", async () => {
    // the server accepts the payment, then dies before answering
    crashNext = true;
    await expect(payer().call("mpp:local:main", "req-crash-server")).rejects.toThrow("PAYMENT_REFUSED");
    expect(await service.accepted(main)).toBe(4n * PRICE);
    await expect(payer().call("mpp:local:main", "req-another-one")).rejects.toThrow("UNRESOLVED_CALL");
    service = startService(); // restart from disk
    const produceBefore = produced;
    await payer().call("mpp:local:main", "req-crash-server"); // a new payer process from disk
    expect(await service.accepted(main)).toBe(4n * PRICE);
    expect(produced).toBe(produceBefore + 1);
    expect((await payer().session("mpp:local:main")).paidAtoms).toBe((4n * PRICE).toString());

    // the response is lost on the way back
    dropNext = true;
    await expect(payer().call("mpp:local:main", "req-crash-client")).rejects.toThrow("response lost");
    const delivered = produced;
    await payer().call("mpp:local:main", "req-crash-client");
    expect(produced).toBe(delivered);
    expect(await service.accepted(main)).toBe(5n * PRICE);
  }, 90_000);

  it("stops at the cap, before any request on the payer side and by the server too", async () => {
    const count = sent.length;
    await expect(payer().call("mpp:local:main", "req-over-cap")).rejects.toThrow("CAP_REACHED");
    expect(sent.length).toBe(count);
    const forced = await raw(main, 6n * PRICE, "req-force-cap");
    expect(forced.status).toBe(402);
    expect(forced.body).toContain("CAP_REACHED");
  }, 60_000);

  it("closes and settles: recipient gets the spend, the funder gets the rest, the purse records it", async () => {
    const session = await payer().open("mpp:local:settle", 8n * PRICE, 20);
    other = session.channel;
    const [r0, f0] = [await bal(recipient), await bal(funder)];
    for (const i of [1, 2, 3, 4, 5]) await payer().call("mpp:local:settle", `req-settle-${i}`);
    const settled = await service.redeem(other, "settle");
    expect((await bal(recipient)) - r0).toBe(5n * PRICE);
    expect(await world.chain.channelState(other)).toMatchObject({ balance: 3n * PRICE, withdrawn: 5n * PRICE, deposited: 8n * PRICE });
    // After a partial settle the cumulative (6) exceeds the balance (3) and must still be accepted.
    await payer().call("mpp:local:settle", "req-settle-6");
    expect(await service.accepted(other)).toBe(6n * PRICE);
    const closed = await service.redeem(other, "close");
    expect((await bal(recipient)) - r0).toBe(6n * PRICE);
    expect((await bal(funder)) - f0).toBe(2n * PRICE);
    const result = await payer().reconcile("mpp:local:settle", closed.txHash);
    expect(result).toEqual({ paidAtoms: 6n * PRICE, returnedAtoms: 2n * PRICE });
    expect(await purse.receipt("mpp:local:settle")).toMatchObject({ paidAtoms: 6n * PRICE, txHash: closed.txHash, developerRun: true });
    expect(settled.txHash).not.toBe(closed.txHash);
    await expect(payer().call("mpp:local:settle", "req-after-close")).rejects.toThrow(/CHANNEL_CLOSING|PAYMENT_REFUSED|NO_CHALLENGE/);
  }, 180_000);

  it("upstream 0.7.1 with its default on-chain check refuses every voucher on protocol 30 (why we replace it)", async () => {
    const s = await payer().open("mpp:local:upstream", 4n * PRICE, 20);
    for (const i of [1, 2, 3]) await payer().call("mpp:local:upstream", `req-upstream-${i}`);
    type Route = { channel(o: { amount: string }): (r: Request) => Promise<{ status: number; challenge: Response }> };
    const authorization = async (mppx: Route) => {
      const issued = await mppx.channel({ amount: "0.0100000" })(new Request("http://upstream/x"));
      return Credential.serialize({
        challenge: Challenge.fromResponse(issued.challenge),
        payload: { action: "voucher", amount: (4n * PRICE).toString(), signature: commitmentKey.sign(commitmentBytes(s.channel, 4n * PRICE)).toString("hex") },
      });
    };
    const status = async (checkOnChainState: boolean) => {
      const store = fileStore(`${dir}/upstream-${checkOnChainState}.json`);
      const mppx = Mppx.create({
        secretKey: "local-test-only", realm: "upstream",
        methods: [sdkChannel({
          channel: s.channel, commitmentKey: commitmentKey.publicKey(), store: store as never, rpcUrl: world.rpcUrl,
          network: NETWORK, recipient: recipient.publicKey(), currency: world.token, checkOnChainState,
        })],
      }) as unknown as Route;
      const header = await authorization(mppx);
      return (await mppx.channel({ amount: "0.0100000" })(new Request("http://upstream/x", { headers: { authorization: header } }))).status;
    };
    // The same valid voucher: accepted without the SDK's on-chain read, refused with it (the default).
    expect(await status(false)).toBe(200);
    expect(await status(true)).toBe(402);
    await expect(world.chain.server.getLatestLedger()).rejects.toThrow("StellarValueType");
  }, 180_000);

  it("contract: a commitment cannot be replayed, over-settled or used by the wrong caller", async () => {
    const a = (await payer().open("mpp:local:risk-a", 2n * PRICE, 20)).channel;
    const b = (await payer().open("mpp:local:risk-b", 2n * PRICE, 20)).channel;
    const call = (signer: Keypair, channel: string, fn: string, args: ReturnType<typeof redeemArgs> = []) =>
      world.chain.invoke(signer, channel, fn, args);
    // signature for channel A presented to channel B
    await expect(call(recipient, b, "close", redeemArgs(b, PRICE, commitmentKey, commitmentBytes(a, PRICE)))).rejects.toThrow(/Crypto|InvalidInput/);
    // signature made for another network id
    const bytes = Buffer.from(commitmentBytes(a, PRICE));
    bytes[bytes.length - 1]! ^= 1;
    await expect(call(recipient, a, "close", redeemArgs(a, PRICE, commitmentKey, bytes))).rejects.toThrow(/Crypto|InvalidInput/);
    // amount other than the signed one
    await expect(call(recipient, a, "close", redeemArgs(a, 2n * PRICE, commitmentKey, commitmentBytes(a, PRICE)))).rejects.toThrow(/Crypto|InvalidInput/);
    // more than was deposited: the whole call fails, nothing partial is paid
    await expect(call(recipient, a, "settle", redeemArgs(a, 3n * PRICE))).rejects.toThrow(/balance|Error\(Contract, #10\)/);
    // only the recipient may settle or close, only the funder may start a close or refund
    for (const who of [funder, stranger]) await expect(call(who, a, "close", redeemArgs(a, PRICE))).rejects.toThrow();
    for (const who of [recipient, stranger]) await expect(call(who, a, "close_start")).rejects.toThrow();
    await expect(call(funder, a, "refund")).rejects.toThrow("Error(Contract, #2)");
    expect((await world.chain.channelState(a)).balance).toBe(2n * PRICE);
    // a lower commitment after a higher one moves nothing
    await call(recipient, a, "settle", redeemArgs(a, 2n * PRICE));
    await call(recipient, a, "settle", redeemArgs(a, PRICE));
    expect(await world.chain.channelState(a)).toMatchObject({ balance: 0n, withdrawn: 2n * PRICE });
    const state = await world.chain.channelState(b);
    expect(state.liveUntilLedger).toBeGreaterThan(state.latestLedger);
  }, 180_000);

  it("the service notices close_start, refuses new vouchers and closes before the refund opens", async () => {
    const s = await payer().open("mpp:local:race", 4n * PRICE, 20);
    for (const i of [1, 2]) await payer().call("mpp:local:race", `req-race-000${i}`);
    const [r0, f0] = [await bal(recipient), await bal(funder)];
    const started = await payer().closeStart("mpp:local:race");
    await expect(payer().call("mpp:local:race", "req-race-0003")).rejects.toThrow(/CHANNEL_CLOSING/);
    const closed = await service.watch();
    expect(closed.map((c) => c.channel)).toContain(s.channel);
    expect((await world.chain.latestLedger())).toBeLessThan(started.effectiveAtLedger);
    expect((await bal(recipient)) - r0).toBe(2n * PRICE);
    expect((await bal(funder)) - f0).toBe(2n * PRICE);
  }, 120_000);

  it("refunds the funder when the service disappears, including what an absent recipient had not redeemed", async () => {
    const before = await bal(funder);
    await payer().open("mpp:local:gone", 3n * PRICE, 8);
    await payer().call("mpp:local:gone", "req-gone-0001");
    down = true;
    await expect(payer().call("mpp:local:gone", "req-gone-0002")).rejects.toThrow("NO_CHALLENGE");
    const started = await payer().closeStart("mpp:local:gone");
    await expect(payer().refund("mpp:local:gone")).rejects.toThrow("Error(Contract, #3)");
    while ((await world.chain.latestLedger()) < started.effectiveAtLedger) {
      await new Promise((r) => setTimeout(r, 500));
    }
    const refunded = await payer().refund("mpp:local:gone");
    expect(refunded).toMatchObject({ paidAtoms: 0n, returnedAtoms: 3n * PRICE });
    expect(await bal(funder)).toBe(before);
    expect(await purse.receipt("mpp:local:gone")).toMatchObject({ paidAtoms: 0n });
    down = false;
  }, 180_000);
});
