/**
 * The findings and points of the last review that no other test already proves. Whether each is built in the code, or
 * only written in the plan.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sentences } from "../../../packages/assistant/src/shapes/words.ts";
import { wishWords } from "../../../packages/assistant/src/shapes/wishes.ts";
import { good, packed } from "../../integration/ai-turns/claude.ts";
import { createWorld, startApi, type Api, type World } from "../../integration/ai-turns/support.ts";
import { openCage, type Cage } from "../../../packages/cage/src/index.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

let world: World;
let api: Api;
let runs = 0;
beforeAll(async () => {
  world = await createWorld();
  const real = await openCage();
  const counted: Cage = { run: (job, limits) => { runs++; return real.run(job, limits); } };
  api = await startApi(world, { openCage: async () => counted });
  await api.say("B", "the boiler is broken");
}, 90_000);
afterAll(async () => { await api?.close(); await world?.close(); });

const answered = async (words: string) => {
  world.claude.script([]);
  const { turnId } = await api.asks("A", words);
  const done = await api.ended(turnId);
  return { done, asked: [...world.claude.asked] };
};

describe("1: the password of the database", () => {
  // The review: take it out of the repository whatever else is decided. Any program on the machine can use it.
  it("is not written in the repository", () => {
    expect(readFileSync(join(ROOT, "infra/compose.yaml"), "utf8")).not.toMatch(/POSTGRES_PASSWORD:\s*[A-Za-z0-9]/);
  });
});

describe("5: stand-in names", () => {
  it("are new in every turn", async () => {
    const one = packed((await answered("@sync what about the boiler?")).asked[0]!).messages.map((m) => m.who);
    const two = packed((await answered("@sync and the boiler now?")).asked[0]!).messages.map((m) => m.who);
    expect(one.length).toBeGreaterThan(0);
    for (const who of one) expect(two).not.toContain(who);
  });
});

describe("11: one program for one question", () => {
  it("starts the cage afresh for each question", async () => {
    const before = runs;
    await answered("@sync first question about the boiler");
    await answered("@sync second question about the boiler");
    expect(runs - before).toBe(2);
  });
});

describe("14: what the caged program prints", () => {
  it("reaches no output of the program that started it, also when it crashes", () => {
    const directory = mkdtempSync(join(tmpdir(), "sync-ai-print-"));
    try {
      writeFileSync(join(directory, "worker.mjs"), `
process.stderr.write("qzprintederr\\n"); console.error("qzprintedlog");
process.stdout.write(JSON.stringify({ ran: true }) + "\\n");
throw new Error("qzprintedcrash");`);
      writeFileSync(join(directory, "parent.mjs"), `
import { openCage } from ${JSON.stringify(join(ROOT, "packages/cage/src/index.ts"))};
const cage = await openCage();
const lines = [];
await cage.run({ bundle: ${JSON.stringify(join(directory, "worker.mjs"))}, first: "{}", onLine: async (line) => { lines.push(line.includes("ran")); } }).catch((e) => console.log("ended", e.code));
console.log("lines", lines.join());`);
      const out = spawnSync(process.execPath, [join(directory, "parent.mjs")], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
      expect(out.stdout).toContain("lines true");
      expect(out.stdout + out.stderr).not.toContain("qzprinted");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }, 40_000);
});

describe("A: what comes out of the cage, and G: every message read", () => {
  it("keeps back an answer when a member whose message was read, and not quoted, takes their yes back", async () => {
    await api.say("A", "I will ring the plumber about the boiler");
    const held = world.claude.held(good);
    world.claude.script([held.behaviour]);
    // The good answer quotes the newest message, which is A's own; B's was read beside it.
    const { turnId } = await api.asks("A", "@sync who rings about the boiler?");
    await held.arrived;
    expect(packed(world.claude.asked[0]!).messages.map((m) => m.untrustedText)).toContain("the boiler is broken");
    await api.call("B", "DELETE", `/v1/groups/${world.group}/assistant/consent`);
    held.release();
    expect(await api.ended(turnId)).toMatchObject({ state: "FAILED", reason: "SOURCE_GONE", answer: null });
  });
});

/**
 * E: a wish is made of whole sentences, so that "avoid borrowing" cannot be cut out of "I don't want to avoid
 * borrowing". Every part a pointer can name must not begin in the middle of what the person said.
 */
describe("E: a wish from part of a sentence", () => {
  it.each([
    ["I do not want to, e.g. avoid borrowing.", "avoid borrowing."],
    ["Do not under any circumstances...\nlend the deposit.", "lend the deposit."],
    ["We never agreed that we would\nlend the deposit.", "lend the deposit."],
  ])("cannot take the second half of %j alone", (message, half) => {
    const parts = sentences(message).map((_, i) => wishWords(message, { kind: "SENTENCES", first: i, last: i })?.words);
    expect(parts).not.toContain(half);
  });
});
