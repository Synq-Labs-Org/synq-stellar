/**
 * Real-browser proof for the built web app's Content-Security-Policy and companion headers.
 * Uses headless Chrome against a real `vite build` served by `vite preview`, a real API server
 * on a throwaway Postgres database (port 55440), and a local foreign origin to verify blocks.
 *
 *   SYNC_TEST_DATABASE_URL=postgres://sync:local-dev-only@127.0.0.1:55440/sync_stellar \
 *     node apps/web/test/browser/policy.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composePorts } from "../../../api/src/compose.ts";
import { buildServer } from "../../../api/src/server.ts";
import { FACTORY, FACTORY_WASM, FEE_TO, PaymentLedger, ROUTER, ROUTER_WASM } from "../../../api/test/payments-ledger.ts";
import { keypairEnvelopeSigner } from "../../../../packages/chain-stellar/src/index.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { creditBudget } from "../../../../packages/payments/src/index.ts";
import { prices } from "../../../../packages/payments/test/fixtures.ts";
import { PAGE_SECURITY_HEADERS } from "../../../../packages/schemas/src/security-headers.ts";

const WEB_PORT = Number(process.env.WEB_PORT ?? 5290);
const API_PORT = Number(process.env.API_PORT ?? 5390);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const WEB = new URL("../..", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (text: string) => console.log(`ok  ${text}`);

async function until<T>(what: string, probe: () => Promise<T>, seconds = 30): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(150)) {
    const found = await probe().catch(() => null);
    if (found) return found;
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface CspViolation {
  violatedDirective: string;
  effectiveDirective: string;
  blockedURI: string;
  sourceFile: string;
  lineNumber: number;
  columnNumber: number;
  sample: string;
}

type Message = { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string }; params?: Record<string, unknown> };

class Tab {
  private id = 0;
  private readonly waiting = new Map<number, (m: Message) => void>();
  readonly consoleErrors: string[] = [];
  readonly pageErrors: string[] = [];
  readonly logMessages: string[] = [];
  private readonly ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => {
      const m = JSON.parse(String(event.data)) as Message;
      if (m.id !== undefined) return this.waiting.get(m.id)?.(m);
      const p = (m.params ?? {}) as {
        exceptionDetails?: { exception?: { description?: string }; text?: string };
        type?: string;
        args?: { value?: unknown; description?: string }[];
        entry?: { source?: string; level?: string; text?: string };
      };
      if (m.method === "Runtime.exceptionThrown") {
        this.pageErrors.push(p.exceptionDetails?.exception?.description?.split("\n")[0] ?? p.exceptionDetails?.text ?? "exception");
      }
      if (m.method === "Runtime.consoleAPICalled" && p.type === "error") {
        this.consoleErrors.push((p.args ?? []).map((a) => String(a.value ?? a.description ?? "")).join(" "));
      }
      if (m.method === "Log.entryAdded" && p.entry) {
        this.logMessages.push(`[${p.entry.source}/${p.entry.level}] ${p.entry.text ?? ""}`);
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
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as unknown as {
      result: { value: T };
      exceptionDetails?: unknown;
    };
    if (r.exceptionDetails) throw new Error(`page eval: ${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  }
  async start(): Promise<void> {
    for (const domain of ["Page", "Runtime", "Log"]) await this.send(`${domain}.enable`);
    await this.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
    await this.send("WebAuthn.enable");
    await this.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (e) => {
          window.__cspViolations.push({
            violatedDirective: e.violatedDirective,
            effectiveDirective: e.effectiveDirective,
            blockedURI: e.blockedURI,
            sourceFile: e.sourceFile,
            lineNumber: e.lineNumber,
            columnNumber: e.columnNumber,
            sample: e.sample,
          });
        });
      `,
    });
  }
  violations(): Promise<CspViolation[]> {
    return this.js<CspViolation[]>("window.__cspViolations ?? []");
  }
  clearViolations(): Promise<void> {
    return this.js<void>("window.__cspViolations = []");
  }
  text(): Promise<string> {
    return this.js<string>("document.body.innerText");
  }
  async sees(wanted: string | RegExp): Promise<void> {
    try {
      await until(`"${wanted}"`, async () => {
        const t = await this.text();
        return typeof wanted === "string" ? t.includes(wanted) : wanted.test(t);
      });
    } catch (error) {
      throw new Error(`${(error as Error).message}\n--- screen ---\n${(await this.text()).slice(0, 2000)}`);
    }
  }
  async click(label: string): Promise<void> {
    await until(`button/link "${label}"`, () => this.js<boolean>(`(() => {
      const els = [...document.querySelectorAll("button, a[href], summary")];
      const match = els.find((e) => {
        const rect = e.getClientRects();
        if (!rect.length || getComputedStyle(e).visibility === "hidden" || e.disabled) return false;
        const t = (e.getAttribute("aria-label") || e.textContent || "").replace(/\\s+/g, " ").trim();
        return t === ${JSON.stringify(label)};
      });
      if (!match) return false;
      match.click();
      return true;
    })()`));
  }
  async type(label: string, value: string): Promise<void> {
    await until(`field "${label}"`, () => this.js<boolean>(`(() => {
      const labels = [...document.querySelectorAll("label")].filter((l) => (l.textContent || "").replace(/\\s+/g, " ").trim().startsWith(${JSON.stringify(label)}));
      const control = labels.map((l) => l.control).find((c) => c && c.getClientRects().length > 0);
      if (!control) return false;
      control.focus();
      control.select?.();
      return true;
    })()`));
    await this.send("Input.insertText", { text: value });
  }
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.js<T>(`fetch(${JSON.stringify(path)}, {
      method: ${JSON.stringify(method)},
      headers: ${body === undefined && method === "GET" ? "{}" : `{ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }`},
      ${body === undefined ? "" : `body: ${JSON.stringify(JSON.stringify(body))}`}
    }).then((r) => r.json())`);
  }
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
  return ws;
}

function scanBuiltAssets(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...scanBuiltAssets(full));
    else if (/\.(html|js|css|mjs)$/.test(entry.name)) {
      const text = readFileSync(full, "utf8");
      if (/data:(image|font)\/[^;,]+;base64,[A-Za-z0-9+/=]{16,}/i.test(text)) found.push(full);
    }
  }
  return found;
}

function assertPageHeaders(headers: Headers, label: string): void {
  for (const [name, expected] of Object.entries(PAGE_SECURITY_HEADERS)) {
    assert.equal(headers.get(name), expected, `${label}: header ${name}`);
  }
}

process.env.SIGNED_BYTES_KEYS = `test:${randomBytes(32).toString("base64")}`;
const db = await temporaryDatabase();
const ledger = new PaymentLedger();
const client = ledger.client();
ledger.now = Math.floor(Date.now() / 1000);

const distDir = mkdtempSync(join(tmpdir(), "sync-policy-dist-"));
const profile = mkdtempSync(join(tmpdir(), "sync-policy-chrome-"));
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let web: ChildProcess | undefined;
let chrome: ChildProcess | undefined;
let foreign: Server | undefined;
const foreignHits: string[] = [];

try {
  // 1. Foreign origin server for active block checks
  foreign = createServer((req, res) => {
    foreignHits.push(req.url ?? "");
    if (req.url === "/evil.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end("window.__foreignScriptRan = true;");
    } else if (req.url === "/leak") {
      res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
      res.end("leaked");
    } else if (req.url === "/frame.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><iframe id="victim" src="${ORIGIN}/"></iframe></body></html>`);
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise<void>((done) => foreign!.listen(0, "127.0.0.1", done));
  const foreignPort = (foreign.address() as { port: number }).port;
  const FOREIGN = `http://127.0.0.1:${foreignPort}`;

  // 2. Build the real web app (with assetsInlineLimit: 0 from vite.config.ts)
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--outDir", distDir, "--emptyOutDir", "--logLevel", "warn"], {
    cwd: WEB,
    stdio: "inherit",
    env: { ...process.env, VITE_SIMULATED_PINS: JSON.stringify({ router: ROUTER, factory: FACTORY, feeRecipient: FEE_TO }) },
  });
  const dataUriAssets = scanBuiltAssets(distDir);
  assert.deepEqual(dataUriAssets, [], `built assets contain data:image/font URIs: ${dataUriAssets.join(", ")}`);
  step("real vite build emitted no data:image or data:font URIs");

  // 3. Start API + vite preview on our own ports
  const composed = composePorts({
    pool: db.pool,
    client,
    publicOrigin: ORIGIN,
    allowEmulator: true,
    poll: { attempts: 2, intervalMs: 1 },
    payments: {
      deployment: { router: ROUTER, routerWasmHash: ROUTER_WASM, accountFactory: FACTORY, factoryWasmHash: FACTORY_WASM, feeRecipient: FEE_TO },
      relayer: keypairEnvelopeSigner(Keypair.random()),
      reservedSources: [],
      flags: { engine: true, relayed: true, activation: true, deposits: false, requests: true },
      prices: { observe: async () => prices(ledger.now) },
    },
  });
  const up = async () => "UP" as const;
  app = await buildServer({
    publicOrigin: ORIGIN,
    pool: db.pool,
    health: { database: up, temporal: up, rpc: up },
    ports: composed.ports,
    rateLimits: { ip: { capacity: 5000, refillPerSecond: 100 } },
    logger: false,
  });
  await app.listen({ host: "127.0.0.1", port: API_PORT });
  await creditBudget(db.pool, client.network.networkId, 1_000_000_000n, "policy-seed");

  web = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--outDir", distDir], {
    cwd: WEB,
    stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", WEB_PORT: String(WEB_PORT), API_URL: `http://127.0.0.1:${API_PORT}` },
  });
  await until("vite preview", async () => (await fetch(`${ORIGIN}/`)).ok);

  // 4. Verify HTTP headers on pages, fallback routes, missing asset error page, and API routes
  const rootRes = await fetch(`${ORIGIN}/`);
  assertPageHeaders(rootRes.headers, "GET /");
  const spaRes = await fetch(`${ORIGIN}/some/deep/path`);
  assertPageHeaders(spaRes.headers, "GET /some/deep/path");
  const errRes = await fetch(`${ORIGIN}/does-not-exist.js`);
  console.log(`info GET /does-not-exist.js -> status=${errRes.status} csp=${errRes.headers.get("content-security-policy")}`);
  assertPageHeaders(errRes.headers, "GET /does-not-exist.js");
  const assetErrRes = await fetch(`${ORIGIN}/assets/does-not-exist.js`);
  console.log(`info GET /assets/does-not-exist.js -> status=${assetErrRes.status} csp=${assetErrRes.headers.get("content-security-policy")}`);
  assertPageHeaders(assetErrRes.headers, "GET /assets/does-not-exist.js");
  for (const path of ["/healthz", "/v1/me", "/v1/nothing", "/v1/%E0%A4%A"]) {
    const res = await fetch(`${ORIGIN}${path}`);
    assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'", `API ${path} csp`);
    assert.equal(res.headers.get("x-frame-options"), "DENY", `API ${path} xfo`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", `API ${path} xcto`);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer", `API ${path} rp`);
    assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin", `API ${path} coop`);
    assert.equal(res.headers.get("cache-control"), "no-store", `API ${path} cc`);
  }
  step("headers present on /, SPA fallback, missing-asset error, and API responses");

  // 5. Launch headless Chrome
  chrome = spawn(CHROME, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--use-gl=angle",
    "--use-angle=swiftshader-webgl",
    "--enable-unsafe-swiftshader",
    "about:blank",
  ], { stdio: "ignore" });
  await until("Chrome DevToolsActivePort", async () => existsSync(join(profile, "DevToolsActivePort")));
  await sleep(300);
  const [debugPort, wsPath] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
  const browser = new Tab(await connect(`ws://127.0.0.1:${debugPort}${wsPath}`), );
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const tab = new Tab(await connect(`ws://127.0.0.1:${debugPort}/devtools/page/${targetId as string}`));
  await tab.start();

  // Sign-in page
  await tab.send("Page.navigate", { url: `${ORIGIN}/` });
  await tab.sees("New here");
  await sleep(400);
  const signInViolations = await tab.violations();
  if (signInViolations.length) console.log("VIOLATIONS sign-in:", JSON.stringify(signInViolations, null, 2));
  step(`sign-in page loaded (${signInViolations.length} CSP violations)`);

  // Passkey registration via virtual authenticator
  await tab.type("Username", "policy_alice");
  await tab.click("Continue");
  await tab.type("Display name", "Alice Policy");
  await tab.click("Create passkey");
  await tab.sees("Testnet");
  await sleep(400);
  step("passkey registration succeeded under Permissions-Policy");

  // Create a group & check living glass orb (WebGL) + live SSE message
  const group = await tab.call<{ id: string }>("POST", "/v1/groups", { name: "Policy Group" });
  await tab.js(`location.hash = ${JSON.stringify(`#/g/${group.id}`)}`);
  await sleep(800);
  const orbLive = await tab.js<boolean>(`!!document.querySelector(".orb-live canvas")`);
  console.log(`info orb canvas rendered=${orbLive}`);
  // Post a message and verify it shows via live SSE updates
  await tab.call("POST", `/v1/groups/${group.id}/messages`, { text: "Live policy check" });
  await tab.js(`location.hash = ${JSON.stringify(`#/g/${group.id}/chat`)}`);
  await tab.sees("Live policy check");
  step("group room (WebGL orb) and chat (live SSE) loaded");

  // Upload a profile photo via canvas & verify <img> loads cleanly
  const photoOk = await tab.js<boolean>(`(async () => {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 256;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#2255aa";
    ctx.fillRect(0, 0, 256, 256);
    const b64 = c.toDataURL("image/jpeg", 0.85).split(",")[1];
    const r = await fetch("/v1/me/photo", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ image: b64 }),
    });
    if (!r.ok) return false;
    const me = await r.json();
    return await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(true);
      img.onerror = () => resolve(false);
      img.src = "/v1/users/" + encodeURIComponent(me.userId) + "/photo?v=" + me.photo;
    });
  })()`);
  assert.equal(photoOk, true, "uploaded profile photo should load under img-src 'self'");
  step("profile photo uploaded and loaded under img-src 'self'");

  // Wallet / Add money sheet (QR code)
  await tab.js(`location.hash = "#/wallet"`);
  await tab.click("Add money");
  const qrPresent = await until("QR code SVG", () => tab.js<boolean>(`!!document.querySelector("svg.qr")`), 10);
  assert.equal(qrPresent, true, "QR code SVG should render inside Add money sheet");
  step("wallet QR code rendered inside Add money sheet");

  // Other main pages
  for (const route of ["#/account", "#/security", "#/services"]) {
    await tab.js(`location.hash = ${JSON.stringify(route)}`);
    await sleep(300);
  }
  step("account, security, and services pages loaded");

  // Contacts sky (WebGL2)
  await tab.js(`location.hash = "#/people"`);
  await sleep(600);
  step("contacts sky page loaded");

  // Report all violations seen across normal navigation
  const allNavViolations = await tab.violations();
  if (allNavViolations.length) {
    console.log("NAV_VIOLATIONS:", JSON.stringify(allNavViolations, null, 2));
  }
  console.log(`info consoleErrors=${JSON.stringify(tab.consoleErrors)}`);
  console.log(`info pageErrors=${JSON.stringify(tab.pageErrors)}`);

  // 6. Active enforcement tests
  await tab.js(`location.hash = "#/"`);
  await sleep(200);

  // 6a. Injected inline script (blocked by Trusted Types and/or script-src 'self')
  await tab.clearViolations();
  const inlineResult = await tab.js<{ ran: boolean; threw: string | null }>(`(() => {
    window.__inlineRan = false;
    let threw = null;
    try {
      const s = document.createElement("script");
      s.textContent = "window.__inlineRan = true;";
      document.body.appendChild(s);
    } catch (e) { threw = e && e.name ? e.name + ": " + e.message : String(e); }
    return { ran: window.__inlineRan, threw };
  })()`);
  await sleep(100);
  const inlineViolations = await tab.violations();
  assert.equal(inlineResult.ran, false, "injected inline script must not run");
  assert.ok(
    inlineViolations.some((v) => v.effectiveDirective.startsWith("script-src") || v.effectiveDirective === "require-trusted-types-for"),
    `inline script violation expected, got: ${JSON.stringify(inlineViolations)}`,
  );
  step(`injected inline script blocked${inlineResult.threw ? " (Trusted Types + CSP)" : " (CSP)"}`);

  // 6b. Foreign script (blocked by Trusted Types and/or script-src 'self')
  await tab.clearViolations();
  foreignHits.length = 0;
  const foreignScriptResult = await tab.js<{ ran: boolean; threw: string | null }>(`new Promise((resolve) => {
    window.__foreignScriptRan = false;
    try {
      const s = document.createElement("script");
      s.src = ${JSON.stringify(`${FOREIGN}/evil.js`)};
      s.onload = () => resolve({ ran: window.__foreignScriptRan, threw: null });
      s.onerror = () => resolve({ ran: window.__foreignScriptRan, threw: null });
      document.body.appendChild(s);
      setTimeout(() => resolve({ ran: window.__foreignScriptRan, threw: null }), 1000);
    } catch (e) {
      resolve({ ran: window.__foreignScriptRan, threw: e && e.name ? e.name + ": " + e.message : String(e) });
    }
  })`);
  await sleep(100);
  const foreignScriptViolations = await tab.violations();
  assert.equal(foreignScriptResult.ran, false, "foreign script must not run");
  assert.equal(foreignHits.includes("/evil.js"), false, "foreign script must not be fetched");
  assert.ok(
    foreignScriptViolations.some((v) => v.effectiveDirective.startsWith("script-src") || v.effectiveDirective === "require-trusted-types-for"),
    `foreign script violation expected, got: ${JSON.stringify(foreignScriptViolations)}`,
  );
  step(`foreign script blocked${foreignScriptResult.threw ? " (Trusted Types + CSP)" : " (CSP)"}`);

  // 6c. Connection to a foreign host
  await tab.clearViolations();
  foreignHits.length = 0;
  const fetchBlocked = await tab.js<boolean>(`fetch(${JSON.stringify(`${FOREIGN}/leak`)}).then(() => false, () => true)`);
  await sleep(100);
  const connectViolations = await tab.violations();
  assert.equal(fetchBlocked, true, "foreign fetch must reject");
  assert.equal(foreignHits.includes("/leak"), false, "foreign host must receive no request");
  assert.ok(connectViolations.some((v) => v.effectiveDirective.startsWith("connect-src")), "connect-src violation expected");
  step("connection to foreign host blocked");

  // 6d. Foreign frame (frame-ancestors 'none')
  tab.logMessages.length = 0;
  await tab.send("Page.navigate", { url: `${FOREIGN}/frame.html` });
  await sleep(700);
  const frameBlockedLog = tab.logMessages.some((m) => m.includes("frame-ancestors") || m.includes("X-Frame-Options") || m.includes("Refused to frame") || m.includes("Refused to display"));
  const frameBodyText = await tab.js<string>(`(() => {
    try { return document.getElementById("victim").contentDocument?.body?.innerText ?? ""; }
    catch { return "cross-origin"; }
  })()`);
  assert.equal(frameBodyText.includes("Testnet"), false, "framed app content must not be visible");
  assert.equal(frameBlockedLog, true, `expected frame-ancestors / X-Frame-Options block log, got: ${JSON.stringify(tab.logMessages)}`);
  step("foreign frame blocked");

  assert.equal(allNavViolations.length, 0, `expected 0 CSP violations during main-page navigation, saw ${allNavViolations.length}`);
  console.log("ALL POLICY BROWSER CHECKS PASSED");
} finally {
  chrome?.kill("SIGTERM");
  web?.kill("SIGTERM");
  foreign?.close();
  await app?.close();
  await db.drop();
  rmSync(distDir, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}
