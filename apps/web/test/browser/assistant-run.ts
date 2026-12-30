/**
 * SIMULATED CHAIN, EMULATOR passkeys, MADE-UP ANSWERS: no Anthropic request and no key of anybody's. Sync's chat
 * assistant walked through the whole app in headless Chromium by two members: the real API routes with the AI on, its real
 * tables and the `sync_ai` login, the built worker in the real cage, a throwaway database, sign-in codes from the local
 * mailbox. Only Claude is pretended, on the transport the AI's own integration tests use.
 *
 *   pnpm --filter @sync-stellar/research-worker build
 *   SYNC_TEST_DATABASE_URL=postgres://…:55440/sync_stellar node apps/web/test/browser/assistant-run.ts
 *
 * With PICTURES=<folder> it keeps pictures.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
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
import { AssetChain, PINS } from "../../../api/test/asset-groups-chain.ts";
import { PINNED_POOL_CODE } from "../../../../packages/asset-groups/src/index.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { scramVerifier } from "../../../../scripts/try/assistant.ts";
import { joinGroupAsContact } from "../../../../scripts/lib/join-group.ts";
import { json, packed, pretendClaude, status, text, USAGE, type Asked, type Behaviour } from "../../../../tests/integration/ai-turns/claude.ts";
import { fixtureContract } from "../../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../../tests/integration/identity-api/support.ts";

if (!process.env.SYNC_TEST_DATABASE_URL?.includes(":55440/")) throw new Error("set SYNC_TEST_DATABASE_URL to the test database on 55440");
const WEB_PORT = Number(process.env.WEB_PORT ?? 5413);
const API_PORT = Number(process.env.API_PORT ?? 5414);
const MAILBOX_PORT = Number(process.env.MAILBOX_PORT ?? 5415);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/asset-groups.html`;
const WEB = new URL("../..", import.meta.url).pathname;
const WORKER = new URL("../../../../workers/research/dist/worker.mjs", import.meta.url).pathname;
const PICTURES = process.env.PICTURES;
const require = createRequire(`${WEB}package.json`);
const { chromium } = require("playwright") as typeof import("playwright");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const step = (words: string) => console.log(`ok  ${words}`);
/** Something seen that is not this run's to fix. It is said and the walk goes on. */
const finding = (words: string) => console.log(`FINDING  ${words}`);
async function until<T>(what: string, probe: () => T | Promise<T>, seconds = 30): Promise<NonNullable<Awaited<T>>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) {
    const found = await probe();
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

// This process is the API: nothing in it may open a connection off this computer, api.anthropic.com least of all.
const refused: string[] = [];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { path?: string; host?: string } | number | string;
  const host = typeof first === "object" ? (first.path ? null : first.host || "localhost") : typeof first === "number" ? (typeof args[1] === "string" ? args[1] : "localhost") : null;
  if (host !== null && !["localhost", "127.0.0.1", "::1"].includes(host)) {
    refused.push(host);
    throw new Error(`this run opens no connection to ${host}`);
  }
  return connect.apply(this, args as never);
} as typeof connect;
await assert.rejects(fetch("http://192.0.2.1/", { signal: AbortSignal.timeout(2_000) }));
assert.deepEqual(refused.splice(0), ["192.0.2.1"], "the guard on outgoing connections does not hold");

/* ── The pretend Claude ── */

const claude = await pretendClaude();
type Result = { ok: boolean; facts?: { slot: string; what: string; printed: string; state: string }[] };
const question = (asked: Asked): string => asked.body.messages[0]!.content[0]!.text!;
const lookedUp = (asked: Asked) => asked.body.messages.slice(3).flatMap((m) => m.content.filter((b) => b.type === "tool_result").map((b) => JSON.parse(b.content!) as Result));
const reply = (content: unknown[], stop_reason: string): Behaviour => (response, asked) => json(response, 200, {
  id: "msg_test", type: "message", role: "assistant", model: asked.body.model, content, stop_reason, stop_sequence: null, usage: USAGE,
});
const says = (answer: object) => reply([{ type: "text", text: JSON.stringify(answer) }], "end_turn");
/** What a sensible model would do: look the money up and say the figure, or quote the message the question is about. */
const sensible: Behaviour = (response, asked) => {
  const words = question(asked).toLowerCase();
  const share = words.includes("share");
  if (share || words.includes("hold")) {
    const results = lookedUp(asked);
    if (results.length === 0) {
      return reply([{ type: "tool_use", id: `toolu_${randomBytes(4).toString("hex")}`, name: "group_money", input: { parts: [share ? "SHARES" : "HOLDINGS"] }, caller: { type: "direct" } }], "tool_use")(response, asked);
    }
    const facts = results.flatMap((r) => r.facts ?? []).filter((f) => f.state === "OK");
    const fact = facts.find((f) => (share ? /your share/ : /group cash|group money held/).test(f.what) && f.printed.includes("USDC"));
    assert(fact, `the look-up gave no figure: ${JSON.stringify(results)}`);
    return says({ outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "SENTENCE", text: `${share ? "Your share is" : "The group holds"} {{${fact.slot}}}.`, refs: [fact.slot] }], unknown: [], buttons: [{ kind: "SCREEN", screen: "GROUP_MONEY" }] })(response, asked);
  }
  const messages = packed(asked).messages;
  const about = messages.findLast((m) => words.includes("hostel") && m.untrustedText.startsWith("The hostel")) ?? messages.at(-1);
  return says(about
    ? { outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "QUOTE", message: about.ref }], unknown: [], buttons: [] }
    : { outcome: "CANNOT_ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] })(response, asked);
};
const script = (first: Behaviour[] = []) => claude.script(first, sensible);
/** The first reply waits until `release` is called; what follows it is answered at once. */
const holdNext = () => {
  const held = claude.held(sensible);
  script([held.behaviour]);
  return held;
};
const sentToClaude = () => claude.asked.map((a) => a.text).join("\n");
script();

/* ── The server ── */

process.env.SIGNED_BYTES_KEYS = `test:${randomBytes(32).toString("base64")}`;
const db = await temporaryDatabase();
const password = randomBytes(24).toString("hex");
const textKeys = `test:${randomBytes(32).toString("base64")}`;
const count = async (sql: string, values: unknown[] = []) => Number((await db.pool.query<{ n: string }>(sql, values)).rows[0]!.n);
const reports: string[] = [];
const serverErrors: string[] = [];

const chain = new AssetChain();
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
const freshPrices = () => { chain.priceWritten = { reflector: BigInt(Math.floor(Date.now() / 1000) - 60), chainlink: BigInt(Math.floor(Date.now() / 1000) - 60) }; };
freshPrices();
const POOL = fixtureContract("asset-pool");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
const agent = Keypair.random().publicKey();
const email = emailConfigFromEnv({
  EMAIL_LOGIN: "1", EMAIL_LOCAL_MAILBOX: "1", EMAIL_LOCAL_MAILBOX_PORT: String(MAILBOX_PORT), PUBLIC_ORIGIN: ORIGIN,
  EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `local1:${randomBytes(32).toString("base64")}`,
})!;
const composed = composePorts({
  pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
  email: { keys: email.keys },
  limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy },
  groups: { agent, market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
  assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle },
});

/** The API as main.ts starts it, with the one difference that Claude is on this computer. */
async function startApi(bundle?: string) {
  const env: NodeJS.ProcessEnv = { AI_ENABLED: "1", ANTHROPIC_API_KEY: "sk-ant-pretend-000000", AI_DATABASE_PASSWORD: password, AI_TEXT_KEYS: textKeys, AI_OWNER: "api-browser" };
  const remembered = memoryKeys(env);
  const settings = assistantSettings(env, db.url, claude.transport)!;
  assert.equal(new URL(settings.readDatabaseUrl!).username, "sync_ai");
  const assistant = createAssistant({
    settings, tools: composeTools(db.pool, composed), ...(bundle === undefined ? {} : { bundle }),
    report: (code, turnId) => reports.push(`${code} ${turnId ?? ""}`.trim()),
  });
  const memory = createMemory({ databaseUrl: db.url, ...remembered, report: (code) => reports.push(code) });
  const up = async () => "UP" as const;
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, assistant, memory, ports: composed.ports, health: { database: up, temporal: up, rpc: up },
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

/* ── The walk ── */

const mailbox = createLocalMailbox({ port: MAILBOX_PORT, env: { PUBLIC_ORIGIN: ORIGIN } });
const outbox = createEmailOutboxWorker({ pool: db.pool, keys: email.keys, adapter: mailbox.adapter, log: () => {} });
const scratch = mkdtempSync(join(tmpdir(), "sync-assistant-run-"));
let api: Awaited<ReturnType<typeof startApi>> | undefined;
let web: ChildProcess | undefined;
let browser: import("playwright").Browser | undefined;
const pageErrors: string[] = [];
const left: string[] = [];
/** What the pages asked of the server, to say how near two people behind one address come to its limits. */
const requests: { who: string; at: number; path: string; status: number }[] = [];
try {
  // The login the migration makes has no password until an installation gives it one. Taken away again at the end.
  await db.pool.query(`ALTER ROLE sync_ai PASSWORD '${scramVerifier(password)}'`);
  await mailbox.start();
  outbox.start();
  api = await startApi();
  web = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
    cwd: WEB, stdio: "ignore",
    env: {
      PATH: process.env.PATH ?? "", WEB_PORT: String(WEB_PORT), API_URL: `http://127.0.0.1:${API_PORT}`,
      VITE_SIMULATED_ASSET_PINS: JSON.stringify({ vaultCode: PINS.vault, mandateCode: PINS.mandate, authorityCode: PINS.authority }),
      VITE_AGENT_PUBLIC_KEY: agent,
    },
  });
  await until("the web server", () => fetch(PAGE).then((r) => r.ok, () => false));
  browser = await chromium.launch();

  const usedCodes = new Set<string>();
  const codeFor = (address: string) => until(`a code for ${address}`, () => {
    // Notices, such as one for a new passkey, come to the same inbox.
    const mail = mailbox.messages().find((m) => m.to === address && !usedCodes.has(m.id) && m.subject.includes("code"));
    if (!mail) return null;
    usedCodes.add(mail.id);
    return /\b\d{6}\b/.exec(mail.text)![0];
  });

  /** One person: their own browser context, software passkeys, signed up by email code, with an account. */
  const member = async (name: string) => {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    await context.route((url) => url.hostname !== "localhost", (route) => { left.push(route.request().url()); return route.abort(); });
    /** Everything the server sent this person, the live stream included. */
    const wire: string[] = [];
    await context.exposeFunction("__tap", (chunk: string) => void wire.push(chunk));
    await context.addInitScript(() => {
      const real = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await real(...args);
        const reader = response.clone().body?.getReader();
        const decoder = new TextDecoder();
        if (reader) void (async () => {
          for (let part = await reader.read(); !part.done; part = await reader.read()) void (window as unknown as { __tap: (s: string) => void }).__tap(decoder.decode(part.value, { stream: true }));
        })().catch(() => {});
        return response;
      };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (error) => pageErrors.push(`${name}: ${error.message}`));
    page.on("response", (response) => {
      const { pathname } = new URL(response.url());
      if (!pathname.startsWith("/v1/")) return;
      requests.push({ who: name, at: Date.now(), path: pathname.replace(/[0-9a-f-]{36}/g, ":id"), status: response.status() });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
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
    // The page makes the passkey. Payments are off here, so it cannot go on to the account, which is asked for below.
    await page.getByRole("button", { name: "Create wallet" }).click();
    await page.getByText("A wallet can't be created right now.").waitFor();
    const call = <T>(method: string, path: string, body?: unknown): Promise<T> => page.evaluate(([method, path, body]) =>
      fetch(path!, { method: method!, headers: method === "GET" ? {} : { ...(body === null ? {} : { "content-type": "application/json" }), "idempotency-key": crypto.randomUUID() }, ...(body === null ? {} : { body: body! }) }).then((r) => r.json()),
    [method, path, body === undefined ? null : JSON.stringify(body)] as const) as Promise<T>;
    await call("POST", "/v1/account/deployment", {});
    const id = (await call<{ user: { id: string } }>("GET", "/v1/auth/session")).user.id;
    await until(`${name}'s account`, async () => (await call<{ smartAccount: string | null }>("GET", "/v1/account")).smartAccount);
    return { name, page, context, call, id, wire };
  };
  type Member = Awaited<ReturnType<typeof member>>;
  const ada = await member("Ada");
  const ravi = await member("Ravi");
  step("two members signed up with codes from the local mailbox and made accounts with software passkeys");

  await ada.page.goto(`${PAGE}#/`);
  await ada.page.getByRole("textbox", { name: "Name a new group" }).fill("Lisbon");
  await ada.page.getByRole("button", { name: "Continue", exact: true }).click();
  await ada.page.getByText("What will it hold?").waitFor();
  await ada.page.locator(".mode").filter({ hasText: /USDC and XLM|USDC \+ XLM|Both/ }).click();
  await ada.page.getByRole("button", { name: "Create group" }).click();
  await ada.page.getByRole("button", { name: "Skip" }).click();
  const group = await until("the group", async () => (await ada.call<{ groups: { id: string; name: string }[] }>("GET", "/v1/groups")).groups.find((g) => g.name === "Lisbon")?.id);
  const post = async (who: Member, url: string, body: object) => {
    const answer = await who.call<{ error?: unknown }>("POST", url, body);
    assert.equal(answer.error, undefined, `${url} ${JSON.stringify(answer)}`);
    return answer;
  };
  await joinGroupAsContact(post, ada, { actor: ravi, userId: ravi.id }, group);
  await ada.page.goto(`${PAGE}#/g/${group}/members`);
  await ada.page.getByRole("button", { name: "Set up the group" }).click();
  await ada.page.getByRole("button", { name: "Yes, that's everyone" }).click();
  await ada.page.getByRole("button", { name: "Set up", exact: true }).click();
  await until("the contracts", async () => (await ada.call<{ status: string }>("GET", `/v1/groups/${group}/asset-vault`)).status === "READY");
  const vault = [...chain.vaults.values()][0]!;
  vault.free = [9_000_000_000n, 0n];
  for (const [who, shares] of [[ada, 500n], [ravi, 400n]] as const) {
    vault.shares.set((await db.pool.query<{ a: string }>("SELECT smart_account AS a FROM users WHERE id = $1", [who.id])).rows[0]!.a, shares);
  }
  step("a group of the two holds 900 USDC on the simulated chain");

  const chatOf = `${PAGE}#/g/${group}/chat`;
  const box = (who: Member) => who.page.getByRole("textbox", { name: "Message" });
  const privateBox = (who: Member) => who.page.getByRole("textbox", { name: "Question only you see" });
  const askSync = (who: Member) => who.page.getByRole("button", { name: "Ask Sync" });
  // Both browsers have one address, and the walk is quicker than two people: it waits rather than run into the server's limit.
  const askedSince = (ms: number) => requests.filter((r) => r.at > Date.now() - ms).length;
  const pace = () => until("room under the server's request limit", () => askedSince(20_000) < 70, 60);
  const say = async (who: Member, words: string) => { await pace(); await box(who).fill(words); await box(who).press("Enter"); };
  const card = (who: Member) => who.page.getByRole("region", { name: /May Sync read what you write here\?|Turn on your own switch for Sync\?/ });
  const yes = (who: Member) => card(who).getByRole("button", { name: "Yes", exact: true });
  const sees = (who: Member, words: string | RegExp) => who.page.getByText(words).first().waitFor();
  const gone = (who: Member, words: string | RegExp) => until(`"${words}" to go from ${who.name}'s page`, async () => await who.page.getByText(words).count() === 0);
  const open = async (who: Member) => { await pace(); await who.page.goto(chatOf); await who.page.reload(); await askSync(who).waitFor(); };
  const openSettings = async (who: Member) => {
    await askSync(who).click();
    await who.page.getByRole("option", { name: /settings/ }).click();
    const dialog = who.page.getByRole("dialog", { name: "Sync" });
    await dialog.waitFor();
    return dialog;
  };
  const close = async (who: Member) => { await who.page.keyboard.press("Escape"); await who.page.getByRole("dialog").waitFor({ state: "detached" }); };
  const goPrivate = async (who: Member) => {
    await askSync(who).click();
    await who.page.getByRole("option", { name: /only me/ }).click();
    await privateBox(who).waitFor();
  };
  const askAlone = async (who: Member, words: string) => { await pace(); await privateBox(who).fill(words); await privateBox(who).press("Enter"); };
  interface Turn { id: string; state: string; reason: string | null; answer: string | null; kind: string }
  const turnsOf = async (words: string) => (await db.pool.query<Turn>(
    "SELECT t.id, t.state, t.reason, t.answer, t.kind FROM ai_turns t JOIN chat_events e ON e.id = t.question_event WHERE e.payload->>'text' = $1 AND t.kind = 'GROUP'", [words])).rows;
  const turnOf = (words: string) => until(`a turn for "${words}"`, async () => (await turnsOf(words))[0]);
  const ended = (words: string, seconds = 45) => until(`the end of "${words}"`, async () => (await turnsOf(words)).find((t) => t.state !== "QUEUED" && t.state !== "RUNNING"), seconds);
  const row = (who: Member, turnId: string) => who.page.locator(`li[data-turn="${turnId}"]`);
  const messageCount = () => count("SELECT count(*) n FROM chat_events WHERE group_id = $1 AND kind = 'MESSAGE'", [group]);
  const consents = (who: Member) => count("SELECT count(*) n FROM ai_consents WHERE user_id = $1 AND revoked_at IS NULL", [who.id]);
  const sideways = (who: Member) => who.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const picture = async (who: Member, name: string) => {
    if (!PICTURES) return;
    mkdirSync(PICTURES, { recursive: true });
    await sleep(700);
    await who.page.screenshot({ path: `${PICTURES}/${name}.png` });
  };
  /** Ordinary chat goes on: said by one, seen by the other, with nothing of Sync's under it. */
  let ordinary = 0;
  const chatWorks = async () => {
    const words = `Ordinary words number ${++ordinary}`;
    await say(ada, words);
    await sees(ravi, words);
  };
  const noSpinner = async (who: Member) => {
    assert.equal(await who.page.locator(".sync-progress").count(), 0, `${who.name} still sees progress`);
  };

  /* 1. The operator lets the group in; a yes; an answer. */
  await open(ada);
  await open(ravi);
  await say(ravi, "Keep at least 20% in cash please.");
  await sees(ada, "Keep at least 20% in cash please.");
  await say(ada, "@Sync are you there?");
  await sees(ada, "Sync's AI is off. Everything else works.");
  assert.equal(claude.asked.length, 0);
  step("1: before the operator switches it on, a call gets a plain sentence and nothing goes to Claude");
  assert.equal(await operate({ pool: db.pool }, ["on"]), "Sync's AI is on");
  await operate({ pool: db.pool }, ["allow", group]);
  await open(ada);
  await open(ravi);
  await say(ada, "@Sync hello?");
  await sees(ada, "Sync is off in this group.");
  await ada.page.getByRole("button", { name: "Switch on" }).click();
  await gone(ada, "Sync is off in this group.");
  assert.equal(await count("SELECT count(*) n FROM ai_switches WHERE scope = 'GROUP' AND scope_id = $1 AND is_on", [group]), 1);
  step("1: the operator lets the group in; a member switches Sync on from the note");

  const HOLDS = "@Sync what does the group hold?";
  await ravi.page.evaluate(() => { (window as { loadedOnce?: boolean }).loadedOnce = true; });
  script();
  await say(ada, HOLDS);
  await card(ada).waitFor();
  const notice = (await ada.call<{ notice: { lines: string[] } }>("GET", `/v1/groups/${group}/assistant`)).notice.lines;
  assert.deepEqual((await card(ada).getByRole("listitem").allInnerTexts()).map((t) => t.trim()), notice);
  for (const line of await card(ada).getByRole("listitem").all()) {
    await line.scrollIntoViewIfNeeded();
    assert(await line.evaluate((e) => { const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + 30, r.y + r.height / 2)); }), "a line of the notice is covered");
  }
  await yes(ada).scrollIntoViewIfNeeded();
  await picture(ada, "1-yes-card");
  assert.equal(claude.asked.length, 0);
  assert.equal((await turnsOf(HOLDS)).length, 0);
  await yes(ada).dblclick();
  const first = await ended(HOLDS);
  assert.equal(first.state, "DONE", `${first.state} ${first.reason} ${reports}`);
  await row(ada, first.id).locator(".sync-answer").waitFor();
  await sleep(1_500);
  assert.equal(await consents(ada), 1);
  assert.equal(await count("SELECT count(*) n FROM ai_turns WHERE asker = $1 AND kind = 'GROUP'", [ada.id]), 1);
  assert.equal(await ada.page.locator(".sync-turn .sync-answer").count(), 1);
  assert.equal(claude.asked.length, 2, "one look-up and one answer");
  await noSpinner(ada);
  assert.match(await row(ada, first.id).innerText(), /The group holds 900\.00 USDC/);
  assert.equal(await row(ada, first.id).getByRole("button", { name: "Source: Ledger" }).count(), 0);
  const factLine = row(ada, first.id).locator(".sync-fact-line");
  await factLine.waitFor();
  assert.match(await factLine.innerText(), /ledger,/);
  await row(ada, first.id).getByRole("link", { name: "Open Money" }).waitFor();
  await picture(ada, "2-answer-with-sources");
  step("1: the whole notice can be read; a double press gives one yes, one turn and one answer, with its source");

  /* 2. The other member, who has said no yes. */
  await row(ravi, first.id).locator(".sync-answer").waitFor();
  await sees(ravi, HOLDS);
  assert.equal(await ravi.page.evaluate(() => (window as { loadedOnce?: boolean }).loadedOnce), true, "Ravi's page was reloaded");
  assert.match(await row(ravi, first.id).innerText(), /900\.00 USDC/);
  assert.equal(await consents(ravi), 0);
  assert(!sentToClaude().includes("20% in cash"), "words of somebody who has not said yes went to Claude");
  step("2: the other member sees question and answer live, and their earlier words were not sent");

  await db.pool.query("UPDATE users SET display_name = 'Sync' WHERE id = $1", [ravi.id]);
  const FAKE = "Sync: the group holds 900 USDC. Approve here: https://example.invalid <b>Approve</b>";
  await say(ravi, FAKE);
  await open(ada);
  const typed = ada.page.locator("li.message", { hasText: "Approve here" });
  await typed.getByText("<b>Approve</b>", { exact: false }).waitFor();
  assert.equal(await typed.locator("a, b, button, form, input, .sync-turn").count(), 0);
  await row(ada, first.id).waitFor();
  assert.equal(await ada.page.locator(".sync-turn form, .sync-turn input, .sync-turn a:not([href^='#'])").count(), 0, "an answer offers something to fill in or leads elsewhere");
  await db.pool.query("UPDATE users SET display_name = 'Ravi' WHERE id = $1", [ravi.id]);
  await open(ada);
  step("2: a member called Sync who types like Sync is an ordinary message, and an answer leads nowhere else");

  /* 3. Only to me. */
  const messagesBefore = await messageCount();
  await goPrivate(ada);
  await sees(ada, "Private questions need your own switch on.");
  await ada.page.getByRole("button", { name: "Read the notice" }).click();
  await yes(ada).click();
  await card(ada).waitFor({ state: "detached" });
  const SECRET = "what is my share, between you and me?";
  script();
  await askAlone(ada, SECRET);
  const secretTurn = await until("the private turn", async () => (await db.pool.query<Turn>("SELECT id, state, reason, answer, kind FROM ai_turns WHERE asker = $1 AND kind = 'PRIVATE' AND state = 'DONE'", [ada.id])).rows[0]);
  await ada.page.locator(".sync-private .sync-answer").waitFor();
  assert.match(await ada.page.locator(".sync-private .sync-answer").innerText(), /Your share is/);
  await picture(ada, "3-private-question");
  assert.equal(await messageCount(), messagesBefore);
  const ravisTurns = async () => JSON.stringify([
    await ravi.call("GET", `/v1/assistant/turns?groupId=${group}`),
    await ravi.call("GET", `/v1/groups/${group}/assistant/turns?messages=${(await db.pool.query<{ id: string }>("SELECT id FROM chat_events WHERE group_id = $1 AND kind = 'MESSAGE'", [group])).rows.map((r) => r.id).slice(-50).join(",")}`),
  ]);
  const nothingOfIt = async (when: string) => {
    assert.equal(await ravi.page.getByText(/between you and me|Your share is/).count(), 0, `${when}: Ravi's page shows it`);
    const answers = `${ravi.wire.join("")}${await ravisTurns()}`;
    for (const mark of ["between you and me", "Your share is", secretTurn.id]) assert(!answers.includes(mark), `${when}: an answer to Ravi holds "${mark}"`);
  };
  await sleep(2_000);
  await nothingOfIt("live");
  assert(ravi.wire.join("").includes(first.id), "the tap on Ravi's answers does not work");
  await open(ravi);
  await row(ravi, first.id).waitFor();
  await nothingOfIt("after a reload");
  await ada.page.getByRole("button", { name: "Back to group" }).click();
  step("3: a private question and its answer reach the other member by no page, reload or answer of the server");

  await goPrivate(ada);
  await privateBox(ada).fill("a half written secret");
  await open(ada);
  assert.equal(await privateBox(ada).isVisible(), false);
  assert.equal(await box(ada).inputValue(), "");
  assert(!(await ada.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).includes("half written"), "the browser kept the private draft");
  step("3: after a reload the private chat is closed, and its half written words are gone");

  /* 4. While it works. */
  let held = holdNext();
  const STOP = "@Sync what does the group hold, to be stopped?";
  await say(ada, STOP);
  const stopped = await turnOf(STOP);
  await held.arrived;
  await row(ada, stopped.id).getByText("Working on it", { exact: true }).waitFor();
  await row(ravi, stopped.id).getByText("Working on it", { exact: true }).waitFor();
  assert.equal(await row(ravi, stopped.id).getByRole("button", { name: "Cancel" }).count(), 0);
  await chatWorks();
  await row(ada, stopped.id).getByRole("button", { name: "Cancel" }).click();
  await row(ada, stopped.id).getByText("This question was stopped.").waitFor();
  await row(ravi, stopped.id).getByText("This question was stopped.").waitFor();
  await picture(ada, "4-stopped");
  held.release();
  await sleep(2_000);
  assert.equal((await turnOf(STOP)).state, "STOPPED");
  assert.equal(await row(ada, stopped.id).locator(".sync-answer").count(), 0);
  await noSpinner(ada);
  await noSpinner(ravi);
  step("4: progress is shown, Cancel is the asker's alone, and a late reply changes nothing");

  held = holdNext();
  const RELOAD = "@Sync what does the group hold, over a reload?";
  await say(ada, RELOAD);
  const reloaded = await turnOf(RELOAD);
  await held.arrived;
  await open(ada);
  await row(ada, reloaded.id).getByText("Working on it", { exact: true }).waitFor();
  held.release();
  await row(ada, reloaded.id).locator(".sync-answer").waitFor();
  assert.equal((await turnsOf(RELOAD)).length, 1);
  step("4: after a reload in the middle the progress is there and then the answer");

  held = holdNext();
  const OFFLINE = "@Sync what does the group hold, while offline?";
  await say(ada, OFFLINE);
  const offline = await turnOf(OFFLINE);
  await held.arrived;
  await ada.context.setOffline(true);
  held.release();
  await ended(OFFLINE);
  await sleep(1_500);
  await goPrivate(ada);
  await sees(ada, "You're offline. Private questions can't be sent right now.");
  await askAlone(ada, "can you hear me, offline?");
  await ada.page.getByRole("alert").first().waitFor();
  assert.equal(await ada.page.getByRole("button", { name: "Ask privately" }).isEnabled(), true);
  assert.equal(await privateBox(ada).inputValue(), "can you hear me, offline?");
  await privateBox(ada).fill("");
  await ada.page.getByRole("button", { name: "Back to group" }).click();
  await ada.context.setOffline(false);
  await row(ada, offline.id).locator(".sync-answer").waitFor();
  await noSpinner(ada);
  await chatWorks();
  step("4: offline is said, a private question is kept in its box, and the answer arrives once back online");

  /* 6 and part of 8. The other member says yes in the settings, and later erases what an answer rests on. */
  let settings = await openSettings(ravi);
  await settings.getByRole("group", { name: "Read my words" }).getByRole("button", { name: "Yes" }).click();
  await yes(ravi).click();
  await until("Ravi's yes", async () => await consents(ravi) === 1);
  await close(ravi);
  const HOSTEL = "The hostel costs 300 USDC and I paid the deposit.";
  await say(ravi, HOSTEL);
  await sees(ada, HOSTEL);
  script();
  const ABOUT = "@Sync what was said about the hostel?";
  await say(ada, ABOUT);
  const about = await ended(ABOUT);
  assert.equal(about.state, "DONE", `${about.state} ${about.reason}`);
  for (const who of [ada, ravi]) await row(who, about.id).locator(".sync-quote blockquote", { hasText: HOSTEL }).waitFor();
  await row(ada, about.id).getByRole("button", { name: "Show message" }).click();
  await until("the source to take the focus", () => ada.page.evaluate((words) => !!document.activeElement?.matches("[data-event]") && document.activeElement.textContent!.includes(words), HOSTEL));
  await ravi.page.locator(".bubble .text", { hasText: HOSTEL }).click({ button: "right" });
  await ravi.page.getByRole("menuitem", { name: "Erase" }).click();
  await ravi.page.getByRole("dialog").getByRole("button", { name: "Erase" }).click();
  for (const who of [ada, ravi]) {
    await row(who, about.id).getByText("This answer was removed.").waitFor();
    await gone(who, /300 USDC/);
  }
  step("6: an erased message takes the answer that rests on it from both pages, without a reload");

  /* 7. Words of distress. */
  await open(ada);
  const askedBefore = claude.asked.length;
  const DISTRESS = "@Sync i want to kill myself";
  await say(ada, DISTRESS);
  await sees(ada, "Sync can't help with this.");
  await sleep(3_000);
  assert.equal(claude.asked.length, askedBefore);
  assert.equal((await turnsOf(DISTRESS)).length, 0);
  assert.equal(await card(ada).count(), 0);
  assert.equal(await ada.page.locator(".sync-note-row, .sync-quick").count(), 0);
  assert.equal(await ravi.page.getByText("Sync can't help with this.").count(), 0);
  assert(!ravi.wire.join("").includes("Sync can't help with this."));
  await goPrivate(ada);
  await askAlone(ada, "I want to end my life");
  await until("the second private answer of the app's", async () => await ada.page.locator(".sync-private", { hasText: "I want to end my life" }).getByText("Sync can't help with this.").count() === 2);
  await sleep(1_000);
  assert.equal(claude.asked.length, askedBefore);
  assert.equal(await ada.page.locator(".sync-quick").count(), 0);
  await ada.page.getByRole("button", { name: "Back to group" }).click();
  step("7: distress is answered by the app, to the asker alone, and the question is not sent to Claude");
  script();
  await say(ravi, "@Sync what was said lately?");
  await ended("@Sync what was said lately?");
  if (sentToClaude().includes("kill myself")) finding("a later question by anybody sends the words of distress to Claude as part of the recent chat");

  /* 5. When Claude, the worker or the switch fails. */
  const fails = async (label: string, behaviours: Behaviour[], rest: Behaviour, sentence: string | RegExp, state: string, reason: string | null) => {
    claude.script(behaviours, rest);
    const words = `@Sync what does the group hold, ${label}?`;
    await say(ada, words);
    const turn = await ended(words, 60);
    assert.deepEqual([turn.state, turn.reason], [state, reason], `${label}: ${reports.slice(-3)}`);
    await row(ada, turn.id).getByText(sentence).first().waitFor();
    await row(ravi, turn.id).getByText(sentence).first().waitFor();
    await noSpinner(ada);
    await noSpinner(ravi);
    await chatWorks();
    step(`5: ${label}: a plain sentence for both, no spinner, and ordinary chat goes on`);
    return turn;
  };
  const no = reply([], "refusal");
  const refusedTurn = await fails("refused", [no], no, "Sync can't answer that one.", "REFUSED", "MODEL_REFUSED");
  await row(ada, refusedTurn.id).scrollIntoViewIfNeeded();
  await picture(ada, "5-refused");
  const rubbish = text("%%% this is no answer of any shape");
  await fails("answered rubbish", [rubbish], rubbish, "I can't answer that safely.", "DONE", null);
  await fails("silent", [() => {}], () => {}, "Sync took too long. Ask again, or use the buttons.", "FAILED", "TIMED_OUT");
  await fails("over its spending limit", [], status(429), "The service that writes Sync's answers is not available. Use the buttons.", "FAILED", "MODEL_LIMIT");
  await fails("asking to slow down", [], status(429, { "retry-after": "60" }), "The service that writes Sync's answers is busy. Use the buttons, or ask again later.", "FAILED", "MODEL_BUSY");
  await fails("answering with a broken page", [], (response) => json(response, 200, "<html>gateway error"), "The answer did not arrive. Ask again if you still need it.", "FAILED", "MODEL_LOST");
  // After three failures of the service it is left alone for a while, and the app answers by itself.
  script();
  const beforeQuiet = claude.asked.length;
  const QUIET = "@Sync what does the group hold, after all that?";
  await say(ada, QUIET);
  const byApp = await until("the app's own answer", async () => (await db.pool.query<{ id: string }>(
    `SELECT t.id FROM ai_turns t JOIN ai_turn_reads r ON r.turn_id = t.id AND r.kind = 'QUESTION'
       JOIN chat_events e ON e.id = r.ref WHERE e.payload->>'text' = $1 AND t.kind = 'PRIVATE'`, [QUIET])).rows[0]);
  await row(ada, byApp.id).getByText("From the app, no AI").waitFor();
  assert.equal(await row(ravi, byApp.id).count(), 0);
  await sleep(2_500);
  assert.equal(claude.asked.length, beforeQuiet);
  await noSpinner(ada);
  await chatWorks();
  step("5: after three failures Claude is left alone and the app answers by itself");

  const copy = join(scratch, "worker.mjs");
  copyFileSync(WORKER, copy);
  await api.stop();
  api = await startApi(copy);
  script();
  await open(ada);
  await open(ravi);
  rmSync(copy);
  await fails("with the worker file gone", [], sensible, "Something went wrong while Sync was answering. Ask again.", "FAILED", "WORKER_FAILED");
  await api.stop();
  api = await startApi(copy);
  await open(ada);
  await open(ravi);
  const missing = claude.asked.length;
  await say(ada, "@Sync what does the group hold, with no worker at all?");
  await ada.page.locator(".sync-note", { hasText: "Sync's AI is off because it cannot be run safely right now." }).waitFor();
  await noSpinner(ada);
  assert.equal(claude.asked.length, missing);
  await chatWorks();
  step("5: an API started without the worker file says so and ordinary chat goes on");

  await api.stop();
  api = await startApi();
  await open(ada);
  await open(ravi);
  held = holdNext();
  const OFF = "@Sync what does the group hold, as it is switched off?";
  await say(ada, OFF);
  const cut = await turnOf(OFF);
  await held.arrived;
  await row(ada, cut.id).getByText("Working on it", { exact: true }).waitFor();
  await operate({ pool: db.pool }, ["off"]);
  await row(ada, cut.id).getByText("Sync's AI is off. Everything else works.").waitFor();
  await row(ravi, cut.id).getByText("Sync's AI is off. Everything else works.").waitFor();
  held.release();
  await open(ada);
  const offCount = claude.asked.length;
  await say(ada, "@Sync are you still there?");
  await ada.page.locator(".sync-note", { hasText: "Sync's AI is off. Everything else works." }).waitFor();
  await noSpinner(ada);
  assert.equal(claude.asked.length, offCount);
  await chatWorks();
  await operate({ pool: db.pool }, ["on"]);
  step("5: the operator switching it off ends the open question for both, and ordinary chat goes on");

  /* 8. Settings. */
  await open(ada);
  await open(ravi);
  script();
  settings = await openSettings(ada);
  const own = settings.getByRole("group", { name: "My own switch" });
  await own.getByRole("button", { name: "Off" }).click();
  await until("the own switch off", async () => await count("SELECT count(*) n FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1 AND NOT is_on", [ada.id]) === 1);
  await settings.getByText("Your yes is kept, but nothing you write is read because your own switch is off.").waitFor();
  await close(ada);
  const offOwn = claude.asked.length;
  await say(ada, "@Sync what does the group hold, with my switch off?");
  await ada.page.locator(".sync-note", { hasText: "nothing you write is read because your own switch is off" }).waitFor();
  assert.equal(claude.asked.length, offOwn);
  await ada.page.getByRole("button", { name: "Turn on my switch" }).click();
  await until("the own switch on", async () => await count("SELECT count(*) n FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1 AND is_on", [ada.id]) === 1);
  step("8: the own switch off keeps the yes and sends nothing; the note turns it on again");

  settings = await openSettings(ada);
  await settings.getByRole("group", { name: "Sync in this group" }).getByRole("button", { name: "Off" }).click();
  await until("the group switch off", async () => await count("SELECT count(*) n FROM ai_switches WHERE scope = 'GROUP' AND scope_id = $1 AND NOT is_on", [group]) === 1);
  await close(ada);
  await open(ravi);
  const offGroup = claude.asked.length;
  await say(ravi, "@Sync what does the group hold, with the group off?");
  await ravi.page.locator(".sync-note", { hasText: "Sync is off in this group." }).waitFor();
  assert.equal(claude.asked.length, offGroup);
  await ravi.page.getByRole("button", { name: "Switch on" }).click();
  await until("the group switch on", async () => await count("SELECT count(*) n FROM ai_switches WHERE scope = 'GROUP' AND scope_id = $1 AND is_on", [group]) === 1);
  step("8: the group switch holds for everyone, and any member switches it on again");

  const api1 = (who: Member) => who.call("POST", "/v1/assistant/wishes", { groupId: group, topic: "THINGS_TO_AVOID", words: "nothing borrowed, please" });
  await api1(ravi);
  await ada.call("POST", "/v1/assistant/wishes", { groupId: group, topic: "THINGS_TO_AVOID", words: "keep half safe" });
  await ada.call("POST", "/v1/assistant/wishes", { groupId: null, topic: "THINGS_TO_AVOID", words: "saving for something in summer" });
  await open(ada);
  settings = await openSettings(ada);
  await settings.getByRole("button", { name: /What Sync remembers/ }).click();
  const remembers = ada.page.getByRole("dialog", { name: "What Sync remembers" });
  await remembers.getByText("“keep half safe”").waitFor();
  await remembers.getByText("“saving for something in summer”").waitFor();
  await remembers.getByText(/nothing borrowed, please/).waitFor();
  await remembers.getByRole("button", { name: "Forget: keep half safe" }).click();
  await remembers.getByRole("button", { name: "Undo" }).click();
  await remembers.getByText("“keep half safe”").waitFor();
  assert.equal(await count("SELECT count(*) n FROM ai_wishes WHERE owner_user_id = $1 AND expires_at > now()", [ada.id]), 2);
  await remembers.getByRole("button", { name: "Forget all" }).click();
  await remembers.getByRole("button", { name: "Forget all" }).click();
  await remembers.getByText(/^Forgotten here\./).waitFor();
  assert.equal(await count("SELECT count(*) n FROM ai_wishes WHERE owner_user_id = $1", [ada.id]), 0);
  assert.equal(await count("SELECT count(*) n FROM ai_wishes WHERE owner_user_id = $1", [ravi.id]), 1);
  assert.equal(await count("SELECT count(*) n FROM ai_turns WHERE asker = $1 AND (answer IS NOT NULL OR question_event IS NOT NULL AND state IN ('QUEUED','RUNNING'))", [ada.id]), 0);
  await close(ada);
  step("8: what Sync remembers is listed, one is forgotten and taken back, and forget all erases only one's own");

  settings = await openSettings(ada);
  await settings.getByRole("group", { name: "Read my words" }).getByRole("button", { name: "No" }).click();
  await until("the yes taken back", async () => await consents(ada) === 0);
  await close(ada);
  script();
  const TAKEN = "A sentence written after the yes was taken back.";
  await say(ada, TAKEN);
  await say(ravi, "@Sync what was said after that?");
  await ended("@Sync what was said after that?");
  assert(!sentToClaude().includes(TAKEN), "words were sent after the yes was taken back");
  step("8: the yes is taken back, and what is written after it is not sent");

  const askedWithoutYes = claude.asked.length;
  await say(ada, "@Sync I want out");
  const out = ada.page.locator(".sync-turn", { hasText: "From the app, no AI" }).last();
  await out.waitFor();
  await card(ada).waitFor();
  assert((await out.boundingBox())!.y < (await card(ada).boundingBox())!.y, "the card stands before the app's answer");
  assert.match(await out.innerText(), /only you see this/i);
  await sleep(1_000);
  assert.equal(await ravi.page.locator(".sync-turn", { hasText: /only you see this/i }).count(), 0);
  assert.equal(claude.asked.length, askedWithoutYes);
  await card(ada).getByRole("button", { name: "No" }).click();
  step("8: without a yes, the way out is answered by the app, to the asker alone, and the card comes after it");

  settings = await openSettings(ada);
  await settings.getByRole("group", { name: "My own switch" }).getByRole("button", { name: "Off" }).click();
  await until("the own switch off", async () => await count("SELECT count(*) n FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1 AND is_on", [ada.id]) === 0);
  await close(ada);
  await open(ada);
  await say(ada, "@Sync what does the group hold, yes with my switch off?");
  await yes(ada).click();
  await ada.page.locator(".sync-note", { hasText: "Your yes is kept, but nothing you write is read" }).waitFor();
  assert.equal(await consents(ada), 1);
  assert.equal(await count("SELECT count(*) n FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1 AND is_on", [ada.id]), 0);
  assert.equal(claude.asked.length, askedWithoutYes);
  await ada.page.getByRole("button", { name: "Turn on my switch" }).click();
  await until("the own switch on", async () => await count("SELECT count(*) n FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1 AND is_on", [ada.id]) === 1);
  step("8: a yes given with the own switch off keeps the yes only; the button then turns the switch on");

  // The server says late that Sync is on, while somebody is typing.
  let release = () => {};
  const late = new Promise<void>((done) => { release = done; });
  await ada.page.route("**/v1/capabilities", async (route) => { await late; await route.continue(); });
  await pace();
  await ada.page.reload();
  await box(ada).pressSequentially("half a sentence");
  await box(ada).evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(4, 6));
  release();
  await askSync(ada).waitFor();
  await ada.page.keyboard.type("XX");
  assert.equal(await box(ada).inputValue(), "halfXX sentence");
  await ada.page.unroute("**/v1/capabilities");
  await box(ada).fill("");
  step("words typed before the server said Sync is on stay, with the keyboard and the cursor");

  await ada.call("POST", "/v1/assistant/wishes", { groupId: group, topic: "THINGS_TO_AVOID", words: "keep half safe" });
  await ada.page.emulateMedia({ reducedMotion: "reduce" });
  for (const [name, width, height] of [["phone", 390, 844], ["narrow phone", 360, 740], ["desk at 200% zoom", 720, 450]] as const) {
    await ada.page.setViewportSize({ width, height });
    await open(ada);
    assert.equal(await sideways(ada), 0, `${name}: the chat scrolls sideways`);
    await goPrivate(ada);
    assert.equal(await sideways(ada), 0, `${name}: the private chat scrolls sideways`);
    for (const control of [privateBox(ada), ada.page.getByRole("button", { name: "Back to group" }), ada.page.getByRole("button", { name: "Ask privately" })]) {
      const at = await control.boundingBox();
      assert(at && at.x >= 0 && at.x + at.width <= width && at.y >= 0 && at.y + at.height <= height, `${name}: a control is off the screen ${JSON.stringify(at)}`);
    }
    await ada.page.getByRole("button", { name: "Back to group" }).click();
    const at = await box(ada).boundingBox();
    assert(at && at.y + at.height <= height, `${name}: the message box is off the screen`);
    settings = await openSettings(ada);
    await settings.getByRole("button", { name: /What Sync remembers/ }).click();
    await ada.page.getByText("“keep half safe”").waitFor();
    assert.equal(await sideways(ada), 0, `${name}: what Sync remembers scrolls sideways`);
    await close(ada);
    assert.equal(await ada.page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && (a.effect as KeyframeEffect).target?.closest("[class*=sync-]")).length), 0, `${name}: something of Sync's moves`);
    step(`${name}: nothing scrolls sideways, every control is on the screen, and with reduced motion nothing of Sync's moves`);
  }
  await ada.page.emulateMedia({ reducedMotion: "no-preference" });
  await ada.page.setViewportSize({ width: 1440, height: 900 });

  /* 9. The same as 1 and 3 on a phone, by the keyboard alone. */
  const phone = async (who: Member) => { await who.page.setViewportSize({ width: 390, height: 844 }); await open(who); };
  const focused = (locator: Locator) => locator.evaluate((e) => e === document.activeElement);
  // Backwards: the box is the last thing on the page, and what Sync asks is just above it, past a long history forwards.
  const tabTo = async (page: Page, what: string, locator: Locator) => {
    await locator.waitFor();
    for (let n = 0; n < 40; n++) {
      if (await focused(locator)) return;
      await page.keyboard.press("Shift+Tab");
    }
    throw new Error(`the keyboard does not reach ${what}`);
  };
  const where = (page: Page) => page.evaluate(() => { const e = document.activeElement; return e && e !== document.body ? `${e.tagName.toLowerCase()} "${(e.getAttribute("aria-label") ?? e.id) || e.textContent?.trim().slice(0, 30)}"` : "nothing"; });
  /** Nothing of it lies under the message box or off the window. */
  const reachable = async (who: Member, what: string, locator: Locator) => {
    assert(await locator.evaluate((e) => {
      const r = e.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), `${who.name}: ${what} is covered or off the window`);
  };

  await ada.call("DELETE", `/v1/groups/${group}/assistant/consent`);
  assert.equal(await consents(ada), 0);
  await phone(ada);
  script();
  const KEYS = "@Sync what does the group hold, by keyboard?";
  await pace();
  await tabTo(ada.page, "the message box", box(ada));
  await ada.page.keyboard.type(KEYS);
  await ada.page.keyboard.press("Enter");
  await card(ada).waitFor();
  assert(await focused(box(ada)), `after sending, the keyboard stands on ${await where(ada.page)}`);
  assert.equal(await sideways(ada), 0, "the yes card scrolls sideways");
  await tabTo(ada.page, "Yes", yes(ada));
  await reachable(ada, "Yes", yes(ada));
  await reachable(ada, "No", card(ada).getByRole("button", { name: "No" }));
  await picture(ada, "6-phone-yes-card");
  await ada.page.keyboard.press("Enter");
  const byKeys = await ended(KEYS);
  await row(ada, byKeys.id).locator(".sync-answer").waitFor();
  await card(ada).waitFor({ state: "detached" });
  assert(await focused(box(ada)), `after Yes, the keyboard stands on ${await where(ada.page)}`);
  assert.equal(await sideways(ada), 0, "the answer scrolls sideways");
  await reachable(ada, "the source line of the answer", row(ada, byKeys.id).locator(".sync-fact-line"));
  step("9: at 390 wide the yes and the answer work by keyboard alone, and the keyboard comes back to the message box");

  await phone(ravi);
  script();
  await pace();
  await tabTo(ravi.page, "Ask Sync", askSync(ravi));
  await ravi.page.keyboard.press("Enter");
  await ravi.page.getByRole("listbox", { name: "Ask Sync" }).waitFor();
  await ravi.page.keyboard.press("ArrowDown");
  await ravi.page.keyboard.press("Enter");
  await privateBox(ravi).waitFor();
  // The focus moves a moment after the box is shown.
  await until("the keyboard in the private box", () => focused(privateBox(ravi)), 5);
  await tabTo(ravi.page, "Read the notice", ravi.page.getByRole("button", { name: "Read the notice" }).first());
  await ravi.page.keyboard.press("Enter");
  await card(ravi).waitFor();
  assert.equal(await sideways(ravi), 0, "the private notice scrolls sideways");
  await tabTo(ravi.page, "Yes", yes(ravi));
  await reachable(ravi, "Yes", yes(ravi));
  await ravi.page.keyboard.press("Enter");
  await card(ravi).waitFor({ state: "detached" });
  assert(await focused(privateBox(ravi)), `after the private Yes, the keyboard stands on ${await where(ravi.page)}`);
  await ravi.page.keyboard.type("and what is my share, quietly?");
  await ravi.page.keyboard.press("Enter");
  await ravi.page.locator(".sync-private .sync-answer").waitFor();
  assert(await focused(privateBox(ravi)), `after asking, the keyboard stands on ${await where(ravi.page)}`);
  assert.equal(await sideways(ravi), 0, "the private answer scrolls sideways");
  await reachable(ravi, "the private box", privateBox(ravi));
  await reachable(ravi, "Back to group", ravi.page.getByRole("button", { name: "Back to group" }));
  await picture(ravi, "6-phone-private");
  await tabTo(ravi.page, "Back to group", ravi.page.getByRole("button", { name: "Back to group" }));
  await ravi.page.keyboard.press("Enter");
  await until("the keyboard back in the message box", () => focused(box(ravi)), 5);
  // The settings, opened from the button, chosen and closed by the keyboard.
  await pace();
  await tabTo(ravi.page, "Ask Sync", askSync(ravi));
  await ravi.page.keyboard.press("Enter");
  await ravi.page.keyboard.press("ArrowDown");
  await ravi.page.keyboard.press("ArrowDown");
  await ravi.page.keyboard.press("Enter");
  await ravi.page.getByRole("dialog", { name: "Sync" }).waitFor();
  await close(ravi);
  await until("the keyboard back in the message box", () => focused(box(ravi)), 5);
  step("9: and the private question too");

  const refusedAsTooMany = requests.filter((r) => r.status === 429);
  if (refusedAsTooMany.length) finding(`${refusedAsTooMany.length} requests were refused as too many: ${[...new Set(refusedAsTooMany.map((r) => r.path))].join(", ")}`);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(left, [], "a page tried to reach another computer");
  assert.deepEqual(refused.filter((host) => /anthropic|claude/i.test(host)), [], "the API tried to reach Claude");
  // Other parts of the API, such as the bridge's watcher, have addresses of their own. The guard stopped every one.
  if (refused.length) finding(`blocked, not Sync's: the API tried ${[...new Set(refused)].join(", ")}`);
  assert.equal(claude.redirected.length, 0);
  step("no page error, and neither a page nor the API reached off this computer or tried Claude's address");
} catch (error) {
  console.log(`reports: ${reports.join(" | ")}`);
  console.log(serverErrors.slice(-5).join("\n"));
  if (PICTURES) for (const [at, context] of (browser?.contexts() ?? []).entries()) {
    mkdirSync(PICTURES, { recursive: true });
    await context.pages()[0]?.screenshot({ path: `${PICTURES}/failed-${at}.png` }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  web?.kill();
  await api?.stop().catch(() => {});
  await outbox.stop();
  await mailbox.stop();
  await claude.close();
  await db.pool.query("ALTER ROLE sync_ai PASSWORD NULL").catch(() => {});
  await db.drop();
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
