/**
 * Any run of replies Claude can give goes through Mastra's loop and the adapter without either losing or changing a
 * block: the turn ends in an answer and every request holds the record. Mastra and the adapter run only inside the
 * cage, never in the vitest process.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS, openCage, type Cage } from "../../../packages/cage/src/index.ts";
import { type FromCage, type ToCage } from "../../../packages/assistant/src/shapes/index.ts";
import { narrow } from "../build.ts";
import { createConversation, type Reply } from "../src/conversation.ts";
import { fail } from "../src/guard.ts";
import { opening, RESULT, toolUse } from "./host.ts";

// The real guard would take the test's own console and network away.
vi.mock("../src/guard.ts", () => ({ fail: vi.fn() }));

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const GUARD_STUB = `export const startedWith = [];
export const fail = (code) => globalThis.__syncTestFail?.(code);`;

interface CagedResult {
  readonly ok: boolean;
  readonly probes: { secret: string; socket: string; fetch: string };
  readonly runs: number;
  readonly error?: string;
}

const guardStub: Plugin = {
  name: "guard-stub",
  setup(on) {
    on.onLoad({ filter: /workers\/research\/src\/guard\.ts$/ }, () => ({ contents: GUARD_STUB, loader: "ts" }));
  },
};

const breakCompare: Plugin = {
  name: "break-compare",
  setup(on) {
    on.onLoad({ filter: /workers\/research\/src\/compare\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace("return at === theirs.length;", "return false;"),
      loader: "ts",
      resolveDir: path.dirname(args.path),
    }));
  },
};

async function bundleEntry(outfile: string, extra: Plugin[] = []): Promise<string> {
  await build({
    absWorkingDir: ROOT,
    entryPoints: ["test/replies-entry.ts"],
    outfile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    logLevel: "silent",
    plugins: [...extra, guardStub, narrow],
  });
  return outfile;
}

async function runInCage(cage: Cage, bundle: string, secretPath: string, port: number, numRuns: number, seed: number): Promise<CagedResult> {
  let result: CagedResult | undefined;
  await cage.run({
    bundle,
    first: JSON.stringify({ secretPath, port, numRuns, seed }),
    onLine: (line) => {
      result = JSON.parse(line) as CagedResult;
      return { end: true };
    },
  }, DEFAULT_LIMITS);
  if (!result) throw new Error("caged test produced no result");
  return result;
}

let dir = "";
let secretPath = "";
let cage: Cage;
let goodBundle = "";
let brokenBundle = "";
let listener: net.Server;
let port = 0;
let reached = 0;

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "replies-cage-"));
  const secretsDir = path.join(dir, ".secrets");
  mkdirSync(secretsDir, { mode: 0o700 });
  secretPath = path.join(secretsDir, "anthropic.env");
  writeFileSync(secretPath, "ANTHROPIC_API_KEY=sk-ant-planted-never-readable\n", { mode: 0o600 });
  listener = net.createServer((socket) => { reached++; socket.destroy(); });
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  port = (listener.address() as net.AddressInfo).port;
  cage = await openCage();
  goodBundle = await bundleEntry(path.join(dir, "replies-good.mjs"));
  brokenBundle = await bundleEntry(path.join(dir, "replies-broken.mjs"), [breakCompare]);
}, 90_000);

afterAll(() => {
  listener?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("any replies inside the cage", () => {
  it("run 400 generated turns with nothing lost, with .secrets and network closed", async () => {
    reached = 0;
    const result = await runInCage(cage, goodBundle, secretPath, port, 400, 20261226);
    expect(result.probes.secret).toBe("ERR_ACCESS_DENIED");
    expect(result.probes.socket).toBe("EPERM");
    expect(result.probes.fetch).not.toMatch(/^GOT /);
    expect(reached).toBe(0);
    expect(result).toMatchObject({ ok: true, runs: 400 });
  }, 120_000);

  it("turns red when the comparison is broken", async () => {
    const result = await runInCage(cage, brokenBundle, secretPath, port, 10, 20261226);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("FAILED:BAD_REPLY");
  }, 30_000);
});

/** Mastra does neither of these today, so they are asked of the record itself. */
describe("the record holds its own", () => {
  const channel = (reply?: Reply) => {
    const said: FromCage[] = [];
    return {
      said,
      next: async (frame?: FromCage): Promise<ToCage> => {
        said.push(frame!);
        return frame!.type === "tool" ? { type: "tool_result", id: frame!.id, result: RESULT } : { ...reply!, id: (frame as Extract<FromCage, { type: "call" }>).id };
      },
    };
  };

  it("sends nothing when what the adapter built is not the record", async () => {
    vi.mocked(fail).mockReset();
    const line = channel();
    void createConversation(line, "GROUP", opening()).call(opening("another question"));
    expect(vi.mocked(fail).mock.calls).toEqual([["BAD_REPLY"]]);
    expect(line.said).toEqual([]);
  });

  it("asks once at a time, so a second try while one is out is not sent", async () => {
    vi.mocked(fail).mockReset();
    const line = channel({ type: "reply", id: 0, content: [{ type: "text", text: "{}" }], stopReason: "end_turn" });
    const conversation = createConversation(line, "GROUP", opening());
    const first = conversation.call(opening());
    void conversation.call(opening());
    await first;
    expect(vi.mocked(fail).mock.calls).toEqual([["BAD_REPLY"]]);
    expect(line.said).toHaveLength(1);
  });

  it("says tools in the order of Claude's blocks, whichever is asked for first", async () => {
    vi.mocked(fail).mockReset();
    const line = channel({ type: "reply", id: 0, content: [toolUse("toolu_a", "whats_available", { about: "ANY" }), toolUse("toolu_b", "whats_available", { about: "SEND" })], stopReason: "tool_use" } as Reply);
    const conversation = createConversation(line, "GROUP", opening());
    await conversation.call(opening());
    await Promise.all([conversation.tool("toolu_b"), conversation.tool("toolu_a")]);
    expect(line.said.slice(1)).toMatchObject([{ id: 1, input: { about: "ANY" } }, { id: 2, input: { about: "SEND" } }]);
    expect(fail).not.toHaveBeenCalled();
  });
});
