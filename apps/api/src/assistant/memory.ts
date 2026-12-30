/**
 * "What Sync remembers": the lists, and everything a person may do with their own wishes. It is apart from the rest of
 * the AI, because seeing and erasing must work with the AI switched off, and needs no model and no cage.
 *
 * "Forget" takes a wish out of use at once and erases it a little later, so that the page can offer "Undo". The server
 * holds that wait, not the page: a page that closes must not leave the wish behind. After a restart the erasing at start
 * takes what was left.
 */
import { createHmac } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createErasing, createMarks, createWishes, mayBeKept, type OwnWish, type StoredWish, type TextCipher } from "@sync-stellar/assistant/postgres";
import { createPool } from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import {
  assistantDoneSchema, assistantEmptyBodySchema, assistantMarkCoinBodySchema, assistantMarkDoneSchema, assistantMarkMoveBodySchema,
  assistantMarksSchema, assistantUnderstoodSchema, assistantWishBodySchema, assistantWishChangeBodySchema, assistantWishDoneSchema,
  assistantWishesSchema, GENERAL_BOUNDS, uuidSchema, withinBounds, type AssistantMarkDone, type AssistantMarks, type AssistantUnderstood,
  type AssistantWish, type AssistantWishDone,
} from "@sync-stellar/schemas";
import type { z } from "zod";
import { idempotencyStore } from "../idempotency.ts";
import { shownNames } from "./names.ts";
import type { Server } from "./routes.ts";
import { createStore } from "./store.ts";
import { NOTICE } from "./notice.ts";

/** The page offers "Undo" for ten seconds; this leaves time for the way there. */
const UNDO_MS = 15_000;
const DAY_MS = 24 * 3_600_000;
const LONGEST = 280;

export interface MemoryOptions {
  readonly databaseUrl: string;
  /** Null: private wishes can be listed and forgotten, but not read, added or changed. */
  readonly cipher: TextCipher | null;
  /** Marks a repeated request, so that no plain hash of anybody's words is stored. */
  readonly markKey: Buffer;
  readonly undoMs?: number;
  /** `AI_WISHES`: "What I understood" and "You two differ". Withdrawing a mark works without it. */
  readonly wishes?: boolean;
  /** The server's AI is on. Without it no new mark is read from the chat, and no form is filled from marks. */
  readonly reading?: boolean;
  /** Whether a filled form can be asked for: the operator's `draft_rules`. */
  readonly drafts?: boolean;
  /** A code, never words. */
  readonly report: (code: string) => void;
}

interface Listener {
  readonly userId: string;
  readonly groupId: string | null;
  readonly response: ServerResponse;
  /** Throws when the session or the membership is gone. */
  readonly stillAllowed: () => Promise<void>;
}

const noCipher: TextCipher = {
  seal: () => { throw new Error("AI_TEXT_KEYS is not set"); },
  open: () => { throw new Error("AI_TEXT_KEYS is not set"); },
};

const done = (reason: AssistantWishDone["reason"] = null, id: string | null = null): AssistantWishDone => ({ ok: reason === null, id, reason });
/** Why words are not taken, if they are not. */
const refusedWords = (words: string): AssistantWishDone["reason"] => words.length > LONGEST ? "TOO_LONG" : mayBeKept(words) ? null : "NOT_KEPT";
const full = (error: unknown): AssistantWishDone => {
  if (error instanceof Error && error.message === "too many wishes") return done("TOO_MANY");
  throw error;
};

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = withinBounds(value, GENERAL_BOUNDS) ? schema.safeParse(value) : null;
  if (!parsed?.success) throw new Refusal("REQUEST_INVALID");
  return parsed.data;
}

export function createMemory(options: MemoryOptions) {
  const { report } = options;
  const undoMs = options.undoMs ?? UNDO_MS;
  const pool = createPool(options.databaseUrl, 3);
  // A stuck AI table gives "can't load this now" instead of a request that never ends.
  pool.on("connect", (client) => { void client.query("SET lock_timeout = '2s'").catch(() => {}); });
  const wishes = createWishes(pool, options.cipher ?? noCipher);
  const erasing = createErasing(pool);
  const marks = createMarks(pool);
  const store = createStore(pool);
  const idempotency = idempotencyStore(pool);

  const listeners = new Set<Listener>();
  const later = new Set<Promise<void>>();
  const waiting = new Map<string, { readonly timer: NodeJS.Timeout; readonly erase: () => Promise<void> }>();
  let daily: NodeJS.Timeout | null = null;

  const follow = (code: string, work: () => Promise<unknown>): Promise<void> => {
    const run: Promise<void> = work().then(() => {}, () => report(code)).finally(() => later.delete(run));
    later.add(run);
    return run;
  };

  /**
   * "Read your list again", to the owner's open pages and, when the group can see the change, to the members watching
   * it. No words and no id of a wish.
   */
  const tell = (owner: string | null, groupId: string | null, shared: boolean): void => {
    void follow("NEWS_FAILED", async () => {
      const members = shared && groupId !== null ? await store.activeMembers(groupId) : null;
      const data = `event: memory\ndata: ${JSON.stringify({ groupId })}\n\n`;
      await Promise.all([...listeners]
        .filter((l) => l.userId === owner || (members !== null && l.groupId === groupId && members.has(l.userId)))
        .map(async (l) => {
          try { await l.stillAllowed(); } catch { return; }
          if (!l.response.writableEnded && !l.response.writableNeedDrain) l.response.write(data);
        }));
    });
  };
  /** A member's words may be read differently now: their marks may have gone from other members' pages. */
  const marksChanged = (who: { readonly userId?: string; readonly groupId?: string }): void => {
    if (!options.wishes) return;
    void follow("NEWS_FAILED", async () => {
      const groups = who.groupId !== undefined ? [who.groupId] : await marks.groupsOf(who.userId!);
      for (const groupId of groups) tell(who.userId ?? null, groupId, true);
    });
  };
  const changed = (owner: string, wish: OwnWish): void => tell(owner, wish.groupId, wish.state === "CONFIRMED");

  const views = async (list: readonly StoredWish[]): Promise<AssistantWish[]> => {
    const names = shownNames(await store.people([...new Set(list.map((w) => w.owner))]));
    return list.map((w) => ({
      id: w.id, group: w.groupId === null ? null : { id: w.groupId, name: w.groupName ?? "" },
      owner: { id: w.owner, name: names.get(w.owner) ?? "a member" }, topic: w.topic, words: w.text, state: w.state,
      revision: w.revision, saidAt: w.saidAt.toISOString(), until: w.expiresAt.toISOString(), readable: w.readable,
      unreadableReason: w.unreadableReason,
    }));
  };

  const forgetLater = (userId: string, wishId: string, wish: OwnWish): void => {
    const erase = async (): Promise<void> => {
      clearTimeout(waiting.get(wishId)?.timer);
      waiting.delete(wishId);
      await follow("ERASE_FAILED", () => wishes.erase(userId, wishId));
      changed(userId, wish);
    };
    clearTimeout(waiting.get(wishId)?.timer);
    const timer = setTimeout(() => void erase(), undoMs);
    timer.unref();
    waiting.set(wishId, { timer, erase });
  };

  /**
   * `turnsChanged` tells the open pages of the AI, where there is one, that talks were emptied or stopped.
   */
  const register = (app: FastifyInstance, server: Server, turnsChanged: () => void): void => {
    type Ctx = { userId: string; request: FastifyRequest; params: Record<string, string> };
    const route = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, reply: z.ZodType, run: (ctx: Ctx) => Promise<unknown>) => app.route({
      method, url,
      handler: async (request, response) => {
        const { session } = await server.authenticate(request, response);
        const ctx = { userId: session.user.id, request, params: request.params as Record<string, string> };
        if (method === "GET") return response.send(reply.parse(await run(ctx)));
        const key = request.headers["idempotency-key"];
        if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw new Refusal("IDEMPOTENCY_KEY_REQUIRED");
        const scope = `user:${ctx.userId}`;
        const mark = createHmac("sha256", options.markKey).update(JSON.stringify([method, request.url, request.body ?? null])).digest("hex");
        const claim = await idempotency.claim(scope, key, mark);
        if (!claim.fresh) return response.header("idempotent-replay", "true").send(claim.response);
        let result: unknown;
        try {
          result = reply.parse(await run(ctx));
        } catch (error) {
          // A refusal promises that nothing happened.
          await (error instanceof Refusal ? idempotency.release(scope, key) : idempotency.unknown(scope, key));
          throw error;
        }
        await idempotency.complete(scope, key, result);
        return response.send(result);
      },
    });
    const wishId = (ctx: Ctx): string | null => uuidSchema.safeParse(ctx.params.wishId).data ?? null;

    route("GET", "/v1/assistant/wishes", assistantWishesSchema, async (ctx) => ({ wishes: await views(await wishes.mine(ctx.userId)) }));
    route("GET", "/v1/groups/:id/assistant/wishes", assistantWishesSchema, async (ctx) => {
      const id = uuidSchema.safeParse(ctx.params.id);
      if (!id.success) throw new Refusal("GROUP_NOT_FOUND");
      await server.member(ctx.userId, id.data);
      return { wishes: await views(await wishes.list(ctx.userId, id.data)) };
    });

    route("POST", "/v1/assistant/wishes", assistantWishDoneSchema, async (ctx) => {
      const input = read(assistantWishBodySchema, ctx.request.body);
      if (input.groupId !== null) await server.member(ctx.userId, input.groupId);
      const why = refusedWords(input.words) ?? (input.groupId === null && options.cipher === null ? "UNAVAILABLE" : null);
      if (why) return done(why);
      try {
        const id = await wishes.add(ctx.userId, input);
        if (id === null) return done("NOT_FOUND");
        tell(ctx.userId, input.groupId, true);
        return done(null, id);
      } catch (error) {
        return full(error);
      }
    });

    route("GET", "/v1/assistant/turns/:turnId/understood", assistantUnderstoodSchema, async (ctx): Promise<AssistantUnderstood> => {
      const id = uuidSchema.safeParse(ctx.params.turnId).data;
      const turn = options.wishes && id ? await marks.turn(id) : null;
      // Somebody who may not see the turn reads the same as for a turn with nothing in it.
      if (!turn || turn.groupId === null || (turn.kind !== "GROUP" && turn.asker !== ctx.userId)) return { items: [] };
      try {
        await server.member(ctx.userId, turn.groupId);
      } catch (error) {
        if (error instanceof Refusal) return { items: [] };
        throw error;
      }
      const found = await marks.understood(id!, turn.groupId);
      const names = shownNames(await store.people([...new Set(found.map((w) => w.author))]));
      const kept = await wishes.keptFrom(ctx.userId, found.map((w) => w.messageId));
      return {
        items: found.map((w) => {
          const mine = w.author === ctx.userId;
          return {
            messageId: w.messageId, who: { id: w.author, name: names.get(w.author) ?? "a member" }, mine, words: w.words,
            at: w.at.toISOString(), topic: w.topic, rememberable: mine && refusedWords(w.words) === null, remembered: mine && kept.has(w.messageId),
          };
        }),
      };
    });

    const groupOf = async (ctx: Ctx): Promise<string> => {
      const id = uuidSchema.safeParse(ctx.params.id);
      if (!id.success) throw new Refusal("GROUP_NOT_FOUND");
      await server.member(ctx.userId, id.data);
      return id.data;
    };
    const shortened = (text: string): string => {
      const letters = [...text.replace(/\s+/g, " ").trim()];
      return letters.length <= 300 ? letters.join("") : `${letters.slice(0, 299).join("")}…`;
    };
    route("GET", "/v1/groups/:id/assistant/marks", assistantMarksSchema, async (ctx): Promise<AssistantMarks> => {
      const groupId = await groupOf(ctx);
      if (!options.wishes) return { on: false, cards: [] };
      const found = await marks.view(groupId, options.reading === true);
      if (found.changed) tell(null, groupId, true);
      const names = shownNames(await store.people([...new Set(found.cards.flatMap((c) => c.marks.map((m) => m.userId)))]));
      const standing = options.drafts && options.reading && await store.everythingOn() ? await store.standing(ctx.userId, groupId, NOTICE.version) : null;
      const mayFill = !!standing && standing.allowed && standing.on && standing.consented && standing.own !== "OFF";
      return {
        on: true,
        cards: found.cards.map((card) => ({
          coin: card.coin, agreed: card.agreed, canFill: card.agreed && mayFill,
          marks: card.marks.map((m) => ({
            who: { id: m.userId, name: names.get(m.userId) ?? "a member" }, mine: m.userId === ctx.userId, bps: m.bps, revision: m.revision,
            words: shortened(m.words), saidAt: m.saidAt.toISOString(), movedAt: m.movedAt?.toISOString() ?? null,
          })),
        })),
      };
    });
    const markDone = (reason: AssistantMarkDone["reason"] = null): AssistantMarkDone => ({ ok: reason === null, reason });
    route("PUT", "/v1/groups/:id/assistant/marks", assistantMarkDoneSchema, async (ctx) => {
      const groupId = await groupOf(ctx);
      const { coin, bps, revision } = read(assistantMarkMoveBodySchema, ctx.request.body);
      if (!options.wishes) return markDone("OFF");
      const result = await marks.move(ctx.userId, groupId, coin, bps, revision, options.reading === true);
      if (result !== "DONE") return markDone(result);
      tell(null, groupId, true);
      return markDone();
    });
    // Taking one's own mark back works also with the switch off.
    route("POST", "/v1/groups/:id/assistant/marks/withdraw", assistantMarkDoneSchema, async (ctx) => {
      const groupId = await groupOf(ctx);
      const { coin } = read(assistantMarkCoinBodySchema, ctx.request.body);
      if (!await marks.withdraw(ctx.userId, groupId, coin)) return markDone("NOT_FOUND");
      tell(null, groupId, true);
      return markDone();
    });

    /** The yes to a suggestion, and "still true". */
    route("POST", "/v1/assistant/wishes/:wishId/keep", assistantWishDoneSchema, async (ctx) => {
      read(assistantEmptyBodySchema, ctx.request.body ?? {});
      const id = wishId(ctx);
      if (id === null) return done("NOT_FOUND");
      try {
        if (!await wishes.confirm(ctx.userId, id)) return done("NOT_FOUND");
      } catch (error) {
        return full(error);
      }
      const wish = await wishes.own(ctx.userId, id);
      if (wish) changed(ctx.userId, wish);
      return done(null, id);
    });

    route("PUT", "/v1/assistant/wishes/:wishId", assistantWishDoneSchema, async (ctx) => {
      const { revision, words } = read(assistantWishChangeBodySchema, ctx.request.body);
      const id = wishId(ctx);
      const wish = id === null ? null : await wishes.own(ctx.userId, id);
      if (id === null || !wish) return done("NOT_FOUND");
      const why = refusedWords(words) ?? (wish.groupId === null && options.cipher === null ? "UNAVAILABLE" : null);
      if (why) return done(why);
      if (!await wishes.change(ctx.userId, id, revision, words)) return done(await wishes.own(ctx.userId, id) ? "CHANGED" : "NOT_FOUND");
      changed(ctx.userId, wish);
      return done(null, id);
    });

    route("DELETE", "/v1/assistant/wishes/:wishId", assistantWishDoneSchema, async (ctx) => {
      const id = wishId(ctx);
      const wish = id === null ? null : await wishes.setAside(ctx.userId, id);
      if (id === null || !wish) return done("NOT_FOUND");
      forgetLater(ctx.userId, id, wish);
      changed(ctx.userId, wish);
      return done(null, id);
    });
    route("POST", "/v1/assistant/wishes/:wishId/undo", assistantWishDoneSchema, async (ctx) => {
      read(assistantEmptyBodySchema, ctx.request.body ?? {});
      const id = wishId(ctx);
      if (id === null) return done("NOT_FOUND");
      try {
        const wish = await wishes.restore(ctx.userId, id);
        if (!wish) return done("NOT_FOUND");
        clearTimeout(waiting.get(id)?.timer);
        waiting.delete(id);
        changed(ctx.userId, wish);
        return done(null, id);
      } catch (error) {
        return full(error);
      }
    });

    /** One talk with Sync. */
    route("DELETE", "/v1/assistant/turns/:turnId", assistantDoneSchema, async (ctx) => {
      const id = uuidSchema.safeParse(ctx.params.turnId).data;
      if (id) await erasing.forgetTurn(ctx.userId, id);
      turnsChanged();
      return { ok: true, reason: null, sentence: null };
    });
    /** "Forget everything": every wish and talk, at once. */
    route("DELETE", "/v1/assistant/memory", assistantDoneSchema, async (ctx) => {
      const groups = await wishes.groupsOf(ctx.userId);
      await erasing.forgetEverything(ctx.userId);
      turnsChanged();
      tell(ctx.userId, null, false);
      for (const groupId of groups) tell(ctx.userId, groupId, true);
      return { ok: true, reason: null, sentence: null };
    });
  };

  const leftovers = () => follow("ERASE_FAILED", () => erasing.eraseLeftovers());

  return {
    register,
    /** Whether the screens of `AI_WISHES` are on. */
    wishes: options.wishes === true,
    marksChanged,
    /** An open live stream. */
    watch(response: ServerResponse, userId: string, groupId: string | null, stillAllowed: () => Promise<void>): void {
      if (response.writableEnded) return;
      const listener = { response, userId, groupId, stillAllowed };
      listeners.add(listener);
      response.once("close", () => listeners.delete(listener));
    },
    afterLeft(groupId: string, userId: string): void {
      void follow("ERASE_FAILED", () => erasing.eraseEnded(groupId, userId)).then(() => tell(null, groupId, true));
    },
    afterErased(groupId: string, messageId: string): void {
      void follow("ERASE_FAILED", () => erasing.eraseRemovedMessages(messageId)).then(() => tell(null, groupId, true));
    },
    start(): void {
      void leftovers();
      daily = setInterval(() => void leftovers(), DAY_MS);
      daily.unref();
    },
    async stop(): Promise<void> {
      if (daily) clearInterval(daily);
      // What was asked to be forgotten is not left waiting.
      await Promise.all([...waiting.values()].map((w) => w.erase()));
      while (later.size > 0) await Promise.allSettled([...later]);
      await pool.end();
    },
  };
}
export type Memory = ReturnType<typeof createMemory>;
