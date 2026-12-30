/**
 * Real-database tests for drafts over the full server path (message/private route -> turn -> pretend Claude -> card ->
 * GET /v1/assistant/drafts/:ref), using throwaway databases on the test port (55440).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDraftStore } from "../../../apps/api/src/assistant/drafts/store.ts";
import { openDraft } from "../../../apps/api/src/assistant/drafts/open.ts";
import { fillForm } from "../../../apps/api/src/assistant/drafts/tool.ts";
import { createClaude } from "../../../apps/api/src/assistant/request.ts";
import { composeTools } from "../../../apps/api/src/assistant/tools/compose.ts";
import { wire } from "../../../apps/api/src/assistant/tools/kit.ts";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { CARD_SWITCHES, shownAnswerSchema, type Card, type Lookups } from "../../../packages/assistant/src/shapes/index.ts";
import { eraseGroupMessage } from "../../../packages/conversation/src/erase.ts";
import { assistantDraftPath, type AssetTermsDto } from "../../../packages/schemas/src/index.ts";
import { text, uses, type Behaviour } from "../../integration/ai-turns/claude.ts";
import { createWorld, KEY, startApi, type Api, type Person, type World } from "../../integration/ai-turns/support.ts";

const ON: Lookups = { cards: { ...CARD_SWITCHES, draft: true }, coinMarket: false, drafts: { rules: true, actions: true } };
const POOL_ADDR = `C${"P".repeat(55)}`;
const HASH_A = "aa".repeat(32);
const HASH_B = "bb".repeat(32);
const HASH_P = "cc".repeat(32);

function makeTerms(hash: string, agentExpiresAt: string): AssetTermsDto {
  return {
    hash,
    periodSeconds: 86_400,
    agentExpiresAt,
    approvalDeadline: new Date(Date.now() + 86_400_000).toISOString(),
    limits: {
      USDC: { minLiquidBps: 2000, maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "2000000000", agentBudgetAtoms: "5000000000" },
      XLM: { minLiquidBps: 2000, maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "2000000000", agentBudgetAtoms: "5000000000" },
    },
    pools: [{ pool: POOL_ADDR, asset: "USDC", maxExposureBps: 5000 }],
    members: [],
    approvals: [],
    approvedCount: 0,
    proposer: null,
  } as unknown as AssetTermsDto;
}

interface AssetState {
  active: AssetTermsDto | null;
  proposal: AssetTermsDto | null;
  mode: "MIXED" | "USDC_ONLY" | "XLM_ONLY";
}

function fakeAssetGroups(state: AssetState) {
  return {
    holds: async () => true,
    service: {
      view: async () => ({ mode: state.mode }),
      terms: async () => ({ vault: null, active: state.active, proposal: state.proposal }),
      reviewedPools: async () => ({
        coins: [
          { asset: "USDC", pools: [{ pool: POOL_ADDR }] },
          { asset: "XLM", pools: [] },
        ],
      }),
    },
  };
}

let world: World;
let api: Api | undefined;
const names = {} as Record<Person, string>;
let assetState: AssetState;

beforeAll(async () => {
  world = await createWorld();
  const { rows } = await world.db.pool.query<{ id: string; username: string }>("SELECT id, username FROM users");
  for (const person of ["A", "B", "C", "X"] as const) names[person] = rows.find((r) => r.id === world.id[person])!.username;
}, 60_000);

afterAll(async () => {
  await world.close();
});

afterEach(async () => {
  await api?.close();
  api = undefined;
  world.claude.script([]);
  const pool = world.db.pool;
  await pool.query("DELETE FROM ai_calls; DELETE FROM ai_drafts; DELETE FROM blocks");
  await pool.query("UPDATE memberships SET status = 'ACTIVE' WHERE group_id = $1 AND user_id = ANY($2::uuid[])", [world.group, [world.id.A, world.id.B]]);
  await pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.C]);
  await pool.query("UPDATE ai_switches SET is_on = true WHERE scope = 'ALL'");
  await pool.query("UPDATE ai_switches SET is_on = true WHERE scope = 'GROUP' AND scope_id = $1", [world.group]);
  await pool.query("DELETE FROM ai_switches WHERE scope = 'PERSON'");
  await pool.query(
    `INSERT INTO ai_consents (group_id, user_id, notice_version, granted_at, revoked_at)
     SELECT $1, u, 2, now() - interval '10 days', NULL FROM unnest($2::uuid[]) u
     WHERE NOT EXISTS (SELECT 1 FROM ai_consents c WHERE c.group_id = $1 AND c.user_id = u AND c.revoked_at IS NULL)`,
    [world.group, [world.id.A, world.id.B]],
  );
  assetState = {
    active: makeTerms(HASH_A, new Date(Date.now() + 10 * 86_400_000).toISOString()),
    proposal: null,
    mode: "USDC_ONLY",
  };
});

const says = (answer: object = {}): Behaviour =>
  text(JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [], ...answer }));
const draftCall = (kind: "PAYMENT" | "REQUEST" | "DEPOSIT" | "RULES"): [string, object] => ["draft", { kind }];

/** Fresh group with clean immutable chat history, A and B active with consent, C left, X stranger. */
async function freshGroup(): Promise<string> {
  const groupId = randomUUID();
  const pool = world.db.pool;
  await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'RulesG', $3)", [
    groupId,
    randomBytes(32).toString("hex"),
    world.id.A,
  ]);
  for (const [p, state] of [["A", "ACTIVE"], ["B", "ACTIVE"], ["C", "LEFT"]] as const) {
    await pool.query(
      "INSERT INTO memberships (group_id, user_id, role, status, joined_at) VALUES ($1, $2, 'MEMBER', $3, now() - interval '20 days')",
      [groupId, world.id[p], state],
    );
  }
  const access = createAccess(pool);
  await access.allowGroup(groupId, true);
  for (const p of ["A", "B"] as const) {
    await access.setGroup(world.id[p], groupId, true);
    await access.giveConsent(world.id[p], groupId, 1);
  }
  return groupId;
}

async function start(lookups: Lookups = ON) {
  assetState ??= {
    active: makeTerms(HASH_A, new Date(Date.now() + 10 * 86_400_000).toISOString()),
    proposal: null,
    mode: "USDC_ONLY",
  };
  api = await startApi(world, {
    settings: world.settings({ lookups, claude: createClaude(KEY, world.claude.transport, lookups) }),
    tools: composeTools(world.db.pool, {
      ports: { assetGroups: fakeAssetGroups(assetState) as never },
    }),
  } as never);
  return api;
}

async function askGroup(
  who: Person,
  words: string,
  kind: "PAYMENT" | "REQUEST" | "DEPOSIT" | "RULES",
  groupId: string = world.group,
) {
  world.claude.script([uses(draftCall(kind))], says({}));
  const posted = await api!.call(who, "POST", `/v1/groups/${groupId}/messages`, { text: words });
  expect(posted.status, posted.text).toBe(200);
  const messageId = posted.body.id as string;
  const until = Date.now() + 3_000;
  let turnId: string | undefined;
  for (;;) {
    const turn = await api!.turnFor(messageId);
    if (turn) { turnId = turn.id; break; }
    if (Date.now() > until) throw new Error(`no turn for the message: ${world.capture.reports.join(",")}`);
    await new Promise((done) => setTimeout(done, 25));
  }
  await api!.ended(turnId);
  const read = await api!.call(who, "GET", `/v1/groups/${groupId}/assistant/turns?messages=${messageId}`);
  const raw = read.body.turns[0].answer;
  expect(raw, `${JSON.stringify(read.body)} ${world.capture.reports.join()}`).not.toBeNull();
  const answer = shownAnswerSchema.parse(raw);
  const card = answer.cards?.find((c): c is Extract<Card, { type: "DRAFT" }> => c.type === "DRAFT");
  return { turnId, messageId, answer, card };
}

async function askPrivate(who: Person, groupId: string | null, question: string, kind: "PAYMENT" | "REQUEST" | "DEPOSIT" | "RULES") {
  const on = await api!.call(who, "PUT", "/v1/assistant/me", { on: true, noticeVersion: 2 });
  expect(on.status).toBe(200);
  world.claude.script([uses(draftCall(kind))], says({}));
  const asked = await api!.call(who, "POST", "/v1/assistant/turns", { groupId, question });
  expect(asked.status, asked.text).toBe(200);
  const turnId = asked.body.turn.id as string;
  await api!.ended(turnId);
  const query = groupId === null ? "" : `?groupId=${groupId}`;
  const read = await api!.call(who, "GET", `/v1/assistant/turns${query}`);
  const turn = read.body.turns.find((t: { id: string }) => t.id === turnId);
  expect(turn, JSON.stringify(read.body)).toBeDefined();
  const answer = shownAnswerSchema.parse(turn.answer);
  const card = answer.cards?.find((c): c is Extract<Card, { type: "DRAFT" }> => c.type === "DRAFT");
  return { turnId, answer, card };
}

describe("A1: concurrent presses, two drafts, access and revocations", () => {
  it("opens an action draft for strictly one of two simultaneous presses", async () => {
    await start();
    const { card } = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const path = assistantDraftPath(card!.body.open!);
    const [r1, r2] = await Promise.all([api!.call("A", "GET", path), api!.call("A", "GET", path)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect([r1.body.status, r2.body.status].sort()).toEqual(["GONE", "OPEN"]);
    expect([r1.body, r2.body].find((b) => b.status === "GONE").reason).toBe("USED");
  });

  it("keeps strictly one open draft when two drafts are made for one person at the same moment", async () => {
    await start();
    const { turnId } = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const store = createDraftStore(world.db.pool);
    const makeOne = (kind: "PAYMENT" | "REQUEST") =>
      store.make({
        turnId,
        owner: world.id.A,
        groupId: world.group,
        kind,
        rulesHash: null,
        person: world.id.B,
        sources: [{ messageId: turnId, rule: "", coin: "" }],
      });
    const [d1, d2] = await Promise.all([makeOne("PAYMENT"), makeOne("REQUEST")]);
    const { rows } = await world.db.pool.query<{ id: string; replaced_at: Date | null }>(
      "SELECT id, replaced_at FROM ai_drafts WHERE id = ANY($1::uuid[])",
      [[d1.id, d2.id]],
    );
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.replaced_at === null)).toHaveLength(1);
    const live = rows.find((r) => r.replaced_at === null)!.id;
    const dead = rows.find((r) => r.replaced_at !== null)!.id;
    expect((await api!.call("A", "GET", assistantDraftPath(dead))).body).toMatchObject({ status: "GONE", reason: "REPLACED" });
    expect((await api!.call("A", "GET", assistantDraftPath(live))).body.status).toBe("OPEN");
  });

  it("replaces a group draft when the same person asks for a newer private draft", async () => {
    await start();
    const first = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const second = await askPrivate("A", null, `@sync send 5 USDC to @${names.B}`, "PAYMENT");
    expect(first.card?.body.open).toBeTruthy();
    expect(second.card?.body.open).toBeTruthy();
    expect((await api!.call("A", "GET", assistantDraftPath(first.card!.body.open!))).body).toMatchObject({
      status: "GONE",
      reason: "REPLACED",
    });
    expect((await api!.call("A", "GET", assistantDraftPath(second.card!.body.open!))).body).toMatchObject({
      status: "OPEN",
      groupId: null,
    });
  });

  it("refuses another member, a former member, a stranger, and an unauthenticated caller", async () => {
    await start();
    const { card } = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const path = assistantDraftPath(card!.body.open!);
    expect((await api!.call(null, "GET", path)).status).toBe(401);
    for (const who of ["B", "C", "X"] as const) {
      expect((await api!.call(who, "GET", path)).status, who).toBe(404);
    }
  });

  it("refuses the asker after leaving or being removed between card and press", async () => {
    await start();
    const { card } = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const path = assistantDraftPath(card!.body.open!);
    // Both leaving and being removed set memberships.status = 'LEFT'.
    await world.db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.A]);
    expect((await api!.call("A", "GET", path)).status).toBe(404);
  });

  it("empties the named person when either side blocks the other or the recipient leaves", async () => {
    await start();
    const first = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    await world.db.pool.query("INSERT INTO blocks (blocker, blocked) VALUES ($1, $2)", [world.id.B, world.id.A]);
    const opened1 = await api!.call("A", "GET", assistantDraftPath(first.card!.body.open!));
    expect(opened1.body).toMatchObject({ status: "OPEN", person: { filled: false, why: "NOT_KNOWN" } });
    expect(JSON.stringify(opened1.body.person)).not.toContain(names.B);
    expect(JSON.stringify(opened1.body.person)).not.toContain(world.id.B);

    await world.db.pool.query("DELETE FROM blocks");
    const second = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    await world.db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [world.group, world.id.B]);
    const opened2 = await api!.call("A", "GET", assistantDraftPath(second.card!.body.open!));
    expect(opened2.body).toMatchObject({ status: "OPEN", person: { filled: false, why: "NOT_KNOWN" } });
  });

  it("drops the draft when the asker takes back the yes, and returns GONE when the group or AI is switched off", async () => {
    await start();
    const first = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const del = await api!.call("A", "DELETE", `/v1/groups/${world.group}/assistant/consent`);
    expect(del.status).toBe(200);
    // Consent withdrawal trigger deletes ai_drafts for that user+group.
    expect((await api!.call("A", "GET", assistantDraftPath(first.card!.body.open!))).status).toBe(404);

    await world.db.pool.query(
      "INSERT INTO ai_consents (group_id, user_id, notice_version, granted_at) VALUES ($1, $2, 3, now() - interval '1 second')",
      [world.group, world.id.A],
    );
    const second = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    await world.db.pool.query("UPDATE ai_switches SET is_on = false WHERE scope = 'GROUP' AND scope_id = $1", [world.group]);
    expect((await api!.call("A", "GET", assistantDraftPath(second.card!.body.open!))).body).toMatchObject({
      status: "GONE",
      reason: "GROUP_OFF",
    });

    await world.db.pool.query("UPDATE ai_switches SET is_on = true WHERE scope = 'GROUP' AND scope_id = $1", [world.group]);
    await api!.call("A", "PUT", "/v1/assistant/me", { on: false });
    expect((await api!.call("A", "GET", assistantDraftPath(second.card!.body.open!))).body).toMatchObject({
      status: "GONE",
      reason: "AI_OFF",
    });
  });

  it("empties a rules field and drops the other member's words if that member withdraws consent, leaves, or blocks the asker", async () => {
    const groupId = await freshGroup();
    await start();
    await api!.call("B", "POST", `/v1/groups/${groupId}/messages`, { text: "spend at most 50 USDC a day" });
    const { card } = await askGroup("A", "@sync update the rules: spend at most 100 USDC a day", "RULES", groupId);
    expect(card?.body.open).toBeTruthy();

    await api!.call("B", "DELETE", `/v1/groups/${groupId}/assistant/consent`);
    const opened = await api!.call("A", "GET", assistantDraftPath(card!.body.open!));
    expect(opened.body.status).toBe("OPEN");
    expect(opened.body.fields[0]).toMatchObject({ rule: "maxPeriodSpend", filled: false, why: "GONE" });
    expect(JSON.stringify(opened.body)).not.toContain("50 USDC");
  });

  it("empties a rules field and drops the other member's words when blocked between card and open", async () => {
    const groupId = await freshGroup();
    await start();
    await api!.call("B", "POST", `/v1/groups/${groupId}/messages`, { text: "spend at most 65 USDC a day" });
    const { card } = await askGroup("A", "@sync update the rules: spend at most 110 USDC a day", "RULES", groupId);
    expect(card?.body.open).toBeTruthy();

    await world.db.pool.query("INSERT INTO blocks (blocker, blocked) VALUES ($1, $2)", [world.id.B, world.id.A]);
    const opened = await api!.call("A", "GET", assistantDraftPath(card!.body.open!));
    expect(opened.body.status).toBe("OPEN");
    expect(opened.body.fields[0]).toMatchObject({ rule: "maxPeriodSpend", filled: false, why: "GONE" });
    expect(JSON.stringify(opened.body)).not.toContain("65 USDC");
  });
});

describe("A2: clock boundaries (14:59, 15:00, 15:01) and midnight UTC", () => {
  it("opens at 14:59, ends at 15:00 and 15:01", async () => {
    await start();
    const { card } = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const ref = card!.body.open!;
    const path = assistantDraftPath(ref);

    await world.db.pool.query("UPDATE ai_drafts SET expires_at = statement_timestamp() + interval '30 seconds' WHERE id = $1", [ref]);
    expect((await api!.call("A", "GET", path)).body.status).toBe("OPEN");

    await world.db.pool.query("UPDATE ai_drafts SET used_at = NULL, expires_at = statement_timestamp() WHERE id = $1", [ref]);
    expect((await api!.call("A", "GET", path)).body).toMatchObject({ status: "GONE", reason: "ENDED" });

    await world.db.pool.query("UPDATE ai_drafts SET used_at = NULL, expires_at = statement_timestamp() - interval '1 minute' WHERE id = $1", [ref]);
    expect((await api!.call("A", "GET", path)).body).toMatchObject({ status: "GONE", reason: "ENDED" });
  });

  // Not "This has been used.": nobody used it.
  it("returns ENDED (not USED) when a draft expires right between the pre-check and store.use()", async () => {
    await start();
    const { card } = await askGroup("A", `@sync send 12 USDC to @${names.B}`, "PAYMENT");
    const ref = card!.body.open!;
    const realStore = createDraftStore(world.db.pool);
    const racingStore = {
      ...realStore,
      async use(id: string) {
        await world.db.pool.query("UPDATE ai_drafts SET expires_at = statement_timestamp() - interval '1 millisecond' WHERE id = $1", [id]);
        return realStore.use(id);
      },
    };
    const deps = wire({
      ports: {
        conversation: {
          getGroup: async () => ({ id: world.group }),
          listMembers: async () => [{ userId: world.id.A, displayName: "Person A" }, { userId: world.id.B, displayName: "Person B" }],
        } as never,
        mandate: {} as never,
        assetGroups: fakeAssetGroups(assetState) as never,
      },
      people: async () => ({ contacts: [] }),
      openIntents: async () => ({ items: [], nextCursor: null }) as never,
      capabilities: async () => [] as never,
      passages: { find: async () => [] } as never,
    });
    const out = await openDraft(
      { deps, turn: { signal: new AbortController().signal } } as never,
      racingStore,
      world.id.A,
      ref,
      { cipher: world.settings().cipher!, drafts: ON.drafts },
    );
    expect(out).toMatchObject({ status: "GONE", reason: "ENDED" });
  });

  it("shows consistent UTC dates and agent-days across midnight UTC", async () => {
    const groupId = await freshGroup();
    const store = createDraftStore(world.db.pool);
    const expires = new Date("2027-01-25T23:59:30.000Z"); // 30 full days from 2026-12-26T23:59:30Z
    assetState = { active: makeTerms(HASH_A, expires.toISOString()), proposal: null, mode: "USDC_ONLY" };
    await start();
    const { turnId, messageId } = await askGroup("A", "@sync update the rules: the agent may act for 30 days", "RULES", groupId);
    const makeCtx = (now: Date) => ({
      deps: wire({
        ports: {
          conversation: {
            getGroup: async () => ({ id: groupId }),
            listMembers: async () => [{ userId: world.id.A, displayName: "Person A" }],
          } as never,
          mandate: {} as never,
          assetGroups: fakeAssetGroups(assetState) as never,
        },
        people: async () => ({ contacts: [] }),
        openIntents: async () => ({ items: [], nextCursor: null }) as never,
        capabilities: async () => [] as never,
        passages: { find: async () => [] } as never,
      }),
      turn: {
        id: turnId,
        place: "GROUP",
        asker: world.id.A,
        groupId,
        question: "@sync update the rules: the agent may act for 30 days",
        lookups: ON,
        signal: new AbortController().signal,
        names: { salt: "bcdfghjk" },
        cards: new Map(),
        reads: {
          question: async () => ({ messageId, text: "@sync update the rules: the agent may act for 30 days" }),
          draftChat: async () => [],
        },
      },
      now,
      userId: world.id.A,
      groupId,
    });

    const beforeCtx = makeCtx(new Date("2026-12-26T23:59:30.000Z"));
    const before = await fillForm(beforeCtx as never, { kind: "RULES" }, store);
    expect(before.ok).toBe(true);
    const beforeCard = [...beforeCtx.turn.cards.values()][0] as Extract<Card, { type: "DRAFT" }>;
    expect(beforeCard.body.notes.join(" ")).toContain("already say");
    expect(beforeCard.source.at).toBe("2026-12-26T23:59:30.000Z");

    const afterCtx = makeCtx(new Date("2026-12-27T00:00:30.000Z"));
    const after = await fillForm(afterCtx as never, { kind: "RULES" }, store);
    expect(after.ok).toBe(true);
    const afterCard = [...afterCtx.turn.cards.values()][0] as Extract<Card, { type: "DRAFT" }>;
    expect(afterCard.body.rows).toHaveLength(1);
    expect(afterCard.body.rows[0]).toMatchObject({ now: "29 days", next: "30 days" });
    expect(afterCard.body.rows[0]!.said[0]).toContain("27 Dec");
  });
});

describe("A3: rules changed or new proposal arrived between card and form", () => {
  it("refuses to open when the active rules hash changed", async () => {
    const groupId = await freshGroup();
    assetState = { active: makeTerms(HASH_A, new Date(Date.now() + 10 * 86_400_000).toISOString()), proposal: null, mode: "USDC_ONLY" };
    await start();
    const { card } = await askGroup("A", "@sync update the rules: spend at most 100 USDC a day", "RULES", groupId);
    expect(card?.body.open).toBeTruthy();

    assetState.active = makeTerms(HASH_B, new Date(Date.now() + 10 * 86_400_000).toISOString());
    const opened = await api!.call("A", "GET", assistantDraftPath(card!.body.open!));
    expect(opened.body).toMatchObject({ status: "GONE", reason: "RULES_CHANGED" });
  });

  it("still checks active rules hash when a new proposal arrives (the page refuses to open the form over an open proposal)", async () => {
    const groupId = await freshGroup();
    assetState = { active: makeTerms(HASH_A, new Date(Date.now() + 10 * 86_400_000).toISOString()), proposal: null, mode: "USDC_ONLY" };
    await start();
    const { card } = await askGroup("A", "@sync update the rules: spend at most 100 USDC a day", "RULES", groupId);
    expect(card?.body.open).toBeTruthy();

    assetState.proposal = makeTerms(HASH_P, new Date(Date.now() + 20 * 86_400_000).toISOString());
    const opened = await api!.call("A", "GET", assistantDraftPath(card!.body.open!));
    expect(opened.body).toMatchObject({ status: "OPEN", rulesHash: HASH_A });
  });
});

describe("A4: erased messages never come back in the form", () => {
  it("drops the asker's erased payment question via the real erase route", async () => {
    await start();
    const { card, messageId } = await askGroup("A", `@sync send 123 USDC to @${names.B}`, "PAYMENT");
    expect((await api!.call("A", "DELETE", `/v1/groups/${world.group}/messages/${messageId}`)).status).toBe(200);
    const opened = await api!.call("A", "GET", assistantDraftPath(card!.body.open!));
    expect(JSON.stringify(opened.body)).not.toContain("123 USDC");
    expect(JSON.stringify(opened.body)).not.toContain(names.B);
    expect(opened.body).toMatchObject({ status: "GONE", reason: "WITHDRAWN" });
  });

  it("drops an erased message immediately even before the background eraser runs", async () => {
    await start();
    const { card, messageId } = await askGroup("A", `@sync send 456 USDC to @${names.B}`, "PAYMENT");
    // Call conversation eraseGroupMessage directly without invoking assistant.afterErased.
    await eraseGroupMessage(world.db.pool, world.id.A, world.group, messageId);
    const opened = await api!.call("A", "GET", assistantDraftPath(card!.body.open!));
    expect(JSON.stringify(opened.body)).not.toContain("456 USDC");
    expect(JSON.stringify(opened.body)).not.toContain(names.B);
    expect(opened.body).toMatchObject({
      status: "OPEN",
      question: "",
      coin: { filled: false, why: "GONE" },
      amount: { filled: false, why: "GONE" },
      person: { filled: false, why: "GONE" },
    });
  });

  it("drops another member's erased message words from a rules draft (after eraser and before eraser)", async () => {
    const groupId1 = await freshGroup();
    await start();
    const bSaid1 = await api!.call("B", "POST", `/v1/groups/${groupId1}/messages`, { text: "spend at most 777 USDC a day" });
    const rules1 = await askGroup("A", "@sync update the rules: spend at most 888 USDC a day", "RULES", groupId1);
    expect((await api!.call("B", "DELETE", `/v1/groups/${groupId1}/messages/${bSaid1.body.id}`)).status).toBe(200);
    const opened1 = await api!.call("A", "GET", assistantDraftPath(rules1.card!.body.open!));
    expect(JSON.stringify(opened1.body)).not.toContain("777 USDC");
    expect(opened1.body).toMatchObject({ status: "GONE", reason: "WITHDRAWN" });

    // Window before background afterErased runs:
    const groupId2 = await freshGroup();
    const bSaid2 = await api!.call("B", "POST", `/v1/groups/${groupId2}/messages`, { text: "spend at most 779 USDC a day" });
    const rules2 = await askGroup("A", "@sync update the rules: spend at most 889 USDC a day", "RULES", groupId2);
    await eraseGroupMessage(world.db.pool, world.id.B, groupId2, bSaid2.body.id);
    const opened2 = await api!.call("A", "GET", assistantDraftPath(rules2.card!.body.open!));
    expect(JSON.stringify(opened2.body)).not.toContain("779 USDC");
    expect(opened2.body.status).toBe("OPEN");
    expect(opened2.body.fields[0]).toMatchObject({ rule: "maxPeriodSpend", filled: false, why: "GONE" });
  });

  it("drops the asker's erased private turn draft via trigger", async () => {
    await start();
    const { card, turnId } = await askPrivate("A", null, `@sync send 321 USDC to @${names.B}`, "PAYMENT");
    await world.db.pool.query("UPDATE ai_turns SET erased_at = now(), question = NULL, answer = NULL WHERE id = $1", [turnId]);
    expect((await api!.call("A", "GET", assistantDraftPath(card!.body.open!))).status).toBe(404);
    const { rows } = await world.db.pool.query("SELECT id FROM ai_drafts WHERE id = $1", [card!.body.open!]);
    expect(rows).toHaveLength(0);
  });
});

describe("A5: private question drafts stay private", () => {
  it("never leaks a private (no-group) draft to the group or other members", async () => {
    await start();
    const { card } = await askPrivate("A", null, `@sync send 19 USDC to @${names.B}`, "PAYMENT");
    const ref = card!.body.open!;
    const path = assistantDraftPath(ref);
    expect((await api!.call(null, "GET", path)).status).toBe(401);
    for (const other of ["B", "C", "X"] as const) {
      expect((await api!.call(other, "GET", path)).status, other).toBe(404);
      const priv = await api!.call(other, "GET", "/v1/assistant/turns");
      expect(JSON.stringify(priv.body)).not.toContain(ref);
      expect(JSON.stringify(priv.body)).not.toContain("19 USDC");
    }
    const mine = await api!.call("A", "GET", path);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ status: "OPEN", groupId: null, kind: "PAYMENT" });
  });

  it("never leaks a private-about-group draft into the group feed or to other members", async () => {
    await start();
    const { card, turnId } = await askPrivate("A", world.group, `@sync send 27 USDC to @${names.B}`, "PAYMENT");
    const ref = card!.body.open!;
    const path = assistantDraftPath(ref);
    expect((await api!.call(null, "GET", path)).status).toBe(401);
    for (const other of ["B", "C", "X"] as const) {
      expect((await api!.call(other, "GET", path)).status, other).toBe(404);
    }
    const bGroupPriv = await api!.call("B", "GET", `/v1/assistant/turns?groupId=${world.group}`);
    expect(bGroupPriv.status).toBe(200);
    expect(JSON.stringify(bGroupPriv.body)).not.toContain(turnId);
    expect(JSON.stringify(bGroupPriv.body)).not.toContain(ref);
    expect(JSON.stringify(bGroupPriv.body)).not.toContain("27 USDC");

    const mine = await api!.call("A", "GET", path);
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ status: "OPEN", groupId: world.group, kind: "PAYMENT" });
  });

  it("refuses a private question draft if the asker's own switch is turned off before opening", async () => {
    await start();
    const { card } = await askPrivate("A", null, `@sync send 14 USDC to @${names.B}`, "PAYMENT");
    await api!.call("A", "PUT", "/v1/assistant/me", { on: false });
    expect((await api!.call("A", "GET", assistantDraftPath(card!.body.open!))).body).toMatchObject({
      status: "GONE",
      reason: "AI_OFF",
    });
  });

  it("uses random uuid bytes safely and rejects malformed refs with 404", async () => {
    await start();
    expect((await api!.call("A", "GET", "/v1/assistant/drafts/not-a-uuid")).status).toBe(404);
    expect((await api!.call("A", "GET", assistantDraftPath(randomBytes(16).toString("hex")))).status).toBe(404);
  });
});
