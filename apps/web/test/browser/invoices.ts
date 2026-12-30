/**
 * SIMULATED CHAIN, EMULATOR passkeys, SIMULATED guest wallet. Invoices clicked through in headless Chrome against the
 * real API routes and a throwaway Postgres database. The chain is the fixture ledger of the payment server's tests, with
 * a guest's own token transfer added here, so nothing is evidence of anything on a network, a wallet or a device.
 *
 *   node apps/web/test/browser/invoices.ts          (needs the local Postgres and Chrome)
 *
 * The way of driving the page is that of run.ts. A business issues with a passkey; a payer signs in from the link and
 * pays from their account; a guest pays from a wallet of their own; and the links that must not be payable are not.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Account, Address, Keypair, Memo, nativeToScVal, Operation, scValToNative, StrKey, TransactionBuilder, xdr, type Transaction } from "../../../../packages/identity/test/sdk.ts";
import { composePorts } from "../../../api/src/compose.ts";
import { composeInvoices } from "../../../api/src/invoices/index.ts";
import { buildServer } from "../../../api/src/server.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, PaymentLedger, ROUTER, ROUTER_WASM, TOKEN } from "../../../api/test/payments-ledger.ts";
import { keypairEnvelopeSigner } from "../../../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../../../packages/domain/src/index.ts";
import { listCredentials } from "../../../../packages/identity/src/index.ts";
import { ACCOUNT, ruleFor } from "../../../../packages/identity/test/account-ledger.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../../packages/payments/src/index.ts";
import { prices } from "../../../../packages/payments/test/fixtures.ts";

const WEB_PORT = Number(process.env.WEB_PORT ?? 5320);
const API_PORT = Number(process.env.API_PORT ?? 5321);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/invoices.html`;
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
    await this.send("Emulation.setDeviceMetricsOverride", this.name === "Payer" || this.name === "Visitor" ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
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
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  return ws;
}

// A throwaway key for this run, for the signed transactions the server keeps until their end is known.
process.env.SIGNED_BYTES_KEYS = `test:${randomBytes(32).toString("base64")}`;
const db = await temporaryDatabase();
// The server's clock, which the run puts forward at the end to get past an expiry. Set before anything takes `Date.now`.
const present = Date.now;
let skew = 0;
Date.now = () => present() + skew;

/** The fixture ledger of the payment server, plus transfers that do not go through the payment router. */
class Ledger extends PaymentLedger {
  private readonly outside = new Map<string, { tx: Transaction; at: number; from: string; to: string; atoms: bigint }>();
  /** A transfer of XLM that somebody outside Sync made, as the node would report it afterwards. */
  arrived(tx: Transaction, from: string, to: string, atoms: bigint): string {
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.outside.set(hash, { tx, at: Math.floor(Date.now() / 1000), from, to, atoms });
    return hash;
  }
  override asPort() {
    const port = super.asPort();
    const send = port.sendTransaction.bind(port);
    const read = port.getTransaction.bind(port);
    const address = (a: string) => nativeToScVal(Address.fromString(a));
    return Object.assign(port, {
      sendTransaction: async (tx: Transaction) => {
        const call = (tx.operations[0] as { func?: xdr.HostFunction }).func?.value as xdr.InvokeContractArgs | undefined;
        if (!call || Address.fromScAddress(call.contractAddress).toString() !== TOKEN.XLM) return send(tx);
        const [from, to, atoms] = [...call.args].map((a) => scValToNative(a) as unknown) as [string, string, bigint];
        this.sent.push(this.arrived(tx, from, to, atoms));
        return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") };
      },
      getTransaction: async (hash: string) => {
        const found = this.outside.get(hash);
        if (!found) return read(hash);
        const event = new xdr.ContractEvent({
          ext: xdr.ExtensionPoint.v0(), contractId: Address.fromString(TOKEN.XLM).toScAddress().value as never, type: xdr.ContractEventType.contract,
          body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({
            topics: [xdr.ScVal.scvSymbol("transfer"), address(found.from), address(found.to)], data: nativeToScVal(found.atoms, { type: "i128" }),
          })),
        });
        return {
          status: "SUCCESS", txHash: hash, ledger: this.ledger, createdAt: found.at, envelopeXdr: found.tx.toEnvelope(),
          latestLedger: this.ledger, latestLedgerCloseTime: String(this.now), oldestLedger: 1, oldestLedgerCloseTime: String(this.oldestCloseTime),
          events: { contractEventsXdr: [[event]] },
        };
      },
    }) as unknown as ReturnType<PaymentLedger["asPort"]>;
  }
}
const ledger = new Ledger();
const client = ledger.client();
ledger.now = Math.floor(Date.now() / 1000);
const clock = setInterval(() => { ledger.now = Math.floor(Date.now() / 1000); }, 250);
let worker: ReturnType<typeof setInterval> | undefined;
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let web: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
let logs = "";
const profile = mkdtempSync(join(tmpdir(), "sync-invoices-"));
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
  composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" } });
  const up = async () => "UP" as const;
  // Four browsers share one address and move far faster than people.
  const roomy = { capacity: 5000, refillPerSecond: 100 };
  app = await buildServer({ publicOrigin: ORIGIN, pool: db.pool, health: { database: up, temporal: up, rpc: up }, ports: composed.ports,
    rateLimits: { ip: roomy, anonymous: roomy, guestPay: roomy }, logger: { level: "info", stream: { write: (line) => { logs += line; if (JSON.parse(line).level >= 50) console.log("SERVER", line.slice(0, 900)); } } } });
  await app.listen({ host: "127.0.0.1", port: API_PORT });
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "simulated-seed");
  worker = setInterval(() => { void composed.payments!.tick().catch(() => {}); }, 1000);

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
  const open = async (name: string, url: string): Promise<Tab> => {
    const { browserContextId } = await browser.send("Target.createBrowserContext");
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
    const tab = new Tab(await connect(`ws://127.0.0.1:${port}/devtools/page/${targetId as string}`), name);
    await tab.start();
    await tab.send("Page.navigate", { url });
    await tab.sees("Testnet").catch(() => tab.sees("New here"));
    return tab;
  };
  const member = async (name: string): Promise<Tab> => {
    const tab = await open(name, PAGE);
    await tab.sees("New here");
    await tab.type("Username", name.toLowerCase() + "_sim");
    await tab.click("button", "Continue");
    await tab.type("Display name", `${name} (EMULATOR)`);
    await tab.click("button", "Create passkey");
    await tab.sees("Testnet");
    tab.userId = await until("the session", () => tab.js<string>(`fetch("/v1/auth/session").then((r) => r.json()).then((s) => s.user.id)`));
    return tab;
  };
  const owner = await member("Owner");
  const payer = await member("Payer");
  const account = StrKey.encodeContract(Keypair.random().rawPublicKey());
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [owner.userId, account]);
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [payer.userId, ACCOUNT]);
  ledger.funded(ACCOUNT);
  ledger.spec = { rules: [ruleFor(0, (await listCredentials(db.pool, payer.userId))[0]!)] };
  await owner.call("POST", "/v1/people/requests", { personId: payer.userId });
  const asked = await payer.call<{ incoming: { requestId: string }[] }>("GET", "/v1/people");
  await payer.call("POST", `/v1/people/requests/${asked.incoming[0]!.requestId}/accept`, {});
  await owner.reload();
  await payer.reload();

  // The business.
  await owner.click("link", "Business");
  await owner.type("Business name", "Corner Shop (SIMULATED)");
  await owner.click("button", "Create business");
  await owner.click("link", "^Corner Shop (SIMULATED)");
  await owner.click("button", "Use my verified receiving address");
  await owner.sees("Contract address");
  const businessHash = await owner.js<string>("location.hash");
  step("a business is made and takes its owner's verified account as the receiving address");

  const issue = async (title: string, amount: string, expiry?: string) => {
    await owner.goto(businessHash);
    await owner.click("link", "New invoice");
    await owner.type("Title", title);
    await owner.type("Amount", amount);
    if (expiry) await owner.select("Expires after", expiry);
    await owner.click("button", "Create and preview");
    await owner.sees("Check what will be signed");
    await owner.click("button", "Approve and issue with passkey");
    await owner.sees("Awaiting payment");
    const hash = await owner.js<string>("location.hash");
    await owner.click("button", "Create checkout link");
    const url = await until("the link", () => owner.js<string>(`document.querySelector(".link-url")?.textContent ?? ""`));
    assert.ok(url.startsWith(`${PAGE}#/checkout/`), url);
    return { id: hash.split("/").at(-1)!, hash, link: url.slice(PAGE.length), token: url.split("/").at(-1)! };
  };
  const first = await issue("Logo design", "12.5");
  const second = await issue("Posters", "3");
  const third = await issue("Sketches", "4");
  const fourth = await issue("Stickers", "1", "3600");
  step("four invoices are drafted, issued with the owner's passkey and given checkout links");

  await owner.goto(businessHash);
  await owner.select("Contact", payer.userId);
  await owner.click("button", "Give roles");
  await until("the role", async () => (await payer.call<{ businesses: unknown[] }>("GET", "/v1/businesses")).businesses.length === 1);
  for (const route of ["void", "links", "release-hold"]) {
    assert.equal((await payer.call<{ error: { code: string } }>("POST", `/v1/invoices/${first.id}/${route}`, {})).error.code, "ROLE_REQUIRED", route);
  }
  await payer.goto(first.hash);
  await payer.sees("Awaiting payment");
  assert.equal(await payer.has("button", "^Void invoice"), false);
  assert.equal(await payer.has("button", "Create checkout link"), false);
  step("a viewer reads the invoice and can neither void it, link it nor release its hold");

  // The payer opens the link signed out, signs in from it, and pays.
  await payer.click("button", "Your account");
  await payer.click("button", "Sign out");
  await payer.sees("Sign in with passkey");
  const stored = () => payer.js<string>("JSON.stringify([location.href, document.title, { ...sessionStorage }, { ...localStorage }])");
  await payer.goto(first.link);
  await payer.sees("What you are paying");
  await payer.click("link", "Sign in to pay with a Sync account");
  await payer.click("button", "Sign in with passkey");
  await payer.sees("Pay this invoice");
  await payer.click("button", "^Pay 12.5 XLM from your account");
  await payer.sees("Covered by your signature");
  assert.ok(!(await stored()).includes(first.token), "the token is kept nowhere");
  step("signed in from the link, back at the checkout, the token in no address, title or storage (390 px)");

  // The hold lapses before anything is approved. It is waited out, as a payer would: the two minutes really pass.
  const reference = async () => payer.js<string>(`document.querySelector(".pay-state")?.parentElement.textContent.match(/Reference ([0-9a-f]{64})/)?.[1] ?? ""`);
  const lapsed = await until("the payment's ID", reference);
  await sleep(125_000);
  await payer.sees("This payment ran out before it was approved.");
  // It was handed out to sign, so the ledger has to pass its last ledger before another is offered. Far past it, and
  // put back at once, because the fixture's account rules would not live that long.
  ledger.ledger += 500;
  await until("the hold released", async () => (await db.pool.query("SELECT released_at FROM invoice_attempts WHERE invoice_id = $1 AND attempt = 1", [first.id])).rows[0].released_at);
  await payer.sees("Start again");
  ledger.ledger -= 500;
  await payer.click("button", "Start again");
  await payer.click("button", "^Pay 12.5 XLM from your account");
  await payer.sees("Covered by your signature");
  assert.notEqual(await until("the new ID", reference), lapsed, "a new attempt has a new ID");
  step("the hold lapsed: nothing signed, started again as a new attempt with a new ID");

  const visitor = await open("Visitor", PAGE + first.link);
  await visitor.sees("It is held for at least another");
  assert.equal(await visitor.has("button", "Connect your testnet wallet"), false);
  step("somebody else opening the held link is told how long, and offered nothing to pay with");

  const sentBefore = ledger.sent.length;
  ledger.cost = { record: () => "332633", enforce: "900000" };
  await payer.click("button", "Approve with passkey");
  await payer.sees("The network fee rose.");
  assert.equal(ledger.sent.length, sentBefore, "nothing sent");
  ledger.cost = { record: () => "332633" };
  await payer.sees("A new price can be fetched once this one is over.");
  ledger.ledger += 40;
  await payer.click("button", "Get the new price");
  await payer.sees("Nothing is signed until you approve this new price.");
  await payer.click("button", "Approve with passkey");
  await payer.sees("The invoice reads paid and this payment is confirmed");
  assert.equal(ledger.sent.length, sentBefore + 1, "one transaction");
  ledger.cost = null;
  step("the fee rose: nothing sent, old and new price shown, approved again, paid once, with its receipt");

  await visitor.goto("#/checkout");
  await visitor.goto(first.link);
  await visitor.sees("This invoice has been paid");
  assert.equal(await visitor.has("button", "Connect your testnet wallet"), false);
  step("a second payer finds the link already paid, shown from the ledger receipt");

  await owner.goto(first.hash);
  await owner.sees("Payments that paid it");
  await owner.click("link", "Open receipt");
  await owner.sees("12.5 XLM");
  step("the business reads Paid and opens the receipt");

  // A guest with a wallet of their own.
  const guest = Keypair.random();
  await visitor.js(`window.simulatedGuest = ${JSON.stringify(guest.publicKey())}`);
  await visitor.goto(second.link);
  await visitor.sees("Pay with your own wallet");
  // The route from another chain is off on this server: nothing about it is shown.
  assert.equal((await visitor.text()).includes("another chain"), false);
  await visitor.click("button", "Connect your testnet wallet");
  await visitor.click("button", "Review paying 3 XLM");
  await visitor.sees("Check what your wallet will sign");
  await visitor.click("button", "Sign in your wallet");
  const unsigned = await until("the wallet's transaction", () => visitor.js<string>("window.toSign ?? ''"));
  const tx = TransactionBuilder.fromXdr(unsigned, TESTNET_PASSPHRASE) as Transaction;
  tx.sign(guest);
  await visitor.js(`window.signed = ${JSON.stringify(tx.toXdr())}`);
  await visitor.sees("What the ledger shows");
  await owner.goto(second.hash);
  await owner.sees("Payments that paid it");
  step("a guest pays from their own wallet, signs the checked transfer, and both sides read Paid (390 px)");

  // Money of the wrong amount.
  const memoed = (await owner.call<{ reference: string }>("GET", `/v1/invoices/${third.id}`)).reference;
  const sender = Keypair.random();
  const short = new TransactionBuilder(new Account(sender.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.bumpSequence({ bumpTo: "5" })).addMemo(Memo.hash(memoed)).setTimeout(60).build();
  const txHash = ledger.arrived(short, sender.publicKey(), account, 10_000_000n);
  await owner.call("POST", `/v1/invoices/${third.id}/attach`, { txHash });
  await owner.goto(third.hash);
  await owner.sees("Payments that need a look");
  await owner.sees("Awaiting payment");
  step("one XLM against a four XLM invoice does not pay it, and is listed for a decision");

  await owner.click("button", "^Void invoice");
  await owner.click("button", "Void it");
  await until("the invoice voided", async () => (await owner.call<{ status: string }>("GET", `/v1/invoices/${third.id}`)).status === "VOID");
  await visitor.goto(third.link);
  await visitor.sees("This invoice was voided by the business");
  assert.equal(await visitor.has("button", "Connect your testnet wallet"), false);
  step("cancelled: a voided invoice's link offers nothing to pay with");

  const altered = fourth.token.startsWith("A") ? "B" : "A";
  await visitor.goto(`#/checkout/${altered}${fourth.token.slice(1)}`);
  await visitor.sees("Not found");
  assert.equal(await visitor.has("button", "Connect your testnet wallet"), false);
  step("an altered link finds nothing");

  // Last, and not put back: the server's rate limits do not survive a clock that goes backwards.
  skew = 2 * 3600_000;
  await visitor.goto(fourth.link);
  await visitor.sees("This invoice has expired");
  assert.equal(await visitor.has("button", "Connect your testnet wallet"), false);
  step("expired: after its hour (the server's clock put forward) the link offers nothing to pay with");

  for (const { token } of [first, second, third, fourth]) assert.ok(!logs.includes(token), "no checkout token in the server's log");
  assert.deepEqual([owner.errors, payer.errors, visitor.errors], [[], [], []], "no page errors");
  console.log("PASS (simulated chain, emulated passkeys, simulated guest wallet)");
} finally {
  clearInterval(clock);
  clearInterval(worker);
  chrome?.kill();
  web?.kill();
  await app?.close().catch(() => {});
  await db.drop();
  await sleep(1000);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(0);
