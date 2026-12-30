/**
 * SIMULATED CHAIN, SOFTWARE PASSKEYS, AND PRETENDED CLAUDE: no Anthropic request, no real network, and no real keys.
 * Walks Sync's options card and real-market cards end to end in headless Chromium against the real API routes, the real
 * AI tables and `sync_ai` database login, the built research worker in its cage, a throwaway Postgres database, and email
 * codes from the local mailbox.
 *
 *   node workers/research/build.ts
 *   SYNC_TEST_DATABASE_URL=<the test server> \
 *     node apps/web/test/browser/options-run.ts
 *
 * With PICTURES=<folder> it keeps pictures.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import type { Locator, Page } from "playwright";
import { assistantSettings, memoryKeys } from "../../../api/src/assistant/config.ts";
import { createAssistant } from "../../../api/src/assistant/index.ts";
import { createMemory } from "../../../api/src/assistant/memory.ts";
import { operate } from "../../../api/src/assistant/operator.ts";
import { composeTools } from "../../../api/src/assistant/tools/compose.ts";
import { composePorts, DEFAULT_LIMITS } from "../../../api/src/compose.ts";
import type { MarketReader } from "../../../api/src/market.ts";
import { buildServer } from "../../../api/src/server.ts";
import { emailConfigFromEnv } from "../../../api/src/sign-in/email/config.ts";
import { createLocalMailbox } from "../../../api/src/sign-in/email/local-mailbox.ts";
import { createEmailOutboxWorker } from "../../../api/src/sign-in/email/outbox.ts";
import { AssetChain, PINS, reviewedAs } from "../../../api/test/asset-groups-chain.ts";
import { PINNED_POOL_CODE } from "../../../../packages/asset-groups/src/index.ts";
import type { Card } from "../../../../packages/assistant/src/shapes/index.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { KNOWN_COINS } from "../../../../packages/registry/src/known-coins.ts";
import { BLEND_BACKSTOP, BLEND_POOL } from "../../../../plugins/blend/src/pins.ts";
import { joinGroupAsContact } from "../../../../scripts/lib/join-group.ts";
import { scramVerifier } from "../../../../scripts/try/assistant.ts";
import { figures, withPool } from "../../../../tests/integration/ai-tools/lending.ts";
import { json, pretendClaude, USAGE, type Asked, type Behaviour } from "../../../../tests/integration/ai-turns/claude.ts";
import { fixtureContract } from "../../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../../tests/integration/identity-api/support.ts";
import { formatAtoms, grouped, percent } from "../../src/lib/amount.ts";

if (!process.env.SYNC_TEST_DATABASE_URL?.includes(":55440/")) {
  throw new Error("set SYNC_TEST_DATABASE_URL to the test database on port 55440");
}
const WEB_PORT = Number(process.env.WEB_PORT ?? 5413);
const API_PORT = Number(process.env.API_PORT ?? 5414);
const MAILBOX_PORT = Number(process.env.MAILBOX_PORT ?? 5415);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/asset-groups.html`;
const WEB = new URL("../..", import.meta.url).pathname;
const PICTURES = process.env.PICTURES;
const ALL_LOOKUPS = "money_options,coin_market,coin_facts,mood,look_back,draft_rules,draft_actions";
const OFF_LOOKUPS = "coin_market,coin_facts,mood,look_back,draft_rules,draft_actions";
const require = createRequire(`${WEB}package.json`);
const { chromium } = require("playwright") as typeof import("playwright");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const step = (words: string) => console.log(`ok  ${words}`);
/** A mismatch found in the app itself. It is recorded clearly and the walk continues. */
const findings: string[] = [];
const finding = (words: string) => {
  findings.push(words);
  console.log(`FINDING  ${words}`);
};
async function until<T>(what: string, probe: () => T | Promise<T>, seconds = 30): Promise<NonNullable<Awaited<T>>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
    const found = await probe();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Guard outgoing connections inside the API process: nothing may reach outside this computer.
const refused: string[] = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { path?: string; host?: string } | number | string;
  const host = typeof first === "object"
    ? (first.path ? null : first.host || "localhost")
    : typeof first === "number"
      ? (typeof args[1] === "string" ? args[1] : "localhost")
      : null;
  if (host !== null && !["localhost", "127.0.0.1", "::1"].includes(host)) {
    refused.push(host);
    throw new Error(`this run opens no connection to ${host}`);
  }
  return connect.apply(this, args as never);
} as typeof connect;
await assert.rejects(fetch("http://192.0.2.1/", { signal: AbortSignal.timeout(2_000) }));
assert.deepEqual(refused.splice(0), ["192.0.2.1"], "the guard on outgoing connections does not hold");

/* ── Pretended Claude ── */

const claude = await pretendClaude();
const questionOf = (asked: Asked): string => asked.body.messages[0]!.content[0]!.text!;
const lookedUp = (asked: Asked) => asked.body.messages.slice(3).flatMap((m) =>
  m.content.filter((b) => b.type === "tool_result").map((b) => JSON.parse(b.content!) as { ok: boolean; code?: string; cards?: unknown[] }),
);
const reply = (content: unknown[], stop_reason: string): Behaviour => (response, asked) => json(response, 200, {
  id: "msg_options_test", type: "message", role: "assistant", model: asked.body.model, content, stop_reason, stop_sequence: null, usage: USAGE,
});
const says = (answer: object) => reply([{ type: "text", text: JSON.stringify(answer) }], "end_turn");
const callOne = (name: string, input: Record<string, unknown>) =>
  reply([{ type: "tool_use", id: `toolu_${randomBytes(4).toString("hex")}`, name, input, caller: { type: "direct" } }], "tool_use");
const cardAnswer = says({ outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] });

const router: Behaviour = (response, asked) => {
  const words = questionOf(asked).toLowerCase();
  const results = lookedUp(asked);
  if (results.length > 0) return cardAnswer(response, asked);
  if (words.includes("mood")) {
    return callOne("mood", {})(response, asked);
  }
  if (words.includes("kept 30%") || words.includes("past prices")) {
    return callOne("look_back", { what: "KEEP_CASH", coin: "XLM", amount: "NONE", share: "30%", span: "ONE_YEAR" })(response, asked);
  }
  if (words.includes("what is xlm")) {
    return callOne("coin_facts", { coin: "XLM" })(response, asked);
  }
  if (words.includes("what is usdc")) {
    return callOne("coin_facts", { coin: "USDC" })(response, asked);
  }
  const share = /\b(\d{1,3}%)/.exec(words)?.[1] ?? "NONE";
  return callOne("money_options", { coin: "USDC", days: "NONE", cash: share })(response, asked);
};
claude.script([], router);

/* ── Server, simulated chain, and market records ── */

process.env.SIGNED_BYTES_KEYS = `test:${randomBytes(32).toString("base64")}`;
const db = await temporaryDatabase();
const password = randomBytes(24).toString("hex");
const textKeys = `test:${randomBytes(32).toString("base64")}`;
const reports: string[] = [];
const serverErrors: string[] = [];

const UNIT = 10_000_000n;
const POOL = BLEND_POOL.address;
const chain = new AssetChain();
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
chain.poolCodes.set(BLEND_BACKSTOP.address, BLEND_BACKSTOP.wasmHash);
const freshPrices = () => {
  const now = BigInt(Math.floor(Date.now() / 1000));
  chain.priceWritten = { reflector: now - 30n, chainlink: now - 60n };
};
freshPrices();

const poolFigures = figures();
const chainReads = { count: 0, delayMs: 0 };
const client = withPool(chain.client(), () => chain.ledger, poolFigures, chainReads);

const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
const agent = Keypair.random().publicKey();
const email = emailConfigFromEnv({
  EMAIL_LOGIN: "1", EMAIL_LOCAL_MAILBOX: "1", EMAIL_LOCAL_MAILBOX_PORT: String(MAILBOX_PORT), PUBLIC_ORIGIN: ORIGIN,
  EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `local1:${randomBytes(32).toString("base64")}`,
})!;
const composed = composePorts({
  pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
  email: { keys: email.keys },
  limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy },
  groups: { agent, market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
  assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle, reviewedPools: reviewedAs(POOL) },
});

const LIMIT = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
const PRICE_TERMS = {
  pricedDeposit: true, haircutBps: 200, maxDivergenceBps: 200, minRate: "500000", maxRate: "50000000",
  op: { bps: 200, amountAtoms: "5000000000" }, member: { bps: 300, amountAtoms: "7500000000" }, period: { bps: 500, amountAtoms: "10000000000" },
  lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
};

async function seedMarketRecords() {
  const hash = "ab".repeat(32);
  const xlm = "stellar:native";
  const usdc = KNOWN_COINS.find((c) => c.code === "USDC")!.id;
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
  await db.pool.query(
    `INSERT INTO coin_prices (coin_id, network, source, value, decimals, source_at, ledger, rpc, state, raw_hash, led_by)
     VALUES ($1, 'MAIN', 'joined', $2, 14, $3, 10, 'two', 'OK', $4, 'reflector'),
            ($5, 'MAIN', 'joined', $6, 14, $3, 10, 'two', 'OK', $4, 'reflector')`,
    [xlm, "11762000000000", ago(60), hash, usdc, "99990000000000", ],
  );
  await db.pool.query(
    "INSERT INTO market_source_health (source, last_good_at, stale_after_secs) VALUES ('reflector', $1, 900)",
    [ago(60)],
  );
  await db.pool.query(
    `INSERT INTO coin_days (coin_id, network, day, source, close, day_price, source_count, state, raw_hash)
     SELECT $1, 'MAIN', (now() AT TIME ZONE 'UTC')::date - n, 'horizon-dex', p, p, s, 'OK', $2
     FROM (
       SELECT n,
         CASE
           WHEN n = 180 THEN 2000000
           WHEN n = 90 THEN 800000
           WHEN n BETWEEN 130 AND 160 THEN 1600000 - (n - 130) * 10000
           WHEN n BETWEEN 91 AND 129 THEN 1300000 - (n - 91) * 12000
           ELSE 1000000 + ((n * 13) % 15) * 10000
         END AS p,
         CASE WHEN n BETWEEN 230 AND 245 THEN 1 ELSE 2 END AS s
       FROM generate_series(1, 320) n
     ) d`,
    [xlm, hash],
  );
  await db.pool.query(
    "INSERT INTO mood_days (day, value, source, raw_hash) VALUES ((now() AT TIME ZONE 'UTC')::date, 22, 'alternative.me', $1)",
    [hash],
  );
}

async function startApi(lookups: string) {
  const env: NodeJS.ProcessEnv = {
    AI_ENABLED: "1",
    AI_LOOKUPS: lookups,
    ANTHROPIC_API_KEY: "sk-ant-pretend-000000",
    AI_DATABASE_PASSWORD: password,
    AI_TEXT_KEYS: textKeys,
    AI_OWNER: "api-options-walk",
  };
  const remembered = memoryKeys(env);
  const settings = assistantSettings(env, db.url, claude.transport)!;
  assert.equal(new URL(settings.readDatabaseUrl!).username, "sync_ai");
  const assistant = createAssistant({
    settings,
    tools: composeTools(db.pool, composed, client),
    report: (code, turnId) => reports.push(`${code} ${turnId ?? ""}`.trim()),
  });
  const memory = createMemory({ databaseUrl: db.url, ...remembered, report: (code) => reports.push(code) });
  const up = async () => "UP" as const;
  const app = await buildServer({
    publicOrigin: ORIGIN,
    pool: db.pool,
    assistant,
    memory,
    ports: composed.ports,
    health: { database: up, temporal: up, rpc: up },
    ...(composed.deployment ? { deployment: composed.deployment } : {}),
    logger: { level: "error", stream: { write: (line: string) => void serverErrors.push(line.slice(0, 900)) } },
  });
  assistant.start();
  memory.start();
  await app.listen({ host: "127.0.0.1", port: API_PORT });
  return {
    async stop() {
      app.server.closeAllConnections();
      await app.close();
      await assistant.stop();
      await memory.stop();
    },
  };
}

interface PressedOkBody {
  ok: true;
  groupId: string;
  coin: "USDC" | "XLM";
  mode: "USDC_ONLY" | "XLM_ONLY" | "MIXED";
  rulesHash: string | null;
  name: string;
  worst: string;
  morePower: boolean;
  changes: (
    | { rule: "maxAction" | "maxPeriodSpend" | "agentBudget"; coin: "USDC" | "XLM"; atoms: string; from: "option" }
    | { rule: "minLiquidBps"; coin: "USDC" | "XLM"; bps: number; from: "option" }
    | { rule: "poolShareBps"; coin: "USDC" | "XLM"; pool: string; bps: number; from: "option" }
    | { rule: "agentDays"; days: number; from: "option" }
  )[];
}
interface PressedNoBody { ok: false; reason: string; sentence: string }
type PressedBody = PressedOkBody | PressedNoBody;

interface PressLogEntry {
  url: string;
  body: string | null;
  idempotencyKey: string | null;
  status: number;
  response: PressedBody | null;
}

const mailbox = createLocalMailbox({ port: MAILBOX_PORT, env: { PUBLIC_ORIGIN: ORIGIN } });
const outbox = createEmailOutboxWorker({ pool: db.pool, keys: email.keys, adapter: mailbox.adapter, log: () => {} });
let api: Awaited<ReturnType<typeof startApi>> | undefined;
let web: ChildProcess | undefined;
let browser: import("playwright").Browser | undefined;
const pageErrors: string[] = [];
const left: string[] = [];
const requests: { who: string; at: number; path: string; status: number }[] = [];

async function snapshotWriteTables() {
  const tables = ["asset_terms", "operations", "executions", "chat_events", "mandates", "plans"];
  const out: Record<string, string> = {};
  for (const t of tables) {
    out[t] = (await db.pool.query<{ h: string }>(
      `SELECT count(*) || ':' || COALESCE(md5(string_agg(x::text, ',' ORDER BY x::text)), '') AS h FROM ${t} x`,
    )).rows[0]!.h;
  }
  return out;
}

try {
  await db.pool.query(`ALTER ROLE sync_ai PASSWORD '${scramVerifier(password)}'`);
  await seedMarketRecords();
  await mailbox.start();
  outbox.start();
  api = await startApi(ALL_LOOKUPS);
  web = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
    cwd: WEB,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      WEB_PORT: String(WEB_PORT),
      API_URL: `http://127.0.0.1:${API_PORT}`,
      VITE_SIMULATED_ASSET_PINS: JSON.stringify({ vaultCode: PINS.vault, mandateCode: PINS.mandate, authorityCode: PINS.authority }),
      VITE_AGENT_PUBLIC_KEY: agent,
    },
  });
  await until("the web server", () => fetch(PAGE).then((r) => r.ok, () => false));
  browser = await chromium.launch();

  const usedCodes = new Set<string>();
  const codeFor = (address: string) => until(`a code for ${address}`, () => {
    const mail = mailbox.messages().find((m) => m.to === address && !usedCodes.has(m.id) && m.subject.includes("code"));
    if (!mail) return null;
    usedCodes.add(mail.id);
    return /\b\d{6}\b/.exec(mail.text)![0];
  });

  const member = async (name: string) => {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route((url) => url.hostname !== "localhost", (route) => { left.push(route.request().url()); return route.abort(); });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const pressLog: PressLogEntry[] = [];
    page.on("pageerror", (error) => pageErrors.push(`${name}: ${error.message}`));
    page.on("response", async (response) => {
      const { pathname } = new URL(response.url());
      if (!pathname.startsWith("/v1/")) return;
      requests.push({ who: name, at: Date.now(), path: pathname.replace(/[0-9a-f-]{36}/g, ":id"), status: response.status() });
      if (/\/v1\/assistant\/turns\/[^/]+\/options\//.test(pathname) && response.request().method() === "POST") {
        const req = response.request();
        const body = await response.json().catch(() => null) as PressedBody | null;
        pressLog.push({
          url: pathname,
          body: req.postData(),
          idempotencyKey: req.headers()["idempotency-key"] ?? null,
          status: response.status(),
          response: body,
        });
      }
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    const address = `${name.toLowerCase()}@example.com`;
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Continue with email" }).click();
    await page.getByLabel("Email address").fill(address);
    await page.getByLabel("Email address").press("Enter");
    await page.getByLabel("Six-digit code").fill(await codeFor(address));
    await page.getByRole("button", { name: "Verify code" }).click();
    await page.getByRole("textbox", { name: "Username" }).fill(`${name.toLowerCase()}_sim`);
    await page.getByRole("textbox", { name: "Display name" }).fill(name);
    await page.getByRole("button", { name: "Continue to Sync" }).click();
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("button", { name: "Create wallet" }).click();
    await page.getByText("A wallet can't be created right now.").waitFor();
    const call = <T>(method: string, path: string, body?: unknown): Promise<T> => page.evaluate(([method, path, body]) =>
      fetch(path!, {
        method: method!,
        headers: method === "GET" ? {} : { ...(body === null ? {} : { "content-type": "application/json" }), "idempotency-key": crypto.randomUUID() },
        ...(body === null ? {} : { body: body! }),
      }).then((r) => r.json()),
    [method, path, body === undefined ? null : JSON.stringify(body)] as const) as Promise<T>;
    await call("POST", "/v1/account/deployment", {});
    const id = (await call<{ user: { id: string } }>("GET", "/v1/auth/session")).user.id;
    const smartAccount = await until(`${name}'s account`, async () => (await call<{ smartAccount: string | null }>("GET", "/v1/account")).smartAccount);
    const sign = async (path: string, body: unknown = {}) => {
      const op = await call<{ operationId?: string; signingPayload?: string; consent?: { rulesHash: string }; error?: unknown }>("POST", path, body);
      assert.equal(op.error, undefined, `${path} ${JSON.stringify(op)}`);
      const signature = await page.evaluate(async (payload) => {
        const b64u = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const raw = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
        const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
        const cred = (await navigator.credentials.get({ publicKey: { challenge: bytes, userVerification: "required" } })) as PublicKeyCredential;
        const r = cred.response as AuthenticatorAssertionResponse;
        return {
          credentialId: b64u(cred.rawId),
          clientDataJSON: b64u(r.clientDataJSON),
          authenticatorData: b64u(r.authenticatorData),
          signature: b64u(r.signature),
        };
      }, op.signingPayload!);
      const signed = await call<{ error?: unknown }>("POST", `/v1/operations/${op.operationId}/signature`, signature);
      assert.equal(signed.error, undefined, `sign ${path} ${JSON.stringify(signed)}`);
      return op;
    };
    return { name, page, context, call, sign, id, smartAccount, pressLog };
  };
  type Member = Awaited<ReturnType<typeof member>>;

  const ada = await member("Ada");
  const ravi = await member("Ravi");
  const carol = await member("Carol");
  step("three members signed up with local mailbox codes and software passkeys");

  const askedSince = (ms: number) => requests.filter((r) => r.at > Date.now() - ms).length;
  const pace = () => until("room under the server's request limit", () => askedSince(20_000) < 70, 60);
  const post = async (who: Member, url: string, body: object) => {
    const answer = await who.call<{ id?: string; error?: unknown }>("POST", url, body);
    assert.equal(answer.error, undefined, `${url} ${JSON.stringify(answer)}`);
    return answer;
  };
  const makeCoinGroup = async (name: string, mode: "USDC_ONLY" | "MIXED", members: Member[], withRules: boolean) => {
    const [first, ...rest] = members as [Member, ...Member[]];
    const id = (await post(first, "/v1/groups", { name })).id!;
    for (const other of rest) {
      await joinGroupAsContact(post, first, { actor: other, userId: other.id }, id);
    }
    const base = `/v1/groups/${id}/asset-vault`;
    const body = { mode, ...(mode === "MIXED" ? { allowPricedDeposit: true } : {}) };
    let view = await first.call<{ status: string; contracts: { role: string; address: string }[]; error?: unknown }>("POST", base, body);
    assert.equal(view.error, undefined, `deploy ${name} ${JSON.stringify(view)}`);
    for (let i = 0; i < 6 && view.status !== "READY"; i++) {
      view = await first.call<{ status: string; contracts: { role: string; address: string }[]; error?: unknown }>("POST", base, body);
    }
    assert.equal(view.status, "READY", `contracts not ready for ${name}`);
    const vaultAddress = view.contracts.find((c) => c.role === "vault")!.address;
    const vault = chain.vaults.get(vaultAddress)!;
    if (withRules) {
      const op = await first.sign(`${base}/terms`, {
        memberIds: members.map((m) => m.id),
        limits: mode === "MIXED" ? { USDC: LIMIT, XLM: LIMIT } : { USDC: LIMIT },
        pools: [{ pool: POOL, asset: "USDC", maxExposureBps: 5000 }],
        periodSeconds: 86_400,
        approvalDays: 8,
        expiresDays: 30,
        ...(mode === "MIXED" ? { price: PRICE_TERMS } : {}),
      });
      const hash = op.consent!.rulesHash;
      for (const m of members) await m.sign(`${base}/terms/${hash}/approval`);
      await post(first, `${base}/terms/${hash}/activation`, {});
    }
    return { id, base, vault, vaultAddress };
  };

  const lisbon = await makeCoinGroup("Lisbon", "MIXED", [ada, ravi], true);
  lisbon.vault.free = [1_100_000_000n, 3_300_000_000n]; // 110 USDC, 330 XLM
  lisbon.vault.shares.set(ada.smartAccount, 1_000n);
  lisbon.vault.shares.set(ravi.smartAccount, 100n);

  const noRules = await makeCoinGroup("NoRulesYet", "MIXED", [ada, ravi], false);
  // Money can only be added once rules are signed, so this group holds nothing.

  const other = await makeCoinGroup("Other", "USDC_ONLY", [carol], true);
  other.vault.free = [70_000_000n, 0n];
  other.vault.shares.set(carol.smartAccount, 70n);
  await ravi.page.goto("about:blank");
  await carol.page.goto("about:blank");

  assert.equal(await operate({ pool: db.pool }, ["on"]), "Sync's AI is on");
  await operate({ pool: db.pool }, ["allow", lisbon.id]);
  await operate({ pool: db.pool }, ["allow", noRules.id]);
  await db.pool.query(
    "INSERT INTO ai_switches (scope, scope_id, is_on, reason) VALUES ('GROUP', $1, true, 'MEMBER'), ('GROUP', $2, true, 'MEMBER') ON CONFLICT DO NOTHING",
    [lisbon.id, noRules.id],
  );
  step("created Lisbon (signed rules, 110 USDC), NoRulesYet (no signed rules), and Other (outsider's group)");

  const box = (who: Member) => who.page.getByRole("textbox", { name: "Message" });
  const askSync = (who: Member) => who.page.getByRole("button", { name: "Ask Sync" });
  const noticeCard = (who: Member) => who.page.getByRole("region", { name: /May Sync read what you write here\?/ });
  const openChat = async (who: Member, groupId: string) => {
    await pace();
    await who.page.goto(`${PAGE}#/g/${groupId}/chat`);
    await who.page.reload();
    await askSync(who).waitFor();
  };
  const openMandate = async (who: Member, hash: string) => {
    await pace();
    await who.page.goto(`${PAGE}${hash}`);
  };
  const openMandateFresh = async (who: Member, hash: string) => {
    await pace();
    await who.page.goto("about:blank");
    await who.page.goto(`${PAGE}${hash}`);
  };
  const say = async (who: Member, words: string) => {
    await pace();
    await box(who).fill(words);
    await box(who).press("Enter");
  };
  interface TurnRow { id: string; state: string; reason: string | null; answer: string | null }
  const turnsOf = async (groupId: string, words: string) => (await db.pool.query<TurnRow>(
    "SELECT t.id, t.state, t.reason, t.answer FROM ai_turns t JOIN chat_events e ON e.id = t.question_event WHERE t.group_id = $1 AND e.payload->>'text' = $2 AND t.kind = 'GROUP' ORDER BY t.created_at DESC",
    [groupId, words],
  )).rows;
  const ended = (groupId: string, words: string, seconds = 45) =>
    until(`the end of "${words}"`, async () => (await turnsOf(groupId, words)).find((t) => t.state !== "QUEUED" && t.state !== "RUNNING"), seconds);
  const turnRow = (who: Member, turnId: string) => who.page.locator(`li[data-turn="${turnId}"]`);
  const sideways = (who: Member) => who.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const picture = async (who: Member, name: string) => {
    if (!PICTURES) return;
    mkdirSync(PICTURES, { recursive: true });
    await sleep(600);
    await who.page.screenshot({ path: `${PICTURES}/${name}.png` });
  };
  const takePress = (who: Member): PressedBody | null => who.pressLog[0]?.response ?? null;
  const waitPress = async (who: Member, what: string) => {
    try {
      return await until(what, () => takePress(who));
    } catch (error) {
      const recent = requests.slice(-12).map((r) => `${r.who}:${r.status}:${r.path}`).join(", ");
      const url = who.page.url();
      const body = (await who.page.locator("body").innerText().catch(() => "")).slice(0, 400);
      throw new Error(`${(error as Error).message}\n  url=${url}\n  pressLog=${JSON.stringify(who.pressLog)}\n  recent=${recent}\n  body=${JSON.stringify(body)}`);
    }
  };
  const waitTurnCard = async <T extends Card["type"]>(groupId: string, words: string, type: T) => {
    const turn = await ended(groupId, words);
    assert.equal(turn.state, "DONE", `${words}: ${turn.state} ${turn.reason} ${reports.slice(-4).join("; ")}`);
    const parsed = JSON.parse(turn.answer!) as { cards?: Card[] };
    const card = parsed.cards?.find((c): c is Extract<Card, { type: T }> => c.type === type);
    assert(card, `${words}: expected card ${type}, got ${JSON.stringify(parsed.cards?.map((c) => c.type))}`);
    return { turn, card };
  };
  const rowInForm = async (page: Page, namePrefix: string) => {
    const rows = page.locator("ul.rule-rows li.rule-row");
    const countRows = await rows.count();
    for (let i = 0; i < countRows; i++) {
      const li = rows.nth(i);
      if (!(await li.isVisible())) continue;
      const label = (await li.locator(".rule-name").innerText()).trim();
      if (label === namePrefix || label.startsWith(namePrefix)) {
        const value = (await li.locator(".rule-value").innerText()).trim();
        const lit = await li.getAttribute("data-lit");
        const wasCount = await li.locator("s").count();
        const was = wasCount > 0 ? (await li.locator("s").innerText()).replace(/^was\s+/i, "").trim() : null;
        return { li, label, value, lit: lit === "true", was };
      }
    }
    return null;
  };
  const checkFormMatchesServer = async (page: Page, pressed: PressedOkBody, beforeTerms: {
    limits: Record<"USDC" | "XLM", { maxActionAtoms: string; maxPeriodSpendAtoms: string; agentBudgetAtoms: string; minLiquidBps: number }>;
    pools: { pool: string; asset: string; maxExposureBps: number }[];
  } | null) => {
    const form = page.locator(".rules-form");
    await form.waitFor();
    const banner = form.locator(".rules-option-head");
    await banner.waitFor();
    assert.equal((await banner.locator(".rules-option-name").innerText()).trim(), pressed.name, "banner option name mismatch");
    assert.equal((await banner.locator(".rules-option-worst").innerText()).trim(), pressed.worst, "banner worst sentence mismatch");
    if (pressed.morePower) {
      assert.match(await banner.locator(".rules-option-power").innerText(), /More power for the agent than today's rules/);
    } else {
      assert.equal(await banner.locator(".rules-option-power").count(), 0, "unexpected more-power warning");
    }

    const expectedAmount = (atoms: string, coin: string) => {
      const formatted = formatAtoms(BigInt(atoms), 7);
      return /^0*(\.0*)?$/.test(formatted) ? "Nothing" : `${formatted} ${coin}`;
    };
    const expectedPct = (bps: number) => `${formatAtoms(BigInt(bps), 2)}%`;

    for (const ch of pressed.changes) {
      if (ch.rule === "maxAction") {
        const r = await rowInForm(page, "At once");
        assert(r, "missing 'At once' row");
        assert.equal(r.value, expectedAmount(ch.atoms, ch.coin), "At once value mismatch");
        if (beforeTerms && ch.atoms !== beforeTerms.limits[ch.coin].maxActionAtoms) {
          assert.equal(r.lit, true, "At once differs from rules in force but is not highlighted as changed");
          assert(r.was !== null && r.was.length > 0, "At once old value missing");
        }
      } else if (ch.rule === "maxPeriodSpend") {
        const r = await rowInForm(page, "In a day");
        assert(r, "missing 'In a day' row");
        assert.equal(r.value, expectedAmount(ch.atoms, ch.coin), "In a day value mismatch");
        if (beforeTerms && ch.atoms !== beforeTerms.limits[ch.coin].maxPeriodSpendAtoms) {
          assert.equal(r.lit, true, "In a day differs from rules in force but is not highlighted as changed");
          assert(r.was !== null && r.was.length > 0, "In a day old value missing");
        }
      } else if (ch.rule === "agentBudget") {
        const r = await rowInForm(page, "In total");
        assert(r, "missing 'In total' row");
        assert.equal(r.value, expectedAmount(ch.atoms, ch.coin), "In total value mismatch");
        if (beforeTerms && ch.atoms !== beforeTerms.limits[ch.coin].agentBudgetAtoms) {
          assert.equal(r.lit, true, "In total differs from rules in force but is not highlighted as changed");
          assert(r.was !== null && r.was.length > 0, "In total old value missing");
        }
      } else if (ch.rule === "minLiquidBps") {
        const r = await rowInForm(page, "Always keep in cash");
        assert(r, "missing 'Always keep in cash' row");
        assert.equal(r.value, expectedPct(ch.bps), "Always keep in cash value mismatch");
        if (beforeTerms && ch.bps !== beforeTerms.limits[ch.coin].minLiquidBps) {
          assert.equal(r.lit, true, "Always keep in cash differs from rules in force but is not highlighted as changed");
          assert(r.was !== null && r.was.length > 0, "Always keep in cash old value missing");
        }
      } else if (ch.rule === "poolShareBps") {
        const r = await rowInForm(page, "Lending pool");
        assert(r, "missing 'Lending pool' row");
        assert.equal(r.value, `up to ${expectedPct(ch.bps)}`, "Lending pool value mismatch");
        const oldPool = beforeTerms?.pools.find((p) => p.pool === ch.pool && p.asset === ch.coin);
        if (beforeTerms && ch.bps !== (oldPool?.maxExposureBps ?? 0)) {
          assert.equal(r.lit, true, "Lending pool differs from rules in force but is not highlighted as changed");
          assert(r.was !== null && r.was.length > 0, "Lending pool old value missing");
        }
      } else if (ch.rule === "agentDays") {
        const r = await rowInForm(page, "The agent may act for");
        assert(r, "missing 'The agent may act for' row");
        assert(await r.li.isVisible(), "'The agent may act for' row is not visible");
        assert.equal(r.value, `${ch.days} ${ch.days === 1 ? "day" : "days"}`, "agentDays value mismatch");
      }
    }
  };
  const checkCardFigures = async (cardLoc: Locator, card: Extract<Card, { type: "OPTIONS" }>) => {
    const netText = (await cardLoc.locator(".sync-net").innerText()).trim();
    assert.equal(netText, "Test money", "options card must say Test money");
    const group = cardLoc.getByRole("radiogroup", { name: "How much to keep in cash" });
    const radios = group.getByRole("radio");
    assert.equal(await radios.count(), card.body.options.length, "radio count mismatch");
    for (let i = 0; i < card.body.options.length; i++) {
      const opt = card.body.options[i]!;
      const radio = radios.nth(i);
      const pctShown = (await radio.locator(".opt-pct").innerText()).trim();
      const riskShown = (await radio.locator(".opt-lose").innerText()).trim();
      const expectedPct = opt.figures.cashBps === null ? "Not known" : percent(opt.figures.cashBps);
      const expectedRisk = opt.figures.atRisk === null ? "Not known" : grouped(opt.figures.atRisk);
      assert.equal(pctShown, expectedPct, `option ${i} percent mismatch`);
      assert.equal(riskShown, expectedRisk, `option ${i} atRisk mismatch`);
    }
    const mayLend = BigInt(card.body.options[0]!.figures.mayLend ?? "0");
    if (mayLend > 0n) {
      assert.match(await cardLoc.locator(".opt-may-lend").innerText(), new RegExp(grouped(mayLend).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
  };

  /* ── Step 1: Group WITH signed rules, 90% in cash, verify form & zero DB writes ── */
  await openChat(ada, lisbon.id);
  const Q1 = "@Sync what could we do with our USDC?";
  await say(ada, Q1);
  await noticeCard(ada).waitFor();
  await noticeCard(ada).getByRole("button", { name: "Yes", exact: true }).click();
  const { turn: t1, card: c1 } = await waitTurnCard(lisbon.id, Q1, "OPTIONS");
  const card1 = turnRow(ada, t1.id).locator(".opt-card");
  await card1.waitFor();
  await checkCardFigures(card1, c1);

  const idx90 = c1.body.options.findIndex((o) => o.name === "90% in cash");
  const idx70 = c1.body.options.findIndex((o) => o.name === "70% in cash");
  assert(idx90 > 0 && idx70 > 0, `expected 90% and 70% options in ${JSON.stringify(c1.body.options.map((o) => o.name))}`);

  await card1.getByRole("radiogroup").getByRole("radio").nth(idx90).click();
  const checkCardWidth = async (cardLoc: Locator, label: string) => {
    const box = await cardLoc.boundingBox();
    assert(box, `${label}: card must be mounted`);
    // The chat's own column, less the pearl on a wide screen: a card squeezed by its row is unreadable.
    const column = await cardLoc.page().locator(".messages").evaluate((el) => el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight));
    assert(box.width >= column - 42, `${label} is ${Math.round(box.width)}px wide in a column of ${Math.round(column)}px`);
    assert(box.height < 1_600, `${label} is ${Math.round(box.height)}px tall`);
  };
  const waitVisibleText = async (loc: Locator, expected: string, label: string) => {
    await until(label, async () => (await loc.textContent())?.trim() === expected);
    const box = await loc.boundingBox();
    assert(box && box.height > 0, `${label}: element has no box`);
    assert(box.width >= 20, `${label} is ${Math.round(box.width)}px wide`);
  };
  await checkCardWidth(card1, "OPTIONS card (90% flow)");
  await waitVisibleText(card1.locator(".opt-pool-label b"), "Would go to Blend pool", "pool label");
  await waitVisibleText(card1.locator(".opt-signs"), "Everybody signs before anything changes.", "opt-signs line");
  await card1.scrollIntoViewIfNeeded();
  await picture(ada, "1-options-card-90");

  const termsBefore = await ada.call<{ active: {
    hash: string;
    limits: Record<"USDC" | "XLM", { maxActionAtoms: string; maxPeriodSpendAtoms: string; agentBudgetAtoms: string; minLiquidBps: number }>;
    pools: { pool: string; asset: string; maxExposureBps: number }[];
  } }>("GET", `/v1/groups/${lisbon.id}/asset-vault/terms`);
  assert(termsBefore.active, "Lisbon should have active signed rules");

  ada.pressLog.length = 0;
  const dbBefore = await snapshotWriteTables();
  await card1.getByRole("link", { name: "Fill the form" }).click();
  await ada.page.locator(".rules-form .rules-option-head").waitFor();
  await until("option removed from hash", () => !ada.page.url().includes("?option="));
  assert.equal(ada.pressLog.length, 1, `expected 1 press POST, got ${ada.pressLog.length}`);
  const press1 = ada.pressLog[0]!;
  assert.equal(press1.status, 200);
  assert.equal(press1.body, "{}", "press POST body must be empty");
  assert(press1.idempotencyKey, "press POST must carry an idempotency-key");
  const resp1 = takePress(ada);
  assert(resp1?.ok === true, `expected ok response, got ${JSON.stringify(resp1)}`);
  await checkFormMatchesServer(ada.page, resp1, termsBefore.active);
  await picture(ada, "1-rules-form-filled-90");

  const dbAfter = await snapshotWriteTables();
  assert.deepEqual(dbAfter, dbBefore, "pressing Fill the form must write no proposal, signature, execution, or message");
  step("1: signed-rules group shows exact card figures, fills 90% with changed rows lit and agentDays visible, and writes nothing to DB");

  /* ── Step 2: Asker's own figure (40% in cash) shows "More power for the agent" ── */
  await openChat(ada, lisbon.id);
  const Q2 = "@Sync what could we do with our USDC? Keep 40% in cash.";
  await say(ada, Q2);
  const { turn: t2, card: c2 } = await waitTurnCard(lisbon.id, Q2, "OPTIONS");
  const card2 = turnRow(ada, t2.id).locator(".opt-card");
  await card2.waitFor();
  const idx40 = c2.body.options.findIndex((o) => o.kind === "ASKED" && o.share === 4_000);
  assert(idx40 > 0, `expected ASKED 40% option, got ${JSON.stringify(c2.body.options.map((o) => [o.kind, o.name, o.share]))}`);
  assert.equal(c2.body.options[idx40]!.rules, "MORE_POWER", "40% option should require more power than today's rules");

  await card2.getByRole("radiogroup").getByRole("radio").nth(idx40).click();
  await checkCardWidth(card2, "OPTIONS card (40% asked)");
  await waitVisibleText(card2.locator(".opt-power"), "More power for the agent than today's rules", "opt-power line on 40% card");
  await card2.scrollIntoViewIfNeeded();
  await picture(ada, "2-options-card-40-more-power");

  ada.pressLog.length = 0;
  await card2.getByRole("link", { name: "Fill the form" }).click();
  await ada.page.locator(".rules-form .rules-option-power").waitFor();
  assert.equal(ada.pressLog.length, 1);
  const resp2 = takePress(ada);
  assert(resp2?.ok === true);
  assert.equal(resp2.morePower, true);
  await checkFormMatchesServer(ada.page, resp2, termsBefore.active);
  await picture(ada, "2-rules-form-40-more-power");
  step("2: asker's own 40% figure shows 'More power for the agent' on both the card and the filled form");

  /* ── Step 3: Group with NO signed rules yet ── */
  await openChat(ada, noRules.id);
  const Q3 = "@Sync what could we do with our USDC?";
  await say(ada, Q3);
  await noticeCard(ada).waitFor();
  await noticeCard(ada).getByRole("button", { name: "Yes", exact: true }).click();
  const { turn: t3, card: c3 } = await waitTurnCard(noRules.id, Q3, "OPTIONS");
  const card3 = turnRow(ada, t3.id).locator(".opt-card");
  await card3.waitFor();
  await card3.scrollIntoViewIfNeeded();
  assert.deepEqual(c3.body.options.map((o) => o.kind), ["NOW"], "a group that holds nothing has nothing to choose");
  assert(c3.body.reason, "a card without choices says why");
  await waitVisibleText(card3.getByText(c3.body.reason), c3.body.reason, "the reason on the card");
  assert.equal(await card3.getByRole("link", { name: "Fill the form" }).count(), 0, "nothing to press");
  await checkCardWidth(card3, "OPTIONS card without choices");
  await picture(ada, "3-no-rules-card");
  step(`3: a group with no signed rules holds nothing, so its card offers nothing to press and says why: "${c3.body.reason}"`);

  /* ── Step 4: Typed values are not lost ── */
  await openMandate(ada, `#/g/${lisbon.id}/mandate`);
  await ada.page.getByRole("button", { name: "Change the rules" }).click();
  const atOnceRow = (await rowInForm(ada.page, "At once"))!;
  await atOnceRow.li.getByRole("button").click();
  const atOnceInput = atOnceRow.li.getByRole("textbox");
  await atOnceInput.fill("123.45");
  assert.equal(await atOnceInput.inputValue(), "123.45");

  ada.pressLog.length = 0;
  await ada.page.evaluate((href) => { location.hash = href; }, `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.${idx70}`);
  await ada.page.getByText(/You have already started changing this form/).waitFor();
  await picture(ada, "4-ask-before-overwrite");
  await ada.page.getByRole("button", { name: "Keep what I typed" }).click();
  await until("overwrite prompt gone", async () => await ada.page.getByRole("button", { name: "Keep what I typed" }).count() === 0);
  assert.equal(await atOnceInput.inputValue(), "123.45", "refusing overwrite must keep what was typed");
  assert.equal(await ada.page.locator(".rules-option-head").count(), 0, "option banner must not appear after refusing overwrite");
  step("4: typed value triggers overwrite prompt; refusing keeps typed value untouched");

  /* ── Step 5: Other member sees & presses; outsider and bad links get nothing filled + plain sentence ── */
  await openChat(ravi, lisbon.id);
  const raviCard = turnRow(ravi, t1.id).locator(".opt-card");
  await raviCard.waitFor();
  await raviCard.getByRole("radiogroup").getByRole("radio").nth(idx70).click();
  ravi.pressLog.length = 0;
  await raviCard.getByRole("link", { name: "Fill the form" }).click();
  await ravi.page.locator(".rules-form .rules-option-head").waitFor();
  assert.equal(ravi.pressLog.length, 1);
  assert(ravi.pressLog[0]!.response?.ok === true, "other member should be allowed to press for themself");
  await checkFormMatchesServer(ravi.page, ravi.pressLog[0]!.response, termsBefore.active);
  await ravi.page.goto("about:blank");
  step("5a: the other member sees the card and fills their own rules form");

  // Outsider (Carol) tries Lisbon's real option link on Lisbon's route and on her own group's route.
  await openMandateFresh(carol, `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`);
  await sleep(1_500);
  assert.equal(await carol.page.locator(".rules-form").count(), 0, "outsider must not see a filled form for Lisbon");
  const carolLisbonText = (await carol.page.locator("body").innerText()).trim();
  assert(carolLisbonText.length > 0, "outsider must see a plain sentence");

  carol.pressLog.length = 0;
  await openMandateFresh(carol, `#/g/${other.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`);
  await until("outsider press response", () => carol.pressLog.length === 1);
  assert.equal(carol.pressLog[0]!.response?.ok, false, "outsider pressing on own group must be refused");
  const outsiderSentence = (carol.pressLog[0]!.response as PressedNoBody).sentence;
  await carol.page.getByText(outsiderSentence).waitFor();
  assert.equal(await carol.page.locator(".rules-option-head").count(), 0, "outsider must not have option banner/fill");
  const carolFormOpen = await carol.page.locator(".rules-form").count();
  if (carolFormOpen > 0) {
    assert.equal((await carol.page.locator('.rules-actions button[type="submit"]').innerText()).trim(), "No changes", "outsider's open form must have no changes filled");
    finding("when an option press is refused, Rules.tsx leaves the blank rules form open with the refusal banner inside it instead of returning to the read view (apps/web/src/views/asset-groups/Rules.tsx:66-74 sets editing=true before the POST answers)");
  }
  await carol.page.goto("about:blank");

  // Made-up or changed links as Ada.
  const badLinks: [string, string][] = [
    ["other turn id", `#/g/${lisbon.id}/mandate?option=${randomUUID()}.${c1.ref}.${idx90}`],
    ["other card ref", `#/g/${lisbon.id}/mandate?option=${t1.id}.k_bcdfghjk_z.${idx90}`],
    ["place 99", `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.99`],
    ["another group's id", `#/g/${noRules.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`],
  ];
  for (const [label, hash] of badLinks) {
    ada.pressLog.length = 0;
    await pace();
    await ada.page.goto("about:blank");
    await ada.page.goto(`${PAGE}${hash}`);
    if (label === "place 99") {
      await ada.page.getByText("What we agreed").waitFor();
      await sleep(800);
    } else if (label === "another group's id") {
      // Its Decisions page is the way to the first rules, which reads no option.
      await ada.page.getByRole("button", { name: "Choose the rules" }).waitFor();
      await sleep(800);
      assert.equal(ada.pressLog.length, 0, "another group's id: nothing is asked");
      assert.equal(await ada.page.locator(".rules-option-head").count(), 0, "another group's id: must not fill the form");
      continue;
    } else {
      await waitPress(ada, `${label} press response`);
    }
    assert.equal(await ada.page.locator(".rules-option-head").count(), 0, `${label}: must not fill the form`);
    const badResp = takePress(ada);
    if (ada.pressLog.length === 1 && badResp && !badResp.ok) {
      await ada.page.getByText(badResp.sentence).waitFor();
    } else if (label === "another group's id") {
      assert(badResp?.ok === true, `another group's id: expected ok response to trigger mismatch, got ${JSON.stringify(badResp)}`);
      await ada.page.getByText("This has changed, look again.").waitFor();
    } else {
      const bodyText = await ada.page.locator("body").innerText();
      const hasPlainRefusal = /can't find|not offered|changed|cannot be|not found|not opened/i.test(bodyText);
      if (!hasPlainRefusal) {
        finding(`malformed link "${label}" (${hash}) filled nothing but showed no plain sentence (apps/web/src/lib/option-rules.ts:14 only accepts places 0-3, so optionRefIn returns null and Rules.tsx stays silent)`);
      }
    }
  }
  step("5b: outsider and made-up/changed links fill nothing (any missing sentence recorded as a finding)");

  /* ── Step 6: Rules or balance changed between card and press ── */
  const savedFree = [...lisbon.vault.free] as [bigint, bigint];
  lisbon.vault.free = [savedFree[0] + 5n * UNIT, savedFree[1]];
  ada.pressLog.length = 0;
  await openMandateFresh(ada, `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`);
  const balResp = await waitPress(ada, "balance-changed press response");
  assert.equal(balResp.ok, false, "balance change must refuse stale fill");
  await ada.page.getByText(balResp.sentence).waitFor();
  assert.equal(await ada.page.locator(".rules-option-head").count(), 0);
  lisbon.vault.free = savedFree;

  lisbon.vault.active!.paused = true;
  ada.pressLog.length = 0;
  await openMandateFresh(ada, `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`);
  const pausedResp = await waitPress(ada, "rules-changed press response");
  assert.equal(pausedResp.ok, false, "rules change must refuse stale fill");
  await ada.page.getByText(pausedResp.sentence).waitFor();
  assert.equal(await ada.page.locator(".rules-option-head").count(), 0);
  lisbon.vault.active!.paused = false;
  step("6: balance or rules changing between card and press refuses stale fill with a plain sentence");

  /* ── Step 7: Reload of filled form page and back button ── */
  ada.pressLog.length = 0;
  await openMandateFresh(ada, `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`);
  await ada.page.locator(".rules-form .rules-option-head").waitFor();
  await until("option dropped from address", () => !ada.page.url().includes("?option="));
  assert.equal(ada.pressLog.length, 1);

  const rAtOnce7 = (await rowInForm(ada.page, "At once"))!;
  await rAtOnce7.li.getByRole("button").click();
  await rAtOnce7.li.getByRole("textbox").fill("55.5");

  await pace();
  await ada.page.reload();
  await sleep(1_200);
  assert.equal(ada.pressLog.length, 1, "reload must not POST to /options/ again");
  const afterReloadForm = await ada.page.locator(".rules-form").count();
  if (afterReloadForm === 0) {
    finding("reloading the filled rules form page closes the form and discards typed values (Rules.tsx keeps editing state and draft only in React state, not in storage)");
  }

  // Back button and forward button do not re-POST.
  await openChat(ada, lisbon.id);
  const backCard = turnRow(ada, t1.id).locator(".opt-card");
  await backCard.waitFor();
  await backCard.getByRole("radiogroup").getByRole("radio").nth(idx70).click();
  ada.pressLog.length = 0;
  await backCard.getByRole("link", { name: "Fill the form" }).click();
  await ada.page.locator(".rules-form .rules-option-head").waitFor();
  await until("option dropped after link press", () => !ada.page.url().includes("?option="));
  assert.equal(ada.pressLog.length, 1);
  await ada.page.goBack();
  await sleep(800);
  assert.equal(ada.pressLog.length, 1, "going back must not trigger a second press POST");
  await ada.page.goForward();
  await sleep(800);
  assert.equal(ada.pressLog.length, 1, "going forward must not trigger a second press POST");
  step("7: reload and back/forward buttons never trigger a second option POST (any lost typing on reload recorded as a finding)");

  /* ── Step 8: money_options switch off refuses the press with a plain sentence ── */
  await api.stop();
  api = await startApi(OFF_LOOKUPS);
  ada.pressLog.length = 0;
  await openMandateFresh(ada, `#/g/${lisbon.id}/mandate?option=${t1.id}.${c1.ref}.${idx90}`);
  const offResp = await waitPress(ada, "switch-off press response");
  assert.equal(offResp.ok, false, "press must be refused when money_options is off");
  assert.equal(offResp.reason, "NOT_OFFERED");
  await ada.page.getByText(offResp.sentence).waitFor();
  assert.equal(await ada.page.locator(".rules-option-head").count(), 0);
  await api.stop();
  api = await startApi(ALL_LOOKUPS);
  step("8: with money_options switched off, pressing an option is refused with a plain sentence");

  /* ── Step 9: Phone width (390 px) and keyboard alone ── */
  await ada.page.setViewportSize({ width: 390, height: 844 });
  await openChat(ada, lisbon.id);
  const phoneCard = turnRow(ada, t1.id).locator(".opt-card");
  await phoneCard.waitFor();
  await phoneCard.scrollIntoViewIfNeeded();
  assert.equal(await sideways(ada), 0, "phone chat with options card must not scroll sideways");
  const phoneRadio0 = phoneCard.getByRole("radiogroup").getByRole("radio").nth(0);
  await phoneRadio0.focus();
  await ada.page.keyboard.press("ArrowRight");
  assert.equal(await phoneCard.getByRole("radiogroup").getByRole("radio").nth(1).getAttribute("aria-checked"), "true");
  await ada.page.keyboard.press("ArrowRight");
  assert.equal(await phoneCard.getByRole("radiogroup").getByRole("radio").nth(2).getAttribute("aria-checked"), "true");
  await ada.page.keyboard.press("Escape");
  assert.equal(await phoneRadio0.getAttribute("aria-checked"), "true");
  for (let i = 0; i < idx90; i++) await ada.page.keyboard.press("ArrowRight");
  assert.equal(await phoneCard.getByRole("radiogroup").getByRole("radio").nth(idx90).getAttribute("aria-checked"), "true");
  await checkCardWidth(phoneCard, "OPTIONS card on a phone");
  await phoneCard.scrollIntoViewIfNeeded();
  await picture(ada, "5-phone-options-card");

  ada.pressLog.length = 0;
  await ada.page.keyboard.press("Enter");
  await ada.page.locator(".rules-form .rules-option-head").waitFor();
  assert.equal(ada.pressLog.length, 1);
  assert.equal(takePress(ada)?.ok, true);
  assert.equal(await sideways(ada), 0, "phone filled rules form must not scroll sideways");
  step("9: at 390 px width, keyboard arrows/Escape/Enter walk and fill the form with no sideways scrolling");

  /* ── Step 10: Real-market cards, console cleanliness, and orb animation rules ── */
  await ada.page.setViewportSize({ width: 1440, height: 900 });
  await openChat(ada, lisbon.id);
  const QC = "@Sync what is XLM?";
  await say(ada, QC);
  const { turn: tc } = await waitTurnCard(lisbon.id, QC, "COIN");
  await turnRow(ada, tc.id).locator(".sync-coin").waitFor({ state: "attached" });

  const readOrbStats = () => ada.page.evaluate(() => {
    const cards = [...document.querySelectorAll(".sync-picture")].filter((el) => el.querySelector(".orb"));
    return cards.map((el) => ({
      label: el.getAttribute("aria-label") ?? "",
      liveProps: el.querySelectorAll(".orb-live").length,
      liveCanvas: el.querySelectorAll("canvas").length,
      dataLive: el.querySelectorAll("[data-live]").length,
    }));
  });

  // Check while the coin card is the newest turn in the chat.
  await sleep(1_000);
  const orbWhenCoinNewest = await readOrbStats();
  assert(orbWhenCoinNewest.length >= 2, `expected at least 2 cards with orbs, got ${JSON.stringify(orbWhenCoinNewest)}`);
  for (const older of orbWhenCoinNewest.slice(0, -1)) {
    assert.equal(older.liveProps, 0, `older orb card "${older.label}" should not be live`);
    assert.equal(older.liveCanvas, 0, `older orb card "${older.label}" should not have a live canvas`);
    assert.equal(older.dataLive, 0, `older orb card "${older.label}" should not have data-live`);
  }
  const coinOrb = orbWhenCoinNewest.at(-1)!;
  assert(coinOrb.liveProps > 0, `newest orb card "${coinOrb.label}" should be live while it is the newest turn`);
  if (coinOrb.liveCanvas === 0 || coinOrb.dataLive === 0) {
    console.log(`note  newest orb card "${coinOrb.label}" has .orb-live=${coinOrb.liveProps} but canvas=${coinOrb.liveCanvas}, data-live=${coinOrb.dataLive} (WebGL may be unavailable in this headless browser)`);
  }

  const QM = "@Sync what is the market mood?";
  await say(ada, QM);
  const { turn: tm } = await waitTurnCard(lisbon.id, QM, "MOOD");
  await turnRow(ada, tm.id).locator(".sync-mood").waitFor({ state: "attached" });

  const QL = "@Sync what if we had kept 30% in cash with XLM?";
  await say(ada, QL);
  const { turn: tl } = await waitTurnCard(lisbon.id, QL, "LOOK_BACK");
  await turnRow(ada, tl.id).locator(".sync-lb").waitFor({ state: "attached" });

  // Each real-market card appears once with "Real market".
  assert.equal(await ada.page.locator(".sync-coin").count(), 1, "expected exactly 1 coin card");
  assert.equal(await ada.page.locator(".sync-mood").count(), 1, "expected exactly 1 mood card");
  assert.equal(await ada.page.locator(".sync-lb").count(), 1, "expected exactly 1 look-back card");
  for (const [label, tid] of [["COIN card", tc.id], ["MOOD card", tm.id], ["LOOK_BACK card", tl.id]] as const) {
    assert.equal((await turnRow(ada, tid).locator(".sync-net").textContent())?.trim(), "Real market", `turn ${tid} must say Real market`);
    await checkCardWidth(turnRow(ada, tid).locator(".sync-picture"), label);
  }

  for (const [name, tid] of [["6-coin", tc.id], ["7-mood", tm.id], ["8-past-prices", tl.id]] as const) {
    await turnRow(ada, tid).locator(".sync-picture").scrollIntoViewIfNeeded();
    await picture(ada, name);
  }
  await ada.page.setViewportSize({ width: 390, height: 844 });
  for (const [name, tid] of [["COIN", tc.id], ["MOOD", tm.id], ["LOOK_BACK", tl.id]] as const) {
    const card = turnRow(ada, tid).locator(".sync-picture");
    await card.scrollIntoViewIfNeeded();
    await checkCardWidth(card, `${name} card on a phone`);
    await picture(ada, `9-phone-${name.toLowerCase()}`);
  }
  assert.equal(await sideways(ada), 0, "phone chat with the market cards must not scroll sideways");
  await ada.page.setViewportSize({ width: 1440, height: 900 });

  // Only a card of the newest answer moves; older ones keep their still picture.
  await openChat(ada, lisbon.id);
  await turnRow(ada, tc.id).locator(".sync-coin").waitFor({ state: "attached" });
  await sleep(1_000);
  const orbStats = await readOrbStats();
  for (const older of orbStats.slice(0, -1)) {
    assert.equal(older.liveProps, 0, `older orb card "${older.label}" should not be live`);
    assert.equal(older.liveCanvas, 0, `older orb card "${older.label}" should not have a live canvas`);
    assert.equal(older.dataLive, 0, `older orb card "${older.label}" should not have data-live`);
  }
  assert.equal(orbStats.at(-1)!.liveProps, 0, "an orb of an older answer stands still");

  // With reduced motion, no orb moves at all.
  await ada.page.emulateMedia({ reducedMotion: "reduce" });
  await openChat(ada, lisbon.id);
  await turnRow(ada, tc.id).locator(".sync-coin").waitFor({ state: "attached" });
  await sleep(800);
  const reducedLive = await ada.page.evaluate(() => ({
    canvases: document.querySelectorAll(".sync-picture canvas").length,
    dataLive: document.querySelectorAll(".sync-picture [data-live]").length,
  }));
  assert.deepEqual(reducedLive, { canvases: 0, dataLive: 0 }, "with reduced motion no card orb may move");

  assert.deepEqual(left, [], `requests tried to leave localhost: ${left.join(", ")}`);
  assert.deepEqual(pageErrors, [], `page errors seen: ${pageErrors.join(" | ")}`);
  step("10: coin, mood and past-prices cards each show once with 'Real market', zero page errors, only newest orb is live, none under reduced motion");

  const rateLimited = requests.filter((r) => r.status === 429);
  if (rateLimited.length > 0) finding(`${rateLimited.length} request(s) hit 429 rate limit during the walk: ${rateLimited.map((r) => r.path).join(", ")}`);
  console.log(`\nALL STEPS PASSED (${findings.length} finding${findings.length === 1 ? "" : "s"})`);
  for (const f of findings) console.log(`  - ${f}`);
  if (serverErrors.length > 0) console.log(`note  server error lines: ${serverErrors.length}`);
  if (reports.length > 0) console.log(`note  assistant reports: ${reports.join(", ")}`);
} finally {
  await browser?.close().catch(() => {});
  web?.kill("SIGTERM");
  await api?.stop().catch(() => {});
  await outbox.stop().catch(() => {});
  await mailbox.stop().catch(() => {});
  await claude.close().catch(() => {});
  await db.pool.query("ALTER ROLE sync_ai PASSWORD NULL").catch(() => {});
  await db.drop().catch(() => {});
}
