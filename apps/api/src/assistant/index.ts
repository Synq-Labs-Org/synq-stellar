/** Sync's AI inside the API: what the server and the process hand it, and nothing more. */
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import {
  createAccess, createBudget, createErasing, createReads, createTurns, type TextCipher,
} from "@sync-stellar/assistant/postgres";
import { mentions } from "@sync-stellar/assistant/shapes";
import { openCage, type Cage } from "@sync-stellar/cage";
import { createPool } from "@sync-stellar/conversation";
import type { AssistantSettings } from "./config.ts";
import { registerDraftRoutes } from "./drafts/routes.ts";
import { createReady } from "./fixed/index.ts";
import { createNews } from "./news.ts";
import { createPress } from "./press.ts";
import { noTools, type ToolPort } from "./port.ts";
import { registerRoutes, type Server } from "./routes.ts";
import { createRunner, TIMING, type Timing } from "./runner.ts";
import { createStore } from "./store.ts";
import type { Point } from "./turn.ts";

/** The whole worker in one file. Until it has been built the cage cannot be opened and the AI stays off. */
const WORKER = fileURLToPath(new URL("../../../../workers/research/dist/worker.mjs", import.meta.url));
/** What a message has to mention to be a question for Sync. */
const CALLS = "sync";

export interface AssistantOptions {
  readonly settings: AssistantSettings;
  readonly tools?: ToolPort;
  readonly bundle?: string;
  readonly openCage?: () => Promise<Cage>;
  readonly timing?: Partial<Timing>;
  readonly checkpoint?: (point: Point) => void | Promise<void>;
  /** A code and perhaps a turn's id, never words. */
  readonly report: (code: string, turnId?: string) => void;
}

const noCipher: TextCipher = {
  seal: () => { throw new Error("AI_TEXT_KEYS is not set"); },
  open: () => { throw new Error("AI_TEXT_KEYS is not set"); },
};

export function createAssistant(options: AssistantOptions) {
  const { settings, report } = options;
  // Pools of its own, so that an AI table that is stuck never uses up the connections of chat and money.
  const pool = createPool(settings.databaseUrl, 4);
  const readPool = createPool(settings.readDatabaseUrl ?? settings.databaseUrl, 3);
  const cipher = settings.cipher ?? noCipher;
  const turns = createTurns(pool, cipher);
  const access = createAccess(pool);
  const erasing = createErasing(pool);
  const store = createStore(pool);
  const news = createNews(store);
  const setUp = settings.readDatabaseUrl !== null && settings.cipher !== null;
  const tools = options.tools ?? noTools;
  const ready = createReady({ turns, store, news, tools, off: () => runner.off(), report });
  const press = createPress({ turns, store, tools, lookups: settings.lookups });
  const runner = createRunner({
    ended: ready.after,
    reads: createReads(readPool, cipher), turns, budget: createBudget(pool), store, erasing, news,
    claude: setUp ? settings.claude : null,
    tools, bundle: options.bundle ?? WORKER, openCage: options.openCage ?? openCage, lookups: settings.lookups,
    owner: settings.owner, cages: settings.cages, timing: { ...TIMING, ...options.timing }, report,
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
  });

  /** Work that follows a reply. Its failure is only reported: what it follows has already happened. */
  const later = new Set<Promise<void>>();
  let stopped = false;
  const follow = (code: string, work: () => Promise<unknown>): Promise<void> => {
    const done: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve)).then(work)
      .then(() => {}, () => report(code)).finally(() => later.delete(done));
    later.add(done);
    return done;
  };

  const asked = async (userId: string, groupId: string, messageId: string, text: string): Promise<void> => {
    if (!mentions(text).some((mention) => mention.username === CALLS)) return;
    await follow("TURN_NOT_MADE", async () => {
      const first = await ready.first({ asker: userId, groupId, messageId, clientKey: messageId, text });
      if (!first.model || runner.off() !== null) return;
      // The asker has no reply to wait for: a question lost to a busy database would stay unanswered without a word.
      const make = () => turns.forMessage({ userId, groupId, messageId });
      let made = await make().catch(() => "BUSY" as const);
      for (const ms of [250, 1_000, 3_000]) {
        if (made !== "BUSY" || stopped) break;
        await new Promise((done) => setTimeout(done, ms));
        made = await make().catch(() => "BUSY" as const);
      }
      if (made === "BUSY") throw new Error("busy");
      if (!made) return;
      news.watch({ id: made.id, kind: "GROUP", groupId, asker: userId });
      void news.refresh();
      runner.kick();
    });
  };

  return {
    register: (app: FastifyInstance, server: Server, marksChanged: (who: { readonly userId?: string; readonly groupId?: string }) => void = () => {}): void => {
      registerRoutes(app, server, {
        turns, access, store, runner, news, ready, press, asked, marksChanged, fill: tools.fill?.bind(tools),
        mayFill: settings.lookups?.cards.wishes === true && settings.lookups.drafts?.rules === true,
      });
      registerDraftRoutes(app, server, tools, { cipher, drafts: settings.lookups?.drafts });
    },
    /** After turns were emptied or stopped from outside this folder's routes. */
    turnsChanged: (): void => { void news.refresh(); },
    /** An open live stream. */
    watch: (response: ServerResponse, userId: string, groupId: string | null, stillAllowed: () => Promise<void>): void =>
      news.listen({ response, userId, groupId, stillAllowed }),
    /** Returns at once: the message has been saved and is answered without waiting for Sync. */
    afterMessage: (userId: string, groupId: string, messageId: string, text: string): void => { void asked(userId, groupId, messageId, text); },
    afterLeft: (groupId: string, userId: string): void => { void follow("ERASE_FAILED", () => erasing.eraseEnded(groupId, userId)); },
    afterErased: (messageId: string): void => { void follow("ERASE_FAILED", () => erasing.eraseRemovedMessages(messageId)); },
    start: runner.start,
    async stop(): Promise<void> {
      stopped = true;
      await runner.stop();
      await Promise.allSettled([...later]);
      await news.refresh();
      await Promise.all([pool.end(), readPool.end()]);
    },
  };
}
export type Assistant = ReturnType<typeof createAssistant>;
