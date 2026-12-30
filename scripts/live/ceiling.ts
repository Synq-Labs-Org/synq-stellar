/**
 * One XLM ceiling for scripts run by hand, held across every run: each run reserves the most it may spend before it
 * sends anything and records what it did spend afterwards. A run that stops part way keeps its whole reservation.
 * The record is .secrets/gaps/spent.json, or SYNC_SPEND_FILE.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { rpc } from "../../packages/identity/test/sdk.ts";
import { sendingCeiling } from "./asset-group.ts";

const FILE = process.env.SYNC_SPEND_FILE ?? fileURLToPath(new URL("../../.secrets/gaps/spent.json", import.meta.url));

/** Undefined for a dry run. Sending needs SYNC_SEND_TESTNET=1, --send and --max-xlm. */
export function spendingRun(name: string, mostXlm: number, argv = process.argv, env = process.env) {
  const send = sendingCeiling(argv, env);
  if (!send) return undefined;
  const max = Number(send.maxStroops) / 1e7;
  const runs: { name: string; reserved: number; spent: number | null }[] = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
  const before = runs.reduce((sum, r) => sum + (r.spent ?? r.reserved), 0);
  if (before + mostXlm > max) throw new Error(`not started: ${before.toFixed(4)} XLM already counted and this run may spend ${mostXlm}, above ${max}`);
  const run: (typeof runs)[number] = { name, reserved: mostXlm, spent: null };
  runs.push(run);
  const save = () => { mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 }); writeFileSync(FILE, `${JSON.stringify(runs, null, 1)}\n`, { mode: 0o600 }); };
  save();
  return {
    /** What this run spent in all, in XLM. */
    spent(xlm: number) {
      run.spent = xlm;
      save();
      console.log(`spent by this run ${xlm.toFixed(4)} XLM; by all runs ${(before + xlm).toFixed(4)} of ${max}`);
    },
  };
}

/** The XLM these accounts hold between them, in stroops: what a run spent is how much this fell. */
export async function xlmHeld(server: Pick<rpc.Server, "getAccountEntry">, accounts: readonly string[]): Promise<bigint> {
  let total = 0n;
  for (const account of accounts) total += (await server.getAccountEntry(account)).balance;
  return total;
}
