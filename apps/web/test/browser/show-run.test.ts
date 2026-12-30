import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseShowOptions as parse, realApiEnv, sanitizeSecretText, ShowConfigError } from "./show-helpers.ts";

const SERVER = { SYNC_TEST_DATABASE_URL: "postgres://u:p@127.0.0.1:55440/x" };
const parseShowOptions = (argv: readonly string[], env: Record<string, string>) => parse([...argv, "--out", "/tmp/unused-show-test"], { ...SERVER, ...env });
const SCRIPT = fileURLToPath(new URL("./show-run.ts", import.meta.url));

describe("show-run configuration", () => {
  it("defaults to pretend mode with safe ports and test database", () => {
    const opts = parseShowOptions([], {});
    expect(opts.claude).toBe("pretend");
    expect(opts.webPort).toBe(5413);
    expect(opts.apiPort).toBe(5414);
    expect(opts.mailboxPort).toBe(5415);
    expect(opts.databaseUrl).toContain(":55440/");
  });

  it("has no folder and no database of its own to fall back on", () => {
    expect(() => parse([], SERVER)).toThrow(/--out/);
    expect(() => parse(["--out", "/tmp/unused-show-test"], {})).toThrow(/SYNC_TEST_DATABASE_URL is not set/);
  });

  it("refuses --claude real when ANTHROPIC_API_KEY is missing or blank", () => {
    expect(() => parseShowOptions(["--claude", "real"], {})).toThrow(ShowConfigError);
    expect(() => parseShowOptions(["--claude", "real"], {})).toThrow(/ANTHROPIC_API_KEY is not set/);
    expect(() => parseShowOptions(["--claude=real"], { ANTHROPIC_API_KEY: "   " })).toThrow(/ANTHROPIC_API_KEY is not set/);
  });

  it("refuses the running app's ports and database port 55439", () => {
    expect(() => parseShowOptions([], { WEB_PORT: "5250" })).toThrow(/running app/);
    expect(() => parseShowOptions([], { API_PORT: "8850" })).toThrow(/running app/);
    expect(() => parseShowOptions([], { MAILBOX_PORT: "8851" })).toThrow(/running app/);
    expect(() => parseShowOptions([], { SYNC_TEST_DATABASE_URL: SERVER.SYNC_TEST_DATABASE_URL.replace("55440", "55439") })).toThrow(/55439/);
  });

  it("passes ANTHROPIC_API_KEY only into the real API env and rejects empty values", () => {
    expect(() => realApiEnv({
      databaseUrl: "postgres://u:p@127.0.0.1:55440/x",
      origin: "http://localhost:5413",
      apiPort: 5414,
      signedBytesKeys: "k1:abc",
      aiTextKeys: "k1:abc",
      aiDatabasePassword: "pw",
      sponsorSecret: "S...",
      agentPublicKey: "G...",
      relayerSecret: "S...",
      groupWasmHashes: "vault=abc",
      anthropicApiKey: "",
    })).toThrow(/ANTHROPIC_API_KEY is not set/);

    const env = realApiEnv({
      databaseUrl: "postgres://u:p@127.0.0.1:55440/x",
      origin: "http://localhost:5413",
      apiPort: 5414,
      signedBytesKeys: "k1:abc",
      aiTextKeys: "k1:abc",
      aiDatabasePassword: "pw",
      sponsorSecret: "S...",
      agentPublicKey: "G...",
      relayerSecret: "S...",
      groupWasmHashes: "vault=abc",
      anthropicApiKey: "sk-ant-test-only",
    });
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-test-only");
    expect(env.AI_ENABLED).toBe("1");
  });

  it("stops the CLI immediately with a plain sentence when --claude real lacks ANTHROPIC_API_KEY", () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTHROPIC_API_KEY;
    const res = spawnSync(process.execPath, [SCRIPT, "--claude", "real", "--out", "/tmp/unused-show-test"], {
      env: cleanEnv,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("ANTHROPIC_API_KEY is not set");
    expect(res.stdout).toBe("");
  });

  it("supports --prepare, --from, and --only and rejects invalid combinations or repo-inside stage paths", () => {
    const prep = parseShowOptions(["--prepare", "/tmp/my-show-stage"], {});
    expect(prep.prepareDir).toBe("/tmp/my-show-stage");
    expect(prep.fromDir).toBeNull();

    const from = parseShowOptions(["--from", "/tmp/my-show-stage", "--only", "2"], {});
    expect(from.fromDir).toBe("/tmp/my-show-stage");
    expect(from.onlySteps).toEqual(["rules-by-asking"]);
    expect(parseShowOptions(["--from", "/tmp/my-show-stage", "--only", "3,4"], {}).onlySteps)
      .toEqual(["payment-by-asking", "limit-holds-and-exit"]);
    expect(() => parseShowOptions(["--from", "/tmp/my-show-stage", "--only", "3,5"], {})).toThrow(/--only takes/);

    expect(() => parseShowOptions(["--only", "1"], {})).toThrow(/requires --from/);
    expect(() => parseShowOptions(["--prepare", "/tmp/a", "--from", "/tmp/b"], {})).toThrow(/not both/);
    expect(() => parseShowOptions(["--prepare", process.cwd()], {})).toThrow(/outside the repository/);
  });

  it("redacts secrets from diagnostic text", () => {
    const cleaned = sanitizeSecretText("key=sk-ant-api03-secret123 seed=SB6J56L72Y5E4L6C6G3V4V6H6M4G3E4M2Y2C5E2V4J2L6A6G3B4D5F6A postgres://u:p@127.0.0.1:55440/db");
    expect(cleaned).not.toContain("sk-ant-api03-secret123");
    expect(cleaned).not.toContain("SB6J56L72Y5E4L6C6G3V4V6H6M4G3E4M2Y2C5E2V4J2L6A6G3B4D5F6A");
    expect(cleaned).not.toContain("u:p@");
  });
});
