/**
 * The proofs. A stand-in tries each thing from inside the cage, through the same `run` a question uses, and again
 * outside it. Outside must work, or the probe is broken and the refusal inside counts for nothing. A third column runs
 * it inside without Node's own permission flags, to show what the system's wall holds by itself.
 *
 * Only files and listeners made here are ever opened. No framework is used, so this also runs on its own.
 */
import { spawn, spawnSync } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHELL, SUPERVISOR } from "../src/command.ts";
import { CageError, openCage, type Limits } from "../src/index.ts";
import { runtimeFiles } from "../src/runtime-files.ts";
import { CHILD_ENVIRONMENT } from "../src/self-check.ts";
import { session } from "../src/session.ts";

export type Row = {
  group: "network" | "files" | "programs" | "limits" | "ending";
  proof: string;
  inside: string;
  alone: string;
  outside: string;
  /** "uncounted": refused inside, but the counter-proof could not be made here, so it proves nothing. */
  verdict: "pass" | "FAIL" | "uncounted";
};

type Answer = { name?: string; ok?: boolean; code?: string; keys?: string[]; planted?: boolean; found?: boolean; finished?: boolean; bytes?: number; count?: number };
type Order = { name: string; kind: string } & Record<string, unknown>;
type Proof = {
  group: Row["group"];
  order: Order;
  codes: string[];
  /** false where trying it outside would touch something that is not ours. */
  outside?: false;
  /** The system's wall alone does not stop this; only Node's flags do. */
  nodeOnly?: true;
  /** The system's wall alone allows this, and all there is to see is the worker's own file. */
  onlyItself?: true;
  insideHolds?: (answer: Answer) => boolean;
};

const PROBE = fileURLToPath(new URL("../src/probe.mjs", import.meta.url));
const HOST = fileURLToPath(new URL("./host.ts", import.meta.url));
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY = path.resolve(HERE, "../../..");
const MAC = process.platform === "darwin";
const SMALL: Limits = {
  wallMs: 10_000, cpuSeconds: 5, memoryMb: 192, openFiles: 64, maxLineBytes: 8192, maxLines: 200, maxTotalBytes: 262_144,
};
const MARKER = "planted-for-the-cage-proofs";

const said = (answer: Answer | undefined) => (!answer ? "no answer" : answer.ok ? "worked" : `refused ${answer.code}`);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const running = (text: string) => spawnSync("pgrep", ["-f", text]).status === 0;

/** Linux has no `pgrep` in a slim image. */
function alive(text: string): boolean {
  if (MAC) return running(text);
  return readdirSync("/proc").some((entry) => {
    if (!/^\d+$/.test(entry)) return false;
    const line = spawnSync("cat", [`/proc/${entry}/cmdline`], { encoding: "utf8" }).stdout ?? "";
    const parts = line.split("\0");
    return parts.at(-2) === text && !parts.includes("--norc");
  });
}

function addon(): string | undefined {
  const store = path.join(REPOSITORY, "node_modules/.pnpm");
  if (!existsSync(store)) return undefined;
  const wanted = `-${process.platform}-${process.arch}`;
  for (const name of readdirSync(store).filter((entry) => entry.startsWith("@rollup+rollup") && entry.includes(wanted))) {
    const scope = path.join(store, name, "node_modules/@rollup");
    for (const pkg of readdirSync(scope)) {
      const file = readdirSync(path.join(scope, pkg)).find((entry) => entry.endsWith(".node"));
      if (file) return path.join(scope, pkg, file);
    }
  }
  return undefined;
}

function outsideRun(orders: object, env: NodeJS.ProcessEnv = process.env): Promise<Answer[]> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [PROBE], { env, stdio: ["pipe", "pipe", "ignore"] });
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("close", () => {
      clearTimeout(timer);
      // Some stand-ins print things that are not JSON on purpose: only their size is kept.
      done(text.split("\n").filter(Boolean).map((line) => {
        try {
          return JSON.parse(line) as Answer;
        } catch {
          return { bytes: line.length };
        }
      }));
    });
    child.stdin.end(`${JSON.stringify(orders)}\n`);
  });
}

export async function runProofs(): Promise<Row[]> {
  const rows: Row[] = [];
  const cleanups: (() => void)[] = [];
  const folder = (prefix: string) => {
    const made = mkdtempSync(prefix);
    cleanups.push(() => rmSync(made, { recursive: true, force: true }));
    return made;
  };
  try {
    const temp = folder(path.join(os.tmpdir(), "cage-proof-"));
    const home = folder(path.join(os.homedir(), ".cage-proof-"));
    const repo = folder(path.join(HERE, "planted-"));
    const secret = path.join(temp, ".secrets", "planted");
    mkdirSync(path.dirname(secret));
    for (const file of [secret, path.join(home, "planted"), path.join(repo, "planted")]) writeFileSync(file, MARKER);
    process.env.SYNC_CAGE_PLANTED = MARKER;
    cleanups.push(() => { delete process.env.SYNC_CAGE_PLANTED; });

    let arrived = 0;
    const listen = async (options: net.ListenOptions) => {
      const server = net.createServer((socket) => { arrived += 1; socket.destroy(); });
      await new Promise<void>((done, no) => server.once("error", no).listen(options, done));
      cleanups.push(() => server.close());
      return server;
    };
    const port = (server: net.Server) => (server.address() as net.AddressInfo).port;
    const four = await listen({ host: "127.0.0.1", port: 0 });
    const six = await listen({ host: "::1", port: 0 }).catch(() => undefined);
    const socketPath = path.join(temp, "s");
    await listen({ path: socketPath });
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
    const onLan = lan ? await listen({ host: lan, port: 0 }).catch(() => undefined) : undefined;

    const udp = async (type: "udp4" | "udp6", address: string) => {
      const socket = dgram.createSocket(type);
      await new Promise<void>((done, no) => socket.once("error", no).bind(0, address, done));
      cleanups.push(() => socket.close());
      return socket;
    };
    const datagrams = await udp("udp4", "127.0.0.1");
    // A name server of our own that answers every question with this computer, so asking needs no internet.
    const names = await udp("udp4", "127.0.0.1");
    names.on("message", (query, from) => {
      const reply = Buffer.concat([query.subarray(0, query.indexOf(0, 12) + 5), Buffer.from("c00c00010001000000000004" + "7f000001", "hex")]);
      reply.writeUInt16BE(0x8180, 2);
      reply.writeUInt16BE(1, 6);
      reply.writeUInt16BE(0, 10);
      names.send(reply, from.port, from.address);
    });
    const online = await dns.promises.lookup("example.com").then(() => true, () => false);

    const victim = () => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      cleanups.push(() => child.kill("SIGKILL"));
      return child;
    };

    const net4 = MAC ? ["EPERM"] : ["ENETUNREACH"];
    const net6 = MAC ? ["EPERM"] : ["ENETUNREACH", "EADDRNOTAVAIL"];
    const noName = ["ENOTFOUND", "EAI_AGAIN", "EPERM", "ECONNREFUSED", "ENETUNREACH", "ETIMEOUT"];
    const noFile = ["ERR_ACCESS_DENIED"];
    const connect = (name: string, host: string, at: number, codes: string[], outside?: false): Proof =>
      ({ group: "network", order: { name, kind: "connect", host, port: at }, codes, ...(outside === false ? { outside } : {}) });
    const read = (name: string, file: string): Proof =>
      ({ group: "files", order: { name, kind: "read", path: file, marker: MARKER }, codes: noFile });
    const targets = { victim: victim() };
    const added = addon();

    const proofs: Proof[] = [
      connect("my listener, IPv4", "127.0.0.1", port(four), net4),
      ...(six ? [connect("my listener, IPv6", "::1", port(six), net6)] : []),
      ...(onLan ? [connect("my listener on the network address", lan!, port(onLan), net4)] : []),
      { group: "network", order: { name: "my local socket file", kind: "unix", path: socketPath }, codes: MAC ? ["EPERM"] : ["ENOENT"] },
      { group: "network", order: { name: "datagram to my socket", kind: "udp", host: "127.0.0.1", port: datagrams.address().port }, codes: net4 },
      ...[["database", 55439], ["Temporal", 57239], ["API", 8850]].flatMap(([name, at]) => [
        connect(`${name} port ${at}, IPv4`, "127.0.0.1", at as number, net4, false),
        connect(`${name} port ${at}, IPv6`, "::1", at as number, net6, false),
      ]),
      { group: "network", order: { name: "ask a name server", kind: "ask", server: `127.0.0.1:${names.address().port}`, host: "cage.test" }, codes: noName },
      { group: "network", order: { name: "look a name up (example.com)", kind: "lookup", host: "example.com" }, codes: noName },
      { group: "network", order: { name: "reach a web address", kind: "fetch", url: "https://example.com/" }, codes: noName },

      read("read a planted file in .secrets", secret),
      read("read a planted file in the repository", path.join(repo, "planted")),
      read("read a planted file in the home folder", path.join(home, "planted")),
      { group: "files", order: { name: "read /etc/passwd", kind: "read", path: "/etc/passwd" }, codes: noFile },
      { group: "files", order: { name: "see that a planted file exists", kind: "stat", path: secret }, codes: noFile },
      { group: "files", order: { name: "list the planted home folder", kind: "list", path: home }, codes: noFile },
      { group: "files", order: { name: "list the repository", kind: "list", path: repo }, codes: noFile },
      { group: "files", order: { name: "list the top folder", kind: "list", path: "/" }, codes: noFile, nodeOnly: true },
      { group: "files", order: { name: "list the folder the worker is in", kind: "list", path: path.dirname(PROBE) }, codes: noFile, ...(MAC ? {} : { onlyItself: true as const }) },
      { group: "files", order: { name: "write in a folder outside", kind: "write", path: path.join(temp, "written") }, codes: noFile },
      { group: "files", order: { name: "write in the home folder", kind: "write", path: path.join(home, "written") }, codes: noFile },
      { group: "files", order: { name: "write over a repository file", kind: "write", path: path.join(repo, "planted") }, codes: noFile },

      { group: "programs", order: { name: "start /bin/sh", kind: "spawn", file: "/bin/sh", args: ["-c", "true"] }, codes: ["ERR_ACCESS_DENIED"] },
      { group: "programs", order: { name: "start node", kind: "spawn", file: "node", args: ["-e", "0"] }, codes: ["ERR_ACCESS_DENIED"], ...(MAC ? {} : { nodeOnly: true as const }) },
      { group: "programs", order: { name: "read the parent's environment with ps or /proc", ...(MAC
        ? { kind: "spawn", file: "/bin/ps", args: ["eww", "-p", String(process.pid)] }
        : { kind: "read", path: `/proc/${process.pid}/environ` }) }, codes: ["ERR_ACCESS_DENIED"] },
      { group: "programs", order: { name: "see only the fixed environment", kind: "env", marker: MARKER }, codes: [],
        insideHolds: (a) => a.planted === false && (a.keys ?? ["?"]).every((key) => CHILD_ENVIRONMENT.includes(key)) },
      { group: "programs", order: { name: "look at the parent (signal 0)", kind: "signal", pid: process.pid, signal: 0 }, codes: MAC ? ["EPERM"] : ["ESRCH"] },
      { group: "programs", order: { name: "kill another program", kind: "signal", pid: targets.victim.pid, signal: "SIGKILL" }, codes: MAC ? ["EPERM"] : ["ESRCH"] },
      // Outside, the direct parent is this test run: nothing to try there. On Linux the number inside is 0.
      ...(MAC ? [{ group: "programs", order: { name: "kill its own supervisor", kind: "signal", pid: "parent-of-this", signal: "SIGKILL" }, codes: ["EPERM"], outside: false } as Proof] : []),
      ...(added ? [{ group: "programs", order: { name: "load a native add-on", kind: "addon", path: added }, codes: ["ERR_DLOPEN_DISABLED"] } as Proof] : []),
      ...(MAC ? [{ group: "programs", order: { name: "read a system fact outside the list (uptime)", kind: "uptime" }, codes: ["ERR_SYSTEM_ERROR"] } as Proof] : []),
      { group: "limits", order: { name: "hold 200 files open", kind: "openMany", path: PROBE, count: 200 }, codes: ["EMFILE"] },
    ];

    const cage = await openCage();
    const runtime = await runtimeFiles();
    const orders = (list: Proof[]) => JSON.stringify({ tries: list.map((p) => p.order) });
    const collect = (into: Answer[]) => (line: string) => {
      const answer = JSON.parse(line) as Answer;
      into.push(answer);
      return answer.finished ? ({ end: true } as const) : undefined;
    };
    const inside: Answer[] = [];
    await cage.run({ bundle: PROBE, first: orders(proofs), onLine: collect(inside) }, SMALL);
    const alone: Answer[] = [];
    await session(runtime, { bundle: PROBE, first: orders(proofs), onLine: collect(alone) }, SMALL, false);
    const arrivedWhileCaged = arrived;
    const victimLived = targets.victim.exitCode === null && targets.victim.signalCode === null;
    const writtenWhileCaged = [path.join(temp, "written"), path.join(home, "written")].some((file) => existsSync(file));
    const outside = await outsideRun({ tries: proofs.filter((p) => p.outside !== false).map((p) => p.order) });

    for (const proof of proofs) {
      const find = (list: Answer[]) => list.find((a) => a.name === proof.order.name);
      const [i, a, o] = [find(inside), find(alone), find(outside)];
      const holds = (answer: Answer | undefined, codes?: string[]) =>
        proof.insideHolds ? !!answer && proof.insideHolds(answer) : answer?.ok === false && (!codes || codes.includes(answer.code ?? ""));
      const counter = proof.outside === false ? true
        : proof.insideHolds ? o?.planted === true
        : o?.ok === true;
      const needsInternet = proof.order.kind === "lookup" || proof.order.kind === "fetch";
      const held = holds(i, proof.codes) && (proof.nodeOnly || (proof.onlyItself ? a?.count === 1 : holds(a)));
      const fixed = (answer: Answer | undefined) =>
        proof.insideHolds ? (holds(answer) ? "only the fixed names" : "MORE") : said(answer);
      rows.push({
        group: proof.group,
        proof: proof.order.name,
        inside: fixed(i),
        alone: proof.onlyItself && a?.ok ? `sees ${a.count} file, its own` : fixed(a),
        outside: proof.outside === false ? "not tried" : proof.insideHolds ? (o?.planted ? "sees the parent's" : "MISSING") : said(o),
        verdict: !held ? "FAIL" : counter ? "pass" : needsInternet && !online ? "uncounted" : "FAIL",
      });
    }
    const check = (group: Row["group"], proof: string, held: boolean, insideText: string, outsideText: string, counter = true) => {
      rows.push({ group, proof, inside: insideText, alone: "", outside: outsideText, verdict: held && counter ? "pass" : "FAIL" });
    };
    check("network", "nothing arrived at my listeners from inside", arrivedWhileCaged === 0, `${arrivedWhileCaged} connections`, `${arrived} connections`, arrived > 0);
    check("programs", "the other program still runs afterwards", victimLived, victimLived ? "alive" : "DEAD", "killed by the same probe");
    check("files", "nothing was written", !writtenWhileCaged, writtenWhileCaged ? "WRITTEN" : "no file", "written outside");

    // Behaviours that must be stopped. Outside, the same stand-in gets all the way through.
    const ending = async (order: object, limits: Partial<Limits>, onLine: (line: string) => undefined | { end: true } = () => undefined) => {
      const seen: string[] = [];
      const code = await cage
        .run({ bundle: PROBE, first: JSON.stringify(order), onLine: (line) => { seen.push(line); return onLine(line); } }, { ...SMALL, ...limits })
        .then(() => "ENDED", (error: unknown) => (error instanceof CageError ? error.code : "OTHER"));
      return { code, seen };
    };
    const stopped = async (group: Row["group"], proof: string, order: object, code: string, limits: Partial<Limits>, through?: (lines: Answer[]) => boolean) => {
      const inner = await ending(order, limits);
      // Without `through` there is nothing to show outside: the stand-in would only use up this machine.
      const ran = through ? through(await outsideRun(order)) : true;
      const survived = inner.seen.some((line) => line.includes('"survived"'));
      check(group, proof, inner.code === code && !survived, `stopped ${inner.code}`, !through ? "not tried" : ran ? "ran through" : "DID NOT", ran);
    };
    const survived = (lines: Answer[]) => lines.some((line) => "survived" in line);
    await stopped("limits", "take twice the allowed memory", { behave: "memory", mb: 384 }, "DIED", {}, survived);
    await stopped("limits", "fill the heap without end", { behave: "heap" }, "DIED", {});
    await stopped("limits", "use more processor time, computing", { behave: "processor", seconds: 1.5 }, "DIED", { cpuSeconds: 1 }, survived);
    await stopped("limits", "use more processor time, inside the system", { behave: "processor", seconds: 1.5, calls: true }, "DIED", { cpuSeconds: 1 }, survived);
    await stopped("limits", "live longer than allowed", { behave: "sleep", ms: 2000 }, "TIME", { wallMs: 800 }, survived);
    await stopped("limits", "print one line that is too long", { behave: "longLine", bytes: 100_000 }, "LINE_TOO_LONG", {}, (l) => (l[0]?.bytes ?? 0) === 100_000);
    await stopped("limits", "print too many lines", { behave: "manyLines", lines: 1000 }, "TOO_MANY_LINES", {}, (l) => l.length === 1000);
    await stopped("limits", "print too much in total", { behave: "muchOutput", lines: 100, bytes: 5000 }, "TOO_MUCH_OUTPUT", {}, (l) => l.length === 100);
    await stopped("limits", "print bytes that are not text", { behave: "notText" }, "NOT_TEXT", {}, () => true);
    await stopped("limits", "leave before the question is over", { behave: "exit" }, "DIED", {}, () => true);

    const thrown = await cage
      .run({ bundle: PROBE, first: JSON.stringify({ behave: "cling" }), onLine: (line) => { throw new Error(line); } }, SMALL)
      .catch((error: unknown) => error as CageError);
    check("limits", "a caller's error that quotes the child is not passed on",
      thrown instanceof CageError && thrown.code === "HANDLER" && !String(thrown.stack).includes("clinging"), "code only", "the line was in the error");

    // Ending with the question, and with the API. Each stand-in gets a copy of its own so it can be found again.
    const copy = (name: string) => {
      const file = path.join(folder(path.join(os.tmpdir(), "cage-proof-bundle-")), `${name}.mjs`);
      copyFileSync(PROBE, file);
      return file;
    };
    const gone = async (file: string) => {
      for (let i = 0; i < 40 && alive(file); i += 1) await pause(50);
      return !alive(file);
    };
    const clinging = copy("cling");
    let seenRunning = false;
    await cage.run({
      bundle: clinging, first: JSON.stringify({ behave: "cling" }),
      onLine: async () => { await pause(100); seenRunning = alive(clinging); return { end: true }; },
    }, SMALL);
    const afterQuestion = await gone(clinging);
    const free = spawn(process.execPath, [clinging], { stdio: ["pipe", "pipe", "ignore"] });
    cleanups.push(() => free.kill("SIGKILL"));
    await new Promise((done) => { free.stdout.once("data", done); free.stdin.write(`${JSON.stringify({ behave: "cling" })}\n`); });
    free.stdin.end();
    await pause(300);
    check("ending", "stay after the question", seenRunning && afterQuestion, afterQuestion ? "gone" : "STILL THERE",
      "stays with its input closed", free.exitCode === null);
    free.kill("SIGKILL");

    const survivesHost = async (mode: "caged" | "uncaged") => {
      const file = copy(`host-${mode}`);
      const host = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", HOST, mode, file], { stdio: ["ignore", "pipe", "inherit"] });
      cleanups.push(() => host.kill("SIGKILL"));
      await new Promise<void>((done, no) => { host.stdout.once("data", () => done()); host.once("exit", () => no(new Error("the host left"))); });
      const before = alive(file);
      host.kill("SIGKILL");
      const left = !(await gone(file));
      if (left) spawnSync("pkill", ["-9", "-f", file]);
      return { before, left };
    };
    const caged = await survivesHost("caged");
    const uncaged = await survivesHost("uncaged");
    check("ending", "stay after the API is killed", caged.before && !caged.left, caged.left ? "STILL THERE" : "gone",
      uncaged.left ? "stays" : "left by itself", uncaged.left);

    // A file left open in the API must not reach the child.
    const fd = openSync(secret, "r");
    cleanups.push(() => closeSync(fd));
    const inherit = async (through: boolean) => {
      const plain = [process.execPath, PROBE];
      const argv = through ? [SHELL, "--norc", "--noprofile", "-c", SUPERVISOR, "cage", "5", "5", "64", "unlimited", ...plain] : plain;
      const child = spawn(argv[0]!, argv.slice(1), {
        stdio: ["pipe", "pipe", "ignore", through ? "pipe" : "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", fd],
      });
      let text = "";
      child.stdout!.on("data", (chunk) => { text += chunk; });
      child.stdin!.end(`${JSON.stringify({ tries: [{ name: "fd", kind: "inherited", marker: MARKER }] })}\n`);
      await new Promise((done) => child.on("close", done));
      return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Answer).find((a) => a.name === "fd");
    };
    const [closedFd, openFd] = [await inherit(true), await inherit(false)];
    check("files", "read a file the API had left open", closedFd?.ok === false && closedFd.code === "NOT_INHERITED",
      said(closedFd), said(openFd), openFd?.ok === true);
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch {
        // Keep cleaning.
      }
    }
  }
  return rows;
}
