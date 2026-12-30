/** The real server, store, cage and request code on a throwaway database, with Claude and the worker stood in for. */
import { randomBytes, randomUUID } from "node:crypto";
import { assistantSettings, type AssistantSettings } from "../../../apps/api/src/assistant/config.ts";
import { createAssistant, type Assistant, type AssistantOptions } from "../../../apps/api/src/assistant/index.ts";
import { createMemory } from "../../../apps/api/src/assistant/memory.ts";
import { createClaude } from "../../../apps/api/src/assistant/request.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { createAccess } from "../../../packages/assistant/src/postgres/index.ts";
import { NO_LOOKUPS } from "../../../packages/assistant/src/shapes/index.ts";
import { openCage, type Cage } from "../../../packages/cage/src/index.ts";
import { signedBytesCipher } from "../../../packages/ledger/src/index.ts";
import { createDatabase, type TestDatabase } from "../ai-retrieval/database.ts";
import { pretendClaude, type PretendClaude } from "./claude.ts";
import { workers, type Mode } from "./worker.ts";

export const ORIGIN = "http://localhost:5173";
export const KEY = "sk-ant-planted-key-0000";
export const TEXT_KEYS = `test:${randomBytes(32).toString("base64")}`;
export const PEOPLE = ["A", "B", "C", "X"] as const;
export type Person = (typeof PEOPLE)[number];

export interface Capture { readonly logs: string[]; readonly reports: string[]; readonly frames: string[] }

export interface World {
  readonly db: TestDatabase;
  readonly claude: PretendClaude;
  readonly capture: Capture;
  readonly id: Record<Person, string>;
  /** A group of A and B; C is a former member and X a stranger. */
  readonly group: string;
  readonly cage: () => Promise<Cage>;
  readonly bundle: (mode: Mode) => string;
  settings(over?: Partial<AssistantSettings>): AssistantSettings;
  close(): Promise<void>;
}

export async function createWorld(): Promise<World> {
  const db = await createDatabase();
  const claude = await pretendClaude();
  const files = workers();
  const capture: Capture = { logs: [], reports: [], frames: [] };
  const real = await openCage();
  // Everything that goes into the cage is kept, to be searched.
  const cage: Cage = {
    run: (job, limits) => {
      capture.frames.push(job.first);
      return real.run({
        ...job,
        onLine: async (line) => {
          const step = await job.onLine(line);
          if (step && "send" in step) capture.frames.push(step.send);
          return step;
        },
      }, limits);
    },
  };
  const id = Object.fromEntries(PEOPLE.map((p) => [p, randomUUID()])) as Record<Person, string>;
  const group = randomUUID();
  for (const p of PEOPLE) {
    await db.pool.query("INSERT INTO users (id, display_name, username, network_id, created_at) VALUES ($1, $2, $3, $4, now() - interval '30 days')",
      [id[p], `Person ${p}`, `user_${p.toLowerCase()}_${id[p].slice(0, 6)}`, "a".repeat(64)]);
  }
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'G', $3)", [group, randomBytes(32).toString("hex"), id.A]);
  for (const [p, state] of [["A", "ACTIVE"], ["B", "ACTIVE"], ["C", "LEFT"]] as const) {
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status, joined_at) VALUES ($1, $2, 'MEMBER', $3, now() - interval '20 days')", [group, id[p], state]);
  }
  const access = createAccess(db.pool);
  await access.setEverything(true);
  await access.allowGroup(group, true);
  for (const p of ["A", "B"] as const) {
    await access.setPerson(id[p], true, 2);
    await access.setGroup(id[p], group, true);
    await access.giveConsent(id[p], group, 1);
  }
  const reader = new URL(db.url);
  reader.searchParams.set("options", "-c role=sync_ai");

  return {
    db, claude, capture, id, group,
    cage: async () => cage,
    bundle: files.path,
    settings: (over = {}) => ({
      databaseUrl: db.url.href, readDatabaseUrl: reader.href, claude: createClaude(KEY, claude.transport),
      cipher: signedBytesCipher(TEXT_KEYS)!, cages: 2, owner: "api-test", lookups: NO_LOOKUPS, ...over,
    }),
    async close() {
      await claude.close();
      files.remove();
      await db.drop();
    },
  };
}

export interface Reply { status: number; body: any; text: string } // eslint-disable-line @typescript-eslint/no-explicit-any

export async function startApi(world: World, options: Partial<Omit<AssistantOptions, "report">> & { off?: boolean; mode?: Mode; undoMs?: number; accountLimit?: number; wishes?: boolean; reading?: boolean; drafts?: boolean } = {}) {
  const assistant: Assistant | undefined = options.off ? undefined : createAssistant({
    settings: world.settings(), bundle: world.bundle(options.mode ?? "honest"), openCage: world.cage,
    report: (code, turnId) => world.capture.reports.push(`${code} ${turnId ?? ""}`),
    ...options, timing: { tickMs: 50, sweepMs: 200, cageRetryMs: 100, ...options.timing },
  });
  const tokens = new Map(PEOPLE.map((p) => [`token-of-person-${p}-0123456789`, p]));
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const settings = world.settings();
  const memory = createMemory({
    databaseUrl: settings.databaseUrl, cipher: settings.cipher, markKey: randomBytes(32), report: (code) => world.capture.reports.push(`${code} `),
    ...(options.undoMs === undefined ? {} : { undoMs: options.undoMs }),
    ...(options.wishes === undefined ? {} : { wishes: options.wishes, reading: options.reading ?? !options.off, drafts: options.drafts ?? false }),
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: world.db.pool, assistant, memory,
    logger: { level: "trace", stream: { write: (line) => void world.capture.logs.push(line) } },
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous,
      ...(options.accountLimit === undefined ? {} : { account: { capacity: options.accountLimit, refillPerSecond: 0.001 } }) },
    ports: {
      identity: {
        resolveSession: async (token: string) => {
          const p = tokens.get(token);
          return p ? { user: { id: world.id[p], displayName: `Person ${p}`, username: null }, expiresAt: new Date(Date.now() + 3_600_000) } : null;
        },
      } as never,
    },
  });
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  assistant?.start();

  const call = async (who: Person | null, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, key: string = randomUUID()): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(who ? { cookie: `sync_session=token-of-person-${who}-0123456789` } : {}),
        ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": key }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text === "" ? null : JSON.parse(text) };
  };
  const say = (who: Person, words: string, key?: string) => call(who, "POST", `/v1/groups/${world.group}/messages`, { text: words }, key);
  const turnFor = async (messageId: string) =>
    (await world.db.pool.query<{ id: string; state: string; reason: string | null; answer: string | null }>(
      "SELECT id, state, reason, answer FROM ai_turns WHERE question_event = $1", [messageId])).rows[0];
  /** The turn once it has ended. */
  const ended = async (turnId: string, ms = 8_000) => {
    const until = Date.now() + ms;
    for (;;) {
      const { rows } = await world.db.pool.query<{ state: string; reason: string | null; answer: string | null }>("SELECT state, reason, answer FROM ai_turns WHERE id = $1", [turnId]);
      if (rows[0] && rows[0].state !== "QUEUED" && rows[0].state !== "RUNNING") return rows[0];
      if (Date.now() > until) throw new Error(`turn still ${rows[0]?.state}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  };
  /** Says something that calls Sync and gives the turn it made. */
  const asks = async (who: Person, words = "@sync what was said?") => {
    const posted = await say(who, words);
    if (posted.status !== 200) throw new Error(posted.text);
    const until = Date.now() + 3_000;
    for (;;) {
      const turn = await turnFor(posted.body.id);
      if (turn) return { messageId: posted.body.id as string, turnId: turn.id };
      if (Date.now() > until) throw new Error(`no turn for the message: ${world.capture.reports.join(",")}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  };

  return {
    app, assistant, memory, base, call, say, asks, turnFor, ended,
    async close() {
      // A client that dropped a stream may leave sockets that never sent a request, which close() would wait out.
      app.server.closeAllConnections();
      await app.close();
      await assistant?.stop();
      await memory.stop();
      // Turns a test left open must not be taken up by the next server.
      await world.db.pool.query("UPDATE ai_turns SET state = 'STOPPED' WHERE state IN ('QUEUED', 'RUNNING')");
    },
  };
}
export type Api = Awaited<ReturnType<typeof startApi>>;
export { assistantSettings };
