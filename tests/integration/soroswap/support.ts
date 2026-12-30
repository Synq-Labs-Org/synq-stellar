/** Real Postgres (throwaway database) and real Temporal (own task queue) from infra/compose.yaml. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { migrateDca } from "../../../packages/dca/src/store.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";

export const ADDRESS = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
export const NETWORK_ID = "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
export const GROUP = "00000000-0000-4000-8000-000000000011";

export async function seeded() {
  const db = await temporaryDatabase();
  const user = "00000000-0000-4000-8000-000000000010";
  await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'fixture', $2)", [user, NETWORK_ID]);
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'dca test', $3)", [GROUP, "5".repeat(64), user]);
  await migrateDca(db.pool);
  return db;
}

export const taskQueue = () => `sync-dca-test-${randomUUID()}`;

export async function until(check: () => Promise<boolean>, seconds = 60): Promise<void> {
  for (let i = 0; i < seconds * 5; i++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error("timed out");
}

export interface Child { readonly process: ChildProcess; readonly exited: Promise<NodeJS.Signals | number | null>; readonly output: string[] }

export async function startWorker(queue: string, url: string, mode: "live" | "fixture", crashAt: string): Promise<Child> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./dca-worker.ts", import.meta.url)), ADDRESS, queue, url, mode, crashAt],
    { stdio: ["ignore", "pipe", "inherit"] });
  const output: string[] = [];
  const exited = new Promise<NodeJS.Signals | number | null>((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => { output.push(chunk.toString()); if (chunk.toString().includes("ready")) resolve(); });
    void exited.then((code) => reject(new Error(`worker exited ${code}`)));
  });
  return { process: child, exited, output };
}
