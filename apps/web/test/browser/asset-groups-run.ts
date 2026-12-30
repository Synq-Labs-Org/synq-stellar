/**
 * SIMULATED CHAIN, EMULATOR passkeys. A group that holds USDC and XLM, clicked through in headless Chrome against the
 * real API routes and a throwaway Postgres database. The chain is the fixture of the server's own asset group tests (it
 * runs no contract code) and the passkeys are Chrome's virtual authenticator, so nothing here is evidence of anything on
 * a network or of a device.
 *
 *   node apps/web/test/browser/asset-groups-run.ts          (needs the local Postgres and Chrome)
 *
 * With SHOTS=<folder> it also writes screenshots of the pages it reaches.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { composePorts, DEFAULT_LIMITS } from "../../../api/src/compose.ts";
import type { MarketReader } from "../../../api/src/market.ts";
import { buildServer } from "../../../api/src/server.ts";
import { PINNED_POOL_CODE } from "../../../../packages/asset-groups/src/index.ts";
import { AssetChain, PINS } from "../../../api/test/asset-groups-chain.ts";
import { keypairEnvelopeSigner } from "../../../../packages/chain-stellar/src/index.ts";
import { createAssetKeeper } from "../../../../packages/asset-groups/src/index.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { fixtureContract } from "../../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../../tests/integration/identity-api/support.ts";
import { joinGroupAsContact } from "../../../../scripts/lib/join-group.ts";
import { assetNodeEntries, instanceEntryXdr } from "../asset-groups-fixtures.ts";

const WEB_PORT = Number(process.env.WEB_PORT ?? 5313);
const API_PORT = Number(process.env.API_PORT ?? 5314);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/asset-groups.html`;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const WEB = new URL("../..", import.meta.url).pathname;
const SHOTS = process.env.SHOTS;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (text: string) => console.log(`ok  ${text}`);
/** What the simulated chain says to the two questions the app asks the network itself. Filled in once the chain is made. */
let nodeAnswer: (method: string) => object = () => ({});
/** Paused with the other requests: asking to pause some replaces this list, so it is always in it. */
const NODE = { urlPattern: "*/sim-node", requestStage: "Request" };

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
    const named = [...document.querySelectorAll("input[aria-label], select[aria-label]")].filter((c) => match(text(c)));
    const found = [...named, ...labels.map((l) => l.control)].find((c) => c && visible(c));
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
  /** Answers of the next request whose path ends like this are thrown away after the server has given them. */
  private losing: string | null = null;
  lost = 0;
  /** The next answer to a path ending like this is changed before the page reads it. */
  private changing: { path: string; change: (body: string) => string } | null = null;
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
      if (m.method === "Fetch.requestPaused") {
        if (new URL(p.request.url).pathname === "/sim-node") {
          const { method } = JSON.parse((p.request as unknown as { postData: string }).postData) as { method: string };
          void this.answer("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: nodeAnswer(method) })).toString("base64") });
          return;
        }
        const changing = this.changing;
        if (changing && new URL(p.request.url).pathname.endsWith(changing.path)) {
          // Kept until `untouched()`: more than one part of a page reads the same answer.
          void this.answer("Fetch.getResponseBody", { requestId: p.requestId }).then((r) => {
            if (!r) return;
            const text = Buffer.from(String(r.body), r.base64Encoded ? "base64" : "utf8").toString("utf8");
            return this.answer("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from(changing.change(text)).toString("base64") });
          });
          return;
        }
        const lose = !!this.losing && new URL(p.request.url).pathname.endsWith(this.losing);
        if (lose) { this.losing = null; this.lost++; }
        void this.answer(lose ? "Fetch.failRequest" : "Fetch.continueRequest", { requestId: p.requestId, ...(lose ? { errorReason: "ConnectionReset" } : {}) });
      }
    };
  }
  /** For a request the browser holds. The page may drop it meanwhile, by closing what asked; then there is nothing to answer. */
  private answer(method: string, params: object): Promise<Record<string, unknown> | null> {
    return this.send(method, params).catch((error: Error) => {
      if (error.message.includes("Invalid InterceptionId")) return null;
      throw error;
    });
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
    await this.send("Fetch.enable", { patterns: [NODE] });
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
  select = (label: string, value: string): Promise<unknown> => until(`option in "${label}"`, () => this.js<boolean>(`(() => {
    const e = (${FIND})("field", ${JSON.stringify(label)});
    if (!e || ![...e.options].some((o) => o.value === ${JSON.stringify(value)})) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(e, ${JSON.stringify(value)});
    e.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`));
  /** One key, as the browser gets it from a keyboard. */
  async key(key: "Tab" | "Enter" | " " | "Escape" | "ArrowRight"): Promise<void> {
    const [code, number, text] = { Tab: ["Tab", 9, ""], Enter: ["Enter", 13, "\r"], " ": ["Space", 32, " "], Escape: ["Escape", 27, ""], ArrowRight: ["ArrowRight", 39, ""] }[key] as [string, number, string];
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
  async change(path: string, change: (body: string) => string): Promise<void> {
    this.changing = { path, change };
    await this.send("Fetch.enable", { patterns: [NODE, { urlPattern: "*/asset-vault*", requestStage: "Response" }] });
  }
  async untouched(): Promise<void> {
    this.changing = null;
    await this.send("Fetch.enable", { patterns: [NODE] });
  }
  async shot(file: string, width: number, dark = false): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width < 600 });
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
    await sleep(500);
    const overflow = await this.js<number>("document.documentElement.scrollWidth - window.innerWidth");
    const wide = overflow <= 0 ? "" : await this.js<string>(`[...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => e.tagName.toLowerCase() + "." + e.getAttribute("class") + " " + Math.round(e.getBoundingClientRect().right)).slice(0, 12).join("; ")`);
    assert.ok(overflow <= 0, `${file} scrolls sideways by ${overflow}px: ${wide}`);
    const unnamed = await this.js<number>(`[...document.querySelectorAll("button, a[href], input, select")].filter((e) => !(e.getAttribute("aria-label") || e.textContent.trim() || e.labels?.length || e.getAttribute("aria-labelledby"))).length`);
    assert.equal(unnamed, 0, `${file} has controls without a name`);
    const { data } = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 70, captureBeyondViewport: true });
    writeFileSync(file, Buffer.from(data as string, "base64"));
  }
  async lose(path: string): Promise<void> {
    this.losing = path;
    await this.send("Fetch.enable", { patterns: [NODE, { urlPattern: "*/asset-vault*", requestStage: "Response" }] });
  }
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
nodeAnswer = (method) => (method === "getHealth" ? { status: "healthy", latestLedger: chain.ledger } : { entries: [
  ...[...chain.vaults.values()].flatMap(({ addresses: a, usdc, xlm }) => assetNodeEntries(
    { vault: a.vault, mandate: a.mandate, authority: a.authority, vaultCode: PINS.vault, mandateCode: PINS.mandate, authorityCode: PINS.authority },
    { vaultLinks: { mandate: a.mandate, authority: a.authority, usdc, xlm }, mandateLinks: { vault: a.vault, authority: a.authority, usdc, xlm } },
  ).result.entries),
  { xdr: instanceEntryXdr(POOL, PINNED_POOL_CODE, []) },
] });
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let web: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
const profile = mkdtempSync(join(tmpdir(), "sync-asset-groups-"));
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

  // A page server left over from a run that broke off would answer in this one's place, with another run's keys.
  assert.equal(await fetch(ORIGIN).then(() => "taken", () => "free"), "free", `port ${WEB_PORT} is in use`);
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

  // Make the group on the page, have the others join, and only then set up its contracts.
  await alice.goto("#/new");
  await until("the name's field", () => alice.js<boolean>(`(() => { const e = document.querySelector(".new-name"); if (!e) return false; e.focus(); return document.activeElement === e; })()`));
  await alice.send("Input.insertText", { text: "Lisbon" });
  await alice.key("Enter");
  await alice.sees("What will it hold?");
  await until("the two coins", () => alice.js<boolean>(`(() => { const e = [...document.querySelectorAll(".new-screen-hold label.mode")].find((l) => l.textContent.includes("USDC + XLM")); if (!e) return false; e.click(); return true; })()`));
  await alice.click("button", "Create group");
  const groupId = await until("the group", () => alice.js<string>(`fetch("/v1/groups").then((r) => r.json()).then((l) => l.groups.find((g) => g.name === "Lisbon")?.id)`));
  const post = async (who: Tab, url: string, body: object) => {
    const answer = await who.call<{ error?: unknown }>("POST", url, body);
    assert.equal(answer.error, undefined, `${url} ${JSON.stringify(answer)}`);
    return answer;
  };
  const base = `/v1/groups/${groupId}/asset-vault`;
  await alice.sees("Add people");
  assert.equal((await alice.call<{ status: string }>("GET", base)).status, "NOT_STARTED", "nothing is set up when the group is made");
  await joinGroupAsContact(post, alice, { actor: bob, userId: bob.userId }, groupId);
  await alice.goto(`#/g/${groupId}/vault`);
  await alice.click("button", "Set up the group");
  await alice.sees("Bob (EMULATOR)");
  await alice.click("button", "Yes, that's everyone");
  // Adding one coin at a price can only be made possible now, when the contracts are set up.
  await alice.click("button", "More options");
  await alice.js(`document.querySelector(".start-option input").click()`);
  await alice.click("button", "Set up");
  await until("the contracts", async () => (await alice.call<{ status: string }>("GET", base)).status === "READY");
  step("a group for both coins was made on the page, with adding at a price made possible");

  const approve = async (who: Tab) => {
    await who.click("button", "Approve with passkey");
    await who.sees("Confirmed");
    await who.click("button", "Done");
  };

  // The first rules, with limits, a pool and a price switched on, edited on the page.
  await alice.goto(`#/g/${groupId}/mandate`);
  await alice.click("button", "Choose the rules");
  await alice.click("radio", "^Let me set it");
  await alice.click("button", "Continue");
  // Each limit is in a row, which opens before it is typed in.
  const limit = async (row: string, field: string, value: string) => { await alice.click("button", row); await alice.type(field, value); };
  await limit("^At once", "Most in one action, USDC", "100");
  await limit("^In a day", "Most spent in one period, USDC", "100");
  await limit("^In total", "Most spent while the rules last, USDC", "100");
  await limit("^Always keep in cash", "USDC kept as cash, at least %", "10");
  await alice.click("button", "Add a lending pool");
  // A pool just added is already open.
  await alice.type("Contract address of pool 1", POOL);
  await alice.type("Most lent to pool 1, % of the group's coin", "50");
  await alice.click("button", "^MoreHow long");
  await alice.js(`[...document.querySelectorAll(".rules-form .check input")][0].click()`);
  if (SHOTS) await alice.shot(join(SHOTS, "rules-edit-390-dark.jpg"), 390, true);
  await alice.shot(join(profile, "narrow.jpg"), 320);
  await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await alice.click("button", "Review");
  await alice.click("button", "Propose and sign");
  await alice.sees("at most 50% of the group's USDC");
  await alice.sees("If a price is wrong");
  await approve(alice);
  // The maker's own signature is asked for next.
  await approve(alice);
  step("proposed and signed on the page: the words shown were read from the bytes in the call, and the server accepted the passkey");

  // An answer changed on its way: the listed rules say one thing, the signed bytes another.
  await bob.goto(`#/g/${groupId}/mandate`);
  await bob.sees("First rules proposed");
  await bob.change("/terms", (body) => {
    const view = JSON.parse(body) as { proposal: { limits: { USDC: { maxActionAtoms: string } } } };
    view.proposal.limits.USDC.maxActionAtoms = "1";
    return JSON.stringify(view);
  });
  await bob.reload();
  await bob.click("button", "Sign");
  await bob.sees("Signing is blocked.");
  await bob.sees("What the agent may do differs from what is shown.");
  await bob.click("button", "Close");
  await bob.untouched();
  step("attack: listed limits that differ from the signed bytes are refused before any passkey prompt");

  await bob.reload();
  await bob.click("button", "Sign");
  await bob.sees("at most 50% of the group's USDC");
  if (SHOTS) await bob.shot(join(SHOTS, "rules-sign-390-light.jpg"), 390);
  await approve(bob);
  await alice.goto("#/");
  await alice.goto(`#/g/${groupId}/mandate`);
  await alice.sees("Rules in force, version 1");
  step("both members signed the rules, and they were put into effect after the last signature");

  // Add both coins. No price is used. By the keyboard alone, with motion turned down.
  await alice.goto(`#/g/${groupId}/vault`);
  await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await alice.enter("link", "Add money");
  for (const [field, amount] of [["USDC, at most", "100"], ["XLM, at most", "400"]] as const) {
    await alice.tabTo(field, `(${FIND})("field", ${JSON.stringify(field)})`);
    await alice.send("Input.insertText", { text: amount });
  }
  assert.equal(await alice.js<number>(`[...document.querySelectorAll(".money-sheet, .scrim")].flatMap((e) => e.getAnimations()).length`), 0, "the sheet does not move");
  await alice.enter("button", "Continue");
  await alice.sees("Leaving at once would pay about");
  await alice.tabTo("the last box to tick", `[...document.querySelectorAll(".money-form .check input")].at(-1)`);
  await alice.key(" ");
  if (SHOTS) {
    await alice.shot(join(SHOTS, "add-390-light.jpg"), 390);
    await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  }
  await alice.enter("button", "Review");
  await alice.sees("Taken from you, exactly");
  await alice.enter("button", "Approve with passkey");
  // The sheet's own last words: earlier approvals on this page already say "Confirmed".
  await alice.sees("It is in the group now.");
  await alice.reload();
  await alice.sees("Signed in this tab");
  await alice.goto(`#/g/${groupId}/vault`);
  await alice.sees("Leaving now: about 100 USDC and 400 XLM");
  step("added both coins by the keyboard alone, with motion turned down and one passkey approval; the balances and the share are read back after a reload");
  if (SHOTS) {
    await alice.shot(join(SHOTS, "money-1440-light.jpg"), 1440);
    await alice.shot(join(SHOTS, "money-390-dark.jpg"), 390, true);
    await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  }

  // The buttons at the top of the page use the page's words and open its own forms.
  await alice.click("link", "Add money");
  await alice.sees("of the group");
  await alice.click("button", "Close");
  await alice.enter("button", "Take out");
  await alice.sees("of your share");
  // Escape closes the sheet, and the keyboard goes back to what opened it.
  await alice.key("Escape");
  await until("the sheet to close", () => alice.js<boolean>(`!document.querySelector("[role=dialog]")`));
  assert.equal(await alice.js<string>("document.activeElement.textContent.trim()"), "Take out", "the keyboard is back on Take out");
  assert.equal(await alice.has("link", "Deposit"), false);
  step("header buttons: Add money and Take out open this group's own forms");

  // Queue a withdrawal of part, then leave with the rest.
  await alice.click("button", "Take out");
  await alice.click("radio", "Part");
  await alice.click("radio", "When cash is free");
  await alice.click("button", "Review");
  await alice.click("button", "Approve with passkey");
  await alice.sees("Confirmed");
  await alice.click("button", "Done");
  // Before the server's worker has looked, the server asks the vault and the page already says it is queued.
  await alice.sees("Waiting to be paid");
  // One pass of the worker, with the cash still lent out as far as it knows nothing, pays or keeps waiting.
  chain.send = "ACCEPT";
  const vault = [...chain.vaults.values()][0]!;
  const cash = vault.free;
  vault.free = [0n, 0n];
  vault.inPools = cash;
  await createAssetKeeper({ pool: db.pool, client: chain.client(), signer: keypairEnvelopeSigner(Keypair.random()), maxFeeStroops: 10_000_000n, poll: { attempts: 2, intervalMs: 1 }, retryAfterSeconds: 0 }).tickAll();
  await alice.reload();
  await alice.sees("Waiting for cash");
  assert.equal((await alice.text()).includes("Sent to the member's account."), false, "not said to be paid");
  step("queued a withdrawal; it reads as waiting as soon as the ledger has it, before and after the worker looks, never Paid while the cash is lent");
  vault.free = cash;
  vault.inPools = [0n, 0n];

  await alice.enter("button", "Take out");
  // The keyboard enters the choice on what is chosen, and the arrows move it.
  await alice.tabTo("Part", `(${FIND})("radio", "Part")`);
  for (let n = 0; n < 4 && !await alice.js<boolean>(`(${FIND})("radio", "All").checked`); n++) await alice.key("ArrowRight");
  assert.equal(await alice.js<boolean>(`(${FIND})("radio", "All").checked`), true, "the arrows reach All");
  if (SHOTS) {
    await alice.shot(join(SHOTS, "leave-390-dark.jpg"), 390, true);
    await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  }
  await alice.enter("button", "Review");
  await alice.enter("button", "Approve with passkey");
  await alice.sees("Confirmed");
  await alice.enter("button", "Done");
  step("left with the free shares by the keyboard alone, paid as the share of each coin");

  // Stop things.
  await alice.goto(`#/g/${groupId}/mandate`);
  await alice.click("button", "Stop");
  await alice.click("button", "^Pause the group");
  await approve(alice);
  await alice.sees("The group is paused.");
  await alice.click("button", "Stop");
  await alice.click("button", "^Stop the agent");
  await approve(alice);
  await alice.sees("The agent is stopped.");
  step("paused the group and stopped the agent, each with a passkey and no money");

  // Out of the chat with shares left: the way to them is on the home page. No route removes a member yet, so the row is set.
  await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [groupId, alice.userId]);
  await alice.goto("#/");
  await alice.reload();
  await alice.sees("You still have money here");
  if (SHOTS) {
    await alice.shot(join(SHOTS, "held-home-390-light.jpg"), 390);
    await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  }
  await alice.click("link", "^Lisbon");
  await alice.sees("Your share of its money is still yours.");
  await alice.sees("Leaving now would pay about");
  assert.equal(await alice.has("link", "Add money"), false, "no way to add money");
  if (SHOTS) {
    await alice.shot(join(SHOTS, "held-1440-light.jpg"), 1440);
    await alice.shot(join(SHOTS, "held-390-dark.jpg"), 390, true);
    await alice.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await alice.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  }
  // What is left of hers waits in the queued withdrawal: she cancels it from here and takes it out at once.
  await alice.sees("All your shares are waiting in a withdrawal");
  await alice.click("button", "Cancel");
  await alice.click("button", "Approve with passkey");
  await alice.sees("Confirmed");
  await alice.click("button", "Done");
  await alice.click("button", "Take out");
  await alice.click("radio", "All");
  await alice.click("button", "Review");
  await alice.click("button", "Approve with passkey");
  await alice.sees("Confirmed");
  await alice.click("button", "Done");
  await alice.sees("You hold no shares here any more");
  assert.equal((await alice.text()).includes("No answer yet"), false, "what was signed is read back after leaving");
  await alice.goto("#/");
  await alice.reload();
  await alice.sees("Choose a chat, or start a group");
  await until("the list without the left group", async () => !(await alice.text()).includes("You still have money here"));
  step("after leaving the chat, found the group under the money still held and took it all out; it then drops off the list");

  assert.deepEqual([alice.errors, bob.errors], [[], []], "no page errors");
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
