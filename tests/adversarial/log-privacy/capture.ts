/** Planted marker values and a record of everything the process under test writes. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { format } from "node:util";

export const marker = (name: string) => `MARK-${name}-${randomBytes(9).toString("hex")}`;

export function capture() {
  const lines: string[] = [];
  const undo: (() => void)[] = [];
  for (const name of ["log", "info", "warn", "error", "debug", "trace"] as const) {
    const original = console[name];
    console[name] = (...args: unknown[]) => void lines.push(format(...args));
    undo.push(() => { console[name] = original; });
  }
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return (original as (...a: unknown[]) => boolean).call(stream, chunk, ...rest);
    }) as typeof stream.write;
    undo.push(() => { stream.write = original; });
  }
  return {
    lines,
    stream: { write: (line: string) => void lines.push(line) },
    text: () => lines.join("\n"),
    restore: () => undo.forEach((f) => f()),
  };
}

/** Names of the planted values found in `text`. Never prints the values. */
export function leaked(text: string, planted: Iterable<[string, string]>): string[] {
  return [...planted].filter(([, value]) => value.length >= 12 && text.includes(value)).map(([name]) => name);
}

/** A real entry point in its own process with a chosen environment; everything it prints is kept. */
export function start(script: URL, env: Record<string, string>, args: string[] = []) {
  const child = spawn(process.execPath, [script.pathname, ...args], { env: { PATH: process.env.PATH!, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (c: Buffer) => { output += c.toString(); });
  child.stderr.on("data", (c: Buffer) => { output += c.toString(); });
  const exited = new Promise<number | null>((done) => child.once("close", done));
  return {
    child,
    exited,
    output: () => output,
    async waitFor(pattern: RegExp): Promise<RegExpMatchArray> {
      for (let i = 0; i < 300; i++) {
        const found = output.match(pattern);
        if (found) return found;
        if (child.exitCode !== null) break;
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error(`process did not print ${pattern}: exit ${child.exitCode}, ${output.length} bytes`);
    },
  };
}
