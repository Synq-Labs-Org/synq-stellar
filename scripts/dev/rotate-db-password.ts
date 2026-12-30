#!/usr/bin/env node
/**
 * Rotates the password of the local app Postgres database in place without locking the owner out:
 * 1. Verifies the target host is loopback-only and the old password currently connects.
 * 2. Generates a new random password (32+ bytes) and durably writes it to `<file>.next` (mode 0600).
 * 3. Sends only a client-side SCRAM-SHA-256 verifier in `ALTER ROLE` (never the plaintext password).
 * 4. Verifies a brand-new connection succeeds with the new password and the old password is refused.
 * 5. Atomically renames `<file>.next` over `<file>` and fsyncs the directory.
 *
 * Crash safety:
 * - Before `ALTER ROLE` is sent: `<file>` and the database still hold the old password; `<file>.next` is removed.
 * - From the moment `ALTER ROLE` is attempted onward: `<file>` (old) and `<file>.next` (new) are both kept on disk
 *   until the final rename, so the owner can always recover whichever password the server holds.
 *
 * Never accepts passwords on the command line and never prints a password.
 *
 *   node scripts/dev/rotate-db-password.ts [--host 127.0.0.1] [--port 55439] [--user sync] [--database sync_stellar] [--file .secrets/db.env]
 */
import { lstatSync, renameSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createPool } from "../../packages/ledger/src/index.ts";
import {
  APP_DB_ENV_FILE,
  APP_DB_HOST,
  APP_DB_NAME,
  APP_DB_PORT,
  APP_DB_USER,
  appDatabaseUrl,
  assertPrivateFile,
  fsyncDir,
  generateDbPassword,
  readAppDbPassword,
  redactSecret,
  scramVerifier,
  writeDbPasswordFileDurable,
} from "../lib/app-database.ts";
import { dirname } from "node:path";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SCRAM_RE = /^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/;

export type RotationStep =
  | "before_next_write"
  | "after_next_write"
  | "before_alter_role"
  | "after_alter_role"
  | "after_verify_new"
  | "after_verify_old";

export interface RotateOptions {
  host?: string | undefined;
  port?: number | undefined;
  user?: string | undefined;
  database?: string | undefined;
  file?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  passwordBytes?: number | undefined;
  onStep?: ((step: RotationStep) => void | Promise<void>) | undefined;
}

export interface RotateResult {
  host: string;
  port: number;
  user: string;
  database: string;
  file: string;
}

function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
  return trimmed;
}

function quoteIdent(ident: string): string {
  if (!IDENT_RE.test(ident)) throw new Error(`unsafe SQL identifier: ${ident}`);
  return `"${ident.replace(/"/g, '""')}"`;
}

function isAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "28P01" || code === "28000") return true;
  const message = String((error as { message?: unknown }).message ?? "");
  return /password authentication failed|SASL/i.test(message);
}

async function checkConnection(url: string, secret: string): Promise<void> {
  const pool = createPool(url);
  try {
    await pool.query("SELECT 1");
  } catch (error) {
    throw new Error(redactSecret(error instanceof Error ? error.message : String(error), secret));
  } finally {
    await pool.end().catch(() => {});
  }
}

export function assertLocalTarget(host: string, port: number): string {
  const normalized = normalizeHost(host);
  if (!LOCAL_HOSTS.has(normalized)) {
    throw new Error(`refusing non-local database host "${host}"; rotation is allowed only for 127.0.0.1, localhost, or ::1`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid database port: ${port}`);
  }
  return normalized;
}

function existsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function rotateDbPassword(options: RotateOptions = {}): Promise<RotateResult> {
  const host = assertLocalTarget(options.host ?? APP_DB_HOST, options.port ?? APP_DB_PORT);
  const port = options.port ?? APP_DB_PORT;
  const user = options.user ?? APP_DB_USER;
  const database = options.database ?? APP_DB_NAME;
  const file = options.file ?? APP_DB_ENV_FILE;
  const env = options.env ?? process.env;
  const nextFile = `${file}.next`;

  quoteIdent(user);
  quoteIdent(database);

  if (existsNoFollow(file)) assertPrivateFile(file);
  if (existsNoFollow(nextFile)) {
    throw new Error(
      `found existing ${nextFile}; a previous rotation may have stopped after changing the database password. ` +
        `Check which file connects before retrying.`,
    );
  }

  const oldPassword = readAppDbPassword({ env, file });
  const oldUrl = appDatabaseUrl(database, { host, port, user, password: oldPassword });

  // Verify the current password works before creating or changing anything.
  await checkConnection(oldUrl, oldPassword);

  const newPassword = generateDbPassword(options.passwordBytes ?? 32);
  if (newPassword === oldPassword) {
    throw new Error("generated password unexpectedly matched the existing password");
  }
  const newUrl = appDatabaseUrl(database, { host, port, user, password: newPassword });

  const clean = (error: unknown) =>
    redactSecret(redactSecret(error instanceof Error ? error.message : String(error), newPassword), oldPassword);

  let alterAttempted = false;
  try {
    await options.onStep?.("before_next_write");
    writeDbPasswordFileDurable(nextFile, newPassword, { exclusive: true });
    await options.onStep?.("after_next_write");

    const verifier = scramVerifier(newPassword);
    if (!SCRAM_RE.test(verifier)) {
      throw new Error("generated SCRAM verifier failed format check");
    }

    const pool = createPool(oldUrl);
    try {
      const client = await pool.connect();
      let broken = false;
      try {
        // Best-effort log suppression on top of sending only the SCRAM verifier.
        const superRow = await client.query<{ is_super: string }>("SELECT current_setting('is_superuser') AS is_super");
        if (superRow.rows[0]?.is_super === "on") {
          await client.query("SET log_statement = 'none'");
          await client.query("SET log_min_duration_statement = -1");
        }
        await options.onStep?.("before_alter_role");
        alterAttempted = true;
        await client.query(`ALTER ROLE ${quoteIdent(user)} PASSWORD '${verifier}'`);
      } catch (error) {
        broken = true;
        throw error;
      } finally {
        client.release(broken);
      }
    } finally {
      await pool.end().catch(() => {});
    }
    await options.onStep?.("after_alter_role");

    await checkConnection(newUrl, newPassword);
    await options.onStep?.("after_verify_new");

    const oldPool = createPool(oldUrl);
    let oldRefused = false;
    try {
      await oldPool.query("SELECT 1");
    } catch (error) {
      if (isAuthError(error)) {
        oldRefused = true;
      } else {
        throw new Error(`could not verify refusal of old password: ${clean(error)}`);
      }
    } finally {
      await oldPool.end().catch(() => {});
    }
    if (!oldRefused) {
      throw new Error("old password was still accepted after ALTER ROLE");
    }
    await options.onStep?.("after_verify_old");

    renameSync(nextFile, file);
    fsyncDir(dirname(file));
    return { host, port, user, database, file };
  } catch (error) {
    if (!alterAttempted) {
      rmSync(nextFile, { force: true });
      throw new Error(`rotation aborted before changing database password (${clean(error)}); old password is unchanged`);
    }
    throw new Error(
      `rotation stopped after ALTER ROLE was attempted (${clean(error)}). ` +
        `Both candidate files are preserved: old in ${file} (or SYNC_DB_PASSWORD), new in ${nextFile} (mode 0600).`,
    );
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    strict: true,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      user: { type: "string" },
      database: { type: "string" },
      file: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(
      "usage: node scripts/dev/rotate-db-password.ts [--host 127.0.0.1] [--port 55439] [--user sync] [--database sync_stellar] [--file .secrets/db.env]",
    );
    return;
  }
  const port = values.port !== undefined ? Number(values.port) : undefined;
  const result = await rotateDbPassword({
    host: values.host,
    port,
    user: values.user,
    database: values.database,
    file: values.file,
  });
  console.log(
    `Rotated password for ${result.user}@${result.host}:${result.port}/${result.database}; saved to ${result.file} (mode 0600). ` +
      `Restart any running API or worker processes to use the new password.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
