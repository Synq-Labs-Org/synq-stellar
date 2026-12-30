/** The local app's AI settings: off without the owner's key, and a login that works with it. */
import { randomBytes } from "node:crypto";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { createPool } from "../../../packages/ledger/src/index.ts";
import { assistantEnv, scramVerifier } from "../../../scripts/try/assistant.ts";

/** What the setup wrote for the database, in place of a pool. */
const listening = () => {
  const said: string[] = [];
  return { said, pool: { query: async (text: string) => { said.push(text); } } as unknown as Parameters<typeof assistantEnv>[0] };
};
const folder = () => mkdtempSync(join(tmpdir(), "assistant-setup-"));
const at = (dir: string) => pathToFileURL(`${dir}/`);

it("works out what Postgres itself keeps of a password", async () => {
  const pool = createPool(process.env.SYNC_TEST_DATABASE_URL!);
  const client = await pool.connect();
  try {
    // Never committed, so no role is left behind.
    await client.query("BEGIN");
    const role = `setup_${randomBytes(6).toString("hex")}`;
    await client.query("SET LOCAL password_encryption = 'scram-sha-256'");
    await client.query(`CREATE ROLE ${role} PASSWORD 'made-up-word'`);
    const kept = (await client.query("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [role])).rows[0].rolpassword as string;
    const salt = Buffer.from(/:([^$]+)\$/.exec(kept)![1]!, "base64");
    expect(scramVerifier("made-up-word", salt)).toBe(kept);
    expect(scramVerifier("another-word", salt)).not.toBe(kept);
    await client.query("ROLLBACK");
  } finally {
    client.release();
    await pool.end();
  }
});

it("is off and touches nothing without the owner's key", async () => {
  const { said, pool } = listening();
  expect(await assistantEnv(pool, at(folder()))).toEqual({});
  expect(said).toEqual([]);
});

it("with the key, makes its other secrets once and never says the password", async () => {
  const { said, pool } = listening();
  const dir = folder();
  writeFileSync(join(dir, "anthropic.env"), "ANTHROPIC_API_KEY=not-a-real-key\n", { mode: 0o644 });
  const first = await assistantEnv(pool, at(dir));
  expect(first).toMatchObject({ AI_ENABLED: "1", ANTHROPIC_API_KEY: "not-a-real-key" });
  expect(await assistantEnv(pool, at(dir))).toEqual(first);
  expect(said).toHaveLength(2);
  expect(said.join()).not.toContain(first.AI_DATABASE_PASSWORD);
  for (const file of ["anthropic.env", "assistant.env"]) expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
});

it("without the key any more, still opens what was sealed", async () => {
  const dir = folder();
  writeFileSync(join(dir, "assistant.env"), "AI_DATABASE_PASSWORD=x\nAI_TEXT_KEYS=local1:abc\n");
  expect(await assistantEnv(listening().pool, at(dir))).toEqual({ AI_TEXT_KEYS: "local1:abc" });
});

it.each([
  ["an admin key", "sk-ant-admin01-SECRET_VALUE"],
  ["a non-ASCII character", "sk-ant-api03-SECRET_é"],
])("refuses %s before touching the database or writing assistant.env", async (_what, badKey) => {
  const { said, pool } = listening();
  const dir = folder();
  writeFileSync(join(dir, "anthropic.env"), `ANTHROPIC_API_KEY=${badKey}\n`, { mode: 0o600 });
  await expect(assistantEnv(pool, at(dir))).rejects.toThrow(/ANTHROPIC_API_KEY/);
  await expect(assistantEnv(pool, at(dir))).rejects.not.toThrow(/SECRET/);
  expect(said).toEqual([]);
});
