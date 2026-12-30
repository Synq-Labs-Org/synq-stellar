/**
 * The whole app on testnet on this computer, for a person to try with a real passkey: API, built web app and all three
 * workers, on http://localhost:5250 with its own database `sync_try`. Ctrl-C stops everything it started. See
 * docs/TRY_IT.md.
 *
 *   node scripts/try/start.ts
 *
 * USDC from another chain stays off unless asked for: see `otherChains` below. `pnpm demo` (scripts/try/demo.ts) runs
 * this with its own ports and project through the SYNC_* settings below.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, chmodSync, createWriteStream, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import type { Keypair } from "../../packages/identity/test/sdk.ts";
import { createPool, migrate, parseWasmPins } from "../../packages/ledger/src/index.ts";
import { migrateSupervisor } from "../../packages/supervisor/src/postgres/index.ts";
// @ts-expect-error A plain script without types.
import { localSignedBytesKeys } from "../dev/signed-bytes-key.mjs";
import { appDatabaseUrl, composePgVolumeExists, ensureAppDbPassword, redactDatabaseUrl } from "../lib/app-database.ts";
import { assistantEnv } from "./assistant.ts";
import { key, ownAccount, PASSPHRASE, ROOT, RPC_URL, testnetOnly, work } from "./common.ts";

const API_PORT = Number(process.env.SYNC_API_PORT || 8850);
const WEB_PORT = Number(process.env.SYNC_WEB_PORT || 5250);
const MAILBOX_PORT = Number(process.env.SYNC_MAILBOX_PORT || 8851);
const ORIGIN = `http://localhost:${WEB_PORT}`;
const PG_PORT = Number(process.env.SYNC_PG_PORT || 55439);
const PROJECT = process.env.SYNC_PROJECT || "sync-stellar";
const POSTGRES_AT = `127.0.0.1:${PG_PORT}`;
const TEMPORAL = `127.0.0.1:${process.env.SYNC_TEMPORAL_PORT || 57239}`;

const children: ChildProcess[] = [];
let stopping = false;
function stop(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  process.exitCode = code;
}
const reachable = (address: string) => new Promise<boolean>((done) => {
  const [host, port] = address.split(":");
  const socket = connect({ host: host!, port: Number(port), timeout: 2000 });
  const end = (ok: boolean) => { socket.destroy(); done(ok); };
  socket.once("connect", () => end(true)).once("error", () => end(false)).once("timeout", () => end(false));
});
const free = (port: number, host: string) => new Promise<boolean>((done) => {
  const server = createServer();
  server.once("error", (error: NodeJS.ErrnoException) => done(error.code !== "EADDRINUSE"));
  server.listen(port, host, () => server.close(() => done(true)));
});

/** An `optional` service that stops by itself is reported and left stopped; the app goes on without it. */
function start(name: string, args: string[], env: Record<string, string>, cwd: URL = ROOT, optional = false): void {
  const log = createWriteStream(new URL(`${name}.log`, work()), { flags: "a", mode: 0o600 });
  const child = spawn(process.execPath, args, { cwd, env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  child.once("exit", () => {
    if (stopping) return;
    console.error(`${name} stopped by itself; see .secrets/try/${name}.log`);
    if (!optional) stop(1);
  });
  children.push(child);
}

/** Makes EMAIL_LOOKUP_KEY and EMAIL_KEYS once beside signed-bytes.env (mode 600). Never prints or overwrites them. */
function localEmailKeys(): { EMAIL_LOOKUP_KEY: string; EMAIL_KEYS: string } {
  const dir = new URL(".secrets/", ROOT);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = new URL("email.env", dir);
  const generated = `EMAIL_LOOKUP_KEY=${randomBytes(32).toString("base64")}\nEMAIL_KEYS=local1:${randomBytes(32).toString("base64")}\n`;
  try {
    writeFileSync(file, generated, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  chmodSync(file, 0o600);
  const text = readFileSync(file, "utf8");
  const lookup = /^EMAIL_LOOKUP_KEY=(\S+)$/m.exec(text)?.[1];
  const keys = /^EMAIL_KEYS=(\S+)$/m.exec(text)?.[1];
  if (!lookup || !keys) throw new Error(".secrets/email.env holds no EMAIL_LOOKUP_KEY or EMAIL_KEYS line");
  return { EMAIL_LOOKUP_KEY: lookup, EMAIL_KEYS: keys };
}

/** Real sending, once the owner has put .secrets/resend.env there; the local mailbox until then. Values are never printed. */
function emailSending(): { real: boolean; env: Record<string, string> } {
  const file = new URL(".secrets/resend.env", ROOT);
  if (!existsSync(file)) return { real: false, env: { EMAIL_LOCAL_MAILBOX: "1", EMAIL_LOCAL_MAILBOX_PORT: String(MAILBOX_PORT) } };
  chmodSync(file, 0o600);
  const text = readFileSync(file, "utf8");
  const env: Record<string, string> = {};
  for (const name of ["RESEND_API_KEY", "EMAIL_FROM", "EMAIL_ONLY_TO"]) {
    const value = new RegExp(`^${name}=(.+)$`, "m").exec(text)?.[1]?.trim();
    if (!value) throw new Error(`.secrets/resend.env holds no ${name} line`);
    env[name] = value;
  }
  return { real: true, env };
}

/** The settings scripts/live/private-setup.ts wrote, for the API alone. */
function privateEnv(file: string | undefined): Record<string, string> {
  if (!file) return {};
  return Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^(PRIVATE_[A-Z_]+)="?([^"\r\n]*)"?$/gm)].map((m) => [m[1]!, m[2]!]));
}

/** The alert keys scripts/alerts/keys.ts wrote, for the API alone. Without the file alerts stay off. */
export function alertEnv(file: URL): Record<string, string> {
  if (!existsSync(file)) return {};
  return Object.fromEntries([...readFileSync(file, "utf8").matchAll(/^(PUSH_(?:PUBLIC_KEY|PRIVATE_KEY|SUBJECT))="?([^"\r\n]*)"?$/gm)].map((m) => [m[1]!, m[2]!]));
}

export type ServiceKey = "sponsor" | "agent" | "execution" | "relayer" | "keeper" | "payments" | "upkeep" | "groupKeeper" | "groupAgentSource";
/**
 * Money from another chain. `OTHER_CHAINS=1` starts the worker that follows it; a route is open only if ARRIVAL_ROUTES
 * names it too. So a route is closed again by leaving ARRIVAL_ROUTES out, and what was already sent is still followed.
 * DEPARTURE_ROUTES does the same for money going out.
 */
export function otherChains(env: NodeJS.ProcessEnv): { wanted: boolean; apiEnv: Record<string, string> } {
  const wanted = env.OTHER_CHAINS === "1";
  const named = (name: string): Record<string, string> => (wanted && env[name] ? { [name]: env[name] } : {});
  return { wanted, apiEnv: { ...named("ARRIVAL_ROUTES"), ...named("DEPARTURE_ROUTES") } };
}
export interface Service { name: string; args: string[]; env: Record<string, string>; cwd: URL }
/** The API, the workers and the web server, with what each is told. The demonstration runner starts the same ones. */
export function services(keys: Record<ServiceKey, Keypair> & { arrivals?: Keypair; goalKeeper?: Keypair }, shared: Record<string, string>,
  at: { origin: string; apiPort: number; webPort: number; queue: string; web: URL; vite: string; built: string },
  apiEnv: Record<string, string> = {}): Service[] {
  const main_ = (path: string) => [new URL(path, ROOT).pathname];
  const api = `http://127.0.0.1:${at.apiPort}`;
  return [
    { name: "api", args: main_("apps/api/src/main.ts"), cwd: ROOT, env: {
      ...shared, ...apiEnv, PUBLIC_ORIGIN: at.origin, PORT: String(at.apiPort), TEMPORAL_ADDRESS: TEMPORAL, SPONSOR_SECRET_KEY: keys.sponsor.secret(), AGENT_PUBLIC_KEY: keys.agent.publicKey(),
      RELAYER_SECRET_KEY: keys.payments.secret(), PAYMENTS_ENABLED: "1", PAYMENTS_RELAYED: "1", PAYMENTS_ACTIVATION: "1", PAYMENT_REQUESTS: "1", SWAPS_ENABLED: "1",
      ASSET_GROUPS: "1", INVOICES: "1", CHECKOUT_GUEST: "1",
    } },
    { name: "execution", args: main_("workers/execution/src/main.ts"), cwd: ROOT, env: { ...shared, AGENT_SECRET_KEY: keys.agent.secret(), EXECUTION_SOURCE_SECRET_KEY: keys.execution.secret() } },
    { name: "redemption", args: main_("workers/redemption/src/main.ts"), cwd: ROOT, env: { ...shared, REDEMPTION_SECRET_KEY: keys.keeper.secret() } },
    { name: "asset-groups", args: main_("workers/asset-groups/src/main.ts"), cwd: ROOT, env: { ...shared, ASSET_WITHDRAWAL_SECRET_KEY: keys.groupKeeper.secret() } },
    ...(keys.goalKeeper ? [{ name: "goals", args: main_("workers/goals/src/main.ts"), cwd: ROOT, env: { ...shared, GOAL_WORKER_SECRET_KEY: keys.goalKeeper.secret() } }] : []),
    { name: "asset-agent", args: main_("workers/workflow/src/asset-main.ts"), cwd: ROOT, env: {
      ...shared, ASSET_AGENT: "1", ASSET_AGENT_SECRET_KEY: keys.agent.secret(), ASSET_AGENT_SOURCE_SECRET_KEY: keys.groupAgentSource.secret(),
    } },
    { name: "workflow", args: main_("workers/workflow/src/main.ts"), cwd: ROOT, env: {
      ...shared, TEMPORAL_ADDRESS: TEMPORAL, TEMPORAL_TASK_QUEUE: at.queue, RELAYER_SECRET_KEY: keys.relayer.secret(),
      STORAGE_UPKEEP_ENABLED: "1", STORAGE_UPKEEP_SEND: "1", STORAGE_UPKEEP_SOURCE: keys.upkeep.publicKey(), STORAGE_UPKEEP_SECRET_KEY: keys.upkeep.secret(),
      STORAGE_UPKEEP_FORBIDDEN: Object.entries(keys).filter(([name]) => name !== "upkeep").map(([, pair]) => pair.publicKey()).join(","),
    } },
    ...(keys.arrivals ? [{ name: "arrivals", args: main_("workers/arrivals/src/main.ts"), cwd: ROOT, env: { ...shared, ARRIVAL_RELAYER_SECRET_KEY: keys.arrivals.secret() } }] : []),
    { name: "web", args: [at.vite, "preview", "--outDir", at.built], cwd: at.web, env: { WEB_PORT: String(at.webPort), API_URL: api, HOME: process.env.HOME ?? "" } },
  ];
}

async function main(): Promise<void> {
  await testnetOnly();
  for (const [port, host] of [[API_PORT, "127.0.0.1"], [MAILBOX_PORT, "127.0.0.1"], [WEB_PORT, "127.0.0.1"], [WEB_PORT, "::1"]] as const) {
    if (!(await free(port, host))) throw new Error(`port ${port} is in use`);
  }
  const chains = otherChains(process.env);
  // Read before anything starts, so that a missing key stops here.
  const keys = {
    sponsor: key("sponsor"), agent: key("agent"), execution: key("funder"), relayer: key("deployer"), keeper: key("keeper"),
    // Pays for payments only, so that it never shares a sequence number with another service.
    payments: await ownAccount("payments"),
    // Pays only to keep contracts and passkey accounts from being archived.
    upkeep: await ownAccount("upkeep"),
    // Pay the fees of the queued withdrawals and of the agent in groups that hold USDC, XLM or both.
    groupKeeper: await ownAccount("group-keeper"), groupAgentSource: await ownAccount("group-agent-source"),
    // Pays for paying full goals and sending money back from missed ones.
    goalKeeper: await ownAccount("goal-keeper"),
    // Pays for finishing transfers from another chain.
    ...(chains.wanted ? { arrivals: await ownAccount("arrivals") } : {}),
  };

  const postgresReachable = await reachable(POSTGRES_AT);
  const dbPassword = ensureAppDbPassword({
    volumeExists: () => postgresReachable || composePgVolumeExists(PROJECT),
  });
  if (!postgresReachable || !(await reachable(TEMPORAL))) {
    console.log("starting Postgres and Temporal (they are left running afterwards)");
    execFileSync("docker", ["compose", "-p", PROJECT, "-f", "infra/compose.yaml", "up", "-d", "--wait", "--no-recreate"], {
      cwd: ROOT, stdio: "inherit", env: { ...process.env, SYNC_DB_PASSWORD: dbPassword },
    });
  }
  const admin = createPool(appDatabaseUrl("sync_stellar", { port: PG_PORT, password: dbPassword }));
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname = 'sync_try'")).rowCount) await admin.query("CREATE DATABASE sync_try");
  await admin.end();
  const DATABASE_URL = appDatabaseUrl("sync_try", { port: PG_PORT, password: dbPassword });
  const pool = createPool(DATABASE_URL);
  await migrate(pool);
  await migrateSupervisor(pool);
  // Look-ups, forms, noted wishes and closing an account stay off unless they are named when the app is started.
  const asked = (...names: string[]) => Object.fromEntries(names.flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : []));
  const assistant: Record<string, string> = { ...await assistantEnv(pool, undefined, process.env.SYNC_DEMO ? process.env.ANTHROPIC_API_KEY : undefined), ...asked("AI_LOOKUPS", "AI_WISHES") };
  if (!chains.wanted && (await pool.query("SELECT 1 FROM bridge_arrivals WHERE burn_issued_at IS NOT NULL LIMIT 1")).rowCount) {
    console.warn("Transfers from another chain were started in this app. Start it with OTHER_CHAINS=1, or nothing follows them.");
  }
  await pool.end();

  const web = new URL("apps/web/", ROOT);
  const vite = new URL("node_modules/vite/bin/vite.js", web).pathname;
  const built = new URL("web-dist/", work()).pathname;
  console.log("building the web app");
  execFileSync(process.execPath, [vite, "build", "--outDir", built, "--emptyOutDir", "--logLevel", "warn"], {
    cwd: web, stdio: "inherit", env: { ...process.env, VITE_AGENT_PUBLIC_KEY: keys.agent.publicKey() },
  });

  const pins = parseWasmPins(process.env.GROUP_WASM_HASHES);
  // No SPONSOR_LIMITS: the fee limits are the ones in the code.
  const shared = {
    DATABASE_URL, SIGNED_BYTES_KEYS: localSignedBytesKeys(), STELLAR_RPC_URL: RPC_URL, STELLAR_NETWORK_PASSPHRASE: PASSPHRASE,
    GROUP_WASM_HASHES: Object.entries(pins).map((e) => e.join("=")).join(","),
  };
  const sending = emailSending();
  const emailEnv = { WALLET_LOGIN: "1", EMAIL_LOGIN: "1", ...sending.env, ...localEmailKeys() };
  for (const service of services(keys, shared, { origin: ORIGIN, apiPort: API_PORT, webPort: WEB_PORT, queue: "sync-try", web, vite, built }, { ...emailEnv, ...assistant, ...asked("ACCOUNT_CLOSING"), ...asked("EXIT_CHECK"), ...privateEnv(process.env.SYNC_PRIVATE_ENV), ...alertEnv(new URL(".secrets/safety-alerts/push.env", ROOT)), ...chains.apiEnv })) start(service.name, service.args, service.env, service.cwd);
  // Optional read-only market collector, off by default; nothing in startup waits for it.
  if (process.env.MARKET_RECORDS === "1") {
    start("watcher", [new URL("workers/watcher/src/main.ts", ROOT).pathname], { DATABASE_URL, STELLAR_RPC_URL: RPC_URL }, ROOT, true);
  }

  for (let i = 0; i < 120 && !stopping; i++) {
    if (await fetch(`${ORIGIN}/healthz`).then((r) => r.ok, () => false)) {
      // The demo says it in its own words.
      if (process.env.SYNC_DEMO) return;
      console.log(`\nReady on testnet: ${ORIGIN}\n${sending.real ? `Sign-in codes go ${sending.env.EMAIL_ONLY_TO === "*" ? "to anyone" : "to the allowed inboxes"} by real email` : `Local mailbox: http://127.0.0.1:${MAILBOX_PORT}`}\nSync's AI is ${assistant.AI_ENABLED ? "on" : "off (no .secrets/anthropic.env)"}\nLogs are in .secrets/try. Ctrl-C stops the app.`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!stopping) throw new Error("the app did not come up; see the logs in .secrets/try");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => stop(0));
  main().catch((error: unknown) => {
    console.error(redactDatabaseUrl((error as Error).message));
    stop(1);
  });
}
