/**
 * Sync's AI in the local app. It is on once the owner has put the line ANTHROPIC_API_KEY=… into .secrets/anthropic.env,
 * and off without it. Its other two secrets are made here once. All of them go to the API process alone, and no value is
 * ever printed. Groups still have to be let in with apps/api/src/assistant/operator.ts.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Pool } from "../../packages/ledger/src/index.ts";
import { scramVerifier } from "../lib/app-database.ts";
import { ROOT } from "./common.ts";

export { scramVerifier };

const line = (file: URL, name: string): string => {
  chmodSync(file, 0o600);
  const value = new RegExp(`^${name}=(\\S+)$`, "m").exec(readFileSync(file, "utf8"))?.[1];
  if (!value) throw new Error(`.secrets/${file.pathname.split("/").at(-1)} holds no ${name} line`);
  return value;
};

const checkKey = (key: string): string => {
  if (key.startsWith("sk-ant-admin") || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error("ANTHROPIC_API_KEY must be a non-admin key containing only visible ASCII");
  }
  return key;
};

export const readAnthropicKey = (secrets = new URL(".secrets/", ROOT)): string =>
  checkKey(line(new URL("anthropic.env", secrets), "ANTHROPIC_API_KEY"));

/** `given` is a key from the environment, used when there is no file and never written down. */
export async function assistantEnv(pool: Pick<Pool, "query">, secrets = new URL(".secrets/", ROOT), given?: string): Promise<Record<string, string>> {
  const keyFile = new URL("anthropic.env", secrets);
  const own = new URL("assistant.env", secrets);
  // What Sync remembers can be seen and erased also with the AI off, and that needs the text keys.
  if (!existsSync(keyFile) && !given) return existsSync(own) ? { AI_TEXT_KEYS: line(own, "AI_TEXT_KEYS") } : {};
  const key = existsSync(keyFile) ? readAnthropicKey(secrets) : checkKey(given!);
  if (!existsSync(own)) {
    writeFileSync(own, `AI_DATABASE_PASSWORD=${randomBytes(32).toString("hex")}\nAI_TEXT_KEYS=local1:${randomBytes(32).toString("base64")}\n`, { flag: "wx", mode: 0o600 });
  }
  const password = line(own, "AI_DATABASE_PASSWORD");
  await pool.query(`ALTER ROLE sync_ai PASSWORD '${scramVerifier(password)}'`);
  execFileSync(process.execPath, ["build.ts"], { cwd: new URL("workers/research/", ROOT), stdio: "inherit" });
  return { AI_ENABLED: "1", ANTHROPIC_API_KEY: key, AI_DATABASE_PASSWORD: password, AI_TEXT_KEYS: line(own, "AI_TEXT_KEYS") };
}
