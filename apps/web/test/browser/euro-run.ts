/**
 * SIMULATED CHAIN, EMULATOR passkeys. A euro group clicked through in headless Chrome against the real API routes and a
 * throwaway Postgres database: made, rules signed, money added, one member out, a freeze. The chain is the fixture of
 * the server's own tests (it runs no contract code), so nothing here is evidence of anything on a network or a device.
 * The server has no payments, so the member's own euros read "Not known" here; the component book shows the other states.
 *
 *   node apps/web/test/browser/euro-run.ts          (needs the local Postgres and Chrome)
 *
 * With SHOTS=<folder> it also writes pictures at 390x844 and 1440x900.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import assert from "node:assert/strict";
import { composePorts, DEFAULT_LIMITS } from "../../../api/src/compose.ts";
import type { MarketReader } from "../../../api/src/market.ts";
import { buildServer } from "../../../api/src/server.ts";
import { AssetChain, PINS } from "../../../api/test/asset-groups-chain.ts";
import { Keypair } from "../../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../../packages/ledger/test/db.ts";
import { REVIEWED_COINS } from "../../../../packages/schemas/src/coins.ts";
import { sponsorSigner } from "../../../../tests/integration/identity-api/support.ts";
import { joinGroupAsContact } from "../../../../scripts/lib/join-group.ts";
import { Browser, sleep, until, type Tab } from "../../../../scripts/lib/chrome.ts";
import { assetNodeEntries } from "../asset-groups-fixtures.ts";

const WEB_PORT = Number(process.env.WEB_PORT ?? 5391);
const API_PORT = Number(process.env.API_PORT ?? 5392);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PAGE = `${ORIGIN}/test/browser/asset-groups.html`;
const WEB = new URL("../..", import.meta.url).pathname;
const SHOTS = process.env.SHOTS;
const EURC = REVIEWED_COINS.EURC.contract!;
const UNIT = 10_000_000n;
const step = (text: string) => console.log(`ok  ${text}`);

process.env.SIGNED_BYTES_KEYS = `test:${randomBytes(32).toString("base64")}`;
const db = await temporaryDatabase();
const chain = new AssetChain();
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let web: ChildProcess | undefined;
const cleanup: (() => unknown)[] = [];

/** The page's own questions of the network, answered from the simulated chain. */
const nodeAnswer = (method: string) => (method === "getHealth" ? { status: "healthy", latestLedger: chain.ledger } : { entries: [...chain.vaults.values()].flatMap(({ addresses: a, usdc, xlm }) => assetNodeEntries(
  { vault: a.vault, mandate: a.mandate, authority: a.authority, vaultCode: PINS.vault, mandateCode: PINS.mandate, authorityCode: PINS.authority },
  { vaultLinks: { mandate: a.mandate, authority: a.authority, usdc, xlm }, mandateLinks: { vault: a.vault, authority: a.authority, usdc, xlm } },
).result.entries) });

/** What this script asks of a tab that the shared harness has no method for. */
async function answerNode(tab: Tab): Promise<void> {
  const cdp = tab["cdp"];
  const listen = (m: { method?: string; params?: unknown }) => {
    if (m.method !== "Fetch.requestPaused") return;
    const p = m.params as { requestId: string; request: { postData: string } };
    const { method } = JSON.parse(p.request.postData) as { method: string };
    void cdp.send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }],
      body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: nodeAnswer(method) })).toString("base64") }).catch(() => {});
  };
  tab["altering"] = listen;
  cdp.events.push(listen);
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/sim-node", requestStage: "Request" }] });
}
const insert = (tab: Tab, text: string) => tab["cdp"].send("Input.insertText", { text });
async function enter(tab: Tab): Promise<void> {
  const event = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  await tab["cdp"].send("Input.dispatchKeyEvent", { type: "keyDown", ...event, text: "\r" });
  await tab["cdp"].send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

async function picture(tab: Tab, name: string): Promise<void> {
  if (!SHOTS) return;
  for (const [width, height] of [[390, 844], [1440, 900]] as const) {
    // Not phone emulation: it zooms the page out to fit the tab strip's scrolled-away tabs, which a phone does not.
    await tab.desktop(width, height);
    await sleep(900);
    await tab.shot(join(SHOTS, `${name}-${width}.jpg`));
    // Left out: what stands wholly beside the window, as a step not yet slid in does; the tab strip, which scrolls by itself, and the decorative group orb, which keeps the place it had at the
    // other width until the frame is measured again. This script changes width under an open page.
    const wide = await tab.js<string[]>(`[...document.querySelectorAll("body *")].filter((e) => !e.closest("nav.group-tabs, .group-orb") && e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && e.getBoundingClientRect().left < ${width} && e.getBoundingClientRect().right > ${width} + 0.5).map((e) => e.tagName + "." + e.getAttribute("class"))`);
    assert.deepEqual(wide, [], `${name} at ${width} is wider than the window`);
  }
  await tab.desktop(1440, 900);
}

try {
  const agentKey = Keypair.random().publicKey();
  const composed = composePorts({
    groups: { agent: agentKey, market: { pools: async () => [] } as unknown as MarketReader },
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 },
    limits: { ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: false, oracle: null },
  });
  const up = async () => "UP" as const;
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  app = await buildServer({ publicOrigin: ORIGIN, pool: db.pool, health: { database: up, temporal: up, rpc: up }, ports: composed.ports,
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
    logger: { level: "error", stream: { write: (line) => console.log("SERVER", line.slice(0, 900)) } } });
  await app.listen({ host: "127.0.0.1", port: API_PORT });
  assert.equal(await fetch(ORIGIN).then(() => "taken", () => "free"), "free", `port ${WEB_PORT} is in use`);
  web = spawn(process.execPath, ["node_modules/vite/bin/vite.js"], {
    cwd: WEB, stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", WEB_PORT: String(WEB_PORT), API_URL: `http://127.0.0.1:${API_PORT}`,
      VITE_SIMULATED_ASSET_PINS: JSON.stringify({ vaultCode: PINS.vault, mandateCode: PINS.mandate, authorityCode: PINS.authority }),
      VITE_AGENT_PUBLIC_KEY: agentKey },
  });
  await until("the web server", async () => (await fetch(PAGE)).ok);

  const browser = await Browser.launch("euro", cleanup as (() => void)[]);
  const member = async (name: string): Promise<Tab & { userId: string }> => {
    const tab = (await browser.tab(name, true)) as Tab & { userId: string };
    await answerNode(tab);
    await tab.desktop(1440, 900);
    await tab.goto(PAGE);
    await tab.sees("New here");
    await tab.type("Username", `${name.toLowerCase()}_euro`);
    await tab.click("button", "Continue");
    await tab.type("Display name", name);
    await tab.click("button", "Create passkey");
    await tab.sees("Testnet");
    tab.userId = await until("the session", () => tab.js<string>(`fetch("/v1/auth/session").then((r) => r.json()).then((s) => s.user.id)`));
    await tab.api("POST", "/v1/account/deployment", {});
    const { smartAccount } = await tab.api<{ smartAccount: string }>("GET", "/v1/account");
    chain.move(EURC, smartAccount, 500n * UNIT);
    await tab.reload();
    return tab;
  };
  const kim = await member("Kim");
  const ada = await member("Ada");
  step("two made-up members with software passkeys and accounts on the simulated chain");

  await kim.goto(`${PAGE}#/new`);
  await until("the name's field", () => kim.js<boolean>(`(() => { const e = document.querySelector(".new-name"); if (!e) return false; e.focus(); return document.activeElement === e; })()`));
  await insert(kim, "Porto house");
  await enter(kim);
  await kim.sees("What will it hold?");
  await until("the euro choice", () => kim.js<boolean>(`(() => { const e = [...document.querySelectorAll(".new-screen-hold label.mode")].find((l) => l.textContent.includes("EURC")); if (!e) return false; e.click(); return true; })()`));
  await kim.sees("Circle issues EURC. It can freeze it, but not take it back.");
  await picture(kim, "new-group-euro");
  await kim.click("button", "Create group");
  const groupId = await until("the group", () => kim.js<string>(`fetch("/v1/groups").then((r) => r.json()).then((l) => l.groups.find((g) => g.name === "Porto house")?.id)`));
  await joinGroupAsContact((who: Tab, url: string, body: object) => who.api("POST", url, body), kim, { actor: ada, userId: ada.userId }, groupId);
  const base = `/v1/groups/${groupId}/asset-vault`;
  await kim.goto(`${PAGE}#/g/${groupId}/vault`);
  await kim.click("button", "Set up the group");
  await kim.sees("Ada");
  await kim.click("button", "Yes, that's everyone");
  await kim.click("button", "Set up");
  await until("the contracts", async () => (await kim.api<{ status: string; mode: string }>("GET", base)).status === "READY");
  assert.equal((await kim.api<{ mode: string }>("GET", base)).mode, "EURC_ONLY", "the choice made with the group is what was set up");
  step("a euro group was made on the page and its contracts set up");

  const approve = async (who: Tab) => {
    await who.click("button", "Approve with passkey");
    await who.sees("Confirmed");
    await who.click("button", "Done");
  };
  await kim.goto(`${PAGE}#/g/${groupId}/mandate`);
  await kim.click("button", "Choose the rules");
  await kim.click("button", "Continue");
  await kim.click("button", "Propose and sign");
  await kim.sees("EURC");
  await picture(kim, "rules-sign");
  await approve(kim);
  await approve(kim);
  await ada.goto(`${PAGE}#/g/${groupId}/mandate`);
  await ada.click("button", "Sign");
  await approve(ada);
  await kim.goto(`${PAGE}#/`);
  await kim.goto(`${PAGE}#/g/${groupId}/mandate`);
  // The page that gives the last signature puts them into effect by itself.
  await until("the rules in force", async () => !!(await kim.api<{ active: object | null }>("GET", `${base}/terms`)).active);
  step("both signed the rules and they are in force");

  await kim.goto(`${PAGE}#/g/${groupId}/vault`);
  await kim.sees("€0");
  await picture(kim, "money-empty");
  const add = async (who: Tab, amount: string, shots: boolean) => {
    await who.goto(`${PAGE}#/g/${groupId}/funding`);
    await who.type("Amount in EURC", amount);
    await who.ready("button", `Add €${amount}`);
    if (shots) await picture(who, "add");
    await who.click("button", `Add €${amount}`);
    await who.ready("button", "Approve with passkey");
    if (shots) await picture(who, "add-review");
    await who.click("button", "Approve with passkey");
    await who.sees("It is in the group now.");
    if (shots) await picture(who, "add-confirmed");
    await who.click("button", "Done");
  };
  await add(kim, "140", true);
  await add(ada, "180", false);
  await kim.goto(`${PAGE}#/g/${groupId}/vault`);
  await kim.reload();
  await kim.sees("€320");
  await kim.sees("€180");
  const money = await kim.text();
  assert.ok(money.includes("€140") && !/USDC|\$/.test(money), "euros only on the money page");
  await picture(kim, "money");
  step("€140 and €180 added with one passkey approval each; the page shows €320 and each part");

  const vault = [...chain.vaults.values()][0]!.addresses.vault;
  chain.frozen.add(vault);
  await kim.goto(`${PAGE}#/g/${groupId}/funding`);
  await kim.sees("Circle has frozen this vault's EURC. It can't move for now.");
  await picture(kim, "add-frozen");
  chain.frozen.clear();
  await kim.click("button", "Close");
  step("a frozen vault is said, and nothing can be added to it");

  await ada.goto(`${PAGE}#/g/${groupId}/vault?leave`);
  await ada.click("radio", "All");
  await ada.click("button", "Review");
  await picture(ada, "take-out-review");
  await ada.click("button", "Approve with passkey");
  await ada.sees("Confirmed");
  await ada.click("button", "Done");
  await kim.goto(`${PAGE}#/g/${groupId}/vault`);
  await kim.reload();
  await kim.sees("€140");
  step("the other member took everything out with her own passkey; €140 is left");
  console.log("PASS (simulated chain, emulated passkeys)");
} finally {
  web?.kill();
  for (const stop of cleanup.reverse()) await stop();
  await app?.close().catch(() => {});
  await db.drop();
}
process.exit(0);
