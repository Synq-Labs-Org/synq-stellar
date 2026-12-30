/**
 * Keeps the redemption worker running for local testnet development: it is restarted after a crash, more slowly each
 * time, and stopped with its parent. The worker's key only pays fees; it is taken from the environment and never printed.
 *
 *   REDEMPTION_SECRET_KEY=... node scripts/dev/redemption.mjs
 *
 * `superviseRedemption(env)` does the same inside another script and returns the function that stops it.
 */
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appDatabaseUrl } from "../lib/app-database.ts";
import { localSignedBytesKeys } from "./signed-bytes-key.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const HEALTHY_AFTER_MS = 60_000;
const MAX_DELAY_MS = 60_000;

export function superviseRedemption(env, { command = ["workers/redemption/src/main.ts"], log = (line) => console.log(`[redemption] ${line}`), delayMs = 1000 } = {}) {
  let child = null;
  let timer = null;
  let stopping = false;
  let delay = delayMs;

  const start = () => {
    const started = Date.now();
    child = spawn(process.execPath, command, { cwd: root, env, stdio: "inherit" });
    child.once("exit", (code, signal) => {
      child = null;
      if (stopping) return;
      if (Date.now() - started > HEALTHY_AFTER_MS) delay = delayMs;
      log(`worker exited (${signal ?? code}); starting it again in ${delay} ms`);
      timer = setTimeout(start, delay);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    });
  };
  start();

  return async function stop() {
    stopping = true;
    clearTimeout(timer);
    if (!child) return;
    const running = child;
    const exited = new Promise((resolve) => running.once("exit", resolve));
    running.kill("SIGTERM");
    const forced = setTimeout(() => running.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(forced);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (!env.REDEMPTION_SECRET_KEY) {
    console.error("[redemption] set REDEMPTION_SECRET_KEY to the secret of a funded testnet account that nothing else uses");
    process.exit(1);
  }
  const stop = superviseRedemption({
    ...env,
    DATABASE_URL: env.DATABASE_URL || appDatabaseUrl("sync_stellar", { port: Number(env.SYNC_PG_PORT || 55439), env }),
    STELLAR_RPC_URL: env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
    STELLAR_NETWORK_PASSPHRASE: env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015",
    SIGNED_BYTES_KEYS: env.SIGNED_BYTES_KEYS || localSignedBytesKeys(),
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void stop().then(() => process.exit(0)));
}
