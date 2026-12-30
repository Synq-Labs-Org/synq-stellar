/**
 * Three test friends on testnet for the app started by scripts/try/start.ts: Maya, Arjun and Lina, each with a software
 * passkey and a real testnet account, a shared group with money in it, and a watcher that answers the owner. See
 * docs/TRY_IT.md.
 *
 *   node scripts/try/friends.ts start    the friends' API and watcher, detached
 *   node scripts/try/friends.ts stop     both of them
 *   node scripts/try/friends.ts setup    the friends, their group and money (safe to run again; needs the API running)
 *   node scripts/try/friends.ts meet     the friends without a group or test dollars, started and asking FRIENDS_OWNER
 *   node scripts/try/friends.ts status   what the ledger says now
 *   node scripts/try/friends.ts allow-payments [xlm]   the operator's step that lets payments pay their fees (20)
 *   node scripts/try/friends.ts api | watch    one of the two in the foreground
 */
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API, DIR, isEntry, write } from "./friends-env.ts";

const PIDS = `${DIR}/pids.json`;
const SELF = fileURLToPath(import.meta.url);

const running = (): Record<string, number> => (existsSync(PIDS) ? JSON.parse(readFileSync(PIDS, "utf8")) as Record<string, number> : {});
/** Only a process that is still this script is one of ours. */
async function alive(pid: number): Promise<boolean> {
  const { execFileSync } = await import("node:child_process");
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).includes("scripts/try/friends.ts");
  } catch {
    return false;
  }
}
const up = () => fetch(`${API}/healthz`).then((r) => r.ok, () => false);

async function launch(part: "api" | "watch"): Promise<void> {
  const pids = running();
  if (pids[part] && await alive(pids[part])) return console.log(`${part} is already running (${pids[part]})`);
  const log = openSync(`${DIR}/${part}.log`, "a", 0o600);
  const child = spawn(process.execPath, [SELF, part], { detached: true, stdio: ["ignore", log, log], cwd: fileURLToPath(new URL("../../", import.meta.url)) });
  child.unref();
  write(PIDS, JSON.stringify({ ...running(), [part]: child.pid }));
  console.log(`started ${part} (${child.pid}); log ${DIR}/${part}.log`);
}

async function main(command: string | undefined): Promise<void> {
  if (command === "api") {
    const close = await (await import("./friends-api.ts")).serve();
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void close().then(() => process.exit(0)));
  } else if (command === "watch") {
    // The API may still be starting.
    for (let i = 0; i < 60 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
    await (await import("./friends-watch.ts")).watch();
  } else if (command === "setup") {
    const pids = running();
    if (pids.watch && await alive(pids.watch)) throw new Error("stop the watcher first: both write the same state");
    if (!(await up())) throw new Error(`the friends' API is not running: node scripts/try/friends.ts api`);
    await (await import("./friends-setup.ts")).setup();
  } else if (command === "meet") {
    await launch("api");
    for (let i = 0; i < 90 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
    if (!(await up())) throw new Error(`the friends' API did not come up; see ${DIR}/api.log`);
    await (await import("./friends-setup.ts")).meet();
    await launch("watch");
  } else if (command === "status") await (await import("./friends-setup.ts")).report();
  else if (command === "allow-payments") await (await import("./friends-setup.ts")).allowPayments(Number(process.argv[3] ?? 20));
  else if (command === "start") {
    await launch("api");
    for (let i = 0; i < 90 && !(await up()); i++) await new Promise((r) => setTimeout(r, 1000));
    if (!(await up())) throw new Error(`the friends' API did not come up; see ${DIR}/api.log`);
    await launch("watch");
  } else if (command === "stop") {
    for (const [part, pid] of Object.entries(running())) {
      if (!(await alive(pid))) continue;
      process.kill(pid, "SIGTERM");
      console.log(`stopped ${part} (${pid})`);
    }
    rmSync(PIDS, { force: true });
  } else throw new Error("usage: node scripts/try/friends.ts start|stop|setup|meet|status|allow-payments|api|watch");
}

if (isEntry(import.meta.url)) {
  main(process.argv[2]).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
