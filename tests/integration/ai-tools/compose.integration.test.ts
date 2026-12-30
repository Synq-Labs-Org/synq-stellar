/**
 * The tools as main.ts puts them together, and main.ts itself started with the AI off and on. No key is given, so
 * nothing is sent to any model, and no chain answers at the address given.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { callTool } from "../../../apps/api/src/assistant/tool-call.ts";
import { parseToolCall } from "../../../packages/assistant/src/shapes/index.ts";
import { createDatabase, type TestDatabase } from "../ai-retrieval/database.ts";
import { httpClient, ORIGIN, signUp } from "../identity-api/support.ts";
import { createWorld, type World } from "./world.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

describe("the tools as the server makes them", () => {
  let w: World;
  beforeAll(async () => { w = await createWorld(); }, 120_000);
  afterAll(async () => { await w.close(); });

  it("reads the group and lists what works from the same services the routes use", async () => {
    const tools = composeTools(w.db.pool, w.composed);
    for (const [tool, input, place, group] of [["group_money", { parts: ["HOLDINGS"] }, "GROUP", w.both.id], ["whats_available", { about: "ANY" }, "PRIVATE", null]] as const) {
      const turn = await w.turn("alice", place, group);
      const parsed = parseToolCall(place, tool, input);
      if (!parsed.ok) throw new Error(`${tool}: ${parsed.code}`);
      const result = await callTool(tools, turn, parsed.call, 5_000, new AbortController().signal);
      expect(result.ok, `${tool}: ${JSON.stringify(result)}`).toBe(true);
      if (result.ok) expect(result.facts.length).toBeGreaterThan(0);
    }
  });
});

describe("main.ts with the AI off and on", () => {
  let db: TestDatabase;
  beforeAll(async () => { db = await createDatabase(); }, 60_000);
  afterAll(async () => { await db.drop(); });

  /** The capabilities reply of a freshly started server, and what it printed. */
  async function started(ai: Record<string, string>) {
    const port = await freePort();
    let output = "";
    let cookie = "";
    const child = spawn(process.execPath, ["apps/api/src/main.ts"], {
      cwd: root,
      env: {
        PATH: process.env.PATH, DATABASE_URL: db.url.href, PORT: String(port), PUBLIC_ORIGIN: ORIGIN, ALLOW_EMULATOR_PASSKEYS: "1",
        STELLAR_RPC_URL: "https://127.0.0.1:9", STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015", ...ai,
      },
    });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    try {
      const base = `http://127.0.0.1:${port}`;
      await vi.waitFor(async () => expect([output, (await fetch(`${base}/v1/health`).catch(() => null)) !== null]).toEqual([output, true]), { timeout: 30_000, interval: 200 });
      const http = httpClient(base);
      cookie ||= (await signUp(http, "Asker")).cookie;
      const reply = await http(cookie, "GET", "/v1/capabilities");
      expect([reply.status, output.includes("assistant:")]).toEqual([200, false]);
      return (reply.body.capabilities as { capability: string; status: string }[]).map(({ capability, status }) => `${capability} ${status}`);
    } finally {
      child.kill("SIGKILL");
    }
  }

  it("starts both ways, and only with the AI on says that it is there", async () => {
    const off = await started({});
    const on = await started({ AI_ENABLED: "1" });
    expect(off).toContain("conversation ENABLED");
    expect(off.join()).not.toContain("assistant");
    expect(on).toEqual([...off, "assistant ENABLED"]);
  }, 90_000);
});
