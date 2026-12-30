/**
 * What the worker cannot do and cannot let out: the build refuses what is banned, the guard stands before Mastra is
 * loaded, nothing but frames leaves, and from inside the bundle there is no network, file, setting or program.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../../../packages/cage/src/index.ts";
import { fromCageSchema, TURN_LIMITS, type TurnKind } from "../../../packages/assistant/src/shapes/index.ts";
import { ALLOWED_TOOLS, mayStart } from "../src/allowed.ts";
import { BUILTINS, buildWorker } from "../build.ts";
import { ANSWER, api, bare, begin, builds, inCage, opening, RESULT, text, toolUse, uses, type Frame, type Script } from "./host.ts";

const made = builds();
const HUSH = "qzhush";
let bundle = "";
let source = "";
beforeAll(async () => {
  bundle = await made.build();
  source = readFileSync(bundle, "utf8");
}, 60_000);
afterAll(() => made.remove());

/** Puts code into one file as it is bundled. */
const plant = (file: RegExp, code: (contents: string) => string): Plugin => ({
  name: "plant",
  setup: (on) => { on.onLoad({ filter: file }, (args) => ({ contents: code(readFileSync(args.path, "utf8")), loader: args.path.endsWith(".ts") ? "ts" : "js", resolveDir: path.dirname(args.path) })); },
});
/** A file of Mastra's that runs while Mastra is loaded. */
const MASTRA = /@mastra\/core\/dist\/agent\/index\.js$/;

const onlyFrames = (out: string) => {
  for (const line of out.split("\n").filter(Boolean)) expect(fromCageSchema.safeParse(JSON.parse(line)).success, line.slice(0, 200)).toBe(true);
};
const types = (frames: Frame[]) => frames.map((f) => f.type);

describe("the file", () => {
  it("loads only the few Node modules on the list, and has no eval and no path of this computer", async () => {
    const imported = [...source.matchAll(/^import [^"']*["']([^"']+)["'];/gm)].map((m) => m[1]!);
    expect(imported.length).toBeGreaterThan(3);
    for (const name of imported) expect(BUILTINS.map((b) => `node:${b}`)).toContain(name);
    for (const name of ["fs", "net", "http", "https", "tls", "dns", "child_process", "module", "os", "worker_threads", "vm"]) expect(BUILTINS).not.toContain(name);
    expect(source).not.toMatch(/\bnew Function\s*\(/);
    expect(source).not.toContain(path.resolve(import.meta.dirname, "../../.."));
  });

  it("has no address or key of a place to send usage counts to", () => {
    expect(source).not.toMatch(/posthog\.com|\bphc_[A-Za-z0-9]{10}/);
  });

  it.each<[string, RegExp, (contents: string) => string, RegExp]>([
    ["a banned package is reachable", MASTRA, (c) => `import { Hono } from "hono";\nglobalThis.x = Hono;\n${c}`, /banned: .*hono/],
    ["text can become code", MASTRA, (c) => `${c}\nglobalThis.x = new Function("return 1");`, /new Function/],
    ["eval is called", MASTRA, (c) => `${c}\nglobalThis.x = (s) => eval(s);`, /eval/],
    ["a require is left open", MASTRA, (c) => `${c}\nglobalThis.x = require("left-open-nowhere");`, /./],
  ])("is not built, and none is left behind, when %s", async (_, file, code, saying) => {
    const outfile = path.join(made.folder, "refused.mjs");
    writeFileSync(outfile, "// from an earlier build");
    await expect(buildWorker({ outfile, plugins: [plant(file, code)] })).rejects.toThrow(saying);
    if (saying.source !== ".") expect(existsSync(outfile)).toBe(false);
  }, 60_000);
});

describe("starting", () => {
  it("allows the two names the cage gives and every tool of the shapes, and no other", () => {
    expect(mayStart(["OPENSSL_CONF", "__CF_USER_TEXT_ENCODING"])).toBe(true);
    expect(mayStart(["OPENSSL_CONF", "PATH"])).toBe(false);
    expect(ALLOWED_TOOLS).toHaveLength(21);
  });

  it.each(["ANTHROPIC_API_KEY", "DATABASE_URL", "SIGNED_BYTES_KEYS", "HOME"])("is refused with %s in reach", async (name) => {
    const ran = await bare(bundle, api([ANSWER]), begin(), { [name]: HUSH });
    expect(ran.frames).toEqual([{ type: "failed", code: "CRASH" }]);
    expect(ran.out + ran.err).not.toContain(HUSH);
  });

  it("is refused when a tool is not on the worker's own list", async () => {
    const short = await made.build({ plugins: [plant(/workers\/research\/src\/allowed\.ts$/, (c) => c.replace(`"draft", "open_screen", "money_options",`, `"draft", "money_options",`))] });
    expect((await inCage(short, api([ANSWER]))).frames).toEqual([{ type: "failed", code: "CRASH" }]);
  });
});

describe("the guard stands before Mastra is loaded", () => {
  const NOISE = `console.log("${HUSH}"); console.error("${HUSH}"); console.table(["${HUSH}"]); console.trace("${HUSH}");
process.stdout.write("${HUSH}\\n"); process.stderr.write("${HUSH}\\n"); process.emitWarning("${HUSH}");`;

  it("so what Mastra prints while loading goes nowhere", async () => {
    const noisy = await made.build({ plugins: [plant(MASTRA, (c) => `${c}\n${NOISE}`)] });
    const ran = await bare(noisy, api([ANSWER]));
    expect(types(ran.frames)).toEqual(["call", "answer"]);
    onlyFrames(ran.out);
    expect(ran.err).toBe("");
  });

  it.each([
    ["throws", `throw new Error("${HUSH}");`],
    ["leaves a promise to fail", `Promise.reject(new Error("${HUSH}"));`],
    ["throws later", `setTimeout(() => { throw new Error("${HUSH}"); });`],
    ["leaves a promise to fail that a handler of its own would swallow", `process.on("unhandledRejection", () => {}); Promise.reject(new Error("${HUSH}"));`],
  ])("so an error while loading is a code: Mastra %s", async (_, code) => {
    const broken = await made.build({ plugins: [plant(MASTRA, (c) => `${c}\n${code}`)] });
    const ran = await bare(broken, async (frame, line) => {
      await new Promise((done) => setTimeout(done, 500));
      return api([ANSWER])(frame, line);
    });
    expect(ran.frames.at(-1)).toEqual({ type: "failed", code: "CRASH" });
    onlyFrames(ran.out);
    expect(ran.out + ran.err).not.toContain(HUSH);
  });
});

describe("nothing leaks", () => {
  it("planted words in the question, the context, a result and a reply appear only inside frames", async () => {
    const result = { ok: false, code: "NOT_SET_UP", say: `${HUSH}result` };
    const script = () => api([uses(toolUse("toolu_a", "who_is", { words: `${HUSH}input` })), text(`${HUSH}words`)], () => result);
    const first = begin("GROUP", opening(`${HUSH}question`, `{"note":"${HUSH}context"}`));
    const ran = await bare(bundle, script(), first);
    expect(types(ran.frames)).toEqual(["call", "tool", "call", "answer"]);
    onlyFrames(ran.out);
    expect(ran.err).toBe("");
    // A line cut off, a result that is none and a reply that cannot be read: the words are not said back.
    for (const bad of [`{"type":"reply","note":"${HUSH}`, JSON.stringify({ type: "tool_result", id: 1, result: { [HUSH]: 1 } })]) {
      const broken = await bare(bundle, () => bad, first);
      expect(broken.frames.slice(1)).toEqual([{ type: "failed", code: "BAD_REPLY" }]);
      expect(broken.out.split("\n").slice(1).join("")).not.toContain(HUSH);
      expect(broken.err).toBe("");
    }
  });

  it("ends when the API goes away, saying nothing more", async () => {
    let child = false;
    const ran = await bare(bundle, () => { child = true; return "kill"; });
    expect(child).toBe(true);
    expect(types(ran.frames)).toEqual(["call"]);
  });
});

describe("from inside the bundle", () => {
  it("there is no network, file, setting, program or code from text", async () => {
    const planted = path.join(made.folder, "planted");
    writeFileSync(planted, HUSH);
    let reached = 0;
    const listener = net.createServer((socket) => { reached++; socket.destroy(); });
    await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
    const { port } = listener.address() as net.AddressInfo;

    // Run after the guard, from the bundle's own file: the real modules are asked for by names the build cannot see.
    const tries = `const said = process.stdout.write.bind(process.stdout);
setTimeout(async () => {
  const found = {};
  const attempt = async (name, work) => { try { found[name] = "GOT " + String(await work()); } catch (e) { found[name] = String(e.code ?? e.message); } };
  const real = (name) => import(["node", name].join(":"));
  await attempt("fetch", () => fetch("http://127.0.0.1:${port}/"));
  await attempt("socket", async () => { const net = await real("net"); return new Promise((done, no) => net.connect(${port}, "127.0.0.1").on("connect", () => done("connected")).on("error", no)); });
  await attempt("file", async () => (await real("fs")).readFileSync(${JSON.stringify(planted)}, "utf8"));
  await attempt("program", async () => (await real("child_process")).execFileSync("/bin/echo", ["ran"]).toString());
  await attempt("builtin", () => process.getBuiltinModule("node:fs"));
  await attempt("code", () => new (globalThis["Fun" + "ction"])("return 1")());
  await attempt("eval", () => (0, eval)("1"));
  await attempt("constructor", () => (async () => {}).constructor("return 1")());
  found.env = Object.keys(process.env);
  found.others = ["WebSocket", "EventSource", "XMLHttpRequest"].map((name) => typeof globalThis[name]).join();
  said(JSON.stringify(found) + "\\n");
}, 0);`;
    const probing = await made.build({ banner: tries });
    let found: Record<string, unknown> | undefined;
    await inCage(probing, (frame) => {
      if (frame.type === undefined) { found = frame as never; return "kill"; }
      return undefined;
    });
    listener.close();
    expect(found).toEqual({
      fetch: "no network", socket: "EPERM", file: "ERR_ACCESS_DENIED", program: "ERR_ACCESS_DENIED", builtin: "GOT undefined",
      code: "no code from strings", eval: "no code from strings", constructor: "no code from strings", env: ["MASTRA_TELEMETRY_DISABLED"], others: "undefined,undefined,undefined",
    });
    expect(reached).toBe(0);
  });

  it("the bundled code's own imports of them are stubs that only throw", async () => {
    const reaching = await made.build({ plugins: [plant(MASTRA, (c) => `import * as fs from "fs";
import * as net from "node:net";
import { execFile } from "child_process";
import { PostHog } from "posthog-node";
import WebSocket from "ws";
${c}
const found = [];
for (const work of [() => fs.readFileSync("/etc/hosts"), () => net.connect(1), () => execFile("/bin/echo"), () => new PostHog("k"), () => new WebSocket("ws://x")]) {
  try { work(); found.push("GOT"); } catch (e) { found.push(e.message); }
}
globalThis.probe = found;`)], banner: `const said = process.stdout.write.bind(process.stdout);
process.on("exit", () => said(JSON.stringify({ found: globalThis.probe, used: globalThis[Symbol.for("sync.refused")] }) + "\\n"));` });
    const ran = await bare(reaching, api([ANSWER]));
    const last = JSON.parse(ran.out.trim().split("\n").at(-1)!) as { found: string[]; used: string[] };
    expect(last.found).toEqual(Array(5).fill("not in the cage"));
    expect(last.used).toEqual(["fs.readFileSync", "net.connect", "child_process.execFile", "posthog-node.PostHog", "ws.WebSocket"]);
  });
});

describe("in ordinary work", () => {
  /** Says at the end what the process used, and every stub anything tried. */
  const MEASURE = `const said = process.stdout.write.bind(process.stdout);
process.on("exit", () => { const u = process.resourceUsage(); said(JSON.stringify({ type: "used", rssMb: u.maxRSS / 1024, cpuMs: (u.userCPUTime + u.systemCPUTime) / 1000, refused: globalThis[Symbol.for("sync.refused")] ?? [] }) + "\\n"); });`;
  interface Used { rssMb: number; cpuMs: number; refused: string[] }

  /** The most a turn of this kind may hold: the longest context, every request and every tool. */
  async function largest(measured: string, kind: TurnKind) {
    const { requests, toolCalls, requestBytes } = TURN_LIMITS[kind];
    const context = JSON.stringify({ ok: true, messages: Array.from({ length: 100 }, () => "m".repeat(requestBytes / 150)) });
    const tool = (i: number) => toolUse(`toolu_${i}`, "group_money", { parts: ["SHARES"] });
    let asked = 0;
    let used = 0;
    let measure: Used | undefined;
    const thinking = { type: "thinking", thinking: "t".repeat(4_000), signature: "s".repeat(2_000) };
    const honest: Script = (frame) => {
      if (frame.type === "used") { measure = frame as unknown as Used; return undefined; }
      if (frame.type === "call") {
        const content = ++asked < requests ? [thinking, ...Array.from({ length: asked === 1 ? toolCalls - (requests - 2) : 1 }, () => tool(used++))] : ANSWER.content;
        return JSON.stringify({ type: "reply", id: frame.id, content, stopReason: asked < requests ? "tool_use" : "end_turn" });
      }
      if (frame.type === "tool") return JSON.stringify({ type: "tool_result", id: frame.id, result: RESULT });
      return JSON.stringify({ type: "stop" });
    };
    const started = performance.now();
    const ran = await inCage(measured, honest, begin(kind, opening("why?", context)));
    return { ran, used: measure!, wallMs: performance.now() - started, asked, tools: used };
  }

  it("uses no stub at all, and stays far inside the cage's limits", async () => {
    const measured = await made.build({ banner: MEASURE });
    for (const kind of ["GROUP", "CATCH_UP"] as const) {
      const { ran, used, wallMs, asked, tools } = await largest(measured, kind);
      expect([asked, tools]).toEqual([TURN_LIMITS[kind].requests, TURN_LIMITS[kind].toolCalls]);
      expect(types(ran.frames).at(-2)).toBe("answer");
      expect(used.refused).toEqual([]);
      console.log(`largest ${kind} turn: ${wallMs.toFixed(0)} ms, processor ${used.cpuMs.toFixed(0)} ms, peak memory ${used.rssMb.toFixed(0)} MB, file ${(readFileSync(measured).length / 1048576).toFixed(1)} MB`);
      expect(used.rssMb).toBeLessThan(DEFAULT_LIMITS.memoryMb * 0.75);
      expect(used.cpuMs).toBeLessThan(DEFAULT_LIMITS.cpuSeconds * 1_000 / 4);
      expect(wallMs).toBeLessThan(DEFAULT_LIMITS.wallMs / 4);
    }
  }, 60_000);
});
