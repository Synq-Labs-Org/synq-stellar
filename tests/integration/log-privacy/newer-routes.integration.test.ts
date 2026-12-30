/**
 * LOCAL_UNIT with FAULT INJECTION. Wallet payments, swaps, guest checkout, transfers from another chain and asset groups
 * through the real server, services and database, then a node that fails while repeating everything it was handed. No
 * planted or private value may reach a log line, printed output, error response, job report or stored row. Software
 * keys and fixture chains: nothing here is evidence of a network. The older routes are in tests/adversarial/log-privacy.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import type { MarketReader } from "../../../apps/api/src/market.ts";
import { AssetChain, PINS } from "../../../apps/api/test/asset-groups-chain.ts";
import { call } from "../../../apps/api/test/support.ts";
import { PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import type { RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createChainClient } from "../../../packages/chain-stellar/src/index.ts";
import { recordStepUp, sep53Hash, stepTarget } from "../../../packages/identity/src/index.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { businessReceivingStepTarget } from "../../../packages/schemas/src/index.ts";
import { Keypair, TransactionBuilder, type Transaction } from "../../../packages/identity/test/sdk.ts";
import { USDC, XLM } from "../../../packages/registry/src/index.ts";
import { ARC } from "../../../plugins/cctp/src/index.ts";
import { burnFor, UNIT } from "../../../workers/arrivals/test/world.ts";
import { capture, leaked, marker } from "../../adversarial/log-privacy/capture.ts";
import { approve, alice, app, closeWorld, db, environment, faults, ledger, node, nextAmount, ok, owner, PASSPHRASE, running, setupWorld, signedOf, source, swapBody } from "../../security/rollback-world.ts";
import { fixtureContract } from "../identity-api/local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../identity-api/support.ts";
import { createDatabase } from "../tenancy/database.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const planted: [string, string][] = [];
const plant = (name: string, value: string) => { planted.push([`${name}#${planted.length}`, value]); return value; };
const NODE_KEY = plant("key in the node address", marker("node-key"));
const TITLE = plant("invoice title", marker("title"));
const BUSINESS = plant("business name", marker("business"));
const GROUP = plant("group name", marker("group"));
plant("relayer secret", environment("1").RELAYER_SECRET_KEY!);

let out: ReturnType<typeof capture>;
/** Every error response, and every report a background pass returned. */
const said: string[] = [];
const logger = { level: "trace", stream: { write: (line: string) => void out.lines.push(line) } };
const ask = async (actor: Parameters<typeof call>[1], method: "GET" | "POST", url: string, body?: unknown) => {
  const reply = await call(app, actor, method, url, body);
  if (reply.statusCode >= 400) said.push(reply.body);
  return reply;
};
const stored = async (pool: typeof db.pool) => {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public'");
  let text = "";
  for (const { t } of tables) text += (await pool.query<{ r: string }>(`SELECT row_to_json(x)::text AS r FROM "${t}" x`)).rows.map((x) => x.r).join("\n");
  return text;
};
const findings = (text: string, only?: RegExp) => leaked(text, planted.filter(([name]) => !only || only.test(name)));

beforeAll(async () => {
  out = capture();
  await setupWorld({ logger });
  for (const [name, member] of [["session of alice", alice], ["session of owner", owner]] as const) plant(name, member.token);
});
afterAll(async () => {
  out?.restore();
  await closeWorld();
});

describe("what is logged, answered and stored", () => {
  it("of a wallet payment, a swap, a transfer from another chain and an asset group holds no planted value", async () => {
    // A wallet payment, sent; its signed transaction and the signature are what must not be written down in the clear.
    const wallet = Keypair.random();
    node.accounts.set(wallet.publicKey(), { balance: 1_000_000_000n, sequence: 1000n });
    ledger.wallets.add(wallet.publicKey());
    const challenge = await ok("POST", alice, "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: PASSPHRASE });
    const proof = plant("signature: wallet link", Buffer.from(wallet.sign(sep53Hash(challenge.payload))).toString("base64"));
    const walletId = (await ok("POST", alice, "/v1/wallets/connect/verify", { challengeId: challenge.challengeId, signature: proof, networkPassphrase: PASSPHRASE })).id;
    const to = Keypair.random().publicKey();
    node.accounts.set(to, { balance: 1_000_000_000n, sequence: 1n });
    const made = await ok("POST", alice, "/v1/wallet-sends", { walletId, payee: { type: "ADDRESS", address: to }, asset: "XLM", amountAtoms: nextAmount() });
    const tx = TransactionBuilder.fromXdr(made.unsignedXdr, PASSPHRASE) as Transaction;
    tx.sign(wallet);
    const signedXdr = plant("signed transaction", tx.toXdr());
    await ok("POST", alice, `/v1/wallet-sends/${made.id}/signature`, { signedXdr });

    // A swap, approved and left unsent.
    const swap = (await ok("POST", alice, "/v1/asset-swaps", swapBody())).id;
    await approve(alice, "/v1/asset-swaps", swap);

    // An invoice with a guest payment, and one paid from another chain.
    const shop = (await ok("POST", owner, "/v1/businesses", { name: BUSINESS })).id;
    const ownerAddr = (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [owner.id])).rows[0]!.smart_account;
    await withTransaction(db.pool, (c) => recordStepUp(c, owner.id, createHash("sha256").update(owner.token).digest("hex"),
      { action: "BUSINESS_RECEIVING", target: stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(shop, "CONTRACT_C", ownerAddr)) }, "PASSKEY"));
    await ok("POST", owner, `/v1/businesses/${shop}/receiving`);
    const issued = async (assetId: string, atoms: string) => {
      const id = (await ok("POST", owner, `/v1/businesses/${shop}/invoices`, { title: TITLE, assetId, amountAtoms: atoms })).id;
      const { digest } = await ok("POST", owner, `/v1/invoices/${id}/signing-payload`);
      const a = owner.device.get(owner.credential.credentialId, Buffer.from(digest, "hex").toString("base64url"));
      plant("signature: invoice issue", a.signature);
      await ok("POST", owner, `/v1/invoices/${id}/issue`, { digest, assertion: { credentialId: a.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature } });
      return plant("checkout token", (await ok("POST", owner, `/v1/invoices/${id}/links`)).token);
    };
    const direct = { checkoutToken: await issued(XLM.id, "10000000"), attemptKey: plant("attempt key", randomBytes(32).toString("base64url")) };
    const prepared = await ok("POST", null, "/v1/checkout/guest", { ...direct, from: Keypair.random().publicKey() });
    const guestSigned = plant("signed guest transaction", signedOf(prepared.txHash));
    await ok("POST", null, "/v1/checkout/guest/submit", { ...direct, signedXdr: guestSigned });
    const bridged = { checkoutToken: await issued(USDC.id, String(UNIT)), attemptKey: plant("attempt key", randomBytes(32).toString("base64url")) };
    const quote = await ok("POST", null, "/v1/checkout/arrival", { ...bridged, sourceDomain: ARC.domain, sourceToken: ARC.usdc, refundAddress: Keypair.random().publicKey() });
    const own = { ...bridged, id: quote.id };
    await ok("POST", null, "/v1/checkout/arrival/burn", own);
    const burn = source.add(burnFor({ kind: "INVOICE", claimId: quote.claimId, destination: { address: quote.summary.recipientAddress } }));
    await ok("POST", null, "/v1/checkout/arrival/source", { ...own, txHash: burn.tx });

    // Now the node fails, and its errors repeat what it was handed: signed bytes, addresses and its own key.
    faults.echo = `POST https://rpc.invalid/${NODE_KEY}`;
    await ask(alice, "POST", "/v1/wallet-sends", { walletId, payee: { type: "ADDRESS", address: to }, asset: "XLM", amountAtoms: nextAmount() });
    await ask(alice, "GET", `/v1/wallet-sends/${made.id}`);
    await ask(alice, "POST", `/v1/asset-swaps/${swap}/submit`);
    await ask(alice, "POST", "/v1/asset-swaps", swapBody());
    await ask(alice, "POST", "/v1/payment-intents", { kind: "PAYMENT", source: { type: "ACCOUNT" }, payee: { type: "PERSON", personId: owner.id }, asset: "XLM", amountAtoms: "5", feeMode: "XLM", maxFeeAtoms: "10000000" });
    said.push(JSON.stringify(await running.payments.tick()), JSON.stringify(await running.swaps.tick()));
    // Requests that are wrong carry the secrets in themselves.
    await ask(null, "POST", "/v1/checkout/guest/submit", { ...direct, signedXdr: `${guestSigned}x`, extra: direct.checkoutToken });
    await ask(null, "POST", "/v1/checkout/arrival/status", { ...own, attemptKey: direct.attemptKey });
    await ask(alice, "POST", `/v1/wallet-sends/${made.id}/signature`, { signedXdr, extra: proof });
    await ask(null, "POST", "/v1/checkout", { checkoutToken: `${direct.checkoutToken}x` });
    faults.echo = null;

    expect(said.length).toBeGreaterThan(8);
    expect(out.lines.length).toBeGreaterThan(30);
    expect(findings(out.text())).toEqual([]);
    expect(findings(said.join("\n"))).toEqual([]);
    // Names and titles are the business's own records (sealed where they are billing text); the rest must not be stored.
    expect(findings(await stored(db.pool), /^(session|checkout|attempt|signed|relayer|key)/)).toEqual([]);

    // Asset groups, with every node call failing the same way.
    const groups = await createDatabase();
    const chain = new AssetChain();
    const real = chain.client();
    let echo = false;
    const client = createChainClient({
      rpcUrl: "https://fixture.invalid",
      server: new Proxy(await real.rpc() as unknown as Record<string, unknown>, {
        get(target, name) {
          const value = target[name as string];
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => echo
            ? Promise.reject(new Error(`POST https://rpc.invalid/${NODE_KEY} ${String(name)} failed for ${args.map((a) => (a as { toXdr?: () => string })?.toXdr?.() ?? "").join(" ")}`))
            : (value as (...a: unknown[]) => unknown).apply(target, args);
        },
      }) as unknown as RpcPort,
    });
    const pool = fixtureContract("asset-pool");
    chain.poolCodes.set(pool, PINNED_POOL_CODE);
    const { ports } = composePorts({
      pool: groups.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 }, limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n },
      groups: { agent: Keypair.random().publicKey(), market: { pools: async () => [] } as unknown as MarketReader },
      assetGroups: { enabled: true, pins: PINS, pricedDeployment: false },
    });
    const many = { capacity: 1e6, refillPerSecond: 1e6 };
    const server = await buildServer({
      publicOrigin: ORIGIN, pool: groups.pool, logger, ports,
      health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
      rateLimits: { ip: many, anonymous: many, session: many, account: many, sessionReads: many, accountReads: many },
    });
    try {
      const http = httpClient(await server.listen({ host: "127.0.0.1", port: 0 }));
      const member: Member = await signUp(http, "Carol");
      plant("session of carol", member.cookie.split("=")[1]!);
      const send = async (method: "GET" | "POST", path: string, body?: unknown) => {
        const reply = await http(member.cookie, method, path, body, {});
        if (reply.status >= 400) said.push(JSON.stringify(reply.body));
        return reply;
      };
      await send("POST", "/v1/account/deployment");
      const groupId = (await send("POST", "/v1/groups", { name: GROUP })).body.id;
      const base = `/v1/groups/${groupId}/asset-vault`;
      for (let i = 0; i < 4; i++) await send("POST", base, { mode: "USDC_ONLY" });
      const before = said.length;
      echo = true;
      await send("GET", `${base}/balances`);
      await send("GET", `${base}/holders`);
      await send("POST", `${base}/deposits`, { kind: "ONE", asset: "USDC", amountAtoms: "5", minSharesAtoms: "5", allowPriced: false });
      await send("POST", `${base}/exits`, { sharesAtoms: "1", minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] });
      await send("POST", `${base}/pause`);
      server.server.closeAllConnections();
      expect(said.length).toBeGreaterThan(before + 3);
      expect(findings(out.text())).toEqual([]);
      expect(findings(said.join("\n"))).toEqual([]);
      expect(findings(await stored(groups.pool), /^(session|key)/)).toEqual([]);
    } finally {
      echo = false;
      await server.close();
      await groups.drop();
    }
  });
});
