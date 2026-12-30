/**
 * The AI's settings. It is off unless `AI_ENABLED` is 1. The secrets are taken out of the environment, and Claude's key
 * is held only inside the object that sends requests.
 */
import { createHash, randomBytes } from "node:crypto";
import type { TextCipher } from "@sync-stellar/assistant/postgres";
import { CARD_SWITCHES, type Lookups } from "@sync-stellar/assistant/shapes";
import { signedBytesCipher } from "@sync-stellar/ledger";
import { createClaude, type ClaudeCall, type Transport } from "./request.ts";

export interface AssistantSettings {
  readonly databaseUrl: string;
  /** For the reads, as the `sync_ai` login. */
  readonly readDatabaseUrl: string | null;
  readonly claude: ClaudeCall | null;
  readonly cipher: TextCipher | null;
  /** The most caged processes at once. */
  readonly cages: number;
  /** Names this process among those that run turns. */
  readonly owner: string;
  /** What `AI_LOOKUPS` switches on; nothing when left out. */
  readonly lookups?: Lookups | undefined;
}

/** The names `AI_LOOKUPS` may hold, parted by commas. A look-up this build has not got is a mistake, not a silence. */
const SWITCHABLE = ["money_options", "coin_market", "coin_facts", "mood", "look_back", "pool_facts", "draft_rules", "draft_actions"] as const;
function lookupsOf(value: string | undefined, wishes: boolean): Lookups {
  const named = (value ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  if (!named.every((name) => (SWITCHABLE as readonly string[]).includes(name))) throw new Error(`AI_LOOKUPS may name only ${SWITCHABLE.join(", ")}`);
  const on = (name: (typeof SWITCHABLE)[number]) => named.includes(name);
  const cards = { ...CARD_SWITCHES, money_options: on("money_options"), coin_facts: on("coin_facts"), mood: on("mood"), look_back: on("look_back"), pool_facts: on("pool_facts"), ...(wishes ? { wishes: true } : {}) };
  const coinMarket = on("coin_market");
  const drafts = { rules: on("draft_rules"), actions: on("draft_actions") };
  // With both draft switches off nothing about drafts is there at all.
  return drafts.rules || drafts.actions ? { cards: { ...cards, draft: true }, coinMarket, drafts } : { cards, coinMarket };
}

const SECRETS = ["ANTHROPIC_API_KEY", "AI_DATABASE_PASSWORD", "AI_TEXT_KEYS"] as const;

function apiKeyOf(key: string): string {
  if (key.startsWith("sk-ant-admin") || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error("ANTHROPIC_API_KEY must be a non-admin key containing only visible ASCII");
  }
  return key;
}

function cipherOf(keys: string): TextCipher | null {
  try {
    // Never without an argument: that would fall back to the keys of signed transactions.
    return signedBytesCipher(keys);
  } catch {
    // The library's message can echo the input.
    throw new Error("AI_TEXT_KEYS is not a key list");
  }
}

export function assistantSettings(env: NodeJS.ProcessEnv, databaseUrl: string, transport?: Transport): AssistantSettings | null {
  const [key, password, textKeys] = SECRETS.map((name) => {
    const value = env[name];
    delete env[name];
    return value;
  });
  if (env.AI_ENABLED !== "1") return null;
  const cages = Number(env.AI_CAGES ?? 2);
  // Questions seen by the group and questions seen by one person each need a place of their own.
  if (!Number.isInteger(cages) || cages < 2 || cages > 8) throw new Error("AI_CAGES must be a whole number from 2 to 8");
  let readDatabaseUrl: string | null = null;
  if (password) {
    const url = new URL(databaseUrl);
    url.username = "sync_ai";
    url.password = encodeURIComponent(password);
    readDatabaseUrl = url.href;
  }
  const lookups = lookupsOf(env.AI_LOOKUPS, wishesOn(env));
  return {
    databaseUrl, readDatabaseUrl, cages, lookups,
    claude: key ? createClaude(apiKeyOf(key), transport, lookups) : null,
    cipher: cipherOf(textKeys ?? ""),
    owner: env.AI_OWNER || `api-${env.PORT ?? 8787}`,
  };
}

/** "What I understood" and "You two differ". Off unless `AI_WISHES` is 1; anything else but empty or 0 is a mistake. */
export function wishesOn(env: NodeJS.ProcessEnv): boolean {
  if (![undefined, "", "0", "1"].includes(env.AI_WISHES)) throw new Error("AI_WISHES must be 1 or 0");
  return env.AI_WISHES === "1";
}

/**
 * For what Sync remembers, which is seen and erased also with the AI off. Read before `assistantSettings`, which takes the
 * keys out of the environment. A bad key list is its business too: here the private words just stay closed.
 */
export function memoryKeys(env: NodeJS.ProcessEnv): { readonly cipher: TextCipher | null; readonly markKey: Buffer } {
  const keys = env.AI_TEXT_KEYS;
  let cipher: TextCipher | null = null;
  try {
    // Never without an argument, and never with an empty one.
    if (keys) cipher = signedBytesCipher(keys);
  } catch {
    cipher = null;
  }
  return { cipher, markKey: keys ? createHash("sha256").update(`wish-mark:${keys}`).digest() : randomBytes(32) };
}
