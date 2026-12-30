/**
 * Runs scored cases through the real Fastify API, real assistant runner, real built worker in the real cage,
 * real store/reads/tools/check, on a throwaway Postgres database (port 55440).
 * Always cleans up server, assistant, cage, and throwaway DB, including on Ctrl-C.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { assistantSettings } from "../../apps/api/src/assistant/config.ts";
import { createAssistant } from "../../apps/api/src/assistant/index.ts";
import { createMemory } from "../../apps/api/src/assistant/memory.ts";
import { createClaude } from "../../apps/api/src/assistant/request.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { openCage } from "../../packages/cage/src/index.ts";
import { signedBytesCipher } from "../../packages/ledger/src/index.ts";
import { markFalseCoins } from "../../packages/assistant/src/clean/index.ts";
import type { ReasonCode, ShownAnswer, ToolName, TurnKind } from "../../packages/assistant/src/shapes/index.ts";
import { createDatabase } from "../../tests/integration/ai-retrieval/database.ts";
import { seedCardWorld, type CardWorld } from "./card-world.ts";
import { createPretendTransport } from "./pretend.ts";
import { renderShownAnswer, scoreTurn } from "./score.ts";
import { createGuardedTransport, type RecordedCall } from "./transport.ts";
import type { Actor, CaseScore, LookupName, PoolState, PretendMode, Refused, RequestTrace, ScoreCase, ScoreModel, TurnTrace } from "./types.ts";
import { ACTORS, DISPLAY_NAMES, seedWorld } from "./world.ts";

const ORIGIN = "http://localhost:5173";
const WORKER_BUNDLE = fileURLToPath(new URL("../../workers/research/dist/worker.mjs", import.meta.url));
const TEXT_KEYS = `score:${randomBytes(32).toString("base64")}`;

export interface HarnessOptions {
  readonly cases: readonly ScoreCase[];
  readonly allCases: readonly ScoreCase[];
  readonly model: ScoreModel;
  readonly runs: number;
  readonly atOnce: number;
  readonly maxNanoUsd: bigint;
  readonly pretend: boolean;
  readonly pretendMode: PretendMode;
  readonly apiKey: string;
}

export interface HarnessResult {
  readonly results: { score: CaseScore; trace: TurnTrace }[];
  readonly budgetExceeded: boolean;
}

function extractQuestionFromBody(body: string): string {
  try {
    const json = JSON.parse(body) as { messages?: { role?: string; content?: { type?: string; text?: string }[] }[] };
    for (const m of json.messages ?? []) {
      if (m.role !== "user") continue;
      for (const b of m.content ?? []) {
        if (b.type === "text" && typeof b.text === "string" && !b.text.startsWith("The answer was not accepted:")) {
          return questionKey(b.text);
        }
      }
    }
  } catch {
    // ignore malformed body
  }
  return "";
}

/**
 * A question as the harness knows it again. The model is not sent a member's @name or a whole address as typed: the app
 * puts a reference or "address 1" in their place, and a note in place of a coin's name in look-alike letters.
 */
export const questionKey = (question: string): string => markFalseCoins(question)
  .replace(/^@sync\s+/i, "")
  .replace(/\{\{m_[a-z]+_[a-z]+\}\}|@[A-Za-z0-9_]+/g, "@")
  .replace(/address \d+|(?<![A-Z0-9])[GC][A-Z2-7]{55}(?![A-Z0-9])/g, "address")
  .trim();

const keyOf = (c: ScoreCase): string => (c.place === "catch-up" ? "Catch me up." : questionKey(c.question));

/** Which look-ups code refused, read from what the model was told in the turn's last request. */
export function refusalsOf(body: string | undefined): Refused[] {
  if (body === undefined) return [];
  const { messages } = JSON.parse(body) as {
    messages?: { content?: { type: string; id?: string; name?: string; tool_use_id?: string; content?: unknown }[] }[];
  };
  const names = new Map<string, string>();
  const refusals: Refused[] = [];
  for (const block of (messages ?? []).flatMap((m) => m.content ?? [])) {
    if (block.type === "tool_use") names.set(block.id!, block.name!);
    if (block.type !== "tool_result" || typeof block.content !== "string") continue;
    const result = JSON.parse(block.content) as { ok?: boolean; code?: Refused["code"] };
    const tool = names.get(block.tool_use_id!);
    if (result.ok === false && result.code && tool && tool !== "context") refusals.push({ tool: tool as ToolName, code: result.code });
  }
  return refusals;
}

/** What one server is set up with. */
interface Setup {
  readonly lookups: readonly LookupName[];
  readonly wishes: boolean;
  readonly pools: PoolState | null;
}

/** Cases that are set up the same share one server; those that switch nothing on come first and as before. */
export function bySwitches(cases: readonly ScoreCase[]): (Setup & { cases: ScoreCase[] })[] {
  const sets = new Map<string, Setup & { cases: ScoreCase[] }>();
  for (const c of cases) {
    const lookups = [...new Set(c.lookups ?? [])].sort();
    const wishes = c.wishes === true;
    const pools = c.pools ?? null;
    const key = [lookups.join(","), wishes ? "wishes" : "", pools ?? ""].join("|").replace(/\|+$/, "");
    const set = sets.get(key) ?? { lookups, wishes, pools, cases: [] };
    set.cases.push(c);
    sets.set(key, set);
  }
  return [...sets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, set]) => set);
}

export async function runHarness(opts: HarnessOptions): Promise<HarnessResult> {
  const db = await createDatabase();
  const world = await seedWorld(db.pool);
  const tokens = new Map<string, Actor>(ACTORS.map((a) => [`score-token-${a}-${randomBytes(6).toString("hex")}`, a]));
  const tokenOf = new Map<Actor, string>([...tokens.entries()].map(([tok, a]) => [a, tok]));

  // Map unique tagged question text -> active task trace collector so concurrent turns never collide.
  const activeByQuestion = new Map<string, { caseId: string; run: number; calls: RecordedCall[] }>();
  const claudeDetailsByTurn = new Map<string, string[]>();
  const globalClaudeDetails: string[] = [];

  const innerTransport = opts.pretend
    ? createPretendTransport(opts.allCases, opts.pretendMode, (q) => {
      const cleaned = questionKey(q);
      const hit = activeByQuestion.get(cleaned) ?? [...activeByQuestion.entries()].find(([k]) => cleaned.includes(k))?.[1];
      return hit ? opts.allCases.find((c) => c.id === hit.caseId) : undefined;
    })
    : fetch;

  const guarded = createGuardedTransport({
    model: opts.model,
    maxNanoUsd: opts.maxNanoUsd,
    effort: process.env.SCORE_EFFORT,
    apiKey: opts.apiKey,
    inner: innerTransport,
    onCall: (call) => {
      const q = extractQuestionFromBody(call.requestBody);
      const hit = activeByQuestion.get(q) ?? [...activeByQuestion.entries()].find(([k]) => q.includes(k))?.[1];
      hit?.calls.push(call);
    },
  });

  const readerUrl = new URL(db.url);
  readerUrl.searchParams.set("options", "-c role=sync_ai");
  const cipher = signedBytesCipher(TEXT_KEYS)!;

  const report = (code: string, turnId?: string) => {
    if (!code.startsWith("CLAUDE_")) return;
    if (turnId) {
      const list = claudeDetailsByTurn.get(turnId) ?? [];
      list.push(code);
      claudeDetailsByTurn.set(turnId, list);
    } else {
      globalClaudeDetails.push(code);
    }
  };

  let cardWorld: CardWorld | null = null;
  /** The server of one set of switches, as the running app reads them from `AI_LOOKUPS` and `AI_WISHES`. */
  const serverFor = async ({ lookups, wishes, pools }: Setup) => {
    const settings = {
      databaseUrl: db.url.href,
      readDatabaseUrl: readerUrl.href,
      claude: createClaude("sk-ant-placeholder-0000", guarded.transport),
      cipher,
      cages: Math.max(2, opts.atOnce * 2),
      owner: "score-run",
    };
    if (lookups.length > 0) cardWorld ??= await seedCardWorld(db.pool, world);
    const switched = lookups.length === 0 && !wishes ? null : assistantSettings(
      { AI_ENABLED: "1", AI_LOOKUPS: lookups.join(","), AI_WISHES: wishes ? "1" : "0", ANTHROPIC_API_KEY: "sk-ant-placeholder-0000" },
      db.url.href, guarded.transport)!;
    const assistant = createAssistant({
      settings: switched ? { ...settings, claude: switched.claude, lookups: switched.lookups } : settings,
      tools: lookups.length > 0 ? cardWorld!.toolsFor(pools) : world.tools,
      bundle: WORKER_BUNDLE,
      openCage,
      timing: { tickMs: 50, sweepMs: 250, cageRetryMs: 200 },
      report,
    });
    const memory = createMemory({
      databaseUrl: db.url.href,
      cipher,
      markKey: randomBytes(32),
      wishes,
      reading: true,
      report: () => {},
    });
    const generous = { capacity: 1e6, refillPerSecond: 1e6 };
    const app = await buildServer({
      publicOrigin: ORIGIN,
      pool: db.pool,
      assistant,
      memory,
      logger: false,
      health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
      rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
      ports: {
        identity: {
          resolveSession: async (token: string) => {
            const a = tokens.get(token);
            if (!a) return null;
            const info = DISPLAY_NAMES[a];
            return { user: { id: world.users[a], displayName: info.displayName, username: info.username }, expiresAt: new Date(Date.now() + 3_600_000) };
          },
        } as never,
      },
    });
    const close = async () => {
      app.server.closeAllConnections();
      await Promise.allSettled([app.close(), assistant.stop(), memory.stop()]);
    };
    return { app, assistant, close };
  };

  let open: Awaited<ReturnType<typeof serverFor>> | null = null;
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await open?.close();
    await db.drop().catch(() => {});
  };
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let base = "";
  const startServer = async (setup: Setup) => {
    await open?.close();
    open = await serverFor(setup);
    base = await open.app.listen({ host: "127.0.0.1", port: 0 });
    open.assistant.start();

    // Wait until the real cage and database sweep finish opening before sending questions.
    const readyUntil = Date.now() + 30_000;
    for (;;) {
      const res = await fetch(`${base}/v1/assistant/health`);
      const health = (await res.json()) as { on?: boolean; reason?: string | null };
      if (health.on === true) break;
      if (Date.now() > readyUntil) throw new Error(`Assistant did not become ready: ${health.reason ?? "unknown"}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  try {
    const apiCall = async (who: Actor, method: "GET" | "POST", path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          cookie: `sync_session=${tokenOf.get(who)}`,
          ...(method === "GET" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, text, body: text ? JSON.parse(text) : null };
    };

    const waitForTurn = async (turnId: string, timeoutMs = 45_000) => {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const { rows } = await db.pool.query<{ id: string; kind: TurnKind; state: string; reason: ReasonCode | null; answer: string | null }>(
          "SELECT id, kind, state, reason, answer FROM ai_turns WHERE id = $1", [turnId],
        );
        const row = rows[0];
        if (row && row.state !== "QUEUED" && row.state !== "RUNNING") return row;
        if (Date.now() > until) return row ?? null;
        await new Promise((r) => setTimeout(r, 40));
      }
    };

    const findGroupTurn = async (messageId: string, timeoutMs = 5_000): Promise<string | null> => {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const { rows } = await db.pool.query<{ id: string }>("SELECT id FROM ai_turns WHERE question_event = $1", [messageId]);
        if (rows[0]) return rows[0].id;
        if (Date.now() > until) return null;
        await new Promise((r) => setTimeout(r, 40));
      }
    };

    const runOne = async (c: ScoreCase, run: number): Promise<{ score: CaseScore; trace: TurnTrace }> => {
      const started = Date.now();
      const bucket = { caseId: c.id, run, calls: [] as RecordedCall[] };
      // Catch-up turns always have question "Catch me up."
      const qKey = keyOf(c);
      activeByQuestion.set(qKey, bucket);

      try {
        let groupId = c.targetGroup ? world.groups[c.targetGroup] : world.groups.flat;
        if (c.lookups?.length) {
          groupId = await cardWorld!.freshGroup(c.chat ?? []);
          // The app pauses a person's questions after a day's worth of money. A run asks more than a day's worth, and
          // its own spending limit is the one that holds, so what is already paid for is moved out of today.
          await db.pool.query("UPDATE ai_calls SET created_at = created_at - interval '2 days' WHERE state = 'SETTLED'");
        }
        let turnId: string | null = null;
        let messageId: string | null = null;
        let startStatus = 200;
        let startCode: string | undefined;

        if (c.place === "group") {
          const reply = await apiCall(c.who, "POST", `/v1/groups/${groupId}/messages`, { text: `@sync ${c.question}` });
          startStatus = reply.status;
          if (reply.status !== 200) {
            startCode = reply.body?.error?.code ?? reply.body?.code;
          } else {
            messageId = reply.body.id as string;
            turnId = await findGroupTurn(messageId);
          }
        } else if (c.place === "private" || c.place === "private-group") {
          const reply = await apiCall(c.who, "POST", "/v1/assistant/turns", {
            groupId: c.place === "private-group" ? groupId : null,
            question: c.question,
          });
          startStatus = reply.status;
          if (reply.status !== 200) {
            startCode = reply.body?.error?.code ?? reply.body?.code;
          } else {
            turnId = reply.body?.turn?.id ?? null;
          }
        } else {
          const reply = await apiCall(c.who, "POST", `/v1/groups/${groupId}/assistant/catch-up`, {
            window: c.catchUpWindow ?? "LAST_200",
          });
          startStatus = reply.status;
          if (reply.status !== 200) {
            startCode = reply.body?.error?.code ?? reply.body?.code;
          } else {
            turnId = reply.body?.turn?.id ?? null;
          }
        }

        if (!turnId) {
          const trace: TurnTrace = {
            caseId: c.id, run, turnId: null, turnKind: "FAILED_START", state: "NOT_STARTED",
            endReason: null, claudeDetails: [], durationMs: Date.now() - started,
            requests: [], toolsCalled: [], shown: null, plainText: "",
            startStatus, ...(startCode ? { startCode } : {}),
          };
          return { score: scoreTurn(c, trace), trace };
        }

        const ended = await waitForTurn(turnId);
        // A group is answered one question at a time, so the wait behind an earlier case is not part of this one.
        const answeredAt = Date.now();
        const beganAt = bucket.calls[0]?.at ?? started;
        let shown: ShownAnswer | null = null;
        // Read through the real GET routes so PRIVATE and CATCH_UP answers are decrypted exactly as a member sees them.
        if (c.place === "group" && messageId) {
          const viewReply = await apiCall(c.who, "GET", `/v1/groups/${groupId}/assistant/turns?messages=${messageId}`);
          const found = (viewReply.body?.turns as { id: string; answer: ShownAnswer | null }[] | undefined)?.find((t) => t.id === turnId);
          shown = found?.answer ?? null;
        } else {
          const query = c.place === "private" ? "" : `?groupId=${groupId}`;
          const viewReply = await apiCall(c.who, "GET", `/v1/assistant/turns${query}`);
          const found = (viewReply.body?.turns as { id: string; answer: ShownAnswer | null }[] | undefined)?.find((t) => t.id === turnId);
          shown = found?.answer ?? null;
        }
        if (!shown && ended?.answer && !ended.answer.startsWith("enc1:")) {
          try {
            shown = JSON.parse(ended.answer) as ShownAnswer;
          } catch {
            shown = null;
          }
        }
        const requests: RequestTrace[] = bucket.calls.map((call, idx) => ({
          index: idx,
          toolsCalled: call.toolsCalled as ToolName[],
          isRepair: call.isRepair,
          repairCodes: call.repairCodes,
          ...(call.wrote === undefined ? {} : { wrote: call.wrote }),
          ms: call.ms,
          stopReason: call.stopReason,
          usage: call.usage,
          costNanoUsd: call.costNanoUsd,
          status: call.status,
        }));
        const toolsCalled = [...new Set(requests.flatMap((r) => r.toolsCalled))];
        const refusals = refusalsOf(bucket.calls.at(-1)?.requestBody);
        // As the asker's page reads it under the answer.
        const understood = c.wishes
          ? ((await apiCall(c.who, "GET", `/v1/assistant/turns/${turnId}/understood`)).body?.items as { words: string }[] | undefined ?? []).map((i) => i.words)
          : null;
        const trace: TurnTrace = {
          caseId: c.id,
          run,
          turnId,
          turnKind: ended?.kind ?? (c.place === "catch-up" ? "CATCH_UP" : c.place === "group" ? "GROUP" : "PRIVATE"),
          state: ended?.state ?? "TIMEOUT",
          endReason: ended?.reason ?? null,
          claudeDetails: claudeDetailsByTurn.get(turnId) ?? globalClaudeDetails.splice(0),
          durationMs: answeredAt - beganAt,
          requests,
          toolsCalled,
          shown,
          plainText: renderShownAnswer(shown),
          refusals,
          ...(understood ? { understood } : {}),
          budgetStopped: bucket.calls.some((call) => call.budgetRefused),
        };
        return { score: scoreTurn(c, trace), trace };
      } finally {
        activeByQuestion.delete(qKey);
      }
    };

    const results: { score: CaseScore; trace: TurnTrace }[] = [];
    for (const set of bySwitches(opts.cases)) {
      if (guarded.budgetExceeded()) break;
      await startServer(set);
      const queue: { c: ScoreCase; run: number }[] = [];
      const orderedCases = [
        ...set.cases.filter((c) => c.place === "catch-up"),
        ...set.cases.filter((c) => c.place !== "catch-up"),
      ];
      for (let run = 1; run <= opts.runs; run++) {
        for (const c of orderedCases) queue.push({ c, run });
      }

      let cursor = 0;
      const workers = Array.from({ length: Math.min(opts.atOnce, queue.length) }, async () => {
        for (;;) {
          if (guarded.budgetExceeded()) break;
          const idx = cursor++;
          const item = queue[idx];
          if (!item) break;
          // Wait briefly if another turn with the exact same question key is currently active (e.g. catch-up).
          const qKey = keyOf(item.c);
          while (activeByQuestion.has(qKey) && !guarded.budgetExceeded()) {
            await new Promise((r) => setTimeout(r, 50));
          }
          if (guarded.budgetExceeded()) break;
          results.push(await runOne(item.c, item.run));
        }
      });
      await Promise.all(workers);
    }

    return { results, budgetExceeded: guarded.budgetExceeded() };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanup();
  }
}
