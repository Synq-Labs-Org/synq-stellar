/**
 * The whole app for someone with none of our keys: every key is made here, in the git-ignored .secrets, and funded by
 * the testnet faucet. It runs scripts/try/start.ts under its own Docker project and ports, so that it never touches an
 * app started by hand. TESTNET only. Run through demo.mjs (`pnpm demo`).
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { operate } from "../../apps/api/src/assistant/operator.ts";
import { Address, Keypair, xdr, type rpc } from "../../packages/identity/test/sdk.ts";
import { createPool } from "../../packages/ledger/src/index.ts";
import { availableBudget, creditBudget } from "../../packages/payments/src/index.ts";
import { TESTNET_PAYMENTS } from "../../packages/schemas/src/testnet.ts";
import { appDatabaseUrl, redactDatabaseUrl } from "../lib/app-database.ts";
import { client, ownAccount, ROOT, testnetOnly } from "./common.ts";

const root = fileURLToPath(ROOT);
const at = (path: string) => `${root}${path}`;
const DIR = at(".secrets/demo");
const MADE = `${DIR}/made.json`;
const PID = `${DIR}/pid`;
const FUNDED = `${DIR}/funded.json`;
const PRIVATE = `${DIR}/private`;
/** The private pool already on testnet (evidence/private-pool). */
const POOL = "CCRURKW3BOZ4HMKIDWCO6FFDAJEPJQUZULNMVF5X2XGJ4B46EO6S4M6Z";
const LOOKUPS = "money_options,coin_market,coin_facts,mood,look_back,draft_rules,draft_actions";
/** As start.ts and dev.mjs name them; the defaults are the demo's own, so it runs beside either. */
const port = (name: string, unless: number) => Number(process.env[name] || unless);
const PORTS = {
  SYNC_WEB_PORT: port("SYNC_WEB_PORT", 5350), SYNC_API_PORT: port("SYNC_API_PORT", 8870), SYNC_MAILBOX_PORT: port("SYNC_MAILBOX_PORT", 8871),
  FRIENDS_PORT: port("FRIENDS_PORT", 8872), SYNC_PG_PORT: port("SYNC_PG_PORT", 55459), SYNC_TEMPORAL_PORT: port("SYNC_TEMPORAL_PORT", 57259),
};
/** Named after the folder, so that a second download never meets the first one's database. */
const PROJECT = process.env.SYNC_PROJECT || `sync-demo-${createHash("sha256").update(root).digest("hex").slice(0, 6)}`;
const ORIGIN = `http://localhost:${PORTS.SYNC_WEB_PORT}`;
/** What the demo may make. Only what was not there before is ever removed. */
const KEYS = ["sponsor", "agent", "funder", "deployer", "keeper", "wallet", "payments", "upkeep", "group-keeper", "group-agent-source"];
const OURS = [...KEYS.map((k) => `.secrets/live/${k}.secret`), ".secrets/db.env", ".secrets/email.env", ".secrets/signed-bytes.env",
  ".secrets/assistant.env", ".secrets/try", ".secrets/try-friends"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = <T>(file: string, unless: T): T => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : unless);
const keep = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
const compose = (args: string[], quiet = false) => spawnSync("docker", ["compose", "-p", PROJECT, "-f", "infra/compose.yaml", ...args],
  { cwd: root, stdio: quiet ? "ignore" : "inherit", env: { ...process.env, SYNC_DB_PASSWORD: process.env.SYNC_DB_PASSWORD || "not-used-to-stop" } });
const volumes = (project: string) => execFileSync("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" }).trim();
const friendsEnv = (owner = "") => ({
  ...process.env, FRIENDS_DIR: at(".secrets/try-friends"), FRIENDS_PORT: String(PORTS.FRIENDS_PORT), FRIENDS_OWNER: owner,
  SYNC_PG_PORT: String(PORTS.SYNC_PG_PORT), SYNC_MAIN: root.replace(/\/$/, ""), FRIENDS_DB: "sync_try",
});
const stopFriends = () => { if (existsSync(at(".secrets/try-friends/pids.json"))) spawnSync(process.execPath, ["scripts/try/friends.ts", "stop"], { cwd: root, env: friendsEnv(), stdio: "inherit" }); };

/** The process of a demo that is running in this folder, or null. */
function running(): number | null {
  if (!existsSync(PID)) return null;
  const pid = Number(readFileSync(PID, "utf8"));
  const found = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return found.stdout?.includes("demo.mjs") ? pid : null;
}

const free = (p: number, host: string) => new Promise<boolean>((done) => {
  const server = createServer();
  server.once("error", (error: NodeJS.ErrnoException) => done(error.code !== "EADDRINUSE"));
  server.listen(p, host, () => server.close(() => done(true)));
});

/** Ports, then the test network. Nothing is made before all of it answers. */
async function ready(): Promise<void> {
  if (running()) throw new Error(`The demo is already running: open ${ORIGIN}, or stop it with pnpm demo:stop`);
  const ours = execFileSync("docker", ["ps", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "{{.Ports}}"], { encoding: "utf8" });
  const taken: string[] = [];
  for (const [name, p] of Object.entries(PORTS)) {
    if (ours.includes(`:${p}->`)) continue;
    if (!(await free(p, "127.0.0.1")) || (name === "SYNC_WEB_PORT" && !(await free(p, "::1")))) taken.push(`port ${p} is in use. Fix: stop what uses it, or set ${name} to another`);
  }
  if (taken.length) throw new Error(`The demo cannot start. Nothing was made or started.\n${taken.map((t) => `  - ${t}`).join("\n")}`);
  const unreachable = (what: string, fix: string) => new Error(`The demo cannot start. Nothing was made or started.\n  - ${what}. Fix: ${fix}`);
  await testnetOnly().catch((error: Error) => {
    throw unreachable(`The test network's node did not answer (${error.message})`, "check the internet connection and try again");
  });
  await fetch("https://friendbot.stellar.org/", { signal: AbortSignal.timeout(20_000) }).then((r) => { if (r.status >= 500) throw new Error(); }).catch(() => {
    throw unreachable("The test network's faucet (friendbot.stellar.org) did not answer", "check the internet connection and try again in a few minutes");
  });
  const server = (await client.rpc()) as rpc.Server;
  for (const contract of [TESTNET_PAYMENTS.router, TESTNET_PAYMENTS.accountFactory]) {
    await server.getContractData(Address.fromString(contract).toString(), xdr.ScVal.scvLedgerKeyContractInstance()).catch(() => {
      throw unreachable(`Sync's contract ${contract} is not on the test network`, "the test network may have been reset since this copy was made");
    });
  }
}

/** A slow or busy faucet is asked again, further apart each time. */
async function funded(name: string): Promise<Keypair> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ownAccount(name);
    } catch (error) {
      if (attempt === 5) throw new Error(`the test network's faucet did not fund the ${name} account; run pnpm demo again later (${(error as Error).message})`);
      console.log(`  the faucet is slow; trying ${name} again in ${5 * (attempt + 1)} s`);
      await sleep(5000 * (attempt + 1));
    }
  }
}

/** The relayer and test trader of private payments, with test money in the pool. A failure switches off only them. */
function privatePayments(): { file: string | null; line: string } {
  const file = `${PRIVATE}/server.env`;
  const has = () => existsSync(file) && /^PRIVATE_TRADER_CODE=/m.test(readFileSync(file, "utf8"));
  if (!has()) {
    console.log("setting up private payments (once, about half a minute)");
    mkdirSync(PRIVATE, { recursive: true, mode: 0o700 });
    const log = openSync(`${DIR}/private.log`, "a", 0o600);
    spawnSync(process.execPath, ["scripts/live/private-setup.ts", PRIVATE, "privacy/artifacts", "--pool", POOL, "--xlm", "20", "--dollars", "2", "--send"],
      { cwd: root, env: { ...process.env, SYNC_SEND_TESTNET: "1" }, stdio: ["ignore", log, log], timeout: 300_000 });
    closeSync(log);
  }
  if (!existsSync(file)) return { file: null, line: "Private payments are off: their setup failed (.secrets/demo/private.log)" };
  return { file, line: has() ? "Private payments are on: Wallet, then Private" : "Private payments are on; private swaps are off, tried again at the next start (.secrets/demo/private.log)" };
}

/**
 * What an operator does on a server and a stranger cannot: allows payment fees, gives each new account test XLM from the
 * faucet and, with an AI key, lets groups switch the AI on. Repeated while the app runs.
 */
async function operator(ai: boolean, stopped: () => boolean): Promise<void> {
  const pool = createPool(appDatabaseUrl("sync_try", { port: PORTS.SYNC_PG_PORT }));
  pool.on("error", () => {});
  const network = client.network.networkId;
  if (!(await pool.query("SELECT 1 FROM sponsor_budget_entries WHERE reference = 'demo-fees'")).rowCount && await availableBudget(pool, network) === 0n) {
    await creditBudget(pool, network, 500_000_000n, "demo-fees");
  }
  if (ai) await operate({ pool }, ["on"]);
  const sent = new Set(json<string[]>(FUNDED, []));
  const allowed = new Set<string>();
  while (!stopped()) {
    try {
      const { rows } = await pool.query<{ a: string }>("SELECT smart_account AS a FROM users WHERE smart_account IS NOT NULL");
      for (const { a } of rows.filter((r) => !sent.has(r.a))) {
        const answer = await fetch(`https://friendbot.stellar.org/?addr=${a}`, { signal: AbortSignal.timeout(60_000) });
        if (!answer.ok) continue;
        sent.add(a);
        keep(FUNDED, [...sent]);
        console.log(`sent 10,000 test XLM to the new wallet ${a} (${((await answer.json()) as { hash: string }).hash})`);
      }
      for (const { id } of ai ? (await pool.query<{ id: string }>("SELECT id FROM groups")).rows : []) {
        if (allowed.has(id)) continue;
        await operate({ pool }, ["allow", id]);
        allowed.add(id);
      }
    } catch (error) {
      console.log(`  will try again: ${redactDatabaseUrl((error as Error).message)}`);
    }
    await sleep(4000);
  }
  await pool.end();
}

async function up(): Promise<void> {
  await ready();
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  mkdirSync(at(".secrets/live"), { recursive: true, mode: 0o700 });
  writeFileSync(PID, String(process.pid), { mode: 0o600 });
  const absent = OURS.filter((path) => !existsSync(at(path)));
  const made = json<{ paths: string[]; project: string | null }>(MADE, { paths: [], project: volumes(PROJECT) ? null : PROJECT });
  const note = () => {
    made.paths = [...new Set([...made.paths, ...absent.filter((path) => existsSync(at(path)))])];
    keep(MADE, made);
  };
  note();

  let child: ChildProcess | null = null;
  let stopping = false;
  const stop = () => {
    stopping = true;
    child?.kill("SIGTERM");
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
  try {
    console.log("making and funding test-network keys (.secrets, never shown)");
    for (const name of KEYS) {
      if (stopping) return;
      if (!existsSync(at(`.secrets/fullrun/live/${name}.secret`))) await funded(name);
      note();
    }
    const privately = privatePayments();
    if (stopping) return;
    const key = process.env.ANTHROPIC_API_KEY;
    const ai = !!key || existsSync(at(".secrets/anthropic.env"));
    // What the server says about the pool is read from what it writes in this run.
    const apiLog = at(".secrets/try/api.log");
    const before = existsSync(apiLog) ? readFileSync(apiLog).length : 0;
    child = spawn(process.execPath, ["scripts/try/start.ts"], { cwd: root, stdio: "inherit", env: {
      ...process.env, ...Object.fromEntries(Object.entries(PORTS).map(([name, p]) => [name, String(p)])), SYNC_PROJECT: PROJECT, SYNC_DEMO: "1",
      ...(privately.file ? { SYNC_PRIVATE_ENV: privately.file } : {}), ...(ai ? { AI_LOOKUPS: process.env.AI_LOOKUPS ?? LOOKUPS } : {}),
    } });
    const ended = new Promise<number>((done) => child!.once("exit", (code) => done(code ?? 1)));
    let up_ = false;
    while (!up_ && child.exitCode === null && !stopping) {
      await sleep(1000);
      up_ = await fetch(`${ORIGIN}/healthz`).then((r) => r.ok, () => false);
    }
    note();
    if (up_) {
      const email = existsSync(at(".secrets/resend.env")) ? "Sign-in codes go by real email" : `Sign-in codes: no email is sent, read them at http://127.0.0.1:${PORTS.SYNC_MAILBOX_PORT}`;
      const said = existsSync(apiLog) ? readFileSync(apiLog).subarray(before).toString() : "";
      const line = said.includes("private: off") ? "Private payments are off: the server could not check the pool (.secrets/try/api.log)" : privately.line;
      console.log(`
Ready. Stellar TEST network only; nothing here has value.

  Open   ${ORIGIN}   (this address exactly, in Chrome)
  ${email}
  ${ai ? "Sync's AI is on (switch it on in a group's chat)" : "Sync's AI is off (no AI key: set ANTHROPIC_API_KEY to switch it on)"}
  ${line}
  Test USDC is not given out here; Circle's public faucet is https://faucet.circle.com (choose Stellar testnet). XLM is enough.

Try first:
  1. Continue with email, pick a username, Create wallet. Test XLM arrives by itself in a few seconds.
  2. Alone? In a second terminal: pnpm demo:friends <your username>, then accept them under Contacts.
  3. Make a group for XLM, invite a friend, agree the rules, add money, take it out.

Ctrl-C stops everything and keeps the data.`);
      await Promise.race([operator(ai, () => stopping || child!.exitCode !== null), ended]);
    }
    const code = await ended;
    if (!stopping) process.exitCode = code || 1;
  } finally {
    stop();
    console.log("stopping");
    stopFriends();
    compose(["stop"]);
    note();
    rmSync(PID, { force: true });
  }
}

async function stopRunning(): Promise<void> {
  const pid = running();
  if (pid) {
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 60 && running(); i++) await sleep(1000);
    if (running()) throw new Error(`the demo (process ${pid}) did not stop`);
  } else {
    stopFriends();
    compose(["stop"], true);
  }
  console.log("The demo is stopped. Its data is kept; pnpm demo continues with it.");
}

async function reset(): Promise<void> {
  const made = json<{ paths: string[]; project: string | null } | null>(MADE, null);
  if (!made) return console.log("The demo has made nothing here.");
  console.log(`This removes what the demo made:\n${made.project ? `  the database and containers of Docker project ${made.project}\n` : ""}${[...made.paths, ".secrets/demo"].map((p) => `  ${p}`).join("\n")}`);
  console.log("Test accounts and contracts stay on the test network, but their keys are gone.");
  const asked = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await asked.question("Type yes to remove them: ").finally(() => asked.close());
  if (answer.trim() !== "yes") return console.log("Nothing was removed.");
  await stopRunning();
  if (made.project === PROJECT) compose(["down", "--volumes"]);
  else if (made.project) console.log(`The project ${made.project} is not this run's; set SYNC_PROJECT=${made.project} to remove it.`);
  for (const path of made.paths) if (OURS.includes(path)) rmSync(at(path), { recursive: true, force: true });
  rmSync(DIR, { recursive: true, force: true });
  // Only if nothing else is in them.
  for (const folder of [".secrets/live", ".secrets"]) if (existsSync(at(folder)) && !readdirSync(at(folder)).length) rmdirSync(at(folder));
  console.log("Removed.");
}

function friends(username: string | undefined): void {
  if (!username) throw new Error("name yourself: pnpm demo:friends <your username>");
  if (!running()) throw new Error("start the demo first (pnpm demo), and keep it running");
  console.log("making three made-up friends on the test network (about a minute the first time)");
  const done = spawnSync(process.execPath, ["scripts/try/friends.ts", "meet"], { cwd: root, env: friendsEnv(username.replace(/^@/, "")), stdio: "inherit" });
  if (done.status !== 0) throw new Error("the friends could not be started: check the username (the one without @), then run the same line again");
  console.log("Maya, Arjun and Lina have asked to be your contacts: accept them under Contacts.");
}

export async function run(command: string, username?: string): Promise<void> {
  if (command === "stop") await stopRunning();
  else if (command === "reset") await reset();
  else if (command === "friends") friends(username);
  else await up().catch((error: Error) => { throw new Error(redactDatabaseUrl(error.message)); });
}
