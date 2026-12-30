import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import type { Writable } from "node:stream";
import { command, SHELL, SUPERVISOR, type Limits } from "./command.ts";
import type { RuntimeFiles } from "./runtime-files.ts";

/** What to do after a line from the child: write a line to it, end the question, or wait for more. */
export type Step = { send: string } | { end: true } | undefined;

export type Job = {
  /** The one file the child can read: the whole worker, bundled. Chosen by our code, never from a question. */
  bundle: string;
  /** The first line written to the child. */
  first: string;
  /** Every line the child prints. It is hostile text: parse it, never log it. */
  onLine: (line: string) => Step | Promise<Step>;
};

export type CageFailure =
  | "BAD_JOB" | "SPAWN" | "TIME" | "LINE_TOO_LONG" | "TOO_MANY_LINES" | "TOO_MUCH_OUTPUT" | "NOT_TEXT" | "HANDLER" | "DIED";

/** A code only. Nothing the child printed is ever inside. */
export class CageError extends Error {
  readonly code: CageFailure;
  constructor(code: CageFailure) {
    super(`caged process: ${code}`);
    this.name = "CageError";
    this.code = code;
  }
}

const RANGES: Record<keyof Limits, [number, number]> = {
  wallMs: [100, 120_000],
  cpuSeconds: [1, 60],
  memoryMb: [96, 1024],
  openFiles: [32, 256],
  maxLineBytes: [1, 4_000_000],
  maxLines: [1, 10_000],
  maxTotalBytes: [1, 16_000_000],
};

function checkedBundle(bundle: string): string {
  const real = realpathSync(bundle);
  // These characters mean something to the sandbox profile or to Node's list of readable paths.
  if (!lstatSync(real).isFile() || !real.endsWith(".mjs") || /[*,"\\\n\r]/.test(real)) throw new Error("bundle");
  return real;
}

/** One fresh caged process for one question. It is gone when this resolves or rejects. */
export function session(runtime: RuntimeFiles, job: Job, limits: Limits, nodeWall: boolean): Promise<void> {
  let argv: string[];
  let dataKb: number | "unlimited";
  try {
    for (const [name, [low, high]] of Object.entries(RANGES)) {
      const value = limits[name as keyof Limits];
      if (!Number.isInteger(value) || value < low || value > high) throw new Error(name);
    }
    ({ argv, dataKb } = command(runtime, checkedBundle(job.bundle), limits, nodeWall));
  } catch {
    return Promise.reject(new CageError("BAD_JOB"));
  }

  return new Promise((resolve, reject) => {
    // The supervisor's own limit is a little later than ours: it is for the day this process is stuck.
    const backstop = String(Math.ceil(limits.wallMs / 1000) + 2);
    const child = spawn(
      SHELL,
      ["--norc", "--noprofile", "-c", SUPERVISOR, "cage", backstop, String(limits.cpuSeconds), String(limits.openFiles), String(dataKb), ...argv],
      // What the child writes to its error stream is thrown away unread.
      { env: {}, cwd: "/", detached: true, stdio: ["pipe", "pipe", "ignore", "pipe"] },
    );
    const input = child.stdin!;
    const output = child.stdout!;
    const leash = child.stdio[3] as Writable;

    let failure: CageError | undefined;
    let ended = false;
    let closed = false;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let totalBytes = 0;
    let lineCount = 0;
    const lines: string[] = [];
    let pumping = false;

    const kill = () => {
      leash.destroy();
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const settle = () => {
      if (!closed || (pumping && !failure && !ended)) return;
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (ended) resolve();
      else reject(new CageError("DIED"));
    };
    const fail = (code: CageFailure) => {
      if (failure || ended) return;
      failure = new CageError(code);
      lines.length = 0;
      kill();
      settle();
    };
    const timer = setTimeout(() => fail("TIME"), limits.wallMs);

    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (lines.length > 0 && !failure && !ended) {
        try {
          const step = await job.onLine(lines.shift()!);
          if (failure) break;
          if (step && "send" in step) input.write(`${step.send}\n`);
          else if (step?.end) {
            ended = true;
            kill();
          }
        } catch {
          // The caller's error may quote the line, so it is not passed on.
          fail("HANDLER");
        }
      }
      pumping = false;
      settle();
    };

    output.on("data", (chunk: Buffer) => {
      if (failure || ended) return;
      totalBytes += chunk.length;
      if (totalBytes > limits.maxTotalBytes) return fail("TOO_MUCH_OUTPUT");
      let from = 0;
      for (;;) {
        const at = chunk.indexOf(10, from);
        const piece = chunk.subarray(from, at < 0 ? chunk.length : at);
        pendingBytes += piece.length;
        if (pendingBytes > limits.maxLineBytes) return fail("LINE_TOO_LONG");
        pending.push(piece);
        if (at < 0) break;
        lineCount += 1;
        if (lineCount > limits.maxLines) return fail("TOO_MANY_LINES");
        try {
          lines.push(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(pending)));
        } catch {
          return fail("NOT_TEXT");
        }
        pending = [];
        pendingBytes = 0;
        from = at + 1;
      }
      void pump();
    });
    // A child that stops reading or vanishes shows up through 'close'.
    for (const stream of [input, output, leash]) stream.on("error", () => {});
    child.on("error", () => {
      fail("SPAWN");
      closed = true;
      settle();
    });
    child.on("close", () => {
      closed = true;
      leash.destroy();
      settle();
    });
    input.write(`${job.first}\n`);
  });
}
