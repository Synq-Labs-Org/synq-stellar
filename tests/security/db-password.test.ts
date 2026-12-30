/**
 * Ensures no password for any database other than the throwaway test server (port 55440) is written in the repository,
 * and exercises the shared secret helper, compose configuration, and rotation safety checks.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  appDatabaseUrl,
  ensureAppDbPassword,
  generateDbPassword,
  readAppDbPassword,
  redactDatabaseUrl,
  redactSecret,
  scramVerifier,
} from "../../scripts/lib/app-database.ts";
import { assertLocalTarget, rotateDbPassword } from "../../scripts/dev/rotate-db-password.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TEST_SERVER_ALLOWLIST = new Set([
  "packages/ledger/test/url.ts",
  "docs/DEVELOPMENT.md",
  "apps/web/test/browser/policy.ts",
]);
/** A recorded run, kept as it was with its checksum. The app's password was changed afterwards, so this one opens nothing. */
const RECORDED = "evidence/P19/raw/member-migration/member-migration.ts";
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|wasm|woff2?|zip|gz|tar|lock)$/i;
const SYNTHETIC_CREDS = /^(?:u:p|user:hunter2|nobody:x)$/;
const DYNAMIC_OR_PLACEHOLDER = /^(\$|<|\{|\[|\.{3}|example|placeholder|redacted)/i;

interface Finding {
  file: string;
  line: number;
  kind: "compose-password" | "url-password";
}

function scanForDbPasswords(text: string, file: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/\.ya?ml$/i.test(file)) {
      const match = /POSTGRES_PASSWORD:\s*(.+?)\s*$/.exec(line);
      if (match) {
        const value = match[1]!.replace(/^["']|["']$/g, "").replace(/\s+#.*$/, "");
        if (!/^\$\{[A-Z0-9_]+:\?[^}]+\}$/.test(value)) {
          findings.push({ file, line: i + 1, kind: "compose-password" });
        }
      }
    }
    const urlMatches = line.matchAll(/\bpostgres(?:ql)?:\/\/([^:@/\s"'`]+):([^@/\s"'`]+)@([^\s"'`/]+)(?:\/([^\s"'`]*))?/gi);
    for (const match of urlMatches) {
      const user = match[1]!;
      const password = match[2]!;
      const hostPort = match[3]!;
      if (DYNAMIC_OR_PLACEHOLDER.test(password)) continue;
      if (SYNTHETIC_CREDS.test(`${user}:${password}`) && !hostPort.endsWith(":55439")) continue;
      if (TEST_SERVER_ALLOWLIST.has(file) && hostPort.endsWith(":55440")) continue;
      findings.push({ file, line: i + 1, kind: "url-password" });
    }
  }
  return findings;
}

const tempDirs: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-db-pw-test-"));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("repository database password guard", () => {
  it("catches hardcoded compose and URL passwords while allowing the test server constant", () => {
    const badCompose = ["services:", "  postgres:", "    environment:", `      POSTGRES_PASSWORD: ${"local-dev-only"}`].join("\n");
    const defaultCompose = ["POSTGRES_PASSWORD: ${SYNC_DB_PASSWORD", ":-fallback}"].join("");
    const goodCompose = ["POSTGRES_PASSWORD: ${SYNC_DB_PASSWORD", ":?Set SYNC_DB_PASSWORD}"].join("");
    const badAppUrl = ["postgres://sync:", "local-dev-only", "@127.0.0.1:55439/sync_stellar"].join("");
    const goodTestUrl = ["postgres://sync:", "local-dev-only", "@127.0.0.1:55440/sync_stellar"].join("");

    expect(scanForDbPasswords(badCompose, "infra/compose.yaml")).toHaveLength(1);
    expect(scanForDbPasswords(defaultCompose, "infra/compose.yaml")).toHaveLength(1);
    expect(scanForDbPasswords(goodCompose, "infra/compose.yaml")).toEqual([]);
    expect(scanForDbPasswords(badAppUrl, "scripts/x.ts")).toHaveLength(1);
    expect(scanForDbPasswords(badAppUrl, "packages/ledger/test/url.ts")).toHaveLength(1);
    expect(scanForDbPasswords(goodTestUrl, "packages/ledger/test/url.ts")).toEqual([]);
    expect(scanForDbPasswords(goodTestUrl, "scripts/x.ts")).toHaveLength(1);
  });

  it("finds no hardcoded password for any database other than the test server", () => {
    const files = execFileSync("git", ["-C", ROOT, "ls-files", "-z"], { encoding: "utf8" })
      .split("\0")
      .filter((f) => f && !BINARY_EXT.test(f) && f !== RECORDED);
    expect(files.length).toBeGreaterThan(200);
    const findings: Finding[] = [];
    for (const file of files) {
      findings.push(...scanForDbPasswords(readFileSync(join(ROOT, file), "utf8"), file));
    }
    expect(findings).toEqual([]);
  });
});

describe("compose configuration", () => {
  it("requires SYNC_DB_PASSWORD with no default", () => {
    const envWithout = { ...process.env };
    delete envWithout.SYNC_DB_PASSWORD;
    const missing = spawnSync("docker", ["compose", "-p", "sync-pwtest", "-f", "infra/compose.yaml", "config"], {
      cwd: ROOT,
      encoding: "utf8",
      env: envWithout,
    });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("SYNC_DB_PASSWORD");
    expect(missing.stderr).toContain(".secrets/db.env");

    const empty = spawnSync("docker", ["compose", "-p", "sync-pwtest", "-f", "infra/compose.yaml", "config"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...envWithout, SYNC_DB_PASSWORD: "" },
    });
    expect(empty.status).not.toBe(0);

    const present = spawnSync("docker", ["compose", "-p", "sync-pwtest", "-f", "infra/compose.yaml", "config"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...envWithout, SYNC_DB_PASSWORD: generateDbPassword(32) },
    });
    expect(present.status).toBe(0);
  });
});

describe("app database secret helper", () => {
  it("generates URL-safe passwords of at least 32 random bytes", () => {
    const a = generateDbPassword(32);
    const b = generateDbPassword(32);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(() => generateDbPassword(16)).toThrow(/32/);
  });

  it("reads SYNC_DB_PASSWORD from env or 0600 file and refuses loose permissions or symlinks", () => {
    const dir = makeTemp();
    const file = join(dir, "db.env");
    const secret = generateDbPassword(32);

    expect(readAppDbPassword({ env: { SYNC_DB_PASSWORD: secret }, file })).toBe(secret);
    expect(() => readAppDbPassword({ env: { SYNC_DB_PASSWORD: "   " }, file })).toThrow(/empty/i);
    expect(() => readAppDbPassword({ env: {}, file })).toThrow(/not found/i);

    writeFileSync(file, `SYNC_DB_PASSWORD=${secret}\n`, { mode: 0o600 });
    expect(readAppDbPassword({ env: {}, file })).toBe(secret);

    for (const mode of [0o644, 0o640, 0o604]) {
      chmodSync(file, mode);
      expect(() => readAppDbPassword({ env: {}, file })).toThrow(/chmod 600/);
    }
    chmodSync(file, 0o600);

    const link = join(dir, "link.env");
    symlinkSync(file, link);
    expect(() => readAppDbPassword({ env: {}, file: link })).toThrow(/symlink/);

    writeFileSync(file, "OTHER_KEY=value\n", { mode: 0o600 });
    expect(() => readAppDbPassword({ env: {}, file })).toThrow(/no valid SYNC_DB_PASSWORD/);
  });

  it("creates the secret file on a fresh machine and refuses when a volume exists without the file", () => {
    const dir = makeTemp();
    const file = join(dir, "db.env");

    expect(() => ensureAppDbPassword({ env: {}, file, volumeExists: () => true })).toThrow(/volume already exists/i);
    expect(existsSync(file)).toBe(false);

    const created = ensureAppDbPassword({ env: {}, file, volumeExists: () => false });
    expect(created).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Calling again reuses the same password even if a volume now exists.
    expect(ensureAppDbPassword({ env: {}, file, volumeExists: () => true })).toBe(created);
  });

  it("redacts passwords in bare URLs, embedded errors, and known secrets", () => {
    const raw = `s3cr3t-${randomBytes(12).toString("hex")}@:/?`;
    const url = appDatabaseUrl("sync_stellar", { password: raw });
    expect(redactDatabaseUrl(url)).toBe("postgres://sync:[REDACTED]@127.0.0.1:55439/sync_stellar");
    expect(redactDatabaseUrl(url)).not.toContain(encodeURIComponent(raw));
    expect(redactSecret(`connect failed for ${url} using ${raw}`, raw)).not.toContain(raw);
    expect(redactSecret(`connect failed for ${encodeURIComponent(raw)}`, raw)).not.toContain(encodeURIComponent(raw));
    expect(scramVerifier(raw)).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  });
});

describe("database password rotation safety checks", () => {
  it("refuses non-local hosts and password flags on the command line", () => {
    for (const host of ["db.example.com", "10.0.0.1", "0.0.0.0", "192.168.1.5", "/var/run/postgresql"]) {
      expect(() => assertLocalTarget(host, 55439)).toThrow(/non-local/i);
    }
    expect(assertLocalTarget("127.0.0.1", 55439)).toBe("127.0.0.1");
    expect(assertLocalTarget("localhost", 55439)).toBe("localhost");
    expect(assertLocalTarget("::1", 55439)).toBe("::1");
    expect(assertLocalTarget("[::1]", 55439)).toBe("::1");

    const cli = spawnSync(process.execPath, ["scripts/dev/rotate-db-password.ts", "--password", "nope"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(cli.status).not.toBe(0);
    expect(cli.stderr).toContain("--password");
  });

  it("refuses when a leftover .next file exists", async () => {
    const dir = makeTemp();
    const file = join(dir, "db.env");
    writeFileSync(file, `SYNC_DB_PASSWORD=${generateDbPassword(32)}\n`, { mode: 0o600 });
    writeFileSync(`${file}.next`, `SYNC_DB_PASSWORD=${generateDbPassword(32)}\n`, { mode: 0o600 });
    await expect(rotateDbPassword({ file, port: 1 })).rejects.toThrow(/previous rotation/i);
  });

  it("refuses symlinks and loose permissions on the secret file", async () => {
    const dir = makeTemp();
    const file = join(dir, "db.env");
    writeFileSync(file, `SYNC_DB_PASSWORD=${generateDbPassword(32)}\n`, { mode: 0o644 });
    await expect(rotateDbPassword({ file, port: 1 })).rejects.toThrow(/chmod 600/);
    chmodSync(file, 0o600);
    const link = join(dir, "link.env");
    symlinkSync(file, link);
    await expect(rotateDbPassword({ file: link, port: 1 })).rejects.toThrow(/symlink/);
  });
});
