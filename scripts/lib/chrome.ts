/**
 * Headless Chrome over its own protocol, for the scripts that drive the web app: find by role and accessible name, a
 * virtual authenticator for passkeys (EMULATOR), a lost request or answer, and several tabs pressing at one moment.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(what: string, probe: () => Promise<T> | T, seconds = 90): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(250)) {
    const found = await Promise.resolve().then(probe).catch(() => null);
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
    const found = [...document.querySelectorAll("label")].filter((l) => match(text(l))).map((l) => l.control).find((c) => c && visible(c));
    // A field with no label of its own is named by its aria-label.
    return found ?? [...document.querySelectorAll("input[aria-label], textarea[aria-label]")].find((e) => visible(e) && match(text(e))) ?? null;
  }
  return [...document.querySelectorAll(role === "button" ? "button, summary" : "a[href]")].filter(visible).find((e) => match(text(e))) ?? null;
}`;

type Send = (method: string, params?: object) => Promise<unknown>;
export interface Screen { width: number; height: number; deviceScaleFactor: number; mobile: boolean }

/**
 * A picture of what is on screen at a computer's and a phone's width, into SYNC_LOOK_DIR, and, for a named button,
 * whether it can be used: on screen, enabled, not covered and reached with the Tab key. Does nothing without that
 * variable. The window is put back as it was.
 */
export async function look(send: Send, js: <T>(e: string) => Promise<T>, restore: Screen, name: string, button?: string): Promise<void> {
  const dir = process.env.SYNC_LOOK_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const find = `[...document.querySelectorAll("button, a[href]")].find((e) => e.getClientRects().length && (e.getAttribute("aria-label") || e.textContent).replace(/\\s+/g, " ").trim() === ${JSON.stringify(button ?? "")})`;
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 900 });
    await sleep(1500);
    let said = "";
    if (button) {
      const seen = await js<string>(`(() => { const e = ${find}; if (!e) return "not found"; e.scrollIntoView({ block: "center", inline: "nearest" });
        const r = e.getBoundingClientRect(), top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const inside = r.x >= 0 && r.right <= innerWidth && r.y >= 0 && r.bottom <= innerHeight && getComputedStyle(e).visibility !== "hidden";
        document.activeElement?.blur();
        return [inside ? "visible" : "OFF SCREEN", e.disabled ? "DISABLED" : "enabled", top === e || e.contains(top) ? "uncovered" : "COVERED by " + top?.tagName, Math.round(r.width) + "x" + Math.round(r.height)].join(", "); })()`);
      let tabs = 0;
      if (seen !== "not found") {
        for (let i = 1; i <= 250 && !tabs; i++) {
          for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
          if (await js<boolean>(`document.activeElement === ${find}`)) tabs = i;
        }
      }
      said = `"${button}" ${seen}, ${tabs ? `reached after ${tabs} Tab presses` : "NOT REACHED BY TAB"}`;
    }
    const wide = await js<number>("document.documentElement.scrollWidth");
    const { data } = await send("Page.captureScreenshot", { format: "png" }) as { data: string };
    writeFileSync(join(dir, `${name}-${width}.png`), Buffer.from(data, "base64"));
    console.log(`LOOK    ${name}-${width}.png ${said}${wide > width ? ` PAGE IS ${wide} WIDE` : ""}`);
  }
  await send("Emulation.setDeviceMetricsOverride", restore);
  await sleep(800);
}

export interface Credential { credentialId: string; privateKey: string; userHandle?: string; rpId?: string; isResidentCredential: boolean; signCount: number }
type Message = { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string }; params?: Record<string, unknown> };
/** Every use of a passkey starts above the last one, as the counter of one authenticator would. */
let signCount = 1000;

export class Cdp {
  private id = 0;
  private readonly waiting = new Map<number, (m: Message) => void>();
  readonly events: ((m: Message) => void)[] = [];
  private readonly ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => {
      const m = JSON.parse(String(event.data)) as Message;
      if (m.id !== undefined) this.waiting.get(m.id)?.(m);
      else for (const listen of this.events) listen(m);
    };
  }
  static async open(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise((done, fail) => { ws.onopen = done; ws.onerror = fail; });
    return new Cdp(ws);
  }
  send(method: string, params: object = {}): Promise<Record<string, unknown>> {
    return new Promise((done, fail) => {
      const id = ++this.id;
      this.waiting.set(id, (m) => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result!)));
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

export class Tab {
  private authenticator = "";
  private losing: { path: string; stage: "Request" | "Response" } | null = null;
  private altering: ((m: Message) => void) | null = null;
  /** True once the request asked to be lost has been. */
  get lost(): boolean { return this.losing === null; }
  /** Every address the page asked for. */
  readonly requested: string[] = [];
  private readonly cdp: Cdp;
  readonly name: string;
  readonly targetId: string;
  constructor(cdp: Cdp, name: string, targetId: string) {
    this.cdp = cdp;
    this.name = name;
    this.targetId = targetId;
    cdp.events.push((m) => {
      const p = m.params as { requestId: string; request: { url: string } };
      if (m.method === "Network.requestWillBeSent") this.requested.push(p.request.url);
      if (m.method !== "Fetch.requestPaused" || this.altering) return;
      const lose = !!this.losing && new URL(p.request.url).pathname.endsWith(this.losing.path);
      if (lose) this.losing = null;
      cdp.send(lose ? "Fetch.failRequest" : "Fetch.continueRequest", { requestId: p.requestId, ...(lose ? { errorReason: "ConnectionReset" } : {}) }).catch(() => {});
    });
  }
  async start(): Promise<void> {
    for (const domain of ["Page", "Runtime", "Network"]) await this.cdp.send(`${domain}.enable`);
    // Two tabs are both "in front": a passkey is only asked of a focused page.
    await this.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await this.cdp.send("WebAuthn.enable");
    this.authenticator = (await this.cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })).authenticatorId as string;
  }
  async passkey(): Promise<Credential> {
    const { credentials } = await this.cdp.send("WebAuthn.getCredentials", { authenticatorId: this.authenticator }) as unknown as { credentials: Credential[] };
    return credentials[0]!;
  }
  /** Gives this tab the member's passkey, as a synced one would be on another device. */
  async arm(master: Credential): Promise<void> {
    signCount += 1000;
    await this.cdp.send("WebAuthn.clearCredentials", { authenticatorId: this.authenticator });
    await this.cdp.send("WebAuthn.addCredential", { authenticatorId: this.authenticator, credential: { ...master, signCount } });
  }
  private screen: Screen = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
  /** See `look` above. */
  look(name: string, button?: string): Promise<void> {
    return look((m, p) => this.cdp.send(m, p), (e) => this.js(e), this.screen, name, button);
  }
  /** A window of a phone's size, drawn as a phone draws it. This is not a phone. */
  async phone(width = 390, height = 844): Promise<void> {
    await this.cdp.send("Emulation.setDeviceMetricsOverride", this.screen = { width, height, deviceScaleFactor: 1, mobile: true });
  }
  async desktop(width = 1280, height = 900): Promise<void> {
    await this.cdp.send("Emulation.setDeviceMetricsOverride", this.screen = { width, height, deviceScaleFactor: 1, mobile: false });
  }
  /** What the window shows, as a small JPEG, with the given heading or text scrolled to the top first. */
  async shot(file: string, at?: string): Promise<{ scrollWidth: number; width: number }> {
    if (at) await this.js(`[...document.querySelectorAll("h1, h2, h3, summary, strong")].find((e) => e.textContent.includes(${JSON.stringify(at)}))?.scrollIntoView({ block: "start" })`);
    await sleep(600);
    const { data } = await this.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 55 }) as unknown as { data: string };
    writeFileSync(file, Buffer.from(data, "base64"));
    return this.js(`({ scrollWidth: document.documentElement.scrollWidth, width: window.innerWidth })`);
  }
  /** Chooses the option of a labelled list whose words contain these. */
  async select(label: string, option: string): Promise<void> {
    await until(`"${option}" in "${label}"`, () => this.js<boolean>(`(() => { const e = (${FIND})("field", ${JSON.stringify(label)}); const o = e && [...e.options].find((o) => o.textContent.includes(${JSON.stringify(option)})); if (!o) return false;
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(e, o.value); e.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`));
  }
  /**
   * Stands in for the Freighter (Varial) browser extension, whose messages it answers, with a key held by the script:
   * a software wallet (EMULATOR), no extension and no person's confirmation. To be called before the page is loaded.
   */
  async wallet(sign: { address: string; passphrase: string; message: (m: string) => string; transaction: (xdr: string) => string }): Promise<string[]> {
    const asked: string[] = [];
    this.cdp.events.push((m) => {
      if (m.method !== "Runtime.bindingCalled" || (m.params as { name: string }).name !== "walletEmulator") return;
      const request = JSON.parse((m.params as { payload: string }).payload) as { type: string; messageId: number; blob?: string; transactionXdr?: string };
      asked.push(request.type);
      const answer: Record<string, unknown> =
        request.type === "REQUEST_ACCESS" || request.type === "REQUEST_PUBLIC_KEY" ? { publicKey: sign.address }
          : request.type === "REQUEST_NETWORK_DETAILS" ? { networkDetails: { network: "TESTNET", networkPassphrase: sign.passphrase } }
          : request.type === "REQUEST_ALLOWED_STATUS" || request.type === "SET_ALLOWED_STATUS" ? { isAllowed: true }
          : request.type === "REQUEST_CONNECTION_STATUS" ? { isConnected: true }
          : request.type === "SUBMIT_BLOB" ? { signedBlob: sign.message(request.blob!), signerAddress: sign.address }
          : request.type === "SUBMIT_TRANSACTION" ? { signedTransaction: sign.transaction(request.transactionXdr!), signerAddress: sign.address }
          : { apiError: { code: -4, message: "not supported by this emulator" } };
      const data = JSON.stringify({ source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: request.messageId, ...answer });
      void this.js(`window.postMessage(${data}, location.origin)`).catch(() => {});
    });
    await this.cdp.send("Runtime.addBinding", { name: "walletEmulator" });
    await this.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.freighter = true; addEventListener("message", (e) => { if (e.data?.source === "FREIGHTER_EXTERNAL_MSG_REQUEST") window.walletEmulator(JSON.stringify(e.data)); });` });
    return asked;
  }
  /** Every answer to a request ending like this has one piece of its text replaced, as a tampering server would. */
  async alter(pattern: string, change: (body: string) => string): Promise<() => Promise<number>> {
    let altered = 0;
    const listen = (m: Message) => {
      if (m.method !== "Fetch.requestPaused") return;
      const p = m.params as { requestId: string; responseStatusCode?: number; responseHeaders?: object[] };
      void (async () => {
        const got = await this.cdp.send("Fetch.getResponseBody", { requestId: p.requestId }) as unknown as { body: string; base64Encoded: boolean };
        const text = got.base64Encoded ? Buffer.from(got.body, "base64").toString("utf8") : got.body;
        const next = change(text);
        if (next !== text) altered++;
        await this.cdp.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: p.responseStatusCode!, responseHeaders: p.responseHeaders, body: Buffer.from(next).toString("base64") });
      })().catch(() => {});
    };
    this.altering = listen;
    this.cdp.events.push(listen);
    await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: pattern, requestStage: "Response" }] });
    return async () => {
      await this.cdp.send("Fetch.disable");
      this.cdp.events.splice(this.cdp.events.indexOf(listen), 1);
      this.altering = null;
      return altered;
    };
  }
  async js<T>(expression: string, userGesture = false): Promise<T> {
    const r = await this.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture }) as unknown as { result: { value: T }; exceptionDetails?: unknown };
    if (r.exceptionDetails) throw new Error(`page: ${JSON.stringify(r.exceptionDetails).slice(0, 600)}`);
    return r.result.value;
  }
  text = (): Promise<string> => this.js<string>("document.body.innerText");
  async sees(wanted: string | RegExp, seconds = 90): Promise<string> {
    try {
      return await until(`"${wanted}"`, async () => { const t = await this.text(); return (typeof wanted === "string" ? t.includes(wanted) : wanted.test(t)) ? t : null; }, seconds);
    } catch (error) {
      throw new Error(`${this.name}: ${(error as Error).message}\n--- screen ---\n${(await this.text()).slice(0, 2000)}`);
    }
  }
  has = (role: string, name: string): Promise<boolean> => this.js<boolean>(`(() => { const e = (${FIND})(${JSON.stringify(role)}, ${JSON.stringify(name)}); return !!e && !e.disabled; })()`);
  async ready(role: string, name: string): Promise<void> {
    try {
      await until(`${role} "${name}"`, () => this.has(role, name));
    } catch (error) {
      throw new Error(`${this.name}: ${(error as Error).message}\n--- screen ---\n${(await this.text()).slice(0, 2000)}`);
    }
  }
  async click(role: string, name: string): Promise<void> {
    await this.ready(role, name);
    await this.js(`(${FIND})(${JSON.stringify(role)}, ${JSON.stringify(name)}).click()`);
  }
  /** Presses at a given moment, so that several tabs press together. Answers when it did. */
  pressAt(at: number, name: string): Promise<number> {
    return this.js<number>(`new Promise((done) => setTimeout(() => { const e = (${FIND})("button", ${JSON.stringify(name)}); if (!e || e.disabled) return done(0); e.click(); done(Date.now()); }, ${at} - Date.now()))`);
  }
  async type(label: string, value: string): Promise<void> {
    await until(`field "${label}"`, () => this.js<boolean>(`(() => { const e = (${FIND})("field", ${JSON.stringify(label)}); if (!e) return false; e.focus(); e.select?.(); return true; })()`));
    await this.cdp.send("Input.insertText", { text: value });
  }
  async goto(url: string): Promise<void> {
    await this.cdp.send("Page.navigate", { url });
    await sleep(400);
  }
  async reload(): Promise<void> {
    await this.cdp.send("Page.reload");
    await sleep(500);
  }
  hash = (): Promise<string> => this.js<string>("location.hash");
  /** A request of the app made from this page, for the steps no screen is needed for. */
  async api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const answer = await this.js<{ status: number; body: unknown }>(`fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: ${method === "GET" ? "{}" : `{ "content-type": "application/json", "idempotency-key": crypto.randomUUID() }`}${method === "GET" ? "" : `, body: ${JSON.stringify(JSON.stringify(body ?? {}))}`} }).then(async (r) => ({ status: r.status, body: await r.json() }))`);
    if (answer.status !== 200) throw new Error(`${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  }
  /** Signs a challenge with whatever passkey this page holds, on whatever origin it is on. */
  sign(challenge: string, credentialId: string): Promise<{ credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }> {
    return this.js(`(async () => {
      const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
      const got = await navigator.credentials.get({ publicKey: { rpId: "localhost", challenge: bytes(${JSON.stringify(challenge)}), userVerification: "required", allowCredentials: [{ type: "public-key", id: bytes(${JSON.stringify(credentialId)}) }] } });
      return { credentialId: text(got.rawId), authenticatorData: text(got.response.authenticatorData), clientDataJSON: text(got.response.clientDataJSON), signature: text(got.response.signature) };
    })()`);
  }
  /** From now on the next request ending like this is lost: before the server has it, or only its answer. */
  async lose(path: string, stage: "Request" | "Response", pattern = "*/v1/payment-intents/*"): Promise<void> {
    this.losing = { path, stage };
    await this.cdp.send("Fetch.disable");
    await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: pattern, requestStage: stage }] });
  }
  cookie = async (): Promise<string> => {
    const { cookies } = await this.cdp.send("Network.getCookies", { urls: [await this.js<string>("location.origin")] }) as unknown as { cookies: { name: string; value: string }[] };
    return cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  };
}

export class Browser {
  private readonly cdp: Cdp;
  private readonly port: string;
  readonly name: string;
  private constructor(cdp: Cdp, port: string, name: string) { this.cdp = cdp; this.port = port; this.name = name; }
  static async launch(name: string, cleanup: (() => void)[]): Promise<Browser> {
    const profile = mkdtempSync(join(tmpdir(), "sync-resume-"));
    const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"], { stdio: "ignore" });
    process.once("exit", () => { chrome.kill(); });
    // Run last to first: Chrome is stopped and gone before its profile is removed.
    const gone = new Promise((done) => chrome.once("exit", done));
    cleanup.push(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }), async () => { chrome.kill(); await gone; });
    await until("Chrome", () => existsSync(join(profile, "DevToolsActivePort")));
    await sleep(400);
    const [port, path] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
    return new Browser(await Cdp.open(`ws://127.0.0.1:${port}${path}`), port!, name);
  }
  private async attach(targetId: string, name: string): Promise<Tab> {
    const tab = new Tab(await Cdp.open(`ws://127.0.0.1:${this.port}/devtools/page/${targetId}`), name, targetId);
    await tab.start();
    return tab;
  }
  /** A new tab of this browser's one profile, or of a new profile. It has no tab storage. */
  async tab(name: string, newProfile = false): Promise<Tab> {
    const context = newProfile ? { browserContextId: (await this.cdp.send("Target.createBrowserContext")).browserContextId } : {};
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank", ...context });
    return this.attach(targetId as string, name);
  }
  /** The browser's "duplicate tab": the new one starts with a copy of this tab's storage. */
  async duplicate(of: Tab, name: string): Promise<Tab> {
    const pages = async () => ((await this.cdp.send("Target.getTargets")).targetInfos as { targetId: string; type: string }[]).filter((t) => t.type === "page").map((t) => t.targetId);
    const before = new Set(await pages());
    await of.js("void window.open(location.href)", true);
    const targetId = await until("the duplicated tab", async () => (await pages()).find((id) => !before.has(id)));
    const tab = await this.attach(targetId, name);
    await tab.reload();
    return tab;
  }
}
