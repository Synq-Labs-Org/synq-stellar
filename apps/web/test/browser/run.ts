/**
 * SIMULATED CHAIN, EMULATOR passkeys. A member's own money, clicked through in headless Chrome against the real API
 * routes and a throwaway Postgres database. The chain is the fixture ledger of the payment server's tests and the
 * passkeys are Chrome's virtual authenticator, so nothing here is evidence of anything on a network or of a device.
 *
 *   node apps/web/test/browser/run.ts          (needs the local Postgres and Chrome)
 *
 * The fixture ledger can serve the passkey rules of one account only, so Alice is given that account at sign-up, as the
 * server's own tests do. Carol shows receiving and activating, Bob a first payment that creates the account.
 * Not covered: paying from a linked wallet and group deposits.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { composePorts } from "../../../api/src/compose.ts";
import { operate } from "../../../api/src/payments/operator.ts";
import { buildServer } from "../../../api/src/server.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, PaymentLedger, ROUTER, ROUTER_WASM } from "../../../api/test/payments-ledger.ts";
import { keypairEnvelopeSigner } from "../../../../packages/chain-stellar/src/index.ts";
import { listCredentials } from "../../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../../packages/identity/test/account-ledger.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../../packages/payments/src/index.ts";
import { prices } from "../../../../packages/payments/test/fixtures.ts";

const WEB_PORT = Number(process.env.WEB_PORT ?? 5210);
const API_PORT = Number(process.env.API_PORT ?? 5312);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/index.html`;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const WEB = new URL("../..", import.meta.url).pathname;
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
  /** Answers of the next request whose path ends like this are thrown away after the server has given them. */
  private losing: string | null = null;
  lost = 0;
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
        const lose = !!this.losing && new URL(p.request.url).pathname.endsWith(this.losing);
        if (lose) { this.losing = null; this.lost++; }
        void this.send(lose ? "Fetch.failRequest" : "Fetch.continueRequest", { requestId: p.requestId, ...(lose ? { errorReason: "ConnectionReset" } : {}) });
      }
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
  select = (label: string, value: string): Promise<unknown> => until(`option in "${label}"`, () => this.js<boolean>(`(() => {
    const e = (${FIND})("field", ${JSON.stringify(label)});
    if (!e || ![...e.options].some((o) => o.value === ${JSON.stringify(value)})) return false;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(e, ${JSON.stringify(value)});
    e.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`));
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
  async lose(path: string): Promise<void> {
    this.losing = path;
    await this.send("Fetch.enable", { patterns: [{ urlPattern: "*/v1/payment-intents/*", requestStage: "Response" }] });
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
/** The fixture ledger, able to report that a transaction closed later than it did. */
class Ledger extends PaymentLedger {
  closesLater = 0;
  override asPort() {
    const port = super.asPort();
    const read = port.getTransaction.bind(port);
    return Object.assign(port, {
      getTransaction: async (hash: string) => {
        const found = await read(hash) as { createdAt?: number };
        return found.createdAt ? { ...found, createdAt: Number(found.createdAt) + this.closesLater } : found;
      },
    }) as ReturnType<PaymentLedger["asPort"]>;
  }
}
const ledger = new Ledger();
const client = ledger.client();
const clock = setInterval(() => { ledger.now = Math.floor(Date.now() / 1000); }, 250);
ledger.now = Math.floor(Date.now() / 1000);
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let web: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
const profile = mkdtempSync(join(tmpdir(), "sync-money-"));
try {
  const composed = composePorts({
    pool: db.pool, client, publicOrigin: ORIGIN, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
    payments: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()), reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: false, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  const up = async () => "UP" as const;
  app = await buildServer({ publicOrigin: ORIGIN, pool: db.pool, health: { database: up, temporal: up, rpc: up }, ports: composed.ports,
    // Three browsers share one address and move far faster than people.
    rateLimits: { ip: { capacity: 5000, refillPerSecond: 100 } }, logger: { level: "error", stream: { write: (line) => console.log("SERVER", line.slice(0, 900)) } } });
  await app.listen({ host: "127.0.0.1", port: API_PORT });
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "simulated-seed");

  web = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
    cwd: WEB, stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", WEB_PORT: String(WEB_PORT), API_URL: `http://127.0.0.1:${API_PORT}`, VITE_SIMULATED_PINS: JSON.stringify({ router: ROUTER, factory: FACTORY, feeRecipient: FEE_TO }) },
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
    return tab;
  };
  const alice = await member("Alice");
  const bob = await member("Bob");
  const carol = await member("Carol");
  step("three members signed up with a username and a passkey only");
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [alice.userId, ACCOUNT]);
  ledger.funded(ACCOUNT);

  await alice.call("POST", "/v1/people/requests", { personId: bob.userId });
  const asked = await bob.call<{ incoming: { requestId: string }[] }>("GET", "/v1/people");
  const { chatId } = await bob.call<{ chatId: string }>("POST", `/v1/people/requests/${asked.incoming[0]!.requestId}/accept`, {});
  assert.ok(chatId, "contacts");

  const rulesOf = async (who: Tab) => { ledger.spec = { rules: [ruleFor(0, (await listCredentials(db.pool, who.userId))[0]!)] }; };
  const addressOf = async (who: Tab) => (await who.call<{ address: string }>("GET", "/v1/me/receive")).address;

  // Receive, before any account exists.
  await carol.goto("#/wallet");
  await carol.sees("Your account is not created yet");
  const carolAddress = await addressOf(carol);
  await carol.sees(carolAddress);
  assert.ok(await carol.js<boolean>(`!!document.querySelector('svg[aria-label="QR code of your address ${carolAddress}"]')`), "QR");
  ledger.funded(carolAddress);
  step("receive: the server's checked address and its QR are shown before the account exists");

  // Activate under a recorded grant.
  await carol.sees("Who pays");
  await operate({ pool: db.pool, networkId: client.network.networkId }, ["grant", carol.userId, "5000000", "1"]);
  await carol.reload();
  await carol.sees("The test budget pays");
  await carol.click("button", "Create my account");
  await until("the account", async () => (await carol.call<{ status: string }>("GET", "/v1/me/activation")).status === "ACTIVE");
  await until("the section gone", async () => !(await carol.text()).includes("Activate your account"));
  step("activate: the account is created by the grant and the offer goes away");
  await rulesOf(alice);

  const openReview = async (who: Tab, to: Tab, asset: "XLM" | "USDC", amount: string) => {
    await who.goto(`#/wallet/send/${to.userId}`);
    await who.click("radio", asset);
    await who.type("Amount", amount);
    await who.click("button", "Review");
    await who.sees("Review the payment");
  };
  const ids = (who: Tab) => who.js<string>("location.hash").then((h) => h.split("/").at(-1)!);
  const state = async (who: Tab, id: string) => (await who.call<{ state: string }>("GET", `/v1/payment-intents/${id}`)).state;
  const receiptsFor = async (who: Tab, id: string) => (await who.call<{ receipts: { intentId: string | null; txHash: string }[] }>("GET", "/v1/receipts")).receipts.filter((r) => r.intentId === id);

  // Bob's first payment creates his account.
  const bobAddress = await addressOf(bob);
  ledger.funded(bobAddress);
  await openReview(bob, alice, "USDC", "5");
  await bob.sees("also creates your account");
  await bob.click("button", "Approve with passkey");
  await bob.sees("Read back from the ledger.");
  step("send: a first payment creates the account and pays in one passkey approval (390 px)");

  await alice.goto("#/wallet");
  await alice.sees(/paid you/);
  step("receive: the other member sees a receipt for the money");

  // A plain payment, reloaded before approving.
  await openReview(alice, bob, "XLM", "2");
  await alice.reload();
  await alice.sees("Review the payment");
  await alice.click("button", "Approve with passkey");
  await alice.sees("Read back from the ledger.");
  step("reload before approving: what was typed is still checked, and the payment confirms");

  // The answer to the approval is lost.
  const lostReply = async (path: string, amount: string) => {
    await openReview(alice, bob, "XLM", amount);
    const id = await ids(alice);
    const sent = ledger.sent.length;
    await alice.lose(path);
    await alice.click("button", "Approve with passkey");
    await alice.sees("May still go through");
    assert.equal(await alice.has("button", "Approve with passkey"), false, "no second approval");
    return { id, sent };
  };
  let lost = await lostReply("/authorizations", "3");
  assert.equal(ledger.sent.length, lost.sent, "nothing sent yet");
  await alice.click("button", "Ask for the result of this same payment");
  await alice.sees("Read back from the ledger.");
  assert.equal(ledger.sent.length, lost.sent + 1);
  assert.equal((await receiptsFor(alice, lost.id)).length, 1);
  step("lost reply to the approval: no second prompt, the same approval is asked about, one transaction");

  lost = await lostReply("/submit", "4");
  assert.equal(await state(alice, lost.id), "CONFIRMED");
  await alice.reload();
  await alice.sees("Read back from the ledger.");
  assert.equal(await alice.has("button", "Approve with passkey"), false);
  assert.equal(ledger.sent.length, lost.sent + 1);
  assert.equal((await receiptsFor(alice, lost.id)).length, 1);
  step("lost reply to the send, then reload: shown as confirmed, sent once, one receipt");

  // The receipt.
  const receipt = (await receiptsFor(alice, lost.id))[0]! as unknown as { id: string };
  await alice.goto(`#/wallet/receipts/${receipt.id}`);
  await alice.sees("You sent");
  await alice.sees("4 XLM");
  await alice.sees(bobAddress);
  await alice.sees("Anyone who follows this transaction on the public ledger");
  step("receipt: amount, the other address and what the public ledger shows");

  // The cost turns out higher than quoted when the signature is checked: a new price, and a new approval.
  await openReview(alice, bob, "XLM", "6");
  const old = await ids(alice);
  const before = ledger.sent.length;
  ledger.cost = { record: () => "332633", enforce: "900000" };
  await alice.click("button", "Approve with passkey");
  await alice.sees("The network fee rose.");
  assert.equal(ledger.sent.length, before, "nothing sent");
  assert.equal(await state(alice, old), "CANCELLED");
  ledger.cost = { record: () => "332633" };
  // The new price is offered only once the old approval has run out on the ledger.
  await alice.sees("A new price can be fetched once this one is over.");
  assert.equal(await alice.has("button", "Get the new price"), false);
  ledger.ledger += 100;
  await composed.payments!.tick();
  await alice.click("button", "Get the new price");
  await until("the new payment", async () => (await ids(alice)) !== old);
  await alice.sees("Nothing is signed until you approve this new price.");
  await alice.click("button", "Approve with passkey");
  await alice.sees("Read back from the ledger.");
  assert.equal(ledger.sent.length, before + 1, "one transaction");
  ledger.cost = null;
  step("fee rose after signing: nothing sent, the old and new price shown, approved again, one transaction");

  // Requests for money: asked in the chat, then paid, declined, cancelled, and paid late.
  type Asking = { id: string; amountAtoms: string; state: string };
  const ask = async (amount: string) => {
    await bob.goto("#/wallet");
    await bob.goto(`#/people/chat/${chatId}`);
    await bob.click("button", "Request money");
    await bob.type("Amount", amount);
    await bob.type("Note", `Dinner ${amount}`);
    await bob.click("button", "Send request");
    return until("the request", async () => (await bob.call<{ requests: Asking[] }>("GET", "/v1/payment-requests")).requests
      .find((r) => r.amountAtoms === `${amount}0000000`)?.id);
  };
  const requestState = async (id: string) => (await bob.call<Asking>("GET", `/v1/payment-requests/${id}`)).state;
  const openRequest = async (who: Tab, id: string) => { await who.goto("#/wallet"); await who.goto(`#/wallet/requests/${id}`); };
  const startPaying = async (id: string, amount: string) => {
    await openRequest(alice, id);
    await alice.click("button", "Pay");
    await alice.click("button", `Review paying ${amount} XLM`);
    await alice.sees("Review the payment");
    return ids(alice);
  };

  const first = await ask("7");
  await bob.sees("You asked");
  await alice.goto(`#/people/chat/${chatId}`);
  await alice.sees("asks you for");
  await alice.sees("Waiting for you");
  await alice.goto("#/wallet");
  await alice.sees("A request for money arrived");
  step("request: the card reaches the chat on both sides and a notice reaches the payer");

  const paidIntent = await startPaying(first, "7");
  await alice.click("button", "Approve with passkey");
  await alice.sees("Read back from the ledger.");
  assert.equal(await requestState(first), "paid");
  for (const who of [alice, bob]) {
    await openRequest(who, first);
    await who.sees("Confirmed on the ledger.");
    await who.sees("Receipt for 7 XLM");
  }
  await bob.click("link", "Receipt for 7 XLM");
  await bob.sees("You received");
  assert.equal((await receiptsFor(alice, paidIntent)).length, 1);
  step("pay a request: both sides read Paid, and each has its receipt");

  const second = await ask("8");
  await openRequest(alice, second);
  await alice.click("button", "^Decline the request for 8 XLM");
  await alice.click("button", "Decline it");
  await alice.sees("You declined it.");
  await openRequest(bob, second);
  await bob.sees("They declined it.");
  step("declined: said on both sides, with no way left to pay");
  assert.equal(await alice.has("button", "Pay"), false);

  const third = await ask("9");
  await openRequest(bob, third);
  await bob.click("button", "^Cancel the request for 9 XLM");
  await bob.click("button", "Cancel it");
  await bob.sees("It was cancelled and cannot be paid.");
  await openRequest(alice, third);
  await alice.sees("It was cancelled and cannot be paid.");
  assert.equal(await alice.has("button", "Pay"), false);
  step("cancelled: said on both sides, with no way left to pay");

  // Sent in time, but the node cannot say what became of it until after the request has run out.
  const fourth = await ask("11");
  const late = await startPaying(fourth, "11");
  ledger.send = "LOSE_RESPONSE";
  ledger.lookupDown(true);
  await alice.click("button", "Approve with passkey");
  await alice.sees("May still go through");
  assert.equal(await alice.has("button", "Approve with passkey"), false, "no second approval");
  await openRequest(alice, fourth);
  await alice.sees("Still checking");
  assert.equal(await alice.has("button", "Pay"), false);
  // The request cannot be edited, so the ledger's close time is put eight days on, past the seven it was open for.
  ledger.closesLater = 8 * 86_400;
  ledger.send = "ACCEPT";
  ledger.lookupDown(false);
  assert.deepEqual(await composed.payments!.tick(), []);
  await alice.goto(`#/wallet/payments/${late}`);
  await alice.sees("Read back from the ledger.");
  assert.equal((await receiptsFor(alice, late)).length, 1);
  const ended = await requestState(fourth);
  assert.equal(ended, "attention", "money that arrived late is neither unpaid nor simply paid");
  for (const who of [alice, bob]) {
    await openRequest(who, fourth);
    await who.sees("Receipt for 11 XLM");
    await who.sees("Needs a look");
    assert.equal(await who.has("button", "Pay"), false);
  }
  step(`late: money that landed after the request ran out is shown with its receipt and marked for a look`);

  assert.deepEqual([alice.errors, bob.errors], [[], []], "no page errors");
  assert.equal(alice.lost, 2);
  console.log("PASS (simulated chain, emulated passkeys)");
} finally {
  clearInterval(clock);
  chrome?.kill();
  web?.kill();
  await app?.close().catch(() => {});
  await db.drop();
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(0);
