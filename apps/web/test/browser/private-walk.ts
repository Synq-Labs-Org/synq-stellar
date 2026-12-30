/**
 * Walks the private money screens of a RUNNING `pnpm demo` in headless Chrome, as two made-up people with software
 * passkeys: sign-up by emailed code, contacts, turning it on, putting in, paying, taking out, swapping, lending and
 * back, forgetting and restoring. It presses real buttons, so it SENDS test-network transactions through the demo's
 * server. Hand-run only, and only against a demo on this computer. Test money.
 *
 *   node apps/web/test/browser/private-walk.ts
 *
 * ORIGIN (http://localhost:5350) and MAILBOX (http://127.0.0.1:8871) name the demo. WIDTH and HEIGHT set the window
 * (1440 x 900; try 390 x 844). PICTURES=<folder> keeps a picture of each step, and FILM=<folder> a film of each person, with motion on. No word of a recovery code is printed.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { BrowserContext, Page } from "playwright";

const ORIGIN = process.env.ORIGIN ?? "http://localhost:5350";
const MAILBOX = process.env.MAILBOX ?? "http://127.0.0.1:8871";
const local = (url: string) => ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
if (!local(ORIGIN) || !local(MAILBOX)) throw new Error("this walk runs only against a demo on this computer");
const VIEWPORT = { width: Number(process.env.WIDTH ?? 1440), height: Number(process.env.HEIGHT ?? 900) };
const PICTURES = process.env.PICTURES;
if (PICTURES) mkdirSync(PICTURES, { recursive: true });
const { chromium } = createRequire(new URL("../../package.json", import.meta.url))("playwright") as typeof import("playwright");

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** A run of its own names, so that it can be run again against the same demo. */
const RUN = Date.now().toString(36).slice(-5);
const people: Person[] = [];
const browser = await chromium.launch({ channel: "chrome", args: ["--enable-gpu", "--ignore-gpu-blocklist"] });

interface Person { name: string; username: string; page: Page; context: BrowserContext; words: string[] }
let shots = 0;
const picture = async (who: Person, label: string) => {
  if (PICTURES) await who.page.screenshot({ path: `${PICTURES}/${String(++shots).padStart(2, "0")}-${who.name}-${label}.png` });
};
const text = async (who: Person) => (await who.page.locator("body").innerText()).replace(/\s+/g, " ");
async function until(who: Person, wanted: RegExp, seconds = 180): Promise<void> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(250)) if (wanted.test(await text(who))) return;
  throw new Error(`${who.name}: no ${wanted} in "${(await text(who)).slice(-300)}"`);
}
const press = (who: Person, name: string | RegExp) =>
  who.page.getByRole("button", { name, exact: true }).or(who.page.getByRole("link", { name, exact: true })).first().click({ timeout: 60_000 });
/** From the press to what says it is done. */
async function timed(label: string, who: Person, run: () => Promise<unknown>, done: RegExp): Promise<void> {
  const from = Date.now();
  await run();
  await until(who, done);
  await sleep(800);
  await picture(who, label.replace(/\W+/g, "-"));
  console.log(`ok  ${label}: ${((Date.now() - from) / 1000).toFixed(1)} s`);
}
const open = async (who: Person, hash: string) => {
  await who.page.goto(`${ORIGIN}/${hash}`);
  await who.page.reload();
  await sleep(2500);
};
const balance = async (who: Person, xlm: string) => {
  await open(who, "#/wallet/private");
  await until(who, new RegExp(`Private Test money Wallet Private ${xlm.replace(".", "\\.")} XLM|Test money ${xlm.replace(".", "\\.")} XLM`));
};

async function code(email: string): Promise<string> {
  for (let i = 0; i < 60; i++, await sleep(500)) {
    const page = (await (await fetch(`${MAILBOX}/`)).text()).replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const at = page.indexOf(email);
    const found = at < 0 ? null : /(?<![\d:-])(\d{6})(?![\d:-])/.exec(page.slice(at));
    if (found) return found[1]!;
  }
  throw new Error("no sign-in code in the local mailbox");
}

async function person(name: string): Promise<Person> {
  const context = await browser.newContext({ viewport: VIEWPORT, reducedMotion: "no-preference", ...(process.env.FILM ? { recordVideo: { dir: `${process.env.FILM}/${name}`, size: VIEWPORT } } : {}) });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  const who: Person = { name, username: `${name.toLowerCase()}_${RUN}`, page, context, words: [] };
  people.push(who);
  await page.goto(ORIGIN);
  await timed("sign up by emailed code and make a wallet", who, async () => {
    const email = `${who.username}@walk.example`;
    await press(who, "Continue with email");
    await page.getByRole("textbox", { name: "Email" }).fill(email);
    await page.getByRole("button", { name: /Send/ }).click();
    await page.getByRole("textbox", { name: /code/i }).fill(await code(email));
    await press(who, "Verify code");
    await page.getByRole("textbox", { name: "Username" }).fill(who.username);
    await page.getByRole("textbox", { name: "Display name" }).fill(name);
    await press(who, "Continue to Sync");
    await press(who, "Continue");
    await press(who, "Create wallet");
    await press(who, "Later");
  }, /Wallet/);
  return who;
}

async function turnOn(who: Person): Promise<void> {
  await open(who, "#/wallet/private");
  await press(who, "Turn on");
  const shown = await who.page.locator(".pv-panel").innerText();
  who.words = shown.split("\n").reduce<string[]>((all, line, i, lines) => (/^\d+$/.test(line) && lines[i + 1] ? (all[Number(line) - 1] = lines[i + 1]!.trim(), all) : all), []);
  assert.equal(who.words.length, 12, "the 12 words are not shown");
  await press(who, "I've written them");
  for (const asked of await who.page.locator(".pv-check [role=group]").all()) {
    const place = Number(/\d+/.exec((await asked.getAttribute("aria-label"))!)![0]);
    await asked.getByRole("button", { name: who.words[place - 1]!, exact: true }).click();
  }
  await timed("turn private money on", who, () => press(who, "Turn on with passkey"), /Private money is on/);
}

async function amount(who: Person, value: string): Promise<void> {
  await who.page.locator(".pv-panel input").first().fill(value);
}

try {
  const maya = await person("Maya");
  const ben = await person("Ben");

  await open(maya, "#/people");
  await maya.page.getByRole("button", { name: /Add a friend|Add friend/ }).first().click();
  await maya.page.locator("#find-name").fill(ben.username);
  await press(maya, "Find");
  await press(maya, `Add @${ben.username}`);
  await open(ben, "#/people");
  await press(ben, `Accept @${maya.username}`);
  console.log("ok  contacts");

  await turnOn(maya);
  await turnOn(ben);

  // The demo sends each new wallet its test XLM a few seconds after it is made.
  await open(maya, "#/wallet");
  await until(maya, /10,000 XLM/);
  await open(maya, "#/wallet/private");
  await press(maya, "Put in");
  await amount(maya, "20");
  await timed("put in 20 XLM", maya, () => press(maya, "Put in with passkey"), /It's in/);

  await balance(maya, "20");
  await maya.page.locator(".pv-places a").filter({ hasText: "Pay" }).click();
  await maya.page.locator(".pv-people a").filter({ hasText: "Ben" }).click();
  await amount(maya, "5");
  await press(maya, "Next");
  await timed("pay Ben 5 XLM", maya, () => press(maya, "Pay privately"), /5 XLM to Ben, confirmed/);
  await balance(ben, "5");
  await picture(ben, "received");

  await press(ben, "Take out");
  await amount(ben, "2");
  await timed("take out 2 XLM", ben, () => press(ben, "Take out 2 XLM"), /2 XLM is in your account/);

  await balance(maya, "15");
  await press(maya, "Swap");
  await amount(maya, "5");
  await maya.page.locator(".pv-panel").getByRole("button", { name: "Swap", exact: true }).click();
  await until(maya, /Held for/, 60);
  await timed("swap 5 XLM", maya, () => maya.page.locator(".pv-panel").getByRole("button", { name: "Swap", exact: true }).click(), /Both halves landed/);

  await balance(maya, "10");
  await press(maya, "Lend");
  await amount(maya, "2");
  await timed("lend 2 XLM", maya, () => press(maya, "Lend 2 XLM"), /2 XLM is in the Blend test pool/);
  await press(maya, "Done");
  await open(maya, "#/wallet/private/lend/back");
  await timed("bring the lending back", maya, () => press(maya, "Bring back all"), /XLM returned/);

  await open(maya, "#/wallet/private/forget");
  await press(maya, "Forget");
  await press(maya, "I have 12 words");
  for (let i = 0; i < 12; i++) await maya.page.getByRole("textbox", { name: `Word ${i + 1}`, exact: true }).fill(maya.words[i]!);
  await timed("forget on this device and restore", maya, () => press(maya, "Restore"), /Found your money/);
  console.log("done");
} finally {
  // A film is written out when its context closes.
  for (const who of people) await who.context.close();
  await browser.close();
}
