#!/usr/bin/env node
/**
 * One command for a local testnet development stack: Postgres, Temporal, migrations, the API and the web app.
 *
 *   node scripts/dev/dev.mjs           run until Ctrl-C
 *   node scripts/dev/dev.mjs --check   boot, prove the health endpoints and web page are stable, shut down, exit 0 or 1
 *   node scripts/dev/dev.mjs --help    print the usage and start nothing; any other argument is refused
 *
 * It stops only what it started: containers that were already running are reused and left running.
 * Overrides: SYNC_PROJECT, SYNC_PG_PORT, SYNC_TEMPORAL_PORT, PORT, PUBLIC_ORIGIN, WEB_PORT, STELLAR_RPC_URL.
 * PUBLIC_ORIGIN defaults to the address the web app is served on (localhost, WEB_PORT or 5173): passkeys only work there.
 * The web app is served on http://localhost:WEB_PORT (5173).
 * No secret is needed. Without SPONSOR_SECRET_KEY the API signs users in but submits nothing.
 * With REDEMPTION_SECRET_KEY the redemption worker is run and restarted beside the API; with RELAYER_SECRET_KEY the
 * workflow worker; with AGENT_SECRET_KEY and EXECUTION_SOURCE_SECRET_KEY the execution worker.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appDatabaseUrl, composePgVolumeExists, ensureAppDbPassword, redactDatabaseUrl } from "../lib/app-database.ts";
import { superviseRedemption } from "./redemption.mjs";
import { localSignedBytesKeys } from "./signed-bytes-key.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
const usage = "usage: node scripts/dev/dev.mjs [--check | --help]";
// Refused before anything starts: a mistyped flag must not boot the stack.
if (args.includes("--help") || args.includes("-h")) {
  console.log(usage);
  process.exit(0);
}
if (args.some((arg) => arg !== "--check")) {
  console.error(usage);
  process.exit(2);
}
const check = args.includes("--check");
const env = process.env;
const project = env.SYNC_PROJECT || "sync-stellar";
const pgPort = Number(env.SYNC_PG_PORT || 55439);
const temporalPort = Number(env.SYNC_TEMPORAL_PORT || 57239);
const apiPort = Number(env.PORT || 8787);
const api = `http://127.0.0.1:${apiPort}`;
const webPort = Number(env.WEB_PORT || 5173);
const web = `http://localhost:${webPort}`;
const STABLE_PROBES = 10;
const SERVICES = { postgres: [5432, pgPort], temporal: [7233, temporalPort] };

const log = (message) => console.log(`[dev ${new Date().toISOString()}] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, stdio: "inherit", ...options });
const read = (command, args) => execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();

let stopping = false;
const children = []; // [name, process]: the API and the web server
let cleanup = async () => {};
let stopWorker = async () => {};

async function finish(code) {
  if (stopping) return;
  stopping = true;
  try {
    await cleanup();
  } catch (error) {
    console.error(`[dev] shutdown failed: ${error.message}`);
    code = 1;
  }
  process.exit(code);
}

function portFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = createServer();
    // Only a taken port counts: a machine without IPv6 refuses ::1 for another reason.
    server.once("error", (error) => resolve(error.code !== "EADDRINUSE"));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

function start(name, script, options) {
  const child = spawn(process.execPath, [script], { stdio: "inherit", ...options });
  children.push([name, child]);
  child.once("exit", (code, signal) => {
    if (!stopping) {
      console.error(`[dev] ${name} exited unexpectedly (${signal ?? code})`);
      void finish(1);
    }
  });
}

async function stop([name, child]) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const forced = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(forced);
  log(`${name} stopped`);
}

async function main() {
  const pinned = readFileSync(join(root, ".nvmrc"), "utf8").trim();
  if (process.versions.node !== pinned) throw new Error(`Node ${pinned} is pinned in .nvmrc, running ${process.versions.node}`);
  if (!(await portFree(apiPort))) throw new Error(`port ${apiPort} is in use; set PORT`);
  // The web server listens on "localhost", which may be either loopback address.
  if (!(await portFree(webPort)) || !(await portFree(webPort, "::1"))) throw new Error(`port ${webPort} is in use; set WEB_PORT`);

  if (!existsSync(join(root, "node_modules"))) {
    log("installing dependencies from the lockfile");
    run("pnpm", ["install", "--frozen-lockfile"]);
  }

  // Load or generate the app database password before invoking docker compose (which requires SYNC_DB_PASSWORD).
  const dbPassword = ensureAppDbPassword({ env, volumeExists: () => composePgVolumeExists(project) });
  const composeEnv = { ...env, SYNC_DB_PASSWORD: dbPassword };

  // The committed compose file fixes the host ports, so other ports need an override.
  const files = ["-f", join(root, "infra/compose.yaml")];
  let overrideDir = null;
  if (pgPort !== 55439 || temporalPort !== 57239) {
    overrideDir = mkdtempSync(join(tmpdir(), "sync-dev-"));
    const override = join(overrideDir, "ports.yaml");
    writeFileSync(override, `services:
  postgres:
    ports: !override ["127.0.0.1:${pgPort}:5432"]
  temporal:
    ports: !override ["127.0.0.1:${temporalPort}:7233"]
`);
    files.push("-f", override);
  }
  const compose = ["compose", "-p", project, ...files];
  const listed = (...args) => execFileSync("docker", [...compose, "ps", "--services", ...args], { cwd: root, encoding: "utf8", env: composeEnv }).trim().split("\n").filter(Boolean);
  const existing = listed("-a");
  const running = listed();
  const toStart = Object.keys(SERVICES).filter((name) => !running.includes(name));
  const volumes = () => read("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`]).split("\n").filter(Boolean);
  const hadVolumes = volumes().length > 0;

  for (const name of running) {
    const [inside, wanted] = SERVICES[name] ?? [];
    if (!inside) continue;
    const published = execFileSync("docker", [...compose, "port", name, String(inside)], { cwd: root, encoding: "utf8", env: composeEnv }).trim();
    if (!published.endsWith(`:${wanted}`)) throw new Error(`${project}/${name} already runs on ${published}, not port ${wanted}`);
    log(`reusing ${project}/${name}, which was already running; it will be left running`);
  }

  cleanup = async () => {
    await stopWorker();
    await Promise.all(children.map(stop));
    if (toStart.length > 0) {
      if (existing.length === 0) {
        // Everything in this project is ours. Data survives an interactive run; a check leaves nothing behind.
        const removeVolumes = check && !hadVolumes;
        run("docker", [...compose, "down", ...(removeVolumes ? ["--volumes"] : [])], { env: composeEnv });
        log(`removed the containers this run created in project ${project}${removeVolumes ? " and their volumes" : ""}`);
      } else {
        run("docker", [...compose, "stop", ...toStart], { env: composeEnv });
        log(`stopped the containers this run started: ${toStart.join(", ")}`);
      }
    }
    if (overrideDir) rmSync(overrideDir, { recursive: true, force: true });
  };

  if (toStart.length > 0) {
    log(`starting ${toStart.join(", ")} in compose project ${project}`);
    run("docker", [...compose, "up", "-d", "--wait", "--no-recreate", ...toStart], { env: composeEnv });
  }

  const childEnv = {
    ...env,
    DATABASE_URL: appDatabaseUrl("sync_stellar", { port: pgPort, password: dbPassword }),
    TEMPORAL_ADDRESS: `127.0.0.1:${temporalPort}`,
    PUBLIC_ORIGIN: env.PUBLIC_ORIGIN || web,
    HOST: "127.0.0.1",
    PORT: String(apiPort),
    SIGNED_BYTES_KEYS: env.SIGNED_BYTES_KEYS || localSignedBytesKeys(),
  };
  delete childEnv.SYNC_DB_PASSWORD;
  // Only the worker is given its key.
  const redemptionKey = env.REDEMPTION_SECRET_KEY;
  delete childEnv.REDEMPTION_SECRET_KEY;
  const relayerKey = env.RELAYER_SECRET_KEY;
  const agentKey = env.AGENT_SECRET_KEY;
  const sourceKey = env.EXECUTION_SOURCE_SECRET_KEY;
  delete childEnv.RELAYER_SECRET_KEY;
  delete childEnv.AGENT_SECRET_KEY;
  delete childEnv.EXECUTION_SOURCE_SECRET_KEY;
  run(process.execPath, ["scripts/dev/migrate.mjs"], { env: childEnv });

  start("API", "apps/api/src/main.ts", { cwd: root, env: childEnv });
  // The web server needs no secret and is given none.
  const webEnv = { ...childEnv, API_URL: api, WEB_PORT: String(webPort) };
  delete webEnv.SPONSOR_SECRET_KEY;
  delete webEnv.SIGNED_BYTES_KEYS;
  delete webEnv.DATABASE_URL;
  delete webEnv.SYNC_DB_PASSWORD;
  const webRoot = join(root, "apps/web");
  start("web server", join(webRoot, "node_modules/vite/bin/vite.js"), { cwd: webRoot, env: webEnv });

  const chain = {
    ...childEnv,
    STELLAR_RPC_URL: env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
    STELLAR_NETWORK_PASSPHRASE: env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015",
  };
  delete chain.SPONSOR_SECRET_KEY;
  const workers = [];
  if (redemptionKey) workers.push(superviseRedemption({ ...chain, REDEMPTION_SECRET_KEY: redemptionKey }));
  if (relayerKey) {
    workers.push(superviseRedemption({ ...chain, RELAYER_SECRET_KEY: relayerKey },
      { command: ["workers/workflow/src/main.ts"], log: (line) => console.log(`[workflow] ${line}`) }));
  }
  if (agentKey && sourceKey) {
    workers.push(superviseRedemption({ ...chain, AGENT_SECRET_KEY: agentKey, EXECUTION_SOURCE_SECRET_KEY: sourceKey },
      { command: ["workers/execution/src/main.ts"], log: (line) => console.log(`[execution] ${line}`) }));
  }
  stopWorker = async () => { await Promise.all(workers.map((stop) => stop())); };

  const probe = async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return { status: response.status, body: await response.text() };
    } catch {
      return { status: 0, body: "no response" };
    }
  };
  const deadline = Date.now() + 90_000;
  let streak = 0;
  while (streak < STABLE_PROBES) {
    // The last probe goes through the web server's proxy, as the browser's requests do.
    const [live, ready, page, proxied] = await Promise.all([`${api}/healthz`, `${api}/readyz`, `${web}/`, `${web}/healthz`].map(probe));
    const pageOk = page.status === 200 && page.body.includes('id="root"') && proxied.status === 200;
    const ok = live.status === 200 && ready.status === 200 && pageOk;
    streak = ok ? streak + 1 : 0;
    log(`probe ${ok ? `${streak}/${STABLE_PROBES}` : "not ready"}: healthz ${live.status} ${live.body} | readyz ${ready.status} ${ready.body} | web ${page.status}, proxied healthz ${proxied.status}`);
    if (Date.now() > deadline) throw new Error("health endpoints and web page did not become stable within 90 s");
    if (streak < STABLE_PROBES) await sleep(1100); // the API caches health for one second
  }
  log(`ready: open ${web} (API health: ${api}/readyz)`);
  if (check) return finish(0);
  log("press Ctrl-C to stop");
}

process.on("SIGINT", () => void finish(0));
process.on("SIGTERM", () => void finish(0));
process.on("SIGHUP", () => void finish(0));
main().catch((error) => {
  console.error(`[dev] ${redactDatabaseUrl(error.message)}`);
  void finish(1);
});
