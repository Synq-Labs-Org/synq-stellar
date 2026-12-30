/** Turns, cost, consent, wishes and erasing, through the store, and chat with every AI table locked. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mayBeKept } from "../../../packages/assistant/src/postgres/index.ts";
import { LIMITS, MONEY_LIMITS, reservationFor, uncertainCost, priceOf } from "../../../packages/assistant/src/shapes/index.ts";
import { createPool, listMembers, postMessage, readEvents } from "../../../packages/conversation/src/index.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import { ANSWER, createWorld, type World } from "./world.ts";

let db: TestDatabase;
let w: World;
beforeAll(async () => { db = await createDatabase(); }, 60_000);
afterAll(async () => { await db?.drop(); }, 60_000);
beforeEach(async () => {
  await db.pool.query(`ALTER TABLE chat_events DISABLE TRIGGER chat_events_immutable;
    ALTER TABLE direct_messages DISABLE TRIGGER direct_messages_immutable;
    TRUNCATE users, groups, ai_switches, ai_erasures CASCADE;
    ALTER TABLE chat_events ENABLE TRIGGER chat_events_immutable;
    ALTER TABLE direct_messages ENABLE TRIGGER direct_messages_immutable;`);
  w = await createWorld(db);
});

const one = async <R extends object = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<R> => (await db.pool.query<R>(text, values)).rows[0]!;
const count = async (table: string, where = "true", values: unknown[] = []) =>
  (await one<{ n: number }>(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, values)).n;
const post = (p: "A" | "B" | "C" | "E" | "N" = "A", text = "@sync hello", group = w.g1) =>
  postMessage(w.pool, w.id[p], group, { clientKey: randomUUID(), text });

/** `n` accounts older than a week, each with the AI on, in a group of their own that was let in. */
async function people(n: number, ageDays = 30): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID());
  const hall = randomUUID();
  await w.group(hall, w.id.A);
  await w.access.allowGroup(hall, true);
  for (const id of ids) {
    await w.person(id, "p", ageDays);
    await w.member(hall, id, ageDays);
    await w.access.setPerson(id, true, 2);
  }
  return ids;
}
/** A running private turn for each of these people. */
async function running(ids: readonly string[]): Promise<string[]> {
  for (const userId of ids) expect((await w.turns.askPrivately({ userId, groupId: null, clientKey: "k", question: "q" }))?.state).toBe("QUEUED");
  const claimed = [];
  for (let i = 0; i < ids.length; i++) claimed.push((await w.turns.claim("api-1"))!.id);
  return claimed;
}
/** Spending already booked, by somebody else, so that the day's room is exact. */
const spend = (userId: string, amount: bigint, when = "now()", groupId: string | null = null) => db.pool.query(
  `INSERT INTO ai_calls (asker, group_id, role, state, reserved, spent, sent_bytes, created_at) VALUES ($1, $2, 'TALK', 'SETTLED', 1, $3, 0, ${when})`,
  [userId, groupId, amount.toString()]);

describe("turns", () => {
  it("is made once for a message, also when it arrives again", async () => {
    const message = await post();
    const first = await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id });
    expect(first).toMatchObject({ state: "QUEUED", reason: null });
    expect(await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id })).toEqual(first);
    const again = await post("B");
    const together = await Promise.all(Array.from({ length: 5 }, () => w.turns.forMessage({ userId: w.id.B, groupId: w.g1, messageId: again.id })));
    expect(new Set(together.filter(Boolean).map((t) => t!.id)).size).toBe(1);
    expect(await count("ai_turns", "asker = $1", [w.id.B])).toBe(1);
  });

  it("an empty group counts as equal: a private question sent twice is one turn", async () => {
    const ask = () => w.turns.askPrivately({ userId: w.id.A, groupId: null, clientKey: "same", question: "what is mine?" });
    const [first, second] = [await ask(), await ask()];
    expect(second).toEqual(first);
    expect(await count("ai_turns")).toBe(1);
    await expect(db.pool.query(
      "INSERT INTO ai_turns (kind, asker, client_key, question, state) VALUES ('PRIVATE', $1, 'same', 'enc1:x', 'QUEUED')", [w.id.A])).rejects.toThrow(/ai_turns_once/);
  });

  it("about no group is for members of a group that was let in, and stops when that ends", async () => {
    const ask = (userId: string, clientKey: string) => w.turns.askPrivately({ userId, groupId: null, clientKey, question: "q" });
    const stranger = randomUUID();
    await w.person(stranger, "p");
    await w.access.setPerson(stranger, true, 2);
    expect(await ask(stranger, "1")).toBeNull();
    const turn = (await ask(w.id.E, "1"))!;
    expect((await w.turns.claim("api-1"))?.id).toBe(turn.id);
    expect(await w.reads.openTurn(turn.id)).not.toBeNull();
    await w.access.allowGroup(w.g2, false);
    expect(await w.reads.openTurn(turn.id)).toBeNull();
    expect(await w.turns.finish(turn.id, ANSWER)).toBe("CLOSED");
    await w.access.allowGroup(w.g2, true);
    expect((await ask(w.id.E, "2"))?.state).toBe("QUEUED");
    await w.leave(w.g2, w.id.E);
    expect(await ask(w.id.E, "3")).toBeNull();
  });

  it("is made only from the asker's own message", async () => {
    const theirs = await post("B");
    expect(await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: theirs.id })).toBeNull();
    expect(await w.turns.forMessage({ userId: w.id.B, groupId: w.g2, messageId: theirs.id })).toBeNull();
    await w.leave(w.g1, w.id.B);
    await w.rejoin(w.g1, w.id.B);
    expect(await w.turns.forMessage({ userId: w.id.B, groupId: w.g1, messageId: theirs.id })).toBeNull();
  });

  it("is not made while anything is off or the group not let in", async () => {
    const message = await post();
    const make = () => w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id });
    for (const [off, on] of [
      [() => w.access.setEverything(false), () => w.access.setEverything(true)],
      [() => w.access.setGroup(w.id.B, w.g1, false), () => w.access.setGroup(w.id.B, w.g1, true)],
      [() => w.access.setPerson(w.id.A, false, null), () => w.access.setPerson(w.id.A, true, 2)],
      [() => w.access.allowGroup(w.g1, false), () => w.access.allowGroup(w.g1, true)],
    ]) {
      await off!();
      expect(await make()).toBeNull();
      await on!();
    }
    // Words from before their own switch was off are not read when it is on again, so a new question is asked.
    expect(await make()).toBeNull();
    const fresh = await post();
    expect(await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: fresh.id })).not.toBeNull();
  });

  it("switching off ends the open turns it reaches, and only a member switches a group", async () => {
    await running(await people(1));
    const message = await post();
    await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id });
    expect(await w.access.setGroup(w.id.E, w.g1, false)).toBe(false);
    expect(await w.access.setGroup(w.id.B, w.g1, false)).toBe(true);
    expect((await db.pool.query("SELECT group_id IS NULL AS alone, state, reason FROM ai_turns ORDER BY 1")).rows).toEqual([
      { alone: false, state: "STOPPED", reason: "GROUP_OFF" }, { alone: true, state: "RUNNING", reason: null },
    ]);
    await w.access.setEverything(false);
    expect(await count("ai_turns", "state IN ('QUEUED', 'RUNNING')")).toBe(0);
  });

  it("past the open limits a turn is made already refused", async () => {
    const made = [];
    for (let i = 0; i < 3; i++) made.push(await w.turns.askPrivately({ userId: w.id.A, groupId: null, clientKey: `k${i}`, question: "q" }));
    expect(made.map((t) => [t?.state, t?.reason])).toEqual([["QUEUED", null], ["QUEUED", null], ["REFUSED", "TOO_MANY_OPEN"]]);
    await w.access.giveConsent(w.id.C, w.g1, 1);
    const askers = await Promise.all(["B", "C", "N"].map(async (p) => {
      const id = w.id[p as "B"];
      return Promise.all([0, 1].map((i) => w.turns.askPrivately({ userId: id, groupId: w.g1, clientKey: `g${i}`, question: "q" })));
    }));
    expect(askers.flat().every((t) => t?.state === "QUEUED")).toBe(true);
    const group = [];
    for (const p of ["A", "B", "C", "N"] as const) {
      for (let i = 0; i < 2; i++) group.push(await w.turns.forMessage({ userId: w.id[p], groupId: w.g1, messageId: (await post(p)).id }));
    }
    expect(group.map((t) => t?.state)).toEqual([...Array(LIMITS.openTurnsPerGroup).fill("QUEUED"), "REFUSED", "REFUSED", "REFUSED"]);
  });

  it("50 claims at once give each of 50 turns exactly once", async () => {
    const ids = await people(50);
    const made = await Promise.all(ids.map((userId) => w.turns.askPrivately({ userId, groupId: null, clientKey: "k", question: "q" })));
    const queued = made.filter((t) => t?.state === "QUEUED").map((t) => t!.id);
    // A burst may find the making of a turn busy; those askers ask again.
    for (const [i, t] of made.entries()) if (!t) queued.push((await w.turns.askPrivately({ userId: ids[i]!, groupId: null, clientKey: "k", question: "q" }))!.id);
    expect(queued).toHaveLength(50);
    const claimed = await Promise.all(Array.from({ length: 50 }, () => w.turns.claim("api-1")));
    expect(claimed.map((t) => t!.id).sort()).toEqual([...queued].sort());
    expect(await w.turns.claim("api-1")).toBeNull();
  });

  it("nobody can notice that another is asking in private", async () => {
    const privately = (p: "A" | "B", key: string, groupId: string | null = w.g1) => w.turns.askPrivately({ userId: w.id[p], groupId, clientKey: key, question: "q" });
    // A has one private question running and one waiting, the most there can be, and a third is refused.
    const running = (await privately("A", "one"))!;
    const waiting = (await privately("A", "two"))!;
    expect((await w.turns.claim("api-1"))!.id).toBe(running.id);
    expect((await privately("A", "three"))!.state).toBe("REFUSED");
    expect(await w.turns.claim("api-1")).toBeNull();
    // B's questions, in the group and in private, are taken and run at once.
    const message = await post("B");
    const theirs = [(await w.turns.forMessage({ userId: w.id.B, groupId: w.g1, messageId: message.id }))!, (await privately("B", "mine"))!];
    expect(theirs.map((t) => t.state)).toEqual(["QUEUED", "QUEUED"]);
    expect([(await w.turns.claim("api-1"))!.id, (await w.turns.claim("api-1"))!.id]).toEqual(theirs.map((t) => t.id));
    // So is A's own group question, which the group would otherwise see waiting.
    const asked = (await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: (await post("A")).id }))!;
    await w.turns.finish(theirs[0]!.id, ANSWER);
    expect((await w.turns.claim("api-1"))!.id).toBe(asked.id);
    // Nothing B can call shows A's.
    expect((await w.turns.forMessages(w.id.B, w.g1, [message.id])).map((t) => t.asker)).toEqual([w.id.B]);
    expect((await w.turns.privateTurns(w.id.B, w.g1)).map((t) => t.id)).toEqual([theirs[1]!.id]);
    for (const hidden of [running.id, waiting.id]) {
      expect(await w.turns.cancel(w.id.B, hidden)).toBe(false);
      expect(await w.turns.markWrong(w.id.B, hidden)).toBe(false);
    }
  });

  it("any member switches the group off and on, and a person's own no stays", async () => {
    const make = async (p: "A" | "B") => w.turns.forMessage({ userId: w.id[p], groupId: w.g1, messageId: (await post(p)).id });
    await w.access.setPerson(w.id.A, false, null);
    for (const [by, on] of [["B", false], ["C", true], ["B", false], ["B", true]] as const) expect(await w.access.setGroup(w.id[by], w.g1, on)).toBe(true);
    expect((await make("B"))?.state).toBe("QUEUED");
    expect(await make("A")).toBeNull();
  });

  it("runs one question per person and per group at a time, oldest first", async () => {
    const ask = async (p: "A" | "B") => w.turns.forMessage({ userId: w.id[p], groupId: w.g1, messageId: (await post(p)).id });
    const first = (await ask("A"))!;
    const second = (await ask("B"))!;
    const own = (await w.turns.askPrivately({ userId: w.id.A, groupId: null, clientKey: "mine", question: "q" }))!;
    const claims = await Promise.all(Array.from({ length: 5 }, () => w.turns.claim("api-1")));
    expect(claims.filter(Boolean).map((t) => t!.id).sort()).toEqual([first.id, own.id].sort());
    expect(await w.turns.finish(first.id, ANSWER)).toBe("DONE");
    expect((await w.turns.claim("api-1"))?.id).toBe(second.id);
  });

  it("claims only the sort it is asked for", async () => {
    const message = await post();
    const group = (await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id }))!;
    const own = (await w.turns.askPrivately({ userId: w.id.B, groupId: null, clientKey: "k", question: "q" }))!;
    // The group one is older, and is left for the group places.
    expect((await w.turns.claim("api-1", "PRIVATE"))?.id).toBe(own.id);
    expect(await w.turns.claim("api-1", "PRIVATE")).toBeNull();
    expect((await w.turns.claim("api-1", "GROUP"))?.id).toBe(group.id);
    expect(await w.turns.claim("api-1", "GROUP")).toBeNull();
  });

  it("ends what waited too long, ran past its time, or this process was running when it stopped", async () => {
    const [a, b, c] = await running(await people(3));
    await db.pool.query("UPDATE ai_turns SET owner = 'api-2' WHERE id = $1", [b]);
    await db.pool.query("UPDATE ai_turns SET deadline_at = now() - interval '1 second', owner = 'api-2' WHERE id = $1", [c]);
    const waiting = (await w.turns.askPrivately({ userId: w.id.A, groupId: null, clientKey: "old", question: "q" }))!;
    await db.pool.query("UPDATE ai_turns SET created_at = now() - interval '3 minutes' WHERE id = $1", [waiting.id]);
    await w.turns.endOverdue();
    expect(await w.turns.endInterrupted("api-1")).toBe(1);
    const state = async (id: string) => one("SELECT state, reason FROM ai_turns WHERE id = $1", [id]);
    expect(await state(a!)).toEqual({ state: "FAILED", reason: "INTERRUPTED" });
    expect(await state(b!)).toEqual({ state: "RUNNING", reason: null });
    expect(await state(c!)).toEqual({ state: "FAILED", reason: "TIMED_OUT" });
    expect(await state(waiting.id)).toEqual({ state: "FAILED", reason: "EXPIRED" });
  });

  it("only the asker stops a turn", async () => {
    const [turn] = await running([w.id.A]);
    expect(await w.turns.cancel(w.id.B, turn!)).toBe(false);
    expect(await w.turns.cancel(w.id.A, turn!)).toBe(true);
    expect(await w.turns.finish(turn!, ANSWER)).toBe("CLOSED");
  });

  it("stores a private question and answer sealed, bound to their turn, and a group answer as it is", async () => {
    const [mine] = await running([w.id.A]);
    await w.turns.finish(mine!, ANSWER);
    const stored = await one<{ question: string; answer: string }>("SELECT question, answer FROM ai_turns WHERE id = $1", [mine]);
    expect(stored.question).toMatch(/^enc1:/);
    expect(stored.answer).toMatch(/^enc1:/);
    expect((await w.turns.privateTurns(w.id.A, null))[0]).toMatchObject({ question: "q", answer: ANSWER, state: "DONE" });
    expect(await w.turns.privateTurns(w.id.B, null)).toEqual([]);
    await expect(db.pool.query("UPDATE ai_turns SET answer = 'plain' WHERE id = $1", [mine])).rejects.toThrow(/check constraint/);
    await db.pool.query("UPDATE ai_turns SET asker = $2 WHERE id = $1", [mine, w.id.B]);
    await expect(w.turns.privateTurns(w.id.B, null)).rejects.toThrow();

    const message = await post();
    const turn = (await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id }))!;
    await w.turns.claim("api-1");
    await w.turns.finish(turn.id, ANSWER);
    const [seen] = await w.turns.forMessages(w.id.N, w.g1, [message.id]);
    expect(seen).toMatchObject({ answer: ANSWER, asker: w.id.A, questionEvent: message.id });
    expect(await w.turns.forMessages(w.id.E, w.g1, [message.id])).toEqual([]);
    expect(await w.turns.markWrong(w.id.E, turn.id)).toBe(false);
    expect(await w.turns.markWrong(w.id.B, turn.id)).toBe(true);
    expect((await w.turns.forMessages(w.id.A, w.g1, [message.id]))[0]).toMatchObject({ answer: ANSWER, wrong: { by: w.id.B } });
  });
});

describe("no yes, no question", () => {
  const kinds = (userId: string, messageId: string, key: string) => [
    () => w.turns.forMessage({ userId, groupId: w.g1, messageId }),
    () => w.turns.askPrivately({ userId, groupId: w.g1, clientKey: key, question: "q" }),
    () => w.turns.catchMeUp({ userId, groupId: w.g1, clientKey: key, window: "LAST_WEEK" }),
    () => w.turns.understand({ userId, groupId: w.g1, clientKey: key }),
  ];
  const made = async (userId: string, messageId: string, key: string) => {
    const turns = [];
    for (const kind of kinds(userId, messageId, key)) {
      turns.push(await kind());
      await db.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state = 'QUEUED'");
    }
    return turns;
  };

  it("a member who never said yes gets no turn of any kind", async () => {
    const message = await post("C");
    expect(await made(w.id.C, message.id, "none")).toEqual([null, null, null, null]);
    expect(await count("ai_turns", "asker = $1", [w.id.C])).toBe(0);
  });

  it("a yes from before leaving counts for nothing after coming back", async () => {
    await w.leave(w.g1, w.id.B);
    await w.rejoin(w.g1, w.id.B);
    const message = await post("B");
    expect(await made(w.id.B, message.id, "back")).toEqual([null, null, null, null]);
  });

  it("a first question works with the yes it was asked for", async () => {
    const message = await post("C");
    expect(await w.access.giveConsent(w.id.C, w.g1, 1, message.id)).toBe(true);
    const turn = (await w.turns.forMessage({ userId: w.id.C, groupId: w.g1, messageId: message.id }))!;
    expect((await w.turns.claim("api-1"))?.id).toBe(turn.id);
    expect((await w.reads.question(turn.id))?.text).toBe("@sync hello");
    expect(await w.turns.finish(turn.id, ANSWER)).toBe("DONE");
  });

  it("taking the yes back ends a waiting and a running turn: nothing more is read, held or stored", async () => {
    const message = await post("B");
    const running = (await w.turns.forMessage({ userId: w.id.B, groupId: w.g1, messageId: message.id }))!;
    expect((await w.turns.claim("api-1"))?.id).toBe(running.id);
    const waiting = (await w.turns.forMessage({ userId: w.id.B, groupId: w.g1, messageId: (await post("B")).id }))!;
    const elsewhere = (await w.turns.askPrivately({ userId: w.id.B, groupId: null, clientKey: "own", question: "q" }))!;
    await w.access.withdrawConsent(w.id.B, w.g1);
    const state = (id: string) => one("SELECT state, answer FROM ai_turns WHERE id = $1", [id]);
    for (const id of [running.id, waiting.id]) expect(await state(id)).toEqual({ state: "STOPPED", answer: null });
    expect(await state(elsewhere.id)).toEqual({ state: "QUEUED", answer: null });
    expect(await w.reads.question(running.id)).toBeNull();
    expect(await w.reads.recentChat(running.id)).toEqual([]);
    expect(await w.budget.reserve(running.id, 1)).toEqual({ ok: false, code: "STOPPED" });
    expect(await w.turns.finish(running.id, ANSWER)).toBe("CLOSED");
    expect(await state(running.id)).toEqual({ state: "STOPPED", answer: null });
  });

  it("a turn from before leaving reads nothing, also after a new yes", async () => {
    const turn = await w.ask("B", "G");
    await db.pool.query("UPDATE ai_turns SET created_at = now() - interval '1 second' WHERE id = $1", [turn]);
    await w.leave(w.g1, w.id.B);
    await w.rejoin(w.g1, w.id.B);
    expect(await w.access.giveConsent(w.id.B, w.g1, 1)).toBe(true);
    expect(await w.reads.recentChat(turn)).toEqual([]);
    expect(await w.turns.finish(turn, ANSWER)).toBe("CLOSED");
  });

  it("the database refuses the reads also when the turn was not ended by the store", async () => {
    const turn = await w.ask("B", "G");
    await db.pool.query("UPDATE ai_consents SET revoked_at = now() WHERE user_id = $1", [w.id.B]);
    expect(await w.reads.recentChat(turn)).toEqual([]);
    expect(await w.budget.reserve(turn, 1)).toEqual({ ok: false, code: "STOPPED" });
    expect(await w.turns.finish(turn, ANSWER)).toBe("CLOSED");
  });
});

describe("the end check", () => {
  const asked = async () => {
    const message = await post("A");
    const turn = (await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id }))!;
    await w.turns.claim("api-1");
    expect(await w.reads.question(turn.id)).not.toBeNull();
    return { turn: turn.id, message: message.id };
  };

  it("an answer to a question erased meanwhile is not kept, and the question is not read again", async () => {
    const { turn, message } = await asked();
    await w.eraseMessage(message);
    expect(await w.reads.question(turn)).toBeNull();
    expect(await w.turns.finish(turn, ANSWER)).toBe("SOURCE_GONE");
  });

  it("nor one to a question blocked meanwhile", async () => {
    const { turn, message } = await asked();
    await w.wishes.block(message, "PERSON");
    expect(await w.reads.question(turn)).toBeNull();
    // Blocking stops the turn, so there is nothing left to finish.
    expect(await w.turns.finish(turn, ANSWER)).toBe("CLOSED");
    expect(await one("SELECT state, answer FROM ai_turns WHERE id = $1", [turn])).toEqual({ state: "STOPPED", answer: null });
  });

  it("blocking a message empties every turn that read it, a running one too", async () => {
    const said = await w.say(w.g1, w.id.A, "words to be blocked", 0);
    const done = await w.ask("A", "G");
    const read = (turn: string) => db.pool.query("INSERT INTO ai_turn_reads (turn_id, kind, ref) VALUES ($1, 'MESSAGE', $2)", [turn, said]);
    await read(done);
    await w.turns.finish(done, ANSWER);
    const open = await w.ask("B", "G");
    await read(open);
    await w.wishes.block(said, "PERSON");
    for (const id of [done, open]) expect(await one("SELECT answer FROM ai_turns WHERE id = $1", [id])).toEqual({ answer: null });
    expect(await one("SELECT state FROM ai_turns WHERE id = $1", [open])).toEqual({ state: "STOPPED" });
  });

  it("nor one made from an answer marked wrong meanwhile", async () => {
    const earlier = await w.ask("A", "G");
    await w.turns.finish(earlier, ANSWER);
    const next = await w.ask("B", "G");
    expect((await w.reads.talk(next)).map((t) => t.id)).toEqual([earlier]);
    expect(await w.turns.markWrong(w.id.A, earlier)).toBe(true);
    expect(await w.turns.finish(next, ANSWER)).toBe("SOURCE_GONE");
  });

  it("keeps the closing line of an answer, and reads an older stored answer without one as none", async () => {
    const turn = await w.ask("A", "G");
    const message = (await one<{ question_event: string }>("SELECT question_event FROM ai_turns WHERE id = $1", [turn])).question_event;
    const seen = async () => (await w.turns.forMessages(w.id.A, w.g1, [message]))[0]!.answer!.closing;
    expect(await w.turns.finish(turn, { ...ANSWER, closing: "NO_ADVICE" })).toBe("DONE");
    expect(await seen()).toBe("NO_ADVICE");
    await db.pool.query("UPDATE ai_turns SET answer = (answer::jsonb - 'closing')::text WHERE id = $1", [turn]);
    expect(await seen()).toBeNull();
  });
});

describe("claiming", () => {
  const ask = async (p: "A" | "B") => (await w.turns.forMessage({ userId: w.id[p], groupId: w.g1, messageId: (await post(p)).id }))!;

  it("passes over a turn that is being ended, without waiting for it", async () => {
    const [first, second] = [await ask("A"), await ask("B")];
    const ending = await db.pool.connect();
    try {
      await ending.query("BEGIN");
      await ending.query("UPDATE ai_turns SET state = 'STOPPED' WHERE id = $1", [first.id]);
      expect((await w.turns.claim("api-1"))?.id).toBe(second.id);
    } finally {
      await ending.query("COMMIT");
      ending.release();
    }
    expect((await one("SELECT state FROM ai_turns WHERE id = $1", [first.id]))).toEqual({ state: "STOPPED" });
  });

  it("ends a waiting turn whose asker may no longer ask, though nothing else ended it", async () => {
    const turn = await ask("B");
    await w.leave(w.g1, w.id.B);
    expect(await w.turns.claim("api-1")).toBeNull();
    expect((await one("SELECT state FROM ai_turns WHERE id = $1", [turn.id]))).toEqual({ state: "STOPPED" });
  });
});

describe("cost", () => {
  const TALK = reservationFor("TALK");

  it("50 reservations at once with room for 3 give 3", async () => {
    const turns = await running(await people(50));
    await spend(w.id.E, MONEY_LIMITS.ALL_DAY - 3n * TALK);
    const tried = await Promise.all(turns.map((turn) => w.budget.reserve(turn, 1000)));
    expect(tried.filter((r) => r.ok)).toHaveLength(3);
    expect(tried.filter((r) => !r.ok && r.code === "BUDGET_ALL")).toHaveLength(47);
    expect((await one<{ sum: string }>("SELECT sum(CASE state WHEN 'RESERVED' THEN reserved ELSE spent END) AS sum FROM ai_calls")).sum)
      .toBe(MONEY_LIMITS.ALL_DAY.toString());
  }, 60_000);

  it("yesterday's spending is not today's, so the day's pause ends by itself", async () => {
    const [turn] = await running(await people(1));
    await spend(w.id.E, MONEY_LIMITS.ALL_DAY, "date_trunc('day', now(), 'UTC') - interval '1 second'");
    expect(await w.budget.reserve(turn!, 1000)).toMatchObject({ ok: true });
  });

  it("each limit has its own reason", async () => {
    const [mine] = await running([w.id.A]);
    await spend(w.id.A, MONEY_LIMITS.PERSON_DAY - TALK + 1n);
    expect(await w.budget.reserve(mine!, 1)).toEqual({ ok: false, code: "BUDGET_PERSON" });
    const message = await post("B");
    const turn = (await w.turns.forMessage({ userId: w.id.B, groupId: w.g1, messageId: message.id }))!;
    await w.turns.claim("api-1");
    await spend(w.id.E, MONEY_LIMITS.GROUP_DAY - TALK + 1n, "now()", w.g1);
    expect(await w.budget.reserve(turn.id, 1)).toEqual({ ok: false, code: "BUDGET_GROUP" });
  });

  it("new accounts together get a tenth of the day", async () => {
    const [young, old] = [await people(1, 2), await people(1, 30)];
    const [a, b] = await running([...young, ...old]);
    const [other] = await people(1, 1);
    await spend(other!, MONEY_LIMITS.NEW_ACCOUNTS_DAY - TALK + 1n);
    expect(await w.budget.reserve(a!, 1)).toEqual({ ok: false, code: "BUDGET_NEW_ACCOUNTS" });
    expect(await w.budget.reserve(b!, 1)).toMatchObject({ ok: true });
  });

  it("holds the worst case, books the true cost, and keeps an uncertain request at what it could have cost", async () => {
    const [turn] = await running(await people(1));
    const call = async () => {
      const r = await w.budget.reserve(turn!, 5_000);
      if (!r.ok) throw new Error(r.code);
      return r.callId;
    };
    const row = (id: string) => one("SELECT state, spent, reserved FROM ai_calls WHERE id = $1", [id]);
    const usage = { input: 1000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 100 };
    const first = await call();
    expect(await row(first)).toEqual({ state: "RESERVED", spent: null, reserved: TALK.toString() });
    expect(await w.budget.settle(first, { kind: "COUNTED", usage }, "end_turn")).toBe(true);
    expect(await row(first)).toMatchObject({ state: "SETTLED", spent: priceOf("claude-haiku-5-5", usage).toString() });
    expect(await w.budget.settle(first, { kind: "NOTHING_SENT" })).toBe(false);

    const second = await call();
    await w.budget.settle(second, { kind: "NO_COUNTS", sentBytes: 5_000 });
    expect(await row(second)).toMatchObject({ state: "UNCERTAIN", spent: uncertainCost("TALK", 5_000).toString() });
    expect(await w.budget.settle(second, { kind: "COUNTED", usage })).toBe(true);
    expect(await row(second)).toMatchObject({ state: "SETTLED" });

    const third = await call();
    await w.budget.settle(third, { kind: "NOTHING_SENT" });
    expect(await row(third)).toMatchObject({ state: "RELEASED", spent: "0" });
    const fourth = await call();
    expect(await w.budget.endDeadCalls()).toBe(0);
    await w.turns.fail(turn!, "FAILED", "MODEL_LOST");
    expect(await w.budget.endDeadCalls()).toBe(1);
    expect(await row(fourth)).toMatchObject({ state: "UNCERTAIN", spent: uncertainCost("TALK", 5_000).toString() });
    expect(await w.budget.reserve(turn!, 1)).toEqual({ ok: false, code: "STOPPED" });
  });

  it("allows a turn only its number of requests", async () => {
    const [turn] = await running(await people(1));
    for (let i = 0; i < 4; i++) {
      const r = await w.budget.reserve(turn!, 1);
      expect(r.ok).toBe(true);
      if (r.ok) await w.budget.settle(r.callId, { kind: "COUNTED", usage: { input: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 1 } });
    }
    expect(await w.budget.reserve(turn!, 1)).toEqual({ ok: false, code: "TURN_LIMIT" });
  });
});

describe("chat never waits for the AI", () => {
  it("with every AI table locked, a message is saved and read, a member leaves, and the turn is not taken in time", async () => {
    const tables = (await db.pool.query<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE tablename LIKE 'ai\\_%'")).rows.map((r) => r.t);
    expect(tables).toHaveLength(15);
    const holder = await db.pool.connect();
    // As small a pool as the app could have: a stuck AI statement must give it back.
    const app = createPool(db.url.href, 2);
    try {
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE ${tables.join(", ")} IN ACCESS EXCLUSIVE MODE`);
      const started = performance.now();
      const message = await postMessage(app, w.id.A, w.g1, { clientKey: "locked", text: "@Sync hello" });
      const turns = w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id }).then(() => "made", (error: Error) => error.message);
      const [events, members] = await Promise.all([readEvents(app, w.id.B, w.g1, { limit: 500 }), listMembers(app, w.id.B, w.g1)]);
      expect(events.events.map((e) => e.id)).toContain(message.id);
      expect(members.length).toBeGreaterThan(2);
      await w.leave(w.g1, w.id.C);
      await w.eraseMessage(w.events.m06!);
      expect(await turns).toMatch(/lock timeout/);
      // Raced, so that a statement that waits for ever fails the test and the locks are still let go.
      const soon = <T,>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, no) => setTimeout(() => no(new Error("still waiting")), 8_000).unref())]);
      await expect(soon(w.reads.recentChat(randomUUID()))).rejects.toThrow(/lock timeout/);
      await expect(soon(w.erasing.eraseEnded(w.g1, w.id.C))).rejects.toThrow(/lock timeout/);
      expect(performance.now() - started).toBeLessThan(15_000);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await app.end();
    }
    // What was missed is caught up afterwards.
    await w.erasing.eraseLeftovers();
    expect(await count("ai_wishes", "owner_user_id = $1", [w.id.C])).toBe(0);
  }, 60_000);

  it("no table outside the AI refers to one of its tables, and no trigger of ours is on them", async () => {
    expect((await db.pool.query(
      `SELECT conrelid::regclass::text AS t FROM pg_constraint WHERE contype = 'f' AND confrelid::regclass::text LIKE 'ai\\_%'
          AND conrelid::regclass::text NOT LIKE 'ai\\_%'`)).rows).toEqual([]);
    expect((await db.pool.query(
      "SELECT tgrelid::regclass::text AS t FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'ai\\_%' ORDER BY 1")).rows).toEqual([{ t: "ai_consents" }, { t: "ai_turns" }, { t: "ai_wishes" }]);
  });
});

describe("consent", () => {
  it("is given by a member only, and once", async () => {
    expect(await w.access.giveConsent(w.id.E, w.g1, 1)).toBe(false);
    expect(await w.access.giveConsent(w.id.D, w.g1, 1)).toBe(false);
    expect(await w.access.giveConsent(w.id.C, w.g1, 1)).toBe(true);
    expect(await w.access.giveConsent(w.id.C, w.g1, 1)).toBe(true);
    expect(await count("ai_consents", "user_id = $1", [w.id.C])).toBe(1);
  });

  it("the question that brought the yes is read after it, and no other earlier message", async () => {
    const earlier = await w.say(w.g1, w.id.C, "zebra earlier", 1);
    const question = await w.say(w.g1, w.id.C, "zebra question", 0.5);
    const theirs = await w.say(w.g1, w.id.B, "zebra of another", 0.5);
    expect(await w.access.giveConsent(w.id.C, w.g1, 1, theirs)).toBe(false);
    expect(await w.access.giveConsent(w.id.C, w.g1, 1, randomUUID())).toBe(false);
    expect(await count("ai_consents", "user_id = $1", [w.id.C])).toBe(0);
    expect(await w.access.giveConsent(w.id.C, w.g1, 1, question)).toBe(true);
    // While a yes stands, a message written before it cannot be added to it.
    expect(await w.access.giveConsent(w.id.C, w.g1, 1, earlier)).toBe(false);
    const later = await w.say(w.g1, w.id.C, "zebra later", 0);
    const turn = await w.ask("A", "G");
    const found = (await w.reads.searchChat(turn, { words: ["zebra"] })).messages.filter((m) => m.author === w.id.C);
    expect(found.map((m) => m.id).sort()).toEqual([question, later].sort());
    expect(await w.turns.finish(turn, ANSWER)).toBe("DONE");
    // Taking the yes back takes the question with it.
    await w.access.withdrawConsent(w.id.C, w.g1);
    expect((await w.reads.searchChat(await w.ask("A", "G"), { words: ["zebra"] })).messages.map((m) => m.author)).not.toContain(w.id.C);
  });

  it("says since when each member's words may be read", async () => {
    const since = async (id: string) => (await w.reads.members(await w.ask("A", "G"))).find((m) => m.userId === id)!.readSince;
    expect(await since(w.id.C)).toBeNull();
    expect((await since(w.id.A))!.getTime()).toBeLessThan(Date.now() - 86_400_000);
    const before = Date.now();
    await w.access.giveConsent(w.id.C, w.g1, 1);
    await db.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state IN ('QUEUED', 'RUNNING')");
    expect((await since(w.id.C))!.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("wishes", () => {
  const whole = { kind: "WHOLE_MESSAGE" } as const;
  const suggested = async (p: "A" | "B", message: string) => {
    const turn = await w.ask(p, "UNDERSTAND");
    await w.reads.ownMessages(turn);
    return { turn, id: await w.wishes.suggest(turn, { messageId: message, topic: "GOAL", part: whole }) };
  };

  it("the model points at the asker's own words, and only the asker's yes makes them a wish", async () => {
    const said = await w.say(w.g1, w.id.A, "I want to travel in August. Not to borrow.", 0);
    const turn = await w.ask("A", "UNDERSTAND");
    await w.reads.ownMessages(turn);
    const id = (await w.wishes.suggest(turn, { messageId: said, topic: "TIMING", part: { kind: "SENTENCES", first: 1, last: 1 } }))!;
    expect((await w.wishes.list(w.id.A, w.g1)).find((x) => x.id === id)).toMatchObject({ state: "SUGGESTED", text: "Not to borrow.", owner: w.id.A });
    expect((await w.wishes.list(w.id.B, w.g1)).map((x) => x.id)).not.toContain(id);
    w.names.set(id, "new");
    expect(await w.listWishes(await w.ask("A", "G"))).not.toContain("new");
    expect(await w.wishes.confirm(w.id.B, id)).toBe(false);
    expect(await w.wishes.confirm(w.id.A, id)).toBe(true);
    expect(await w.listWishes(await w.ask("A", "G"))).toContain("new");
  });

  it("refuses another's message, one the turn did not read, and a turn that is not for wishes", async () => {
    expect((await suggested("A", w.events.m12!)).id).toBeNull();
    const unread = await w.ask("B", "UNDERSTAND");
    expect(await w.wishes.suggest(unread, { messageId: w.events.m12!, topic: "GOAL", part: whole })).toBeNull();
    const group = await w.ask("B", "G");
    await w.recent(group);
    expect(await w.wishes.suggest(group, { messageId: w.events.m12!, topic: "GOAL", part: whole })).toBeNull();
    expect((await suggested("B", w.events.m06!)).id).toBeNull();
  });

  it("keeps no figure, address, link or secret", () => {
    for (const words of ["keep 50% in cash", "send it to GCZ2NXG2QXAMPLEADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX", "see http://x.example", "ask mail@x.example",
      "look at example.org", "pay me $ soon", "٥٠ in cash", "half a ½", "x".repeat(281), "  "]) expect(mayBeKept(words), words).toBe(false);
    for (const words of ["I want to travel in August", "No borrowing, please.", "我们八月去日本"]) expect(mayBeKept(words), words).toBe(true);
  });

  it("the database refuses what code must never write", async () => {
    const id = (await w.wishes.add(w.id.A, { groupId: w.g1, topic: "GOAL", words: "travel together" }))!;
    for (const change of ["owner_user_id = '" + w.id.B + "'", "audience = 'PERSON'", "written_by = 'MODEL'", "state = 'SUGGESTED', confirmed_at = null, confirmed_by = null"]) {
      await expect(db.pool.query(`UPDATE ai_wishes SET ${change} WHERE id = $1`, [id]), change).rejects.toThrow();
    }
    const insert = (audience: string, group: string | null, state: string, by: string, body: string, source: string | null, confirmer: string | null) => db.pool.query(
      `INSERT INTO ai_wishes (audience, group_id, owner_user_id, topic, state, written_by, body, source_event, confirmed_at, confirmed_by, expires_at)
       VALUES ($1, $2, $3, 'GOAL', $4, $5, $6, $7, CASE WHEN $4 = 'CONFIRMED' THEN now() END, $8, now() + interval '1 day')`,
      [audience, group, w.id.A, state, by, body, source, confirmer]);
    await expect(insert("GROUP", w.g1, "SUGGESTED", "MODEL", "words nobody said", w.events.m02!, null)).rejects.toThrow(/only words of its owner/);
    await expect(insert("GROUP", w.g1, "SUGGESTED", "MODEL", "30% cash", w.events.m03!, null)).rejects.toThrow(/only words of its owner/);
    await expect(insert("GROUP", w.g1, "SUGGESTED", "MODEL", "made up", null, null)).rejects.toThrow(/check constraint/);
    await expect(insert("GROUP", w.g1, "CONFIRMED", "PERSON", "for another", null, w.id.B)).rejects.toThrow(/check constraint/);
    await expect(insert("PERSON", null, "CONFIRMED", "PERSON", "not sealed", null, w.id.A)).rejects.toThrow(/check constraint/);
  });

  it("holds 20 confirmed and 5 suggested at most, also when they arrive together", async () => {
    const [person] = await people(1);
    const added = await Promise.allSettled(Array.from({ length: 25 }, () => w.wishes.add(person!, { groupId: null, topic: "GOAL", words: "travel" })));
    expect(added.filter((r) => r.status === "fulfilled")).toHaveLength(20);
    expect(await count("ai_wishes", "owner_user_id = $1", [person])).toBe(20);
    const said = [];
    for (const letter of "abcdefg") said.push(await w.say(w.g1, w.id.A, `wish ${letter}`, 0));
    const turn = await w.ask("A", "UNDERSTAND");
    await w.reads.ownMessages(turn);
    const tried = await Promise.allSettled(said.map((messageId) => w.wishes.suggest(turn, { messageId, topic: "GOAL", part: whole })));
    // One suggestion, w5, was there already.
    expect(tried.filter((r) => r.status === "fulfilled")).toHaveLength(4);
  });

  it("is never read unconfirmed, nor once the message it came from is blocked or erased", async () => {
    const reading = async () => (await w.listWishes(await w.ask("A", "G")));
    for (const [name, gone] of [["blocked", (id: string) => w.wishes.block(id, "INCIDENT")], ["erased", (id: string) => w.eraseMessage(id)]] as const) {
      const said = await w.say(w.g1, w.id.A, `words of the ${name} one`, 0);
      const { id } = await suggested("A", said);
      await w.wishes.confirm(w.id.A, id!);
      w.names.set(id!, name);
      expect(await reading()).toContain(name);
      await gone(said);
      expect(await reading()).not.toContain(name);
    }
    const private_ = randomUUID();
    await db.pool.query(
      `INSERT INTO ai_wishes (id, audience, owner_user_id, topic, state, written_by, body, expires_at)
       VALUES ($1, 'PERSON', $2, 'GOAL', 'SUGGESTED', 'PERSON', 'enc1:x', now() + interval '1 day')`, [private_, w.id.A]);
    expect((await db.pool.query("SELECT 1 FROM ai_usable_wishes WHERE id = $1", [private_])).rows).toEqual([]);
  });

  it("are changed and forgotten by their owner only, with the version they saw", async () => {
    const mine = (await w.wishes.add(w.id.A, { groupId: null, topic: "GOAL", words: "a garden" }))!;
    expect(await w.wishes.change(w.id.B, mine, 1, "a boat")).toBe(false);
    expect(await w.wishes.change(w.id.A, mine, 1, "a boat")).toBe(true);
    expect(await w.wishes.change(w.id.A, mine, 1, "a car")).toBe(false);
    expect((await w.wishes.list(w.id.A, null)).find((x) => x.id === mine)).toMatchObject({ text: "a boat", revision: 2 });
    expect((await w.wishes.list(w.id.B, null)).map((x) => x.id)).not.toContain(mine);
    expect(await w.wishes.list(w.id.E, w.g1)).toEqual([]);
    expect(await w.wishes.add(w.id.E, { groupId: w.g1, topic: "GOAL", words: "in" })).toBeNull();
    expect(await w.wishes.forget(w.id.B, mine)).toBe(false);
    expect(await w.wishes.forget(w.id.A, mine)).toBe(true);
    expect((await one("SELECT table_name, cause FROM ai_erasures WHERE row_id = $1", [mine]))).toEqual({ table_name: "ai_wishes", cause: "PERSON" });
  });
});

describe("erasing", () => {
  /** An answered group question and an answered private one about the group, both of B, that read the chat. */
  const talked = async () => {
    const answered = async (kind: "G" | "P+") => {
      const turn = await w.ask("B", kind);
      await w.recent(turn);
      await w.turns.finish(turn, ANSWER);
      return turn;
    };
    return { group: await answered("G"), own: await answered("P+") };
  };
  const turn = (id: string) => one("SELECT question, answer, erased_at IS NOT NULL AS erased FROM ai_turns WHERE id = $1", [id]);

  it("leaving removes what was kept, keeps the group's answers, and runs once or many times alike", async () => {
    const { group, own } = await talked();
    const [open] = [await w.ask("B", "G")];
    await w.leave(w.g1, w.id.B);
    await w.erasing.eraseEnded(w.g1, w.id.B);
    await w.erasing.eraseEnded(w.g1, w.id.B);
    expect(await turn(own)).toEqual({ question: null, answer: null, erased: true });
    expect(await turn(group)).toMatchObject({ erased: false });
    expect((await one("SELECT state FROM ai_turns WHERE id = $1", [open]))).toEqual({ state: "STOPPED" });
    expect(await count("ai_consents", "user_id = $1 AND revoked_at IS NULL", [w.id.B])).toBe(0);
    expect(await count("preferences", "user_id = $1", [w.id.B])).toBe(0);
    expect(await count("ai_wishes", "owner_user_id = $1", [w.id.B])).toBe(0);
    // Nobody else's.
    expect(await count("ai_consents", "user_id = $1 AND revoked_at IS NULL", [w.id.A])).toBe(2);
    expect(await count("preferences", "user_id = $1", [w.id.A])).toBe(2);
    expect(await count("ai_erasures", "cause = 'LEFT'")).toBe(3);
  });

  it("after somebody came back, what is older than their return goes and what is newer stays", async () => {
    const { own } = await talked();
    await w.leave(w.g1, w.id.B);
    await w.rejoin(w.g1, w.id.B);
    await w.access.giveConsent(w.id.B, w.g1, 1);
    const fresh = (await w.wishes.add(w.id.B, { groupId: w.g1, topic: "GOAL", words: "after" }))!;
    await w.erasing.eraseLeftovers();
    expect(await turn(own)).toMatchObject({ erased: true });
    expect(await count("preferences", "user_id = $1", [w.id.B])).toBe(0);
    expect((await w.wishes.list(w.id.B, w.g1)).map((x) => x.id)).toContain(fresh);
    expect(await count("ai_consents", "user_id = $1 AND revoked_at IS NULL", [w.id.B])).toBe(1);
  });

  it("an erased message takes every answer that read it and every wish made from it, at once on the page", async () => {
    const message = await post("A", "@sync what about the boiler");
    const made = (await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id }))!;
    await w.turns.claim("api-1");
    await w.reads.question(made.id);
    await w.recent(made.id);
    await w.turns.finish(made.id, ANSWER);
    const { own } = await talked();
    const wishTurn = await w.ask("B", "UNDERSTAND");
    await w.reads.ownMessages(wishTurn);
    await w.wishes.suggest(wishTurn, { messageId: w.events.m12!, topic: "GOAL", part: { kind: "WHOLE_MESSAGE" } });

    await w.eraseMessage(w.events.m12!);
    expect((await w.turns.forMessages(w.id.A, w.g1, [message.id]))[0]).toMatchObject({ answer: null });
    expect((await w.turns.privateTurns(w.id.B, w.g1))[0]).toMatchObject({ answer: null, question: null });
    await w.erasing.eraseRemovedMessages(w.events.m12!);
    expect(await turn(made.id)).toEqual({ question: null, answer: null, erased: true });
    expect(await turn(own)).toEqual({ question: null, answer: null, erased: true });
    expect(await count("ai_wishes", "source_event = $1", [w.events.m12])).toBe(0);
  });

  it("an erased question takes its answer", async () => {
    const message = await post();
    const made = (await w.turns.forMessage({ userId: w.id.A, groupId: w.g1, messageId: message.id }))!;
    await w.turns.claim("api-1");
    await w.turns.finish(made.id, ANSWER);
    await w.eraseMessage(message.id);
    await w.erasing.eraseLeftovers();
    expect(await turn(made.id)).toEqual({ question: null, answer: null, erased: true });
  });

  it("a person forgets one talk or everything, and only their own", async () => {
    const { group, own } = await talked();
    await w.erasing.forgetTurn(w.id.A, own);
    expect(await turn(own)).toMatchObject({ erased: false });
    await w.erasing.forgetTurn(w.id.B, own);
    expect(await turn(own)).toMatchObject({ erased: true });
    await w.erasing.forgetEverything(w.id.B);
    expect(await turn(group)).toMatchObject({ erased: true });
    expect(await count("ai_wishes", "owner_user_id = $1", [w.id.B])).toBe(0);
    expect(await count("ai_wishes", "owner_user_id = $1", [w.id.A])).toBe(3);
  });

  it("the daily job empties what has expired", async () => {
    const { group, own } = await talked();
    await db.pool.query("UPDATE ai_turns SET expires_at = now() WHERE id = $1", [group]);
    await db.pool.query("UPDATE ai_wishes SET expires_at = now() - interval '1 second' WHERE state = 'SUGGESTED'");
    await db.pool.query("UPDATE ai_wishes SET expires_at = now() - interval '31 days' WHERE owner_user_id = $1", [w.id.C]);
    await w.erasing.eraseLeftovers();
    expect(await turn(group)).toMatchObject({ erased: true });
    expect(await turn(own)).toMatchObject({ erased: false });
    expect(await count("ai_wishes", "state = 'SUGGESTED' OR owner_user_id = $1", [w.id.C])).toBe(0);
    // Confirmed, and expired less than a month ago: kept for "still true?".
    expect(await count("ai_wishes", "owner_user_id = $1", [w.id.B])).toBe(1);
  });
});
