/**
 * Loads the local app database password (port 55439) from SYNC_DB_PASSWORD or `.secrets/db.env` (mode 0600).
 * Never prints the password, never passes it on a command line, and never falls back to a default.
 */
import { execFileSync } from "node:child_process";
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_DB_HOST = "127.0.0.1";
export const APP_DB_PORT = 55439;
export const APP_DB_USER = "sync";
export const APP_DB_NAME = "sync_stellar";
export const APP_DB_ENV_FILE = fileURLToPath(new URL("../../.secrets/db.env", import.meta.url));

const PASSWORD_LINE = /^SYNC_DB_PASSWORD=([^\r\n]+)$/m;
const MIN_PASSWORD_BYTES = 32;

/** What Postgres keeps of a password, so that the password itself is never in a statement or a log. */
export function scramVerifier(password: string, salt = randomBytes(16)): string {
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest();
  const stored = createHash("sha256").update(hmac("Client Key")).digest("base64");
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored}:${hmac("Server Key").toString("base64")}`;
}

/** Generates a URL-safe random password (at least 32 random bytes). */
export function generateDbPassword(bytes = MIN_PASSWORD_BYTES): string {
  if (!Number.isInteger(bytes) || bytes < MIN_PASSWORD_BYTES) {
    throw new Error(`database password requires at least ${MIN_PASSWORD_BYTES} random bytes`);
  }
  return randomBytes(bytes).toString("base64url");
}

/** Replaces any password in a postgres URL (bare or embedded in text) with [REDACTED]. */
export function redactDatabaseUrl(input: string): string {
  try {
    const parsed = new URL(input);
    if (/^postgres(?:ql)?:$/i.test(parsed.protocol) && parsed.password) {
      const auth = `${parsed.username}:[REDACTED]@`;
      const at = input.indexOf("@", input.indexOf("//") + 2);
      const schemeEnd = input.indexOf("//") + 2;
      if (at > schemeEnd) return `${input.slice(0, schemeEnd)}${auth}${input.slice(at + 1)}`;
    }
  } catch {
    // Not a bare URL; fall through to text redaction.
  }
  return input.replace(/\b(postgres(?:ql)?:\/\/[^\s/:@"'`]+):([^\s@"'`]+)@/gi, "$1:[REDACTED]@");
}

/** Redacts any postgres URL password and any known secret value from text before logging or throwing. */
export function redactSecret(text: string, secret?: string): string {
  let out = redactDatabaseUrl(text);
  if (secret && secret.length >= 4) {
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      if (form.length >= 4) out = out.replaceAll(form, "[REDACTED]");
    }
  }
  return out;
}

export function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems do not allow fsync on a directory descriptor.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function assertPrivateFile(file: string): void {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${file} must be a regular file, not a symlink or directory`);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error(`${file} can be read or written by others (mode ${(stat.mode & 0o777).toString(8)}); run: chmod 600 ${file}`);
  }
}

/** Writes SYNC_DB_PASSWORD to a file with mode 0600, fsyncing file and parent directory. */
export function writeDbPasswordFileDurable(
  file: string,
  password: string,
  options: { exclusive?: boolean } = {},
): void {
  if (!password || /\s/.test(password)) {
    throw new Error("database password must be non-empty and contain no whitespace");
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(file, options.exclusive === false ? "w" : "wx", 0o600);
  try {
    writeSync(fd, `SYNC_DB_PASSWORD=${password}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDir(dir);
}

/** Reads SYNC_DB_PASSWORD from a secret env file, refusing loose permissions or symlinks. */
export function readDbPasswordFile(file = APP_DB_ENV_FILE): string {
  assertPrivateFile(file);
  const text = readFileSync(file, "utf8");
  const value = PASSWORD_LINE.exec(text)?.[1];
  if (!value || !value.trim() || /\s/.test(value)) {
    throw new Error(`${file} holds no valid SYNC_DB_PASSWORD line`);
  }
  return value;
}

export interface PasswordOptions {
  env?: NodeJS.ProcessEnv | undefined;
  file?: string | undefined;
}

/** Gets the app database password from SYNC_DB_PASSWORD or `.secrets/db.env`. Never guesses or falls back. */
export function readAppDbPassword(options: PasswordOptions = {}): string {
  const env = options.env ?? process.env;
  const fromEnv = env.SYNC_DB_PASSWORD;
  if (fromEnv !== undefined) {
    if (!fromEnv.trim()) {
      throw new Error("SYNC_DB_PASSWORD is set but empty");
    }
    return fromEnv;
  }
  const file = options.file ?? APP_DB_ENV_FILE;
  try {
    return readDbPasswordFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `App database password not found: SYNC_DB_PASSWORD is unset and ${file} does not exist. ` +
          `Start a fresh stack with node scripts/dev/dev.mjs, restore ${file} (mode 0600), or set SYNC_DB_PASSWORD.`,
      );
    }
    throw error;
  }
}

/** Checks Docker labels (without parsing compose.yaml) to see if a project's postgres volume or container exists. */
export function composePgVolumeExists(project = "sync-stellar"): boolean {
  const volumes = execFileSync(
    "docker",
    [
      "volume", "ls", "-q",
      "--filter", `label=com.docker.compose.project=${project}`,
      "--filter", "label=com.docker.compose.volume=pg",
    ],
    { encoding: "utf8" },
  ).trim();
  if (volumes.length > 0) return true;
  const containers = execFileSync(
    "docker",
    [
      "ps", "-a", "-q",
      "--filter", `label=com.docker.compose.project=${project}`,
      "--filter", "label=com.docker.compose.service=postgres",
    ],
    { encoding: "utf8" },
  ).trim();
  return containers.length > 0;
}

/**
 * Returns the app database password on startup:
 * - Uses SYNC_DB_PASSWORD if set.
 * - Uses `.secrets/db.env` if it exists (refusing loose permissions).
 * - On a fresh machine (neither file nor database volume exists), generates a random 32-byte URL-safe password and writes the file (0600).
 * - If the file is missing while a volume exists, stops with instructions instead of guessing.
 */
export function ensureAppDbPassword(options: {
  env?: NodeJS.ProcessEnv | undefined;
  file?: string | undefined;
  volumeExists: () => boolean;
}): string {
  const env = options.env ?? process.env;
  if (env.SYNC_DB_PASSWORD !== undefined) {
    return readAppDbPassword({ env });
  }
  const file = options.file ?? APP_DB_ENV_FILE;
  try {
    return readDbPasswordFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (options.volumeExists()) {
    throw new Error(
      `The Postgres volume already exists, but ${file} is missing and SYNC_DB_PASSWORD is not set. ` +
        `Restore ${file} (mode 0600) or set SYNC_DB_PASSWORD. To move off an old password, run ` +
        `node scripts/dev/rotate-db-password.ts with the current password in SYNC_DB_PASSWORD.`,
    );
  }
  const password = generateDbPassword(MIN_PASSWORD_BYTES);
  try {
    writeDbPasswordFileDurable(file, password, { exclusive: true });
    return password;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return readDbPasswordFile(file);
    }
    throw error;
  }
}

export interface AppDatabaseUrlOptions extends PasswordOptions {
  host?: string | undefined;
  port?: number | undefined;
  user?: string | undefined;
  password?: string | undefined;
}

/** Builds a postgres URL for the local app database without ever logging the password. */
export function appDatabaseUrl(database = APP_DB_NAME, options: AppDatabaseUrlOptions = {}): string {
  const password = options.password ?? readAppDbPassword({ env: options.env, file: options.file });
  const host = options.host ?? APP_DB_HOST;
  const port = options.port ?? APP_DB_PORT;
  const user = options.user ?? APP_DB_USER;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = new URL(`postgres://${urlHost}:${port}/`);
  url.username = user;
  url.password = password;
  url.pathname = `/${database.replace(/^\/+/, "")}`;
  return url.href;
}

export const defaultDbEnvFileFor = (root: string): string => join(root, ".secrets", "db.env");
