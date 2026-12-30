/**
 * SIMULATED CHAIN, EMULATOR passkeys. Erasing a message, removing a member and leaving a group, clicked through in
 * headless Chrome against the real API routes and a throwaway Postgres database. The chain is the fixture of the server's
 * own asset group tests (it runs no contract code); shares, a waiting withdrawal and an unfinished signature are written
 * straight into that fixture and the database, so nothing here is evidence of anything on a network or of a device.
 *
 *   node apps/web/test/browser/leaving-run.ts          (needs the local Postgres and Chrome)
 *
 * With PICTURES=<folder> it keeps a picture of the screens that only the running app can show.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { composePorts, DEFAULT_LIMITS } from "../../../api/src/compose.ts";
import type { MarketReader } from "../../../api/src/market.ts";
import { buildServer } from "../../../api/src/server.ts";
import { PINNED_POOL_CODE } from "../../../../packages/asset-groups/src/index.ts";
import { AssetChain, PINS } from "../../../api/test/asset-groups-chain.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { fixtureContract } from "../../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../../tests/integration/identity-api/support.ts";
import { joinGroupAsContact } from "../../../../scripts/lib/join-group.ts";

const WEB_PORT = Number(process.env.WEB_PORT ?? 5315);
const API_PORT = Number(process.env.API_PORT ?? 5316);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/asset-groups.html`;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const WEB = new URL("../..", import.meta.url).pathname;
const PICTURES = process.env.PICTURES;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (text: string) => console.log(`ok  ${text}`);

async function until<T>(what: string, probe: () => Promise<T>, seconds = 45): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(200)) {
    const found = await probe().catch(() => null);
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Runs in the page. Finds by role and accessible name, the way a person reads the screen. */
const FIND = `(role, name) => {
  const text = (e) => (e.getAttribute("aria-label") || e.textContent || "").replace(/\\s+/g, " ").trim();
  const visible = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
  const match = (t) => name.startsWith("^") ? t.startsWith(name.slice(1)) : t === name;
  if (role === "field" || role === "radio") {
    const labels = [...document.querySelectorAll("label")].filter((l) => match(text(l)));
    const found = labels.map((l) => l.control).find((c) => c && visible(c));
    return found ?? null;
  }
  return [...document.querySelectorAll(role === "button" ? "button, summary" : "a[href]")].filter(visible).find((e) => match(text(e))) ?? null;
}`;

type Message = { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string }; params?: Record<string, never> };

/** One member's browser: its own cookies, storage and virtual authenticator. */
class Tab {
  private id = 0;
  private readonly waiting = new Map<number, (m: Message) => void>();
  readonly errors: string[] = [];
  userId = "";
  private readonly ws: WebSocket;
  readonly name: string;
  constructor(ws: WebSocket, name: string) {
    this.ws = ws;
    this.name = name;
    ws.onmessage = (event) => {
      const m = JSON.parse(String(event.data)) as Message;
      if (m.id !== undefined) return this.waiting.get(m.id)?.(m);
      const p = m.params as unknown as { requestId: string; request: { url: string }; exceptionDetails?: { exception?: { description?: string } } };
      if (m.method === "Runtime.exceptionThrown") this.errors.push(p.exceptionDetails?.exception?.description?.split("\n")[0] ?? "exception");
    };
  }
  send(method: string, params: object = {}): Promise<Record<string, unknown>> {
    return new Promise((done, fail) => {
      const id = ++this.id;
      this.waiting.set(id, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result!)));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async js<T>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as unknown as { result: { value: T }; exceptionDetails?: unknown };
    if (r.exceptionDetails) throw new Error(`page: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }
  async start(): Promise<void> {
    for (const domain of ["Page", "Runtime"]) await this.send(`${domain}.enable`);
    await this.send("Emulation.setDeviceMetricsOverride", this.name === "Bob" ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await this.send("WebAuthn.enable");
    await this.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  }
  text = (): Promise<string> => this.js<string>("document.body.innerText");
  async sees(wanted: string | RegExp): Promise<void> {
    try {
      await until(`"${wanted}"`, async () => { const t = await this.text(); return typeof wanted === "string" ? t.includes(wanted) : wanted.test(t); });
    } catch (error) {
      throw new Error(`${this.name}: ${(error as Error).message}\n--- screen ---\n${(await this.text()).slice(0, 2500)}`);
    }
  }
  has = (role: string, name: string): Promise<boolean> => this.js<boolean>(`!!(${FIND})(${JSON.stringify(role)}, ${JSON.stringify(name)})`);
  /** Waits until it is there and not disabled, then clicks. */
  async click(role: string, name: string): Promise<void> {
    try {
      await until(`${role} "${name}"`, () => this.js<boolean>(`(() => { const e = (${FIND})(${JSON.stringify(role)}, ${JSON.stringify(name)}); if (!e || e.disabled) return false; e.click(); return true; })()`));
    } catch (error) {
      throw new Error(`${this.name}: ${(error as Error).message}\n--- screen ---\n${(await this.text()).slice(0, 2500)}`);
    }
  }
  /** Types the way a person does, so that the app sees every change. */
  async type(label: string, value: string): Promise<void> {
    await until(`field "${label}"`, () => this.js<boolean>(`(() => { const e = (${FIND})("field", ${JSON.stringify(label)}); if (!e) return false; e.focus(); e.select?.(); return true; })()`));
    await this.send("Input.insertText", { text: value });
  }
  /** One key, as the browser gets it from a keyboard. */
  async key(key: "Tab" | "Enter" | " " | "Escape" | "ArrowDown"): Promise<void> {
    const [code, number, text] = { Tab: ["Tab", 9, ""], Enter: ["Enter", 13, "\r"], " ": ["Space", 32, " "], Escape: ["Escape", 27, ""], ArrowDown: ["ArrowDown", 40, ""] }[key] as [string, number, string];
    const event = { key, code, windowsVirtualKeyCode: number };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...event, ...(text ? { text } : {}) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  }
  /** Tabs until the keyboard stands on what `find` gives, which must be there, usable and seen to have the focus. */
  async tabTo(what: string, find: string): Promise<void> {
    await until(`"${what}" to be there`, () => this.js<boolean>(`(() => { const e = ${find}; return !!e && !e.disabled; })()`));
    for (let n = 0; n < 200; n++) {
      if (await this.js<boolean>(`document.activeElement === ${find}`)) return;
      await this.key("Tab");
    }
    throw new Error(`${this.name}: the keyboard does not reach "${what}"\n--- screen ---\n${(await this.text()).slice(0, 2500)}`);
  }
  async enter(role: string, name: string): Promise<void> {
    await this.tabTo(name, `(${FIND})(${JSON.stringify(role)}, ${JSON.stringify(name)})`);
    await this.key("Enter");
  }
  async goto(hash: string): Promise<void> {
    await this.js(`location.hash = ${JSON.stringify(hash)}`);
  }
  async reload(): Promise<void> {
    await this.send("Page.reload");
    await sleep(300);
    await this.sees("Testnet");
  }
  call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.js<T>(`fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: ${body === undefined && method === "GET" ? "{}" : `{ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }`}${body === undefined ? "" : `, body: ${JSON.stringify(JSON.stringify(body))}`} }).then((r) => r.json())`);
  }
  /** What is on the window now, as it looks. */
  async picture(name: string): Promise<void> {
    if (!PICTURES) return;
    await sleep(700);
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(PICTURES, `${name}.png`), Buffer.from(data as string, "base64"));
  }
  /** Presses the first element `find` gives, once it is there and usable. */
  async press(what: string, find: string): Promise<void> {
    try {
      await until(what, () => this.js<boolean>(`(() => { const e = ${find}; if (!e || e.disabled) return false; e.click(); return true; })()`));
    } catch (error) {
      throw new Error(`${this.name}: ${(error as Error).message}\n--- screen ---\n${(await this.text()).slice(0, 2500)}`);
    }
  }
  /** A button of the question that is open, which may share its words with one on the page under it. */
  answer = (name: string): Promise<void> => this.press(`"${name}" in the question`, `[...document.querySelectorAll("[role=dialog] button")].find((e) => e.textContent.replace(/\\s+/g, " ").trim() === ${JSON.stringify(name)})`);
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  return ws;
}

// A throwaway key for this run, for the signed transactions the server keeps until their end is known.
process.env.SIGNED_BYTES_KEYS = `test:${randomBytes(32).toString("base64")}`;
const db = await temporaryDatabase();
const chain = new AssetChain();
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
chain.priceWritten = { reflector: BigInt(Math.floor(Date.now() / 1000) - 180), chainlink: BigInt(Math.floor(Date.now() / 1000) - 60) };
const POOL = fixtureContract("asset-pool");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let web: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
const profile = mkdtempSync(join(tmpdir(), "sync-leaving-"));
try {
  const agentKey = Keypair.random().publicKey();
  const composed = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
    limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy },
    groups: { agent: agentKey, market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle },
  });
  const up = async () => "UP" as const;
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  app = await buildServer({ publicOrigin: ORIGIN, pool: db.pool, health: { database: up, temporal: up, rpc: up }, ports: composed.ports,
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
    logger: { level: "error", stream: { write: (line) => console.log("SERVER", line.slice(0, 900)) } } });
  await app.listen({ host: "127.0.0.1", port: API_PORT });

  web = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
    cwd: WEB, stdio: "ignore",
    env: {
      PATH: process.env.PATH ?? "", WEB_PORT: String(WEB_PORT), API_URL: `http://127.0.0.1:${API_PORT}`,
      VITE_SIMULATED_ASSET_PINS: JSON.stringify({ vaultCode: PINS.vault, mandateCode: PINS.mandate, authorityCode: PINS.authority }),
      VITE_AGENT_PUBLIC_KEY: agentKey,
    },
  });
  await until("the web server", async () => (await fetch(PAGE)).ok);

  chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"], { stdio: "ignore" });
  await until("Chrome", async () => existsSync(join(profile, "DevToolsActivePort")));
  await sleep(300);
  const [port, path] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
  const browser = new Tab(await connect(`ws://127.0.0.1:${port}${path}`), "browser");
  const member = async (name: string): Promise<Tab> => {
    const { browserContextId } = await browser.send("Target.createBrowserContext");
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
    const tab = new Tab(await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId as string}`), name);
    await tab.start();
    await tab.send("Page.navigate", { url: PAGE });
    await tab.sees("New here");
    await tab.type("Username", name.toLowerCase() + "_sim");
    await tab.click("button", "Continue");
    await tab.type("Display name", `${name} (EMULATOR)`);
    await tab.click("button", "Create passkey");
    await tab.sees("Testnet");
    tab.userId = await until("the session", () => tab.js<string>(`fetch("/v1/auth/session").then((r) => r.json()).then((s) => s.user.id)`));
    await tab.call("POST", "/v1/account/deployment", {});
    await tab.reload();
    return tab;
  };
  const alice = await member("Alice");
  const bob = await member("Bob");
  step("two members signed up with software passkeys and accounts on the simulated chain");

  // A group for both coins, set up on the page by its two founders. No rules yet.
  await alice.goto("#/");
  await until("the name field", () => alice.js<boolean>(`(() => { const e = document.querySelector('[aria-label="Name a new group"]'); if (!e) return false; e.focus(); return true; })()`));
  await alice.send("Input.insertText", { text: "Lisbon" });
  await alice.click("button", "Continue");
  await alice.sees("What will it hold?");
  await alice.press("the card for both coins", `[...document.querySelectorAll(".mode")].find((e) => e.textContent.includes("USDC and XLM") || e.textContent.includes("USDC + XLM") || e.textContent.includes("Both"))?.querySelector("input")`);
  await alice.click("button", "Create group");
  await alice.click("button", "Skip");
  const groupId = await until("the group", () => alice.js<string>(`fetch("/v1/groups").then((r) => r.json()).then((l) => l.groups.find((g) => g.name === "Lisbon")?.id)`));
  const post = async (who: Tab, url: string, body: object) => {
    const answer = await who.call<{ error?: unknown }>("POST", url, body);
    assert.equal(answer.error, undefined, `${url} ${JSON.stringify(answer)}`);
    return answer;
  };
  const base = `/v1/groups/${groupId}/asset-vault`;
  await alice.sees("Not set up yet");
  assert.equal((await alice.call<{ status: string }>("GET", base)).status, "NOT_STARTED", "nothing is set up when the group is made");
  await joinGroupAsContact(post, alice, { actor: bob, userId: bob.userId }, groupId);
  await alice.goto(`#/g/${groupId}/members`);
  await alice.click("button", "Set up the group");
  await alice.sees("Bob (EMULATOR)");
  await alice.click("button", "Yes, that's everyone");
  await alice.click("button", "Set up");
  await until("the contracts", async () => (await alice.call<{ status: string }>("GET", base)).status === "READY");
  step("a group for both coins was made and set up, with no rules yet");

  const inChat = async (who: Tab, group = groupId) => (await db.pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [group, who.userId])).rowCount === 1;
  const askToLeave = async (who: Tab, group: string) => {
    await who.goto(`#/g/${group}/members`);
    await who.press("Leave group under the list", `document.querySelector("button.leave-line:not(.remove)")`);
  };

  // A founder before the first rules: leaving ends the group's start, and has to be ticked. Staying changes nothing.
  await askToLeave(bob, groupId);
  await bob.sees("This group cannot start its rules without you.");
  await until("Leave group held back", () => bob.js<boolean>(`[...document.querySelectorAll("[role=dialog] button")].some((e) => e.textContent.trim() === "Leave group" && e.disabled)`));
  await bob.picture("leave-founder-390");
  await bob.answer("Stay");
  assert.equal(await inChat(bob), true);
  step("leave: a founder is told the group cannot start without them, and nothing is sent without the tick");

  const account = async (who: Tab) => (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [who.userId])).rows[0]!.smart_account;
  const vault = [...chain.vaults.values()][0]!;
  vault.shares.set(await account(alice), 500n);
  vault.locked.set(await account(alice), 100n);
  await alice.goto(`#/g/${groupId}/members`);
  await alice.tabTo("Leave group", `document.querySelector("button.leave-line:not(.remove)")`);
  await alice.key("Enter");
  await alice.sees("Take your money out first.");
  await alice.sees("A withdrawal of yours is still waiting. Finish or cancel it first.");
  await until("the keyboard on the safe button", () => alice.js<boolean>(`["Stay", "Check again"].includes(document.activeElement.textContent.trim())`));
  await alice.picture("leave-blocked-1440");
  await alice.press("Take out", `[...document.querySelectorAll("[role=dialog] a")].find((e) => e.textContent.trim() === "Take out")`);
  await until("the page that takes money out", () => alice.js<boolean>(`location.hash === ${JSON.stringify(`#/g/${groupId}/vault?leave`)}`));
  assert.equal(await inChat(alice), true);
  step("leave: refused with shares and a waiting withdrawal, both said; Take out leads to the page that takes it out");

  // Something Bob approved and nobody has seen arrive.
  const signed = randomUUID();
  await db.pool.query("INSERT INTO challenges (id, challenge, purpose, user_id, origin, rp_id, expires_at) VALUES ($1, $2, 'OPERATION', $3, 'o', 'r', now())", [signed, randomBytes(32), bob.userId]);
  await db.pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval) VALUES ($1, $2, $3, 'PAUSE', '{}')", [signed, bob.userId, groupId]);
  const writing = await db.pool.connect();
  try {
    await writing.query("BEGIN");
    await writing.query("INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $2, $3, 'PAUSE', 'SIGNED_PERSISTED', '{}')", [randomUUID(), `sponsor:${bob.userId}:${signed}`, groupId]);
    await writing.query("COMMIT");
  } finally {
    writing.release();
  }
  await askToLeave(bob, groupId);
  await bob.sees("You can't leave yet");
  await bob.sees("Something you signed for the group is still on its way.");
  await bob.answer("Stay");
  assert.equal(await inChat(bob), true);
  step("leave: refused while something signed is still on its way");

  // Removing a founder who still has something in the group is refused, with the reasons.
  const row = (who: string) => `[...document.querySelectorAll("button")].find((e) => e.getClientRects().length && !e.closest("[role=dialog]") && e.textContent.includes(${JSON.stringify(who)}))`;
  await alice.goto(`#/g/${groupId}/members`);
  await alice.press("Bob's row", row("Bob"));
  await alice.press("Remove from group", `document.querySelector("button.leave-line.remove")`);
  await alice.answer("Remove Bob (EMULATOR)");
  await alice.sees("Bob (EMULATOR) can't be removed");
  await alice.sees("This person still has money in the group, or on its way.");
  await alice.picture("remove-refused-1440");
  await alice.answer("OK");
  assert.equal(await inChat(bob), true);
  step("remove: refused for a founder with something on its way, saying why");

  // A group that is only a chat: erasing, removing and leaving, with a third member.
  const carol = await member("Carol");
  const { id: dinner } = await alice.call<{ id: string }>("POST", "/v1/groups", { name: "Dinner" });
  for (const who of [bob, carol]) await joinGroupAsContact(post, alice, { actor: who, userId: who.userId }, dinner);
  const say = (who: Tab, text: string) => post(who, `/v1/groups/${dinner}/messages`, { text });
  const words = (text: string) => `[...document.querySelectorAll(".bubble .text")].find((e) => e.textContent === ${JSON.stringify(text)})`;
  const gone = (who: Tab, text: string) => until(`"${text}" to go from ${who.name}'s screen`, async () => !(await who.text()).includes(text));
  const byKeyboard = async (who: Tab, text: string) => {
    await who.tabTo(text, words(text));
    await who.key("Enter");
    await until("the menu on Copy", () => who.js<boolean>(`document.activeElement.textContent.trim() === "Copy"`));
    await who.key("ArrowDown");
    await who.key("Enter");
    await who.sees("Erase this message?");
    await until("the keyboard on Keep", () => who.js<boolean>(`document.activeElement.textContent.trim() === "Keep"`));
    await who.tabTo("Erase", `[...document.querySelectorAll("[role=dialog] button")].find((e) => e.textContent.trim() === "Erase" && !e.disabled)`);
    await who.key("Enter");
  };

  await say(bob, "The hostel code is 4471");
  await say(alice, "I booked the table for eight");
  await alice.goto(`#/g/${dinner}/chat`);
  await bob.goto(`#/g/${dinner}/chat`);
  await bob.sees("4471");
  await bob.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const at = await until("the message", () => bob.js<{ x: number; y: number }>(`(() => { const e = ${words("The hostel code is 4471")}; if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`));
  await sleep(800);
  await bob.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
  await sleep(800);
  await bob.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await until("the menu", () => bob.js<boolean>(`!!document.querySelector("[role=menu]")`));
  await bob.picture("message-menu-390");
  await bob.press("Erase in the menu", `document.querySelector("[role=menu] button.bad")`);
  await bob.sees("Erase this message?");
  await bob.answer("Erase");
  await bob.sees("Message removed");
  await gone(bob, "4471");
  await alice.sees("Message removed");
  await gone(alice, "4471");
  await bob.send("Emulation.setTouchEmulationEnabled", { enabled: false });
  step("erase: by a long press on a phone; the words go from the other member's open chat too");

  await byKeyboard(alice, "I booked the table for eight");
  await gone(alice, "table for eight");
  await gone(bob, "table for eight");
  await alice.reload();
  await alice.sees("Message removed");
  assert.equal((await alice.text()).includes("table for eight"), false);
  step("erase: by the keyboard alone in a group, and still removed after a reload");

  const chatId = await until("the direct chat", () => alice.js<string>(`fetch("/v1/people").then((r) => r.json()).then((p) => p.contacts.find((c) => c.userId === ${JSON.stringify(bob.userId)})?.chatId)`));
  await post(alice, `/v1/chats/${chatId}/messages`, { text: "Only between us" });
  await alice.goto(`#/people/chat/${chatId}`);
  await bob.goto(`#/people/chat/${chatId}`);
  await bob.sees("Only between us");
  await byKeyboard(alice, "Only between us");
  await alice.sees("Message removed");
  await gone(alice, "Only between us");
  await bob.reload();
  await bob.sees("Message removed");
  assert.equal((await bob.text()).includes("Only between us"), false);
  step("erase: in a direct chat");

  // Carol is typing when Alice removes them.
  await carol.goto(`#/g/${dinner}/chat`);
  await carol.sees("Message removed");
  await until("the message box", () => carol.js<boolean>(`(() => { const e = [...document.querySelectorAll("textarea, input[type=text]")].find((x) => x.getClientRects().length); if (!e) return false; e.focus(); return true; })()`));
  await carol.send("Input.insertText", { text: "half written words" });
  await alice.goto(`#/g/${dinner}/members`);
  await alice.press("Carol's row", row("Carol"));
  await alice.press("Remove from group", `document.querySelector("button.leave-line.remove")`);
  await alice.sees("Remove Carol (EMULATOR)?");
  // At 200% of a 1440 x 900 window, with motion turned down: nothing runs sideways or moves, and the answers are in reach.
  await alice.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 450, deviceScaleFactor: 2, mobile: false });
  await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await sleep(500);
  assert.ok(await alice.js<number>("document.documentElement.scrollWidth - window.innerWidth") <= 0, "no sideways scroll at 200%");
  assert.equal(await alice.js<number>(`document.querySelector("[role=dialog]").getAnimations({ subtree: true }).length`), 0, "the question does not move");
  assert.ok(await alice.js<boolean>(`[...document.querySelectorAll("[role=dialog] button")].every((e) => { e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; })`), "both answers can be reached at 200%");
  await alice.picture("remove-200-percent");
  await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await alice.send("Emulation.setEmulatedMedia", { features: [] });
  await alice.answer("Remove Carol (EMULATOR)");
  await alice.sees("Carol (EMULATOR) was removed");
  await carol.sees("You're not in this group any more");
  await until("nothing of the group on Carol's screen", async () => !/Dinner|half written|Message removed/.test(await carol.text()));
  assert.equal(await carol.js<boolean>(`!!document.querySelector(".composer, .messages")`), false);
  await carol.picture("removed-1440");
  assert.equal(await inChat(carol, dinner), false);
  step("remove: the member who was typing loses the page, the chat and what was being written at once");

  // Two at once: Alice's question is open while Bob leaves.
  await alice.press("Bob's row", row("Bob"));
  await alice.press("Remove from group", `document.querySelector("button.leave-line.remove")`);
  await alice.sees("Remove Bob (EMULATOR)?");
  await askToLeave(bob, dinner);
  await bob.sees("Leave Dinner?");
  await bob.answer("Leave group");
  await bob.sees("You left Dinner");
  await bob.picture("you-left-390");
  assert.equal(await inChat(bob, dinner), false);
  await alice.answer("Remove Bob (EMULATOR)");
  await alice.sees("Bob (EMULATOR) is no longer in the group.");
  await alice.answer("OK");
  await alice.sees("One in the group");
  await alice.goto(`#/g/${dinner}/chat`);
  await alice.sees("Bob (EMULATOR) left.");
  step("two at once: the one removing is told the member is already gone, and the leaver is told they left");

  assert.deepEqual([alice.errors, bob.errors, carol.errors], [[], [], []], "no page errors");
  console.log("PASS (simulated chain, emulated passkeys)");
} finally {
  chrome?.kill();
  web?.kill();
  await app?.close().catch(() => {});
  await db.drop();
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(0);
