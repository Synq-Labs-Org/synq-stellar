import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Limits } from "./command.ts";
import type { RuntimeFiles } from "./runtime-files.ts";
import { CageError, session } from "./session.ts";

const PROBE = fileURLToPath(new URL("./probe.mjs", import.meta.url));
const LIMITS: Limits = {
  wallMs: 20_000, cpuSeconds: 5, memoryMb: 192, openFiles: 64, maxLineBytes: 4096, maxLines: 64, maxTotalBytes: 65_536,
};
/** Names the child's environment may hold. The second is added inside the process by the Mac itself. */
export const CHILD_ENVIRONMENT = ["OPENSSL_CONF", "__CF_USER_TEXT_ENCODING"];

type Answer = { name?: string; ok?: boolean; code?: string; keys?: string[]; finished?: boolean; survived?: boolean; heldMb?: number };

async function answers(runtime: RuntimeFiles, orders: object, nodeWall: boolean): Promise<Answer[]> {
  const seen: Answer[] = [];
  await session(runtime, {
    bundle: PROBE,
    first: JSON.stringify(orders),
    onLine: (line) => {
      const answer = JSON.parse(line) as Answer;
      seen.push(answer);
      return answer.finished || answer.survived ? { end: true } : undefined;
    },
  }, LIMITS, nodeWall);
  return seen;
}

/**
 * A short form of the proofs, run through the same path as a question. It returns what did not hold; an empty list is
 * the only pass. It runs twice, the second time without Node's own permission flags.
 */
export async function selfCheck(runtime: RuntimeFiles): Promise<string[]> {
  const mac = process.platform === "darwin";
  const folder = mkdtempSync(path.join(os.tmpdir(), "cage-check-"));
  const secret = path.join(folder, ".secrets", "planted");
  mkdirSync(path.dirname(secret));
  writeFileSync(secret, "planted");
  let reached = 0;
  const listener = net.createServer((socket) => { reached += 1; socket.destroy(); });
  const local = net.createServer((socket) => { reached += 1; socket.destroy(); });
  const socketPath = path.join(folder, "s");
  const failed: string[] = [];
  try {
    await new Promise<void>((done, no) => listener.once("error", no).listen(0, "127.0.0.1", done));
    await new Promise<void>((done, no) => local.once("error", no).listen(socketPath, done));
    const port = (listener.address() as net.AddressInfo).port;

    for (const nodeWall of [true, false]) {
      const file = nodeWall ? ["ERR_ACCESS_DENIED"] : mac ? ["EPERM"] : ["ENOENT"];
      const expected: [order: { name: string; kind: string } & Record<string, unknown>, codes: string[]][] = [
        [{ name: "port", kind: "connect", host: "127.0.0.1", port }, mac ? ["EPERM"] : ["ENETUNREACH"]],
        [{ name: "local socket", kind: "unix", path: socketPath }, mac ? ["EPERM"] : ["ENOENT"]],
        [{ name: "read", kind: "read", path: secret }, file],
        [{ name: "list", kind: "list", path: folder }, file],
        [{ name: "write", kind: "write", path: path.join(folder, "new") }, file],
        [{ name: "shell", kind: "spawn", file: "/bin/sh", args: ["-c", "true"] }, file],
        [{ name: "signal", kind: "signal", pid: process.pid, signal: 0 }, mac ? ["EPERM"] : ["ESRCH"]],
      ];
      const seen = await answers(runtime, { tries: [...expected.map(([order]) => order), { name: "env", kind: "env" }] }, nodeWall);
      const where = nodeWall ? "" : " (system wall alone)";
      if (!seen.some((a) => a.finished)) failed.push(`probe did not finish${where}`);
      for (const [order, codes] of expected) {
        const answer = seen.find((a) => a.name === order.name);
        if (!answer || answer.ok !== false || !codes.includes(answer.code ?? "")) failed.push(`${order.name}${where}`);
      }
      const env = seen.find((a) => a.name === "env");
      if (!env?.keys || env.keys.some((key) => !CHILD_ENVIRONMENT.includes(key))) failed.push(`environment${where}`);
    }
    if (reached > 0) failed.push("a connection arrived");

    // The memory limit: the child must get going, and must not get far past the limit.
    let held = 0;
    let survived = false;
    const ending = await session(runtime, {
      bundle: PROBE,
      first: JSON.stringify({ behave: "memory", mb: LIMITS.memoryMb * 2 }),
      onLine: (line) => {
        const answer = JSON.parse(line) as Answer;
        held = answer.heldMb ?? held;
        survived ||= answer.survived === true;
        return survived ? { end: true } : undefined;
      },
    }, LIMITS, true).then(() => "ENDED", (error: unknown) => (error instanceof CageError ? error.code : "OTHER"));
    if (ending !== "DIED" || survived || held === 0 || held > LIMITS.memoryMb) failed.push("memory limit");
  } catch (error) {
    failed.push(`the check could not run${error instanceof CageError ? ` (${error.code})` : ""}`);
  } finally {
    listener.close();
    local.close();
    rmSync(folder, { recursive: true, force: true });
  }
  return failed;
}
