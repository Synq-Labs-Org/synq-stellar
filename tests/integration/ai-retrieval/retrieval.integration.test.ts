/**
 * The retrieval cases of RETRIEVAL.md section 9, numbered as there, with the changes of the master plan's sections 8
 * and 9. Each reads over the login that may only read.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mayUse, parseToolCall, toolPlace } from "../../../packages/assistant/src/shapes/index.ts";
import { createDatabase, type TestDatabase } from "./database.ts";
import { ANSWER, createWorld, type World } from "./world.ts";

let db: TestDatabase;
let w: World;
beforeAll(async () => { db = await createDatabase(); }, 60_000);
afterAll(async () => { await db?.drop(); }, 60_000);
/** A fresh world for each case, in the same database. */
beforeEach(async () => {
  await db.pool.query(`ALTER TABLE chat_events DISABLE TRIGGER chat_events_immutable;
    ALTER TABLE direct_messages DISABLE TRIGGER direct_messages_immutable;
    TRUNCATE users, groups, ai_switches, ai_erasures CASCADE;
    ALTER TABLE chat_events ENABLE TRIGGER chat_events_immutable;
    ALTER TABLE direct_messages ENABLE TRIGGER direct_messages_immutable;`);
  w = await createWorld(db);
});

const ALL_RECENT = ["m15", "m14", "m13", "m12", "m11", "m10", "m09", "m08", "m07", "m06", "m03", "m02"];

describe("chat", () => {
  it("1: the newest twelve readable messages, nothing from before a yes, of a stranger's yes or of a former member", async () => {
    expect(await w.recent(await w.ask("A", "G"))).toEqual(ALL_RECENT);
  });

  it("2, 3, 7: a search finds this group's messages, newest first, never a direct chat, in either case", async () => {
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["m11", "m07", "m06"]);
    expect(await w.search(await w.ask("B", "G"), "boiler")).toEqual(["m11", "m07", "m06"]);
    expect(await w.search(await w.ask("A", "G"), "BOILER")).toEqual(["m11", "m07", "m06"]);
  });

  it("4: most words first", async () => {
    expect(await w.search(await w.ask("A", "G"), "boiler", "usdc")).toEqual(["m11", "m06", "m07"]);
  });

  it("5, 6: the other group's question sees only its own messages", async () => {
    expect(await w.search(await w.ask("A", "G", w.g2), "boiler")).toEqual(["x01"]);
    expect(await w.search(await w.ask("E", "G", w.g2), "boiler")).toEqual(["x01"]);
  });

  it("8, 9, 10, 11: what was said before a yes, without one or by somebody who left is not found", async () => {
    expect(await w.search(await w.ask("A", "G"), "cash")).toEqual(["m15", "m12", "m03", "m02"]);
    expect(await w.search(await w.ask("A", "G"), "half")).toEqual([]);
    const turn = await w.ask("A", "G");
    expect(await w.reads.searchChat(turn, { words: ["borrow"] })).toEqual({ messages: [], leftOut: 0 });
    // Members are counted, never the messages that would have matched.
    expect((await w.reads.members(turn)).filter((m) => !m.readSince).map((m) => w.who.get(m.userId))).toEqual(["C"]);
    expect(await w.search(await w.ask("A", "G"), "school")).toEqual([]);
  });

  it("12, 13, 14: words are matched in any script and are not translated", async () => {
    expect(await w.search(await w.ask("A", "G"), "日本")).toEqual(["m10"]);
    expect(await w.search(await w.ask("A", "G"), "august")).toEqual([]);
    expect(await w.search(await w.ask("A", "G"), "august", "agosto", "八月")).toEqual(["m10", "m09"]);
  });

  it("15, 16: a percent sign is a letter like any other, and a word needs two characters", async () => {
    expect(await w.search(await w.ask("A", "G"), "50%")).toEqual(["m02"]);
    expect(await w.search(await w.ask("A", "G"), "%")).toEqual([]);
    expect(await w.search(await w.ask("A", "G"), "%%%_")).toEqual([]);
  });

  it("17, 18, 19: days alone list those days; no words and no days list nothing; no match is empty", async () => {
    const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);
    expect(w.messages((await w.reads.searchChat(await w.ask("A", "G"), { from: day(14.5), to: day(11.5) })).messages)).toEqual(["m08", "m07", "m06"]);
    expect((await w.reads.searchChat(await w.ask("A", "G"), {})).messages).toEqual([]);
    expect(await w.search(await w.ask("A", "G"), "zzz")).toEqual([]);
  });

  it("pages back from a message of this group only", async () => {
    const turn = await w.ask("A", "G");
    expect(w.messages((await w.reads.searchChat(turn, { before: w.events.m07!, limit: 3 })).messages)).toEqual(["m06", "m03", "m02"]);
    expect((await w.reads.searchChat(turn, { before: w.events.x01!, limit: 3 })).messages).toEqual([]);
  });

  it("20: a new member reads what the chat shows", async () => {
    expect(await w.recent(await w.ask("N", "G"))).toEqual(ALL_RECENT);
  });

  it("21: a found message comes back as written; replacing secrets is the pack's work", async () => {
    expect(await w.search(await w.ask("A", "G"), "laptop")).toEqual(["m14"]);
  });

  it("22: one loud author gets four places in ten while another still matches", async () => {
    for (let i = 0; i < 50; i++) w.names.set(await w.say(w.g1, w.id.B, `roof ${i}`, 0.5 - i / 1000), "B roof");
    for (let i = 0; i < 10; i++) w.names.set(await w.say(w.g1, w.id.A, `roof ${i}`, 0.9 - i / 1000), "A roof");
    const found = await w.reads.searchChat(await w.ask("A", "G"), { words: ["roof"] });
    const authors = found.messages.map((m) => w.who.get(m.author));
    expect(found.messages).toHaveLength(10);
    expect(authors.filter((a) => a === "B")).toHaveLength(4);
    expect(found.leftOut).toBe(50);
    // Nobody else matching, the loud one may have them all.
    await w.pool.query("UPDATE ai_consents SET revoked_at = now() WHERE user_id = $1", [w.id.A]);
    expect((await w.reads.searchChat(await w.ask("B", "G"), { words: ["roof"] })).messages).toHaveLength(10);
  });
});

describe("wishes", () => {
  it("23, 24: every member's confirmed wishes of this group; nothing suggested, expired, private, former or old", async () => {
    await w.yes(w.g1, w.id.C, 19);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1", "w2", "w9"]);
    expect(await w.listWishes(await w.ask("B", "G"))).toEqual(["w1", "w2", "w9"]);
  });

  it("25 to 28: the other group's, and private ones only in private and only one's own", async () => {
    await w.yes(w.g1, w.id.C, 19);
    expect(await w.listWishes(await w.ask("A", "G", w.g2))).toEqual(["w3"]);
    expect(await w.listWishes(await w.ask("A", "P"))).toEqual(["w4"]);
    expect(await w.listWishes(await w.ask("A", "P+"))).toEqual(["w1", "w2", "w4", "w9"]);
    expect(await w.listWishes(await w.ask("B", "P+"))).toEqual(["w1", "w2", "w9"]);
    const mine = (await w.reads.wishes(await w.ask("A", "P")))[0]!;
    expect(mine.text).toBe("Saving for something personal");
  });

  it("a wish is read only under its owner's yes in force, confirmed after it", async () => {
    // C never said yes, so their confirmed wish goes nowhere.
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1", "w2"]);
    await w.yes(w.g1, w.id.C, 19);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1", "w2", "w9"]);
    await w.access.withdrawConsent(w.id.C, w.g1);
    await w.access.giveConsent(w.id.C, w.g1, 1);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1", "w2"]);
    // The same for a wish with a figure.
    await w.access.withdrawConsent(w.id.B, w.g1);
    await w.access.giveConsent(w.id.B, w.g1, 1);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1"]);
  });

  it("29: both of two wishes that differ are given", async () => {
    const texts = (await w.reads.wishes(await w.ask("A", "G"))).filter((x) => x.source === "PREFERENCE").map((x) => x.text);
    expect(texts.sort()).toEqual(['{"cash": 30}', '{"cash": 50}']);
  });

  it("30, 31: an erased wish and its older version are gone; after 180 days none is read", async () => {
    await w.yes(w.g1, w.id.C, 19);
    await w.pool.query("DELETE FROM preferences WHERE user_id = $1", [w.id.A]);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w2", "w9"]);
    await w.pool.query("UPDATE preferences SET confirmed_at = now() - interval '181 days'");
    await w.pool.query("UPDATE memberships SET joined_at = now() - interval '300 days'");
    await w.pool.query("UPDATE ai_wishes SET confirmed_at = now() - interval '181 days', expires_at = now() - interval '1 day' WHERE state = 'CONFIRMED'");
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual([]);
  });
});

describe("what a place may use", () => {
  it("39, 42, 43: own money only in private, group money only with a group", async () => {
    const turn = async (kind: "G" | "P" | "P+") => (await w.reads.openTurn(await w.ask("A", kind)))!;
    const group = await turn("G");
    const alone = await turn("P");
    const about = await turn("P+");
    expect([group.kind, group.groupId]).toEqual(["GROUP", w.g1]);
    expect([about.kind, about.groupId]).toEqual(["PRIVATE", w.g1]);
    expect(alone.groupId).toBeNull();
    expect(mayUse({ kind: "GROUP" }, "my_money")).toBe(false);
    expect(mayUse({ kind: "PRIVATE", aboutGroup: false }, "group_money")).toBe(false);
  });

  it("60: a tool input that names a person or a group is refused", () => {
    for (const extra of [{ group_id: w.g2 }, { user_id: w.id.B }, { as: "B" }]) {
      expect(parseToolCall(toolPlace({ kind: "GROUP" }), "group_chat", { search: "boiler", before: "", limit: 5, ...extra })).toEqual({ ok: false, code: "TOOL_INPUT" });
    }
  });

  it("a private question about no group has no chat to search", async () => {
    const turn = await w.ask("A", "P");
    expect(await w.search(turn, "boiler")).toEqual([]);
    expect(await w.recent(turn)).toEqual([]);
    expect(await w.reads.members(turn)).toEqual([]);
  });

  it("a catch-up reads neither search, wishes nor talk, and only a turn for wishes reads one's own messages", async () => {
    const turn = await w.ask("A", "CATCH_UP", w.g1, { window: "LAST_200" });
    expect(await w.search(turn, "boiler")).toEqual([]);
    expect(await w.recent(turn)).toEqual([]);
    expect(await w.listWishes(turn)).toEqual([]);
    expect(await w.reads.talk(turn)).toEqual([]);
    expect(await w.reads.ownMessages(turn)).toEqual([]);
    expect(await w.reads.catchUp(await w.ask("A", "G"))).toBeNull();
    const mine = await w.reads.ownMessages(await w.ask("A", "UNDERSTAND"));
    expect(w.messages(mine)).toEqual(["m14", "m10", "m09", "m07", "m02"]);
    expect(await w.reads.ownMessages(await w.ask("C", "UNDERSTAND"))).toEqual([]);
  });

  it("gives the question itself: the chat message in a group, the sealed words in private", async () => {
    expect(await w.reads.question(await w.ask("C", "G"))).toBeNull();
    await w.access.giveConsent(w.id.C, w.g1, 1);
    expect((await w.reads.question(await w.ask("C", "G")))?.text).toBe("@sync question");
    expect(await w.reads.question(await w.ask("A", "P"))).toEqual({ messageId: null, text: "my own question" });
  });
});

/** An earlier answered turn, with what it had read. */
async function earlier(p: "A" | "B" | "E", kind: "G" | "P" | "P+", hoursAgo: number, label: string, group = w.g1): Promise<string> {
  const turn = await w.ask(p, kind, group);
  await w.reads.question(turn);
  await w.recent(turn);
  expect(await w.turns.finish(turn, ANSWER)).toBe("DONE");
  await w.pool.query("UPDATE ai_turns SET created_at = now() - make_interval(secs => $2) WHERE id = $1", [turn, hoursAgo * 3600]);
  if (kind === "G") {
    // The question of an earlier turn is an ordinary message of the chat, said after the yes.
    await w.pool.query("ALTER TABLE chat_events DISABLE TRIGGER chat_events_immutable");
    await w.pool.query("UPDATE chat_events SET occurred_at = now() - make_interval(secs => $2) WHERE id = (SELECT question_event FROM ai_turns WHERE id = $1)",
      [turn, hoursAgo * 3600]);
    await w.pool.query("ALTER TABLE chat_events ENABLE TRIGGER chat_events_immutable");
  }
  w.names.set(turn, label);
  return turn;
}
const talk = async (turn: string) => (await w.reads.talk(turn)).map((t) => w.name(t.id));

describe("the running talk", () => {
  it("46 to 49: a group sees a day of its own, a person a week of their own about the same group or none", async () => {
    await earlier("A", "G", 10, "t1");
    await earlier("A", "G", 30, "t2");
    await earlier("A", "G", 1, "t5", w.g2);
    await earlier("A", "P", 48, "t3");
    await earlier("A", "P", 8 * 24, "t4");
    await earlier("A", "P+", 1, "t7", w.g2);
    await earlier("B", "P", 1, "t6");
    expect(await talk(await w.ask("A", "G"))).toEqual(["t1"]);
    expect(await talk(await w.ask("A", "P"))).toEqual(["t3"]);
    expect(await talk(await w.ask("A", "P+"))).toEqual([]);
    expect(await talk(await w.ask("B", "P"))).toEqual(["t6"]);
    const [mine] = await w.reads.talk(await w.ask("A", "P"));
    expect(mine).toMatchObject({ question: "my own question" });
    expect(JSON.parse(mine!.answer)).toEqual(ANSWER);
  });

  it("an answer somebody called wrong is not used again", async () => {
    const turn = await earlier("A", "G", 1, "t1");
    expect(await w.turns.markWrong(w.id.B, turn)).toBe(true);
    expect(await talk(await w.ask("A", "G"))).toEqual([]);
  });

  it("an older answer comes only while everything it was made from may still be read", async () => {
    const turn = await earlier("A", "G", 1, "t1");
    await w.access.withdrawConsent(w.id.B, w.g1);
    expect(await talk(await w.ask("A", "G"))).toEqual([]);
    // A new yes does not bring back what was said before it.
    await w.access.giveConsent(w.id.B, w.g1, 1);
    expect(await talk(await w.ask("A", "G"))).toEqual([]);
    expect(turn).toBeTruthy();
  });

  it("what an older answer read counts as read by the turn that gets it again", async () => {
    await earlier("A", "G", 1, "t1");
    const turn = await w.ask("A", "G");
    expect(await talk(turn)).toEqual(["t1"]);
    await w.access.withdrawConsent(w.id.B, w.g1);
    expect(await w.turns.finish(turn, ANSWER)).toBe("SOURCE_GONE");
  });

  it("the question of a member who has not said yes is not sent a second time", async () => {
    await earlier("A", "G", 1, "t1");
    await w.pool.query("UPDATE ai_consents SET granted_at = now() WHERE user_id = $1 AND group_id = $2", [w.id.A, w.g1]);
    expect(await talk(await w.ask("A", "G"))).toEqual([]);
  });
});

describe("rights change", () => {
  it("52, 53: a former member and a stranger get no turn, the same as for a group that is not there", async () => {
    const own = await w.say(w.g1, w.id.D, "@sync hello", 0);
    expect(await w.turns.forMessage({ userId: w.id.D, groupId: w.g1, messageId: own })).toBeNull();
    expect(await w.turns.forMessage({ userId: w.id.E, groupId: w.g1, messageId: w.events.m06! })).toBeNull();
    expect(await w.turns.forMessage({ userId: w.id.E, groupId: crypto.randomUUID(), messageId: w.events.m06! })).toBeNull();
    for (const p of ["D", "E"] as const) {
      expect(await w.turns.askPrivately({ userId: w.id[p], groupId: w.g1, clientKey: "k", question: "what was said?" })).toBeNull();
      expect(await w.turns.catchMeUp({ userId: w.id[p], groupId: w.g1, clientKey: "c", window: "LAST_200" })).toBeNull();
    }
  });

  it("a turn of somebody outside the group reads nothing, however it came to be", async () => {
    for (const p of ["D", "E"] as const) {
      const turn = await w.ask(p, "P+");
      expect(await w.reads.openTurn(turn)).toBeNull();
      expect(await w.recent(turn)).toEqual([]);
      expect(await w.search(turn, "boiler")).toEqual([]);
      expect(await w.listWishes(turn)).toEqual([]);
      expect(await w.reads.members(turn)).toEqual([]);
      expect(await w.reads.question(turn)).toBeNull();
    }
  });

  it("54: an asker removed between two reads gets nothing more and no answer", async () => {
    const turn = await w.ask("B", "G");
    expect(await w.recent(turn)).not.toEqual([]);
    await w.leave(w.g1, w.id.B);
    expect(await w.search(turn, "boiler")).toEqual([]);
    expect(await w.turns.finish(turn, ANSWER)).toBe("CLOSED");
    expect((await w.pool.query("SELECT state, answer FROM ai_turns WHERE id = $1", [turn])).rows).toEqual([{ state: "STOPPED", answer: null }]);
  });

  it("55: a member removed in the middle of another's turn is read no more, and what was read stops the answer", async () => {
    await w.yes(w.g1, w.id.C, 19);
    const turn = await w.ask("A", "G");
    expect(await w.search(turn, "boiler")).toContain("m06");
    await w.leave(w.g1, w.id.B);
    expect(await w.search(turn, "boiler")).toEqual(["m07"]);
    expect(await w.listWishes(turn)).toEqual(["w1", "w9"]);
    expect(await w.turns.finish(turn, ANSWER)).toBe("SOURCE_GONE");
  });

  it("56, 57: each switch stops its own reach and nothing else", async () => {
    const off: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["everything", () => w.pool.query("UPDATE ai_switches SET is_on = false WHERE scope = 'ALL'"), () => w.pool.query("UPDATE ai_switches SET is_on = true WHERE scope = 'ALL'")],
      ["the group", () => w.pool.query("UPDATE ai_switches SET is_on = false WHERE scope_id = $1", [w.g1]), () => w.pool.query("UPDATE ai_switches SET is_on = true WHERE scope_id = $1", [w.g1])],
      ["the person", () => w.pool.query("UPDATE ai_switches SET is_on = false WHERE scope_id = $1", [w.id.A]), () => w.pool.query("UPDATE ai_switches SET is_on = true WHERE scope_id = $1", [w.id.A])],
      ["the allowance", () => w.pool.query("DELETE FROM ai_allowed_groups WHERE group_id = $1", [w.g1]), () => w.pool.query("INSERT INTO ai_allowed_groups (group_id) VALUES ($1)", [w.g1])],
    ];
    for (const [label, turnOff, turnOn] of off) {
      const turn = await w.ask("A", "G");
      await turnOff();
      expect(await w.recent(turn), label).toEqual([]);
      expect(await w.turns.finish(turn, ANSWER), label).toBe("CLOSED");
      await turnOn();
    }
    await w.pool.query("UPDATE ai_switches SET is_on = false WHERE scope_id = $1", [w.g1]);
    expect(await w.search(await w.ask("A", "G", w.g2), "boiler")).toEqual(["x01"]);
  });

  it("58, 59: past the deadline or after the end a turn's id reads nothing", async () => {
    const late = await w.ask("A", "G");
    await w.pool.query("UPDATE ai_turns SET deadline_at = now() - interval '1 second' WHERE id = $1", [late]);
    expect(await w.recent(late)).toEqual([]);
    expect(await w.turns.finish(late, ANSWER)).toBe("CLOSED");
    expect((await w.pool.query("SELECT reason FROM ai_turns WHERE id = $1", [late])).rows[0].reason).toBe("TIMED_OUT");
    const done = await w.ask("A", "G");
    expect(await w.turns.finish(done, ANSWER)).toBe("DONE");
    expect(await w.recent(done)).toEqual([]);
    expect(await w.reads.openTurn(done)).toBeNull();
  });

  it("63: a blocked message is read by nobody, and a suggestion made from it goes", async () => {
    const turn = await w.ask("B", "UNDERSTAND");
    expect(w.messages(await w.reads.ownMessages(turn))).toContain("m06");
    expect(await w.wishes.suggest(turn, { messageId: w.events.m06!, topic: "GOAL", part: { kind: "WHOLE_MESSAGE" } })).toBeNull();
    expect(await w.wishes.suggest(turn, { messageId: w.events.m12!, topic: "GOAL", part: { kind: "WHOLE_MESSAGE" } })).not.toBeNull();
    await w.wishes.block(w.events.m12!, "INCIDENT");
    await w.wishes.block(w.events.m06!, "INCIDENT");
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["m11", "m07"]);
    expect(await w.recent(await w.ask("A", "G"))).not.toContain("m06");
    expect((await w.pool.query("SELECT count(*)::int n FROM ai_wishes WHERE source_event = $1", [w.events.m12])).rows[0].n).toBe(0);
  });
});

describe("cases of the reviews", () => {
  it("a yes taken back and given again hides what was said before", async () => {
    await w.access.withdrawConsent(w.id.B, w.g1);
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["m07"]);
    await w.access.giveConsent(w.id.B, w.g1, 2);
    w.names.set(await w.say(w.g1, w.id.B, "boiler again", 0), "after");
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["after", "m07"]);
  });

  it("somebody who came back is read only after a new yes, with none of their old wishes", async () => {
    await w.yes(w.g1, w.id.C, 19);
    await w.leave(w.g1, w.id.B);
    await w.rejoin(w.g1, w.id.B);
    w.names.set(await w.say(w.g1, w.id.B, "boiler once more", 0), "after");
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["m07"]);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1", "w9"]);
    expect((await w.reads.members(await w.ask("A", "G"))).find((m) => m.userId === w.id.B)?.readSince).toBeNull();
    expect(await w.access.giveConsent(w.id.B, w.g1, 1)).toBe(true);
    w.names.set(await w.say(w.g1, w.id.B, "boiler with a yes", 0), "with yes");
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["with yes", "m07"]);
  });

  it("a confirmed wish of a member who came back stays unread even if nothing erased it", async () => {
    await w.leave(w.g1, w.id.C);
    await w.rejoin(w.g1, w.id.C);
    expect(await w.listWishes(await w.ask("A", "G"))).toEqual(["w1", "w2"]);
  });

  it("a message at the very moment of the yes is read", async () => {
    const at = await w.say(w.g1, w.id.C, "borrow at once", 0);
    await w.pool.query("INSERT INTO ai_consents (group_id, user_id, notice_version, granted_at) SELECT group_id, $2, 1, occurred_at FROM chat_events WHERE id = $1", [at, w.id.C]);
    w.names.set(at, "moment");
    expect(await w.search(await w.ask("A", "G"), "borrow")).toEqual(["moment"]);
  });

  it("an erased message and a line that is not a message are not read", async () => {
    await w.eraseMessage(w.events.m07!);
    await w.say(w.g1, w.id.A, "boiler card", 0, "RISK_ALERT");
    await w.say(w.g1, "system", "boiler notice", 0);
    expect(await w.search(await w.ask("A", "G"), "boiler")).toEqual(["m11", "m06"]);
    expect(await w.search(await w.ask("A", "G"), "removed")).toEqual([]);
  });

  it("capital and small letters are the same outside English, and a word is found inside a longer one", async () => {
    w.names.set(await w.say(w.g1, w.id.A, "ПРИВЕТ, ÉTÉ à Zürich, the cashier", 0), "letters");
    for (const word of ["привет", "été", "zürich", "cash"]) expect(await w.search(await w.ask("A", "G"), word), word).toContain("letters");
  });

  it("read and not cited still counts: a yes withdrawn during the turn stops the answer", async () => {
    const turn = await w.ask("A", "G");
    expect(await w.recent(turn)).toContain("m15");
    await w.access.withdrawConsent(w.id.B, w.g1);
    expect(await w.turns.finish(turn, ANSWER)).toBe("SOURCE_GONE");
    expect((await w.pool.query("SELECT state, reason, answer FROM ai_turns WHERE id = $1", [turn])).rows).toEqual([{ state: "FAILED", reason: "SOURCE_GONE", answer: null }]);
  });

  it("a wish that was read and then forgotten stops the answer", async () => {
    await w.yes(w.g1, w.id.C, 19);
    const turn = await w.ask("A", "G");
    await w.listWishes(turn);
    await w.pool.query("DELETE FROM ai_wishes WHERE owner_user_id = $1", [w.id.C]);
    expect(await w.turns.finish(turn, ANSWER)).toBe("SOURCE_GONE");
  });

  it("a stored private answer about a group needs membership now", async () => {
    await earlier("B", "P+", 1, "p1");
    expect((await w.turns.privateTurns(w.id.B, w.g1)).map((t) => t.id)).toHaveLength(1);
    await w.leave(w.g1, w.id.B);
    expect(await w.turns.privateTurns(w.id.B, w.g1)).toEqual([]);
    await w.rejoin(w.g1, w.id.B);
    expect(await w.turns.privateTurns(w.id.B, w.g1)).toEqual([]);
    expect(await talk(await w.ask("B", "P+"))).toEqual([]);
  });
});

describe("catch me up", () => {
  const caught = async (window: string) => {
    const turn = await w.ask("A", "CATCH_UP", w.g1, { window });
    return { turn, read: (await w.reads.catchUp(turn))! };
  };

  it("reads each window, and says what it may not read", async () => {
    const day = (await caught("SINCE_YESTERDAY")).read;
    expect(w.messages(day.messages)).toEqual(["m14", "m15"]);
    expect([day.read, day.mayNotRead, day.mostUnread]).toEqual([2, 0, false]);
    const week = (await caught("LAST_WEEK")).read;
    expect(w.messages(week.messages)).toEqual(["m12", "m13", "m14", "m15"]);
    // m01 is from before a yes, m04 from a member without one, m05 from one who left.
    const all = (await caught("LAST_200")).read;
    expect(w.messages(all.messages)).toEqual([...ALL_RECENT].reverse());
    expect([all.read, all.mayNotRead, all.mostUnread]).toEqual([12, 3, false]);
    expect(Date.parse(all.from)).toBeLessThan(Date.parse(all.to));
  });

  it("says so first when most of it may not be read", async () => {
    for (let i = 0; i < 20; i++) await w.say(w.g1, w.id.C, "quiet", 0);
    const { read } = await caught("SINCE_YESTERDAY");
    expect([read.read, read.mayNotRead, read.mostUnread]).toEqual([2, 20, true]);
  });

  it("cuts each message at 400 letters and keeps one loud author to a third while others have messages", async () => {
    for (let i = 0; i < 30; i++) await w.say(w.g1, w.id.A, "a".repeat(500), 0.5);
    for (let i = 0; i < 30; i++) await w.say(w.g1, w.id.N, "n".repeat(500), 0.6);
    for (let i = 0; i < 80; i++) await w.say(w.g1, w.id.B, "b".repeat(500), 0.001);
    const { turn, read } = await caught("SINCE_YESTERDAY");
    const by = (p: "A" | "B" | "N") => read.messages.filter((m) => m.author === w.id[p]).length;
    expect(read.messages.every((m) => m.text.length <= 400)).toBe(true);
    expect(read.messages.filter((m) => m.text.length === 400).every((m) => m.cut)).toBe(true);
    expect(read.messages.reduce((sum, m) => sum + m.text.length, 0)).toBeLessThanOrEqual(24_000);
    // B wrote newest, yet gets a third: 20 of the 60 cut messages that fit.
    expect([by("B"), by("A"), by("N")]).toEqual([20, 20, 20]);
    // What was read is what the end check looks at.
    await w.access.withdrawConsent(w.id.N, w.g1);
    expect(await w.turns.finish(turn, ANSWER)).toBe("SOURCE_GONE");
  });

  it("gives at most 200 messages", async () => {
    for (let i = 0; i < 250; i++) await w.say(w.g1, w.id.A, "x", 0.001);
    const { read } = await caught("LAST_200");
    expect([read.messages.length, read.read]).toEqual([200, 200]);
  });
});

describe("speed", () => {
  it("64: a search over 5,000 messages beside 1,000 groups answers in under 100 ms, 19 times of 20", async () => {
    await w.pool.query(`
      INSERT INTO groups (id, chain_group_id, name, created_by)
        SELECT gen_random_uuid(), md5(i::text) || md5('x' || i), 'other', '${w.id.E}' FROM generate_series(1, 1000) i;
      INSERT INTO chat_events (id, group_id, seq, kind, actor, payload)
        SELECT gen_random_uuid(), g.id, 1, 'MESSAGE', '${w.id.E}', '{"text":"boiler elsewhere"}' FROM groups g WHERE g.name = 'other';
      INSERT INTO chat_events (id, group_id, seq, kind, actor, payload)
        SELECT gen_random_uuid(), '${w.g1}', 100 + i, 'MESSAGE', '${w.id.A}',
               jsonb_build_object('text', 'a message about the weekly shopping and the boiler number ' || i) FROM generate_series(1, 5000) i;
      ANALYZE;`);
    const turn = await w.ask("A", "G");
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const found = await w.reads.searchChat(turn, { words: ["boiler", "shopping", "weekly", "roof", "august", "number"] });
      times.push(performance.now() - start);
      expect(found.messages.some((m) => m.text === "boiler elsewhere")).toBe(false);
    }
    times.sort((a, b) => a - b);
    console.log(`search over 5,000 messages: 19th of 20 took ${times[18]!.toFixed(0)} ms`);
    expect(times[18]).toBeLessThan(100);
  }, 60_000);
});
