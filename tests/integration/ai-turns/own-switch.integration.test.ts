/**
 * A person's own switch has three states. Off, set by them, is a full no. Never set leaves the yes given in a group to
 * govern their words there, and private questions still need the switch on. On is on.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { status } from "./claude.ts";
import { createWorld, startApi, type Api, type Person, type World } from "./support.ts";

type State = "never set" | "off" | "on";

let world: World;
let api: Api;
beforeAll(async () => { world = await createWorld(); }, 60_000);
afterAll(async () => { await world.close(); });
const access = () => createAccess(world.db.pool);
const set = async (who: Person, state: State) => {
  if (state === "never set") await world.db.pool.query("DELETE FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1", [world.id[who]]);
  else await access().setPerson(world.id[who], state === "on", state === "on" ? 2 : null);
};
beforeEach(async () => { api = await startApi(world); });
afterEach(async () => {
  await api.close();
  world.claude.script([]);
  for (const p of ["A", "B"] as const) {
    await set(p, "never set");
    await access().setPerson(world.id[p], true, 2);
    await access().withdrawConsent(world.id[p], world.group);
    await access().giveConsent(world.id[p], world.group, 1);
  }
  for (const table of ["ai_turns", "ai_calls"]) await world.db.pool.query(`DELETE FROM ${table}`);
});

/** What A's group question sends. */
const asked = async (): Promise<string> => {
  const before = world.claude.asked.length;
  await api.ended((await api.asks("A", "@sync what was said?")).turnId);
  return world.claude.asked.slice(before).map((one) => one.text).join("\n");
};

// Held by the type check: nothing is switched here.
it("lets no caller leave out the version of the notice", () => {
  // @ts-expect-error the version has no default
  void (() => access().setPerson(world.id.A, true));
});

describe.each(["never set", "off", "on"] as const)("another member's switch: %s", (state) => {
  it(state === "off" ? "keeps their words from a group question and a catch-up" : "leaves their words to the yes they gave", async () => {
    await set("B", state);
    await api.say("B", "canary-words");
    const group = await asked();
    const before = world.claude.asked.length;
    const caught = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    await api.ended(caught.body.turn.id);
    const catchUp = world.claude.asked.slice(before).map((one) => one.text).join("\n");
    for (const sent of [group, catchUp]) {
      if (state === "off") expect(sent).not.toContain("canary-words");
      else expect(sent).toContain("canary-words");
    }
  });
});

describe("words said before the switch was first turned on", () => {
  it("are still read, since the yes already let them be", async () => {
    await set("B", "never set");
    await api.say("B", "canary-before-on");
    await set("B", "on");
    expect(await asked()).toContain("canary-before-on");
  });
});

describe("the asker's own switch", () => {
  it.each([["never set", true, false], ["off", false, false], ["on", true, true]] as const)("%s", async (state, inGroup, inPrivate) => {
    await set("A", state);
    const posted = await api.say("A", "@sync what was said?");
    await new Promise((done) => setTimeout(done, 300));
    expect((await api.turnFor(posted.body.id)) !== undefined).toBe(inGroup);
    const own = await api.call("A", "POST", "/v1/assistant/turns", { groupId: world.group, question: "and in private?" });
    const caught = await api.call("A", "POST", `/v1/groups/${world.group}/assistant/catch-up`, { window: "LAST_200" });
    for (const reply of [own, caught]) expect(reply.body.turn !== null && reply.body.turn.state !== "REFUSED").toBe(inPrivate);
    for (const reply of [own, caught]) if (reply.body.turn) await api.ended(reply.body.turn.id);
    const turn = await api.turnFor(posted.body.id);
    if (turn) await api.ended(turn.id);
  });

  it("is told to the page, and a yes given while it is off says so", async () => {
    const told = async () => (await api.call("A", "GET", `/v1/groups/${world.group}/assistant`)).body.me;
    expect(await told()).toEqual({ on: true, switch: "ON" });
    await set("A", "never set");
    expect(await told()).toEqual({ on: false, switch: "UNSET" });
    await set("A", "off");
    expect(await told()).toEqual({ on: false, switch: "OFF" });
    await access().withdrawConsent(world.id.A, world.group);
    const yes = await api.call("A", "PUT", `/v1/groups/${world.group}/assistant/consent`, { noticeVersion: 3, messageId: null });
    expect(yes.body).toEqual({ ok: false, reason: "OWN_SWITCH_OFF", sentence: "Your own switch for Sync is off, so nothing you write is read. Switch it on." });
    // The yes itself is kept: switching on is all that is left to do.
    expect((await api.call("A", "GET", `/v1/groups/${world.group}/assistant`)).body.group.consented).toBe(true);
  });

  it("tells the page when a member had said yes to an older notice and which lines are new", async () => {
    const status = async () => (await api.call("A", "GET", `/v1/groups/${world.group}/assistant`)).body.group;
    const expectedNew = [
      "Also what you asked Sync to remember for you.",
      "The words are sent to an outside AI service, which may be changed for another one. It may keep them for up to 30 days, longer if its safety check flags them.",
    ];
    // The test setup gives notice version 1, which is older than today's notice.
    expect(await status()).toMatchObject({
      consented: false,
      consentedOlder: true,
      newLines: expectedNew,
    });
    // Giving today's notice clears the older-consent notice.
    await createAccess(world.db.pool).giveConsent(world.id.A, world.group, 3);
    expect(await status()).toMatchObject({ consented: true, consentedOlder: false, newLines: [] });
    await world.db.pool.query("DELETE FROM ai_consents WHERE group_id = $1 AND user_id = $2", [world.group, world.id.A]);
    expect(await status()).toMatchObject({ consented: false, consentedOlder: false, newLines: [] });
    await world.db.pool.query(
      "INSERT INTO ai_consents (group_id, user_id, notice_version, revoked_at, revoked_reason) VALUES ($1, $2, 1, now(), 'NOTICE')",
      [world.group, world.id.A]);
    expect(await status()).toMatchObject({
      consented: false,
      consentedOlder: true,
      newLines: expectedNew,
    });
    // Withdrawing their own older yes clears the renewal prompt.
    await world.db.pool.query("UPDATE ai_consents SET revoked_reason = 'MEMBER' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.A]);
    expect(await status()).toMatchObject({ consented: false, consentedOlder: false, newLines: [] });
  });

  it("requires the present own notice version to turn on, always allows turning off, and drops old versions", async () => {
    const status = async (path = "/v1/assistant") => (await api.call("A", "GET", path)).body;
    const own = await status();
    expect(own.ownNotice).toEqual({
      version: 2,
      lines: [
        "You can ask Sync questions that only you see.",
        "It also reads what you asked Sync to remember for you.",
        "In groups where you said yes, it reads what you write under that yes; if you turned this off before, only from now on. This gives no group a yes.",
        "What you ask, and what is needed to answer, is sent to an outside AI service, which may be changed for another one. It may keep it for up to 30 days, longer if its safety check flags it.",
        "Sync gives no advice and cannot move money. You can turn this off at any time.",
      ],
    });
    expect((await status(`/v1/groups/${world.group}/assistant`)).ownNotice).toEqual(own.ownNotice);

    // Off always works without a notice version.
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: false })).body).toEqual({ ok: true, reason: null, sentence: null });
    expect((await world.db.pool.query("SELECT notice_version FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1", [world.id.A])).rows[0])
      .toEqual({ notice_version: null });

    // On with no version or wrong version is refused with NOT_TAKEN.
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: true })).body).toMatchObject({ ok: false, reason: "NOT_TAKEN" });
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: true, noticeVersion: 1 })).body).toMatchObject({ ok: false, reason: "NOT_TAKEN" });
    expect((await status()).me).toEqual({ on: false, switch: "OFF" });

    // On with the present version works and keeps that version.
    expect((await api.call("A", "PUT", "/v1/assistant/me", { on: true, noticeVersion: 2 })).body).toEqual({ ok: true, reason: null, sentence: null });
    expect((await world.db.pool.query("SELECT notice_version FROM ai_switches WHERE scope = 'PERSON' AND scope_id = $1", [world.id.A])).rows[0])
      .toEqual({ notice_version: 2 });
    expect((await status()).me).toEqual({ on: true, switch: "ON" });

    // Bumping the required own notice version invalidates switches agreed under the older one.
    await world.db.pool.query("UPDATE ai_notice_versions SET version = 3 WHERE scope = 'PERSON'");
    try {
      expect((await status()).me).toEqual({ on: false, switch: "UNSET" });
      expect((await world.db.pool.query("SELECT ai_may_ask($1, NULL) AS ok", [world.id.A])).rows[0]).toEqual({ ok: false });
      expect((await world.db.pool.query("SELECT 1 FROM ai_person_on WHERE user_id = $1", [world.id.A])).rows).toEqual([]);
      // Turning off still works when the stored notice version is outdated.
      expect((await api.call("A", "PUT", "/v1/assistant/me", { on: false })).body).toEqual({ ok: true, reason: null, sentence: null });
    } finally {
      await world.db.pool.query("UPDATE ai_notice_versions SET version = 2 WHERE scope = 'PERSON'");
    }
  });
});

describe("the switch changed while a question is open", () => {
  // Back to never set is not something anybody can do.
  it.each([
    ["never set", "on", true], ["never set", "off", false], ["on", "off", false], ["off", "on", false],
  ] as const)("from %s to %s", async (from, to, stillRead) => {
    await set("B", from);
    await api.say("B", "canary-held");
    const held = world.claude.held(status(529));
    world.claude.script([held.behaviour]);
    const turn = await api.asks("A", "@sync what was said?");
    await held.arrived;
    await set("B", to);
    held.release();
    await api.ended(turn.turnId);
    const later = world.claude.asked.slice(1).map((one) => one.text).join("\n");
    if (from === "off") expect(world.claude.asked[0]!.text).not.toContain("canary-held");
    else expect(world.claude.asked[0]!.text).toContain("canary-held");
    if (stillRead) expect(later).toContain("canary-held");
    else expect(later).not.toContain("canary-held");
  });
});

describe("a wish kept for oneself", () => {
  afterEach(async () => { await world.db.pool.query("DELETE FROM ai_wishes"); });
  it.each([["never set", false], ["off", false], ["on", true]] as const)("is usable only while the switch is on: %s", async (state, usable) => {
    await set("A", state);
    await world.db.pool.query(
      `INSERT INTO ai_wishes (audience, owner_user_id, topic, state, written_by, body, confirmed_at, confirmed_by, expires_at)
       VALUES ('PERSON', $1, 'GOAL', 'CONFIRMED', 'PERSON', 'enc1:kept', now(), $1, now() + interval '30 days')`, [world.id.A]);
    const { rows } = await world.db.pool.query("SELECT 1 FROM ai_usable_wishes WHERE owner_user_id = $1", [world.id.A]);
    expect(rows.length === 1).toBe(usable);
  });
});
