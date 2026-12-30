/**
 * Where the test friends keep things, their keys and state, and the XLM ceiling. TESTNET only. Keys are read, never
 * printed. Everything private is in .secrets/try-friends of the main checkout (mode 600), also when run from a worktree.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair, rpc } from "../../packages/identity/test/sdk.ts";
import { appDatabaseUrl } from "../lib/app-database.ts";
import { createJournal, type JournalState } from "../live/journal.ts";
import { client, RPC_URL, testnetOnly } from "./common.ts";
import { XLM_CEILING, type Paid } from "./friends-rules.ts";

export { client, RPC_URL, testnetOnly };
const HERE = fileURLToPath(new URL("../../", import.meta.url));
/** `SYNC_MAIN` names this checkout instead, so that the demo never looks into another one. */
export const MAIN = process.env.SYNC_MAIN ?? dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: HERE, encoding: "utf8" }).trim());

export const DB_NAME = process.env.FRIENDS_DB ?? "sync_try";
if (DB_NAME !== "sync_try" && !/^sync_friends_[a-z0-9_]+$/.test(DB_NAME)) throw new Error("FRIENDS_DB must be sync_try or sync_friends_*");
export const databaseUrl = (): string => appDatabaseUrl(DB_NAME, { port: Number(process.env.SYNC_PG_PORT || 55439) });
export const DIR = process.env.FRIENDS_DIR ?? `${MAIN}/.secrets/try-friends`;
export const PORT = Number(process.env.FRIENDS_PORT ?? 8862);
/** The friends' own origin. No page is served there: it only decides what their passkeys and requests say. */
export const ORIGIN = "http://localhost:5262";
export const API = `http://127.0.0.1:${PORT}`;
export const OWNER = process.env.FRIENDS_OWNER ?? "firstguy";
/** A rehearsal moves less of each. */
export const SCALE = Number(process.env.FRIENDS_SCALE ?? 1);

mkdirSync(DIR, { recursive: true, mode: 0o700 });

export function write(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** A key of the friends' own, made the first time: never one of the app's, so no sequence number is shared. */
export function ownKey(name: "sponsor" | "relayer" | "bank"): Keypair {
  const file = `${DIR}/${name}.secret`;
  if (!existsSync(file)) writeFileSync(file, `${Keypair.random().secret()}\n`, { mode: 0o600, flag: "wx" });
  try {
    return Keypair.fromSecret(readFileSync(file, "utf8").trim());
  } catch {
    throw new Error(`the key file for ${name} does not hold a secret key`);
  }
}
export const KEY_NAMES = ["sponsor", "relayer", "bank"] as const;

export const server = async (): Promise<rpc.Server> => (await client.rpc()) as rpc.Server;

export async function funded(pair: Keypair): Promise<void> {
  if (await (await server()).getAccount(pair.publicKey()).then(() => true, () => false)) return;
  const answer = await fetch(`https://friendbot.stellar.org/?addr=${pair.publicKey()}`);
  if (!answer.ok) throw new Error(`the testnet faucet refused (${answer.status}); try again`);
}

/** The test XLM that has left the friends' three accounts. Each was given 10,000 by the faucet. */
export async function xlmUsed(dir = DIR): Promise<number> {
  const rpcServer = await server();
  let used = 0;
  for (const name of KEY_NAMES) {
    const file = `${dir}/${name}.secret`;
    if (!existsSync(file)) continue;
    const account = await rpcServer.getAccountEntry(Keypair.fromSecret(readFileSync(file, "utf8").trim()).publicKey()).catch(() => null);
    if (account) used += 10_000 - Number(account.balance) / 1e7;
  }
  return used;
}
export async function underCeiling(): Promise<void> {
  const used = await xlmUsed();
  if (used > XLM_CEILING) throw new Error(`stopped: ${used.toFixed(1)} test XLM used, over the ceiling of ${XLM_CEILING}`);
}

export const NAMES = ["maya", "arjun", "lina"] as const;
export type Name = (typeof NAMES)[number];
export const PEOPLE: Record<Name, { display: string; usernames: string[] }> = {
  maya: { display: "Maya Rao", usernames: ["maya_rao", "maya_rao_goa", "maya_rao_t"] },
  arjun: { display: "Arjun Mehta", usernames: ["arjun_mehta", "arjun_mehta_goa", "arjun_mehta_t"] },
  lina: { display: "Lina Costa", usernames: ["lina_costa", "lina_costa_goa", "lina_costa_t"] },
};

export interface Friend { userId: string; username: string; passkey: string; privateJwk: Record<string, unknown>; counter: number; account: string }
/** A signed group call kept until it has an answer, so that a rerun asks about it and sends nothing new. */
export interface PendingCall { operationId: string; assertion: unknown; expiresAt: string }
export interface State extends JournalState {
  friends: Partial<Record<Name, Friend>>;
  groupId?: string;
  done: Record<string, string>;
  calls: Record<string, PendingCall>;
  paid?: Paid;
}

const STATE = `${DIR}/state.json`;
export const loadState = (): State => (existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, "utf8")) as State
  : { pending: {}, txs: {}, friends: {}, done: {}, calls: {} });
export const saveState = (state: State): void => write(STATE, `${JSON.stringify(state, null, 1)}\n`);
export const journalOf = (state: State) => createJournal({ client, state, save: () => saveState(state) });

export const isEntry = (url: string): boolean => !!process.argv[1] && url === pathToFileURL(process.argv[1]).href;
