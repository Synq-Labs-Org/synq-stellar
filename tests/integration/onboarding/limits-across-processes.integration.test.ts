/**
 * O-A19: the email limits hold across separate operating-system processes that share only the database. Each round gives
 * every process its calls at the same moment. Mail stays in the outbox; nothing here reaches a network.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { emailKeys, outboxUse } from "../../../packages/identity/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { Browser } from "../../../apps/api/src/ports.ts";
import type { Answer, Call, Init } from "./limits-worker.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PROCESSES = 3;
const ENV = { EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}` };
const keys = emailKeys(ENV)!;
const LIMITS = { sendsPerAddressHour: 3, startsPerIp5Min: 10, serviceSendsPerUtcDay: 40, resendCooldownSeconds: 0, wrongCodesPerAddressHour: 5 };

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let children: ChildProcess[] = [];

beforeAll(async () => {
  db = await temporaryDatabase();
  const init: Init = { databaseUrl: db.url, keys: ENV, limits: LIMITS, registrationsPerIpPerDay: 4 };
  children = await Promise.all(Array.from({ length: PROCESSES }, async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./limits-worker.ts", import.meta.url))], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const ready = once(child, "message");
    child.send(init);
    expect(await ready).toEqual(["ready", undefined]);
    return child;
  }));
});

afterAll(async () => {
  await Promise.all(children.map((child) => {
    if (child.exitCode !== null) return undefined;
    const gone = once(child, "exit");
    child.send("stop");
    return gone;
  }));
  await db?.drop();
});

beforeEach(async () => {
  await db.pool.query("TRUNCATE email_outbox, email_challenges, login_usage, registration_usage, login_method_events, login_methods, sessions, users CASCADE");
});

const browser = (n: number, ip = `198.51.100.${n}`): Browser => ({ flow: createHash("sha256").update(`flow ${n}`).digest("hex"), ip, origin: "http://localhost:5173", platform: null });

/** Deals the calls out in turn and has every process run its share at once. */
async function together(calls: Call[]): Promise<Answer[]> {
  const shares = children.map((_, p) => calls.filter((_, i) => i % PROCESSES === p));
  const replies = await Promise.all(children.map(async (child, p) => {
    const reply = once(child, "message");
    child.send(shares[p]!);
    return (await reply)[0] as { pid: number; answers: Answer[] };
  }));
  // Truly separate processes, and each took part.
  expect(new Set([process.pid, ...replies.map((r) => r.pid)]).size).toBe(PROCESSES + 1);
  return calls.map((_, i) => replies[i % PROCESSES]!.answers[Math.floor(i / PROCESSES)]!);
}

const tally = (answers: Answer[]) => answers.reduce<Record<string, number>>((n, a) => ({ ...n, [a.result]: (n[a.result] ?? 0) + 1 }), {});
const count = async (sql: string) => Number((await db.pool.query(`SELECT count(*) n FROM ${sql}`)).rows[0].n);
const codeFor = async (challengeId: string) => {
  const { id, sealed } = (await db.pool.query<{ id: string; sealed: string }>("SELECT id, sealed FROM email_outbox WHERE challenge_id = $1 ORDER BY generation DESC LIMIT 1", [challengeId])).rows[0]!;
  return (JSON.parse(keys.open(sealed, outboxUse(id))) as { code: string }).code;
};
const start = (n: number, email: string, ip?: string): Call => ({ op: "start", browser: browser(n, ip), email });

describe("limits shared by separate processes", () => {
  it("sends one address no more than its hourly allowance, whichever process is asked, resends included", async () => {
    for (let round = 0; round < 5; round++) {
      const email = `one${round}@example.com`;
      expect(tally(await together(Array.from({ length: 12 }, (_, i) => start(round * 20 + i, email))))).toEqual({ ok: 3, RATE_LIMITED: 9 });
      // Each round counts against the service cap too.
      expect(await count("email_outbox")).toBe(3 * (round + 1));
    }
    await db.pool.query("TRUNCATE email_outbox, email_challenges, login_usage CASCADE");
    const [first] = await together([start(1, "again@example.com")]);
    const resends = await together(Array.from({ length: 12 }, (): Call => ({ op: "resend", browser: browser(1), challengeId: first!.challengeId! })));
    expect(tally(resends)).toEqual({ ok: 2, RATE_LIMITED: 10 });
    expect(await count("email_outbox")).toBe(3);
  });

  it("counts starts from one network address across processes", async () => {
    const answers = await together(Array.from({ length: 30 }, (_, i) => start(i, `ip${i}@example.com`, "203.0.113.7")));
    expect(tally(answers)).toEqual({ ok: 10, RATE_LIMITED: 20 });
    expect(await count("email_outbox")).toBe(10);
  });

  it("stops at the whole service's cap for the day, with no email queued past it", async () => {
    const answers = await together(Array.from({ length: 60 }, (_, i) => start(i, `all${i}@example.com`)));
    expect(tally(answers)).toEqual({ ok: 40, QUOTA_EXCEEDED: 20 });
    expect(await count("email_outbox")).toBe(40);
    expect(await count("email_challenges")).toBe(40);
  });

  it("gives a challenge three wrong tries in all, and an address its hourly number across challenges", async () => {
    const challenges = (await together([start(1, "tries@example.com"), start(2, "tries@example.com")])).map((a) => a.challengeId!);
    const code = await codeFor(challenges[0]!);
    const wrong = code === "000000" ? "000001" : "000000";
    const guess = (n: number, challengeId: string): Call => ({ op: "verify", browser: browser(n), challengeId, code: wrong });
    expect(tally(await together(Array.from({ length: 12 }, () => guess(1, challenges[0]!))))).toEqual({ CODE_INVALID: 12 });
    expect((await db.pool.query("SELECT status, failed_attempts FROM email_challenges WHERE id = $1", [challenges[0]])).rows[0]).toEqual({ status: "EXHAUSTED", failed_attempts: 3 });
    // Five an hour for the address: two more on the other challenge, and then not even its right code.
    await together(Array.from({ length: 2 }, () => guess(2, challenges[1]!)));
    expect(tally(await together([{ op: "verify", browser: browser(2), challengeId: challenges[1]!, code: await codeFor(challenges[1]!) }]))).toEqual({ RATE_LIMITED: 1 });
    expect(await count("login_usage WHERE bucket = 'email_fail'")).toBe(5);
    expect(await count("sessions")).toBe(0);
  });

  it("lets one code sign in once, however many processes are handed it", async () => {
    for (let round = 0; round < 5; round++) {
      const [started] = await together([start(round, `once${round}@example.com`)]);
      const call: Call = { op: "verify", browser: browser(round), challengeId: started!.challengeId!, code: await codeFor(started!.challengeId!) };
      // New addresses of this network are capped at four a day, which the last round meets.
      await db.pool.query("DELETE FROM registration_usage");
      expect(tally(await together(Array.from({ length: 9 }, () => call)))).toEqual({ ok: 1, CODE_INVALID: 8 });
    }
    expect([await count("users"), await count("sessions")]).toEqual([5, 5]);
  });

  it("makes no more new members from one network address a day than allowed", async () => {
    const started = await together(Array.from({ length: 9 }, (_, i) => start(i, `new${i}@example.com`, "203.0.113.9")));
    const verifies = await Promise.all(started.map(async (a, i): Promise<Call> => ({ op: "verify", browser: browser(i, "203.0.113.9"), challengeId: a.challengeId!, code: await codeFor(a.challengeId!) })));
    expect(tally(await together(verifies))).toEqual({ ok: 4, RATE_LIMITED: 5 });
    expect(await count("users")).toBe(4);
  });
});
