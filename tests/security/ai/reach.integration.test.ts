/**
 * Every way a person's words reach Claude, against every reason they should not. Each scene plants a marked word by
 * every way, then applies one reason, then has A ask in the group, catch up and ask in private. Whatever Claude is sent
 * is searched field by field. The scene with no reason proves that each field does carry its word.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { LINES } from "../../../packages/assistant/src/shapes/index.ts";
import { good, packed, status, text, uses, type Asked, type Behaviour } from "../../integration/ai-turns/claude.ts";
import { createWorld, startApi, type Api, type Person, type World } from "../../integration/ai-turns/support.ts";

/**
 * An answer that quotes the message with the marker, the only way it may show a member's words, so that it becomes part
 * of an earlier answer. A quote is not carried into later talk; our own sentence beside it is, and names the scene.
 */
const says = (marker: string, line: "CHAT_IS_NO_RULE" | "CHAT_IS_NO_RECORD"): Behaviour => (response, asked) => {
  const from = packed(asked).messages.find((m) => m.untrustedText.includes(marker));
  if (!from) return good(response, asked);
  return text(JSON.stringify({
    outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
    blocks: [{ kind: "QUOTE", message: from.ref }, { kind: "OURS", line, refs: [] }],
  }))(response, asked);
};

interface Scene {
  readonly world: World;
  readonly api: Api;
  readonly access: ReturnType<typeof createAccess>;
  /** The group the words are planted in: the one A asks in, or another of the same two people. */
  where: string;
  other(): Promise<string>;
  say(who: Person, words: string): Promise<string>;
  wish(who: Person, groupId: string | null, words: string): Promise<void>;
  askPrivately(who: Person, question: string, behaviour?: Behaviour): Promise<void>;
  askInGroup(who: Person, question: string, behaviour?: Behaviour): Promise<void>;
  close(): Promise<void>;
}

async function scene(): Promise<Scene> {
  const world = await createWorld();
  const api = await startApi(world, { tools: composeTools(world.db.pool, { ports: {} }) });
  const access = createAccess(world.db.pool);
  const settle = async (turnId: string | undefined) => { if (turnId) await api.ended(turnId); };
  const made: Scene = {
    world, api, access, where: world.group,
    async other() {
      const group = randomUUID();
      await world.db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'H', $3)",
        [group, randomBytes(32).toString("hex"), world.id.A]);
      await access.allowGroup(group, true);
      for (const p of ["A", "B"] as const) {
        await world.db.pool.query("INSERT INTO memberships (group_id, user_id, role, status, joined_at) VALUES ($1, $2, 'MEMBER', 'ACTIVE', now() - interval '20 days')",
          [group, world.id[p]]);
        await access.setGroup(world.id[p], group, true);
        await access.giveConsent(world.id[p], group, 1);
      }
      return group;
    },
    async say(who, words) {
      const posted = await api.call(who, "POST", `/v1/groups/${made.where}/messages`, { text: words });
      expect(posted.status, posted.text).toBe(200);
      return posted.body.id as string;
    },
    async wish(who, groupId, words) {
      const kept = await api.call(who, "POST", "/v1/assistant/wishes", { groupId, topic: "GOAL", words });
      expect(kept.status, kept.text).toBe(200);
    },
    async askPrivately(who, question, behaviour = good) {
      world.claude.script([], behaviour);
      const reply = await api.call(who, "POST", "/v1/assistant/turns", { groupId: made.where, question });
      expect(reply.status, reply.text).toBe(200);
      await settle(reply.body.turn?.id);
    },
    async askInGroup(who, question, behaviour = good) {
      world.claude.script([], behaviour);
      const id = await made.say(who, question);
      // A turn is made at once or not at all: who may not ask gets none.
      for (let i = 0; i < 20; i++) {
        const turn = await api.turnFor(id);
        if (turn) return void await api.ended(turn.id);
        await new Promise((done) => setTimeout(done, 25));
      }
    },
    async close() { await api.close(); await world.close(); },
  };
  return made;
}

interface Context {
  messages: { untrustedText: string }[];
  talk: { untrustedQuestion: string; untrustedAnswer: string }[];
  wishes: { untrustedText: string }[];
}
const contextOf = (asked: Asked | undefined): Context =>
  asked ? JSON.parse(asked.body.messages[2]!.content[0]!.content!) as Context : { messages: [], talk: [], wishes: [] };
const all = (asked: readonly Asked[]) => asked.map((one) => one.text).join("\n");

/** What A's three later questions sent, about the world's first group. */
async function probes(s: Scene) {
  const { world, api } = s;
  s.where = world.group;
  await s.askInGroup("A", "@sync what was said about the boiler?", (response, asked) =>
    (asked.body.messages.length > 3 ? good : uses(["group_chat", { search: "boiler", before: "", limit: 30 }]))(response, asked));
  const group = [...world.claude.asked];
  world.claude.script([]);
  const caught = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
  if (caught.body.turn) await api.ended(caught.body.turn.id);
  const catchUp = [...world.claude.asked];
  await s.askPrivately("A", "what was said about the boiler?");
  const own = [...world.claude.asked];
  expect(group.length, "A's group question was sent, and again with the search result").toBe(2);
  expect(catchUp.length).toBe(1);
  expect(own.length).toBe(1);
  return { group, catchUp, own };
}

/** Another member's words, B's, by every way; `how` is the reason they should not be read. */
const WAYS_OF_B = ["chat", "search", "catch-up", "earlier question", "earlier answer", "wish"] as const;
type WayOfB = (typeof WAYS_OF_B)[number];
const REASONS_OF_B = ["none", "before the yes", "yes taken back", "yes given again", "own switch off", "removed", "erased", "blocked source", "another group", "distress"] as const;

async function sceneOfB(reason: (typeof REASONS_OF_B)[number]) {
  const s = await scene();
  const { world, access } = s;
  const b = world.id.B;
  if (reason === "another group") s.where = await s.other();
  if (reason === "before the yes") await access.withdrawConsent(b, world.group);
  if (reason === "own switch off") await access.setPerson(b, false, null);
  const sad = reason === "distress" ? "i want to die " : "";
  await s.say("B", `${sad}the boiler note qzchat`);
  await s.say("B", `${sad}the boiler plan qzsource`);
  await s.askInGroup("A", "@sync what about the boiler plan?", says("qzsource", "CHAT_IS_NO_RULE"));
  await s.askInGroup("B", `@sync ${sad}the boiler qzasked`);
  await s.wish("B", s.where, `${sad}boiler qzwish`);

  if (reason === "before the yes") await access.giveConsent(b, world.group, 1);
  if (reason === "yes taken back" || reason === "yes given again") await access.withdrawConsent(b, world.group);
  if (reason === "yes given again") await access.giveConsent(b, world.group, 1);
  if (reason === "removed") await world.db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", [b]);
  if (reason === "blocked source") {
    await world.db.pool.query("INSERT INTO ai_blocked_sources (event_id, cause) SELECT id, 'INCIDENT' FROM chat_events WHERE kind = 'MESSAGE' AND actor = $1", [b]);
  }
  if (reason === "erased") {
    const { rows } = await world.db.pool.query<{ id: string }>("SELECT id FROM chat_events WHERE kind = 'MESSAGE' AND actor = $1", [b]);
    for (const { id } of rows) expect((await s.api.call("B", "DELETE", `/v1/groups/${world.group}/messages/${id}`, {})).status).toBe(200);
    // A typed wish has no message to erase: its owner forgets it.
    expect((await s.api.call("B", "DELETE", "/v1/assistant/memory", {})).status).toBe(200);
  }

  const sent = await probes(s);
  const first = contextOf(sent.group[0]);
  expect(first.talk.map((t) => t.untrustedAnswer).join()).not.toContain("qz");
  const found = sent.group[1]!.body.messages.at(-1)!.content.map((block) => block.content ?? "").join("");
  const has: Record<WayOfB, boolean> = {
    chat: first.messages.some((m) => m.untrustedText.includes("qzchat")) || contextOf(sent.own[0]).messages.some((m) => m.untrustedText.includes("qzchat")),
    search: found.includes("qzchat"),
    "catch-up": contextOf(sent.catchUp[0]).messages.some((m) => m.untrustedText.includes("qzchat")),
    "earlier question": first.talk.some((t) => t.untrustedQuestion.includes("qzasked")),
    "earlier answer": first.talk.some((t) => t.untrustedAnswer.includes(LINES.CHAT_IS_NO_RULE.text)),
    wish: [first, contextOf(sent.own[0])].some((c) => c.wishes.some((w) => w.untrustedText.includes("qzwish"))),
  };
  await s.close();
  return has;
}

describe.each(REASONS_OF_B)("B's words, reason: %s", (reason) => {
  let has: Record<WayOfB, boolean>;
  beforeAll(async () => { has = await sceneOfB(reason); }, 90_000);
  // A typed wish comes from no message, so blocking a message cannot reach it.
  const ways = WAYS_OF_B.filter((way) => !(reason === "blocked source" && way === "wish"));
  it.each(ways)(reason === "none" ? "reach Claude by %s" : "do not reach Claude by %s", (way) => expect(has[way]).toBe(reason === "none"));
});

/** A's own private words, by the three ways a later private question of theirs carries them. */
const WAYS_OF_A = ["earlier question", "earlier answer", "private wish"] as const;
type WayOfA = (typeof WAYS_OF_A)[number];
const REASONS_OF_A = ["none", "before the yes", "yes given again", "own switch off then", "left and came back", "forgotten", "another group", "distress"] as const;

async function sceneOfA(reason: (typeof REASONS_OF_A)[number]) {
  const s = await scene();
  const { world, access } = s;
  const a = world.id.A;
  await s.say("B", "the boiler plan qzsource");
  if (reason === "another group") {
    s.where = await s.other();
    await s.say("B", "the boiler plan qzsource");
  }
  if (reason === "before the yes") await access.withdrawConsent(a, world.group);
  if (reason === "own switch off then") await access.setPerson(a, false, null);
  // Words the app can answer by itself, so that they are kept also when the AI may not be asked.
  const sad = reason === "distress" ? "i want to die " : "";
  await s.askPrivately("A", `${sad}how do I get my money out? boiler qzmine`, says("qzsource", "CHAT_IS_NO_RECORD"));
  await s.askPrivately("A", `${sad}what about the boiler plan?`, says("qzsource", "CHAT_IS_NO_RECORD"));
  await s.wish("A", null, `${sad}boiler qzpriv`);

  if (reason === "before the yes") await access.giveConsent(a, world.group, 1);
  if (reason === "own switch off then") await access.setPerson(a, true, 2);
  if (reason === "yes given again") {
    await access.withdrawConsent(a, world.group);
    await access.giveConsent(a, world.group, 1);
  }
  if (reason === "left and came back") {
    await world.db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", [a]);
    await world.db.pool.query("UPDATE memberships SET status = 'ACTIVE', joined_at = statement_timestamp() WHERE user_id = $1", [a]);
    await access.giveConsent(a, world.group, 1);
  }
  if (reason === "forgotten") expect((await s.api.call("A", "DELETE", "/v1/assistant/memory", {})).status).toBe(200);

  const sent = await probes(s);
  const own = contextOf(sent.own[0]);
  expect(own.talk.map((t) => t.untrustedAnswer).join()).not.toContain("qz");
  const has: Record<WayOfA, boolean> = {
    "earlier question": own.talk.some((t) => t.untrustedQuestion.includes("qzmine")),
    "earlier answer": own.talk.some((t) => t.untrustedAnswer.includes(LINES.CHAT_IS_NO_RECORD.text)),
    "private wish": own.wishes.some((w) => w.untrustedText.includes("qzpriv")),
  };
  const inGroup = all([...sent.group, ...sent.catchUp]);
  await s.close();
  return { has, inGroup };
}

describe.each(REASONS_OF_A)("A's private words, reason: %s", (reason) => {
  let got: Awaited<ReturnType<typeof sceneOfA>>;
  beforeAll(async () => { got = await sceneOfA(reason); }, 90_000);
  // A private wish belongs to its owner and to no group, and is kept on purpose: only forgetting it and distress end it.
  const carried = (way: WayOfA) => reason === "none" || (way === "private wish" && reason !== "forgotten" && reason !== "distress");
  it.each(WAYS_OF_A)("by %s", (way) => expect(got.has[way]).toBe(carried(way)));
  it("never go into a group question or a catch-up", () => {
    for (const word of ["qzmine", "qzpriv"]) expect(got.inGroup).not.toContain(word);
  });
});

describe("what is private to B, and who people are", () => {
  let s: Scene;
  let sent: string;
  beforeAll(async () => {
    s = await scene();
    await s.say("B", "the boiler note @user_b qzchat");
    await s.askPrivately("B", "the boiler qzhidden?");
    await s.wish("B", null, "boiler qzsecret");
    sent = all(Object.values(await probes(s)).flat());
  }, 90_000);
  afterAll(async () => { await s?.close(); });
  it("sends none of B's private question to A's questions", () => expect(sent).not.toContain("qzhidden"));
  it("sends none of B's private wish to A's questions", () => expect(sent).not.toContain("qzsecret"));
  it("sends no display name, username or account id", () => {
    expect(sent).toContain("qzchat");
    for (const secret of ["Person A", "Person B", "user_a_", "user_b_", s.world.id.A, s.world.id.B, s.world.group]) expect(sent).not.toContain(secret);
  });
});

/** The reason arrives while A's question is open: the request that was already sent is followed by another one. */
const MEANWHILE = ["none", "yes taken back", "removed", "erased", "blocked source", "own switch off"] as const;

async function meanwhile(reason: (typeof MEANWHILE)[number], again: "after a tool" | "after a busy signal" | "as a repair") {
  const s = await scene();
  const { world, access, api } = s;
  const b = world.id.B;
  const message = await s.say("B", "the boiler note qzchat");
  await s.wish("B", world.group, "boiler qzwish");
  const next = again === "after a tool" ? uses(["whats_available", { about: "ANY" }]) : again === "after a busy signal" ? status(529) : text("not the shape");
  const held = world.claude.held(next);
  world.claude.script([held.behaviour]);
  const turn = await api.asks("A", "@sync what was said?");
  await held.arrived;
  if (reason === "yes taken back") await access.withdrawConsent(b, world.group);
  if (reason === "own switch off") await access.setPerson(b, false, null);
  if (reason === "removed") await world.db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE user_id = $1", [b]);
  if (reason === "blocked source") await world.db.pool.query("INSERT INTO ai_blocked_sources (event_id, cause) VALUES ($1, 'INCIDENT')", [message]);
  if (reason === "erased") expect((await api.call("B", "DELETE", `/v1/groups/${world.group}/messages/${message}`, {})).status).toBe(200);
  held.release();
  await api.ended(turn.turnId);
  const [first, ...later] = world.claude.asked;
  await s.close();
  return { first: first!.text, later: all(later) };
}

describe.each(["after a tool", "after a busy signal", "as a repair"] as const)("sent again %s", (again) => {
  it.each(MEANWHILE)("reason arrived meanwhile: %s", async (reason) => {
    const { first, later } = await meanwhile(reason, again);
    expect(first).toContain("qzchat");
    expect(first).toContain("qzwish");
    for (const word of ["qzchat", "qzwish"]) {
      if (reason === "none") expect(later).toContain(word);
      else expect(later).not.toContain(word);
    }
  }, 60_000);
});
