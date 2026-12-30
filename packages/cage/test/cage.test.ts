import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CageError, DEFAULT_LIMITS, openCage, type Job } from "../src/index.ts";
import { selfCheck } from "../src/self-check.ts";
import { session } from "../src/session.ts";
import { runProofs, type Row } from "./proofs.ts";

const PROBE = fileURLToPath(new URL("../src/probe.mjs", import.meta.url));

// A Mac is never skipped. A Linux that does not let a plain user make namespaces has no cage: the AI is off there, and
// nothing below is proven there.
const supported = process.platform === "darwin"
  || (process.platform === "linux" && spawnSync("unshare", ["--user", "--map-root-user", "--mount", "--net", "true"]).status === 0);
if (!supported) console.warn("\n!!! THE CAGE IS NOT PROVEN ON THIS SYSTEM: its tests are SKIPPED, not passed. The AI must stay off here. !!!\n");

describe.skipIf(!supported)("the cage's proofs", () => {
  let rows: Row[] = [];
  beforeAll(async () => {
    rows = await runProofs();
    for (const row of rows.filter((r) => r.verdict === "uncounted")) {
      console.warn(`NOT PROVEN (the counter-proof could not be made here, no internet?): ${row.proof}`);
    }
  }, 120_000);

  it.each(["network", "files", "programs", "limits", "ending"] as const)("holds for %s", (group) => {
    const mine = rows.filter((row) => row.group === group);
    expect(mine.length).toBeGreaterThan(1);
    expect(mine.filter((row) => row.verdict === "FAIL")).toEqual([]);
  });
});

describe.skipIf(!supported)("the cage refuses rather than run open", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "cage-refuse-"));
  const script = path.join(folder, "worker.js");
  writeFileSync(script, "");
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const job = (bundle: string): Job => ({ bundle, first: "{}", onLine: () => ({ end: true }) });

  it("fails its self-check, and runs nothing, when the cage cannot be set up", async () => {
    const broken = { node: "/nowhere/node", files: [], links: [] };
    expect((await selfCheck(broken)).length).toBeGreaterThan(0);
    await expect(session(broken, job(PROBE), DEFAULT_LIMITS, true)).rejects.toThrow(CageError);
  }, 30_000);

  it("takes only a single .mjs file and limits inside the fixed ranges", async () => {
    const cage = await openCage();
    for (const bundle of [script, folder, path.join(folder, "missing.mjs")]) {
      await expect(cage.run(job(bundle))).rejects.toMatchObject({ code: "BAD_JOB" });
    }
    for (const limits of [{ memoryMb: 100_000 }, { wallMs: Infinity }, { cpuSeconds: 0 }]) {
      await expect(cage.run(job(PROBE), { ...DEFAULT_LIMITS, ...limits })).rejects.toMatchObject({ code: "BAD_JOB" });
    }
  }, 30_000);

  it("carries lines both ways", async () => {
    const cage = await openCage();
    const worker = path.join(folder, "echo.mjs");
    writeFileSync(worker, 'let n = 0; process.stdin.on("data", (d) => { n += 1; process.stdout.write(`${n}:${d}`); });');
    const seen: string[] = [];
    await cage.run({ bundle: worker, first: "one", onLine: (line) => { seen.push(line); return seen.length < 2 ? { send: "two" } : { end: true }; } });
    expect(seen).toEqual(["1:one", "2:two"]);
  }, 30_000);
});
