/**
 * The AI's routes, registered only where the AI is switched on. Somebody who is not a member reads the same as for a
 * group that does not exist, and acting on a turn that is not yours says "ok" and does nothing.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from "fastify";
import type { z } from "zod";
import type { Access, MadeTurn, Turns, TurnView } from "@sync-stellar/assistant/postgres";
import { REASONS, type ReasonCode } from "@sync-stellar/assistant/shapes";
import { Refusal } from "@sync-stellar/domain";
import {
  assistantAskBodySchema, assistantAskedSchema, assistantCatchUpBodySchema, assistantConsentBodySchema, assistantDoneSchema,
  assistantEmptyBodySchema, assistantGroupBodySchema, assistantHealthSchema, assistantMarkCoinBodySchema, assistantMarkFillSchema, assistantMeBodySchema, assistantPrivateQuerySchema,
  assistantStatusSchema, assistantTurnsQuerySchema, assistantTurnsSchema, GENERAL_BOUNDS, uuidSchema, withinBounds, type AssistantTurn,
} from "@sync-stellar/schemas";
import type { ReadyAnswers } from "./fixed/index.ts";
import type { News, Watched } from "./news.ts";
import type { ToolPort } from "./port.ts";
import { pressedSchema, type Press } from "./press.ts";
import { newLinesSince, notice, NOTICE, ownNotice, OWN_NOTICE } from "./notice.ts";
import type { Runner } from "./runner.ts";
import type { Store } from "./store.ts";

export interface Server {
  /** The session of the request, with the limits of every signed-in call. */
  authenticate(request: FastifyRequest, reply: FastifyReply): Promise<{ readonly session: { readonly user: { readonly id: string } } }>;
  /** Throws unless the person is a member now. */
  member(userId: string, groupId: string): Promise<unknown>;
}

export interface RouteDeps {
  readonly turns: Turns;
  readonly access: Access;
  readonly store: Store;
  readonly runner: Runner;
  readonly news: News;
  readonly ready: ReadyAnswers;
  /** An option of a card, pressed. */
  readonly press: Press;
  /** The turn for a message that was just saved, if it calls Sync. */
  asked(userId: string, groupId: string, messageId: string, text: string): Promise<void>;
  /** A yes or a switch changed: the marks of this person, or of this group, are to be read again. */
  marksChanged(who: { readonly userId?: string; readonly groupId?: string }): void;
  /** A rules form from equal marks, when the operator has both switches on. */
  fill: NonNullable<ToolPort["fill"]> | undefined;
  /** `AI_WISHES` and `draft_rules`. */
  mayFill: boolean;
}

/** Whose limit was met is nobody's business: they all read as one. */
const shownReason = (code: ReasonCode): ReasonCode =>
  code === "BUDGET_PERSON" || code === "BUDGET_GROUP" || code === "BUDGET_NEW_ACCOUNTS" ? "BUDGET_ALL" : code;
const why = (code: ReasonCode | null) => code === null ? { reason: null, sentence: null } : { reason: shownReason(code), sentence: REASONS[shownReason(code)] };
const done = (code: ReasonCode | null = null) => ({ ok: code === null, ...why(code) });

const view = (turn: TurnView): AssistantTurn => ({
  id: turn.id, kind: turn.kind, asker: turn.asker, questionEvent: turn.questionEvent, question: turn.question, state: turn.state,
  ...why(turn.reason), answer: turn.answer, wrong: turn.wrong && { by: turn.wrong.by, at: turn.wrong.at.toISOString() },
  createdAt: turn.createdAt.toISOString(),
});

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = withinBounds(value, GENERAL_BOUNDS) ? schema.safeParse(value) : null;
  if (!parsed?.success) throw new Refusal("REQUEST_INVALID");
  return parsed.data;
}

export function registerRoutes(app: FastifyInstance, server: Server, deps: RouteDeps): void {
  const { turns, access, store, runner, news } = deps;
  type Ctx = { userId: string; request: FastifyRequest; params: Record<string, string>; key: string };

  const route = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, reply: z.ZodType, run: (ctx: Ctx) => Promise<unknown>,
    options: RouteShorthandOptions = {}) => app.route({
    ...options, method, url,
    handler: async (request, response) => {
      const { session } = await server.authenticate(request, response);
      const key = request.headers["idempotency-key"];
      if (method !== "GET" && (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key))) throw new Refusal("IDEMPOTENCY_KEY_REQUIRED");
      return response.send(reply.parse(await run({
        userId: session.user.id, request, params: request.params as Record<string, string>, key: typeof key === "string" ? key : "",
      })));
    },
  });

  const group = async (ctx: Ctx): Promise<string> => {
    const id = uuidSchema.safeParse(ctx.params.id);
    if (!id.success) throw new Refusal("GROUP_NOT_FOUND");
    await server.member(ctx.userId, id.data);
    return id.data;
  };
  const turnId = (ctx: Ctx): string | null => uuidSchema.safeParse(ctx.params.turnId).data ?? null;

  const unavailable = async (): Promise<ReasonCode | null> => runner.off() ?? (await store.everythingOn() ? null : "AI_OFF");
  const status = async (userId: string, groupId: string | null) => {
    const off = await unavailable();
    const standing = await store.standing(userId, groupId, NOTICE.version);
    const consentedOlder = !standing.consented && standing.olderVersion !== null;
    return {
      available: off === null, ...why(off), me: { on: standing.me, switch: standing.own }, notice: notice(), ownNotice: ownNotice(),
      group: groupId === null ? null : {
        allowed: standing.allowed, on: standing.on, consented: standing.consented,
        consentedOlder, newLines: consentedOlder ? newLinesSince(standing.olderVersion) : [],
      },
    };
  };

  /** Why nothing was taken, as far as the asker may know. */
  const whyNot = async (userId: string, groupId: string | null): Promise<ReasonCode> => {
    const standing = await store.standing(userId, groupId, NOTICE.version);
    if (!standing.me) return "AI_OFF";
    if (groupId !== null && !standing.allowed) return "GROUP_NOT_ALLOWED";
    return groupId !== null && !standing.on ? "GROUP_OFF" : "NOT_TAKEN";
  };
  const ask = async (userId: string, kind: "PRIVATE" | "CATCH_UP", groupId: string | null, make: () => Promise<MadeTurn | null>) => {
    const off = await unavailable();
    if (off !== null) return { turn: null, ...why(off) };
    const made = await make();
    if (!made) return { turn: null, ...why(await whyNot(userId, groupId)) };
    news.watch({ id: made.id, kind, groupId, asker: userId } satisfies Watched);
    void news.refresh();
    runner.kick();
    return { turn: { id: made.id, state: made.state }, ...why(made.reason) };
  };

  route("GET", "/v1/assistant", assistantStatusSchema, (ctx) => status(ctx.userId, null));
  route("GET", "/v1/groups/:id/assistant", assistantStatusSchema, async (ctx) => status(ctx.userId, await group(ctx)));

  route("PUT", "/v1/assistant/me", assistantDoneSchema, async (ctx) => {
    const body = read(assistantMeBodySchema, ctx.request.body);
    if (body.on && body.noticeVersion !== OWN_NOTICE.version) return done("NOT_TAKEN");
    await access.setPerson(ctx.userId, body.on, body.on ? body.noticeVersion! : null);
    deps.marksChanged({ userId: ctx.userId });
    void news.refresh();
    return done();
  });
  route("PUT", "/v1/groups/:id/assistant", assistantDoneSchema, async (ctx) => {
    const groupId = await group(ctx);
    const body = read(assistantGroupBodySchema, ctx.request.body);
    const set = await access.setGroup(ctx.userId, groupId, body.on);
    deps.marksChanged({ groupId });
    void news.refresh();
    return done(set ? null : "NOT_TAKEN");
  });
  route("PUT", "/v1/groups/:id/assistant/consent", assistantDoneSchema, async (ctx) => {
    const groupId = await group(ctx);
    const body = read(assistantConsentBodySchema, ctx.request.body);
    if (body.noticeVersion !== NOTICE.version || !await access.giveConsent(ctx.userId, groupId, body.noticeVersion, body.messageId)) return done("NOT_TAKEN");
    // The yes is kept, but nothing of theirs is read while their own switch is off, and the page has to say so.
    if ((await store.standing(ctx.userId, groupId, NOTICE.version)).own === "OFF") return done("OWN_SWITCH_OFF");
    if (body.messageId !== null) {
      const message = (await store.messages([body.messageId])).get(body.messageId);
      if (message) await deps.asked(ctx.userId, groupId, body.messageId, message.text);
    }
    return done();
  });
  // No membership is asked for: somebody who has left may still take their yes back.
  route("DELETE", "/v1/groups/:id/assistant/consent", assistantDoneSchema, async (ctx) => {
    const groupId = uuidSchema.safeParse(ctx.params.id);
    if (groupId.success) {
      await access.withdrawConsent(ctx.userId, groupId.data);
      deps.marksChanged({ userId: ctx.userId });
    }
    void news.refresh();
    return done();
  });

  route("POST", "/v1/assistant/turns", assistantAskedSchema, async (ctx) => {
    const { groupId, question } = read(assistantAskBodySchema, ctx.request.body);
    if (groupId !== null) await server.member(ctx.userId, groupId);
    const first = await deps.ready.first({ asker: ctx.userId, groupId, messageId: null, clientKey: ctx.key, text: question });
    const own = first.made && { turn: { id: first.made.id, state: first.made.state }, ...why(first.why) };
    // Words of distress never go on to the AI, also when the answer could not be saved.
    if (!first.model && (own || first.why === null)) return own ?? { turn: null, ...why("NOT_TAKEN") };
    const taken = await ask(ctx.userId, "PRIVATE", groupId, () => turns.askPrivately({ userId: ctx.userId, groupId, clientKey: ctx.key, question }));
    return taken.turn === null && own ? own : taken;
  });
  route("POST", "/v1/groups/:id/assistant/catch-up", assistantAskedSchema, async (ctx) => {
    const groupId = await group(ctx);
    const { window } = read(assistantCatchUpBodySchema, ctx.request.body);
    return ask(ctx.userId, "CATCH_UP", groupId, () => turns.catchMeUp({ userId: ctx.userId, groupId, clientKey: ctx.key, window }));
  });
  route("POST", "/v1/assistant/turns/:turnId/stop", assistantDoneSchema, async (ctx) => {
    read(assistantEmptyBodySchema, ctx.request.body ?? {});
    const id = turnId(ctx);
    if (id) await turns.cancel(ctx.userId, id);
    void news.refresh();
    return done();
  });
  route("POST", "/v1/assistant/turns/:turnId/wrong", assistantDoneSchema, async (ctx) => {
    read(assistantEmptyBodySchema, ctx.request.body ?? {});
    const id = turnId(ctx);
    if (id) await turns.markWrong(ctx.userId, id);
    return done();
  });

  // Fills a form for the person who presses; nothing is proposed, signed or sent.
  route("POST", "/v1/groups/:id/assistant/marks/fill", assistantMarkFillSchema, async (ctx) => {
    const groupId = await group(ctx);
    const { coin } = read(assistantMarkCoinBodySchema, ctx.request.body);
    if (!deps.fill || await unavailable() !== null) return { ref: null, reason: "OFF" };
    return deps.fill(ctx.userId, groupId, coin, deps.mayFill);
  });

  // The two references in the path are all a press says. It hands back what a form is filled with, and writes nothing.
  route("POST", "/v1/assistant/turns/:turnId/options/:option", pressedSchema, async (ctx) => {
    read(assistantEmptyBodySchema, ctx.request.body ?? {});
    return deps.press(ctx.userId, turnId(ctx), ctx.params.option ?? "");
  });

  route("GET", "/v1/groups/:id/assistant/turns", assistantTurnsSchema, async (ctx) => {
    const groupId = await group(ctx);
    const ids = read(assistantTurnsQuerySchema, ctx.request.query).messages.split(",").filter(Boolean);
    if (ids.length > 50 || !ids.every((id) => uuidSchema.safeParse(id).success)) throw new Refusal("REQUEST_INVALID", { field: "messages" });
    return { turns: (await turns.forMessages(ctx.userId, groupId, ids)).map(view) };
  });
  route("GET", "/v1/assistant/turns", assistantTurnsSchema, async (ctx) => {
    const { groupId } = read(assistantPrivateQuerySchema, ctx.request.query);
    if (groupId !== undefined) await server.member(ctx.userId, groupId);
    return { turns: (await turns.privateTurns(ctx.userId, groupId ?? null)).map(view) };
  });

  /** For whoever watches the server, so without a session: no id, no text, nothing about money, which private questions move. */
  app.get("/v1/assistant/health", async (_request, reply) => {
    try {
      const off = await unavailable();
      return reply.send(assistantHealthSchema.parse({ on: off === null, reason: off, ...await store.waiting(false) }));
    } catch {
      return reply.send(assistantHealthSchema.parse({ on: false, reason: "READ_UNAVAILABLE", waiting: 0, oldestSeconds: 0 }));
    }
  });
}
