/**
 * One claimed turn from the pack to the end. Our code holds the list of messages; the caged process can only ask for
 * the next request with exactly that list, ask for a tool Claude itself called, or say it is done. What is shown is
 * made from Claude's own reply, never from anything the caged process wrote.
 */
import { isDeepStrictEqual } from "node:util";
import {
  ANSWER_LIMITS, book, CAGE_LIMITS, largestRequest, MONEY_LIMITS, createCageReader, encodeFrame, isRecord, parseToolCall, refused, toolPlace, TURN_LIMITS,
  type Card, type FactRef, type FromCage, type LookRecord, type Lookups, type Message, type Outcome, type ReasonCode, type ShownAnswer, type ToolPlace, type ToolResult, type TurnKind,
} from "@sync-stellar/assistant/shapes";
import { openingMessages, type Pack } from "@sync-stellar/assistant/pack";
import { checkAnswer, showAnswer, type CheckInput, type ShowLookup } from "@sync-stellar/assistant/check";
import type { Budget, ClaimedTurn, Reads, Turns } from "@sync-stellar/assistant/postgres";
import { CageError, DEFAULT_LIMITS, type Cage, type Step } from "@sync-stellar/cage";
import { asksAdvice } from "./advice.ts";
import { gather, type Gathered } from "./context.ts";
import { shownNames } from "./names.ts";
import type { ToolPort, ToolTurn } from "./port.ts";
import type { Block, ClaudeCall, StopReason } from "./request.ts";
import { repairWords } from "./rules.ts";
import type { Store } from "./store.ts";
import { callToolWithLooks } from "./tool-call.ts";

/** The points a test can stop at, in the order a turn passes them. */
export type Point = "CLAIMED" | "PACKED" | "RESERVED" | "SENT" | "SETTLED" | "TOOL_RUN" | "ANSWERED";

export interface TurnDeps {
  readonly reads: Reads;
  readonly turns: Turns;
  readonly budget: Budget;
  readonly store: Store;
  readonly claude: ClaudeCall;
  readonly tools: ToolPort;
  readonly cage: Cage;
  readonly bundle: string;
  readonly lookups?: Lookups | undefined;
  readonly checkpoint?: (point: Point) => void | Promise<void>;
  /** A code and perhaps a turn's id, never words. */
  readonly report: (code: string, turnId?: string) => void;
}

const SLOT_PATTERN_REFS = /\bf_[a-z]+_[a-z]+\b/g;
/** Why the model gave no answer while the turn's own cards may still be shown: none of these is a no to reading. */
const CARDS_STAND: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  "MODEL_BUSY", "MODEL_LOST", "MODEL_LIMIT", "MODEL_REFUSED", "TIMED_OUT", "TURN_LIMIT", "CUT_OFF", "ANSWER_REFUSED", "REQUEST_REFUSED",
  "WORKER_FAILED", "TOOL_UNKNOWN", "TOOL_INPUT", "BUDGET_PERSON", "BUDGET_GROUP", "BUDGET_ALL", "BUDGET_MONTH", "BUDGET_NEW_ACCOUNTS",
]);
/** Kept back from the model once a turn has a card, so that it can still be saved. */
const SAVE_MS = 1_500;
/** Whose limit was met is nobody's business. */
const unnamed = (why: ReasonCode): ReasonCode => (why.startsWith("BUDGET_") && why !== "BUDGET_MONTH" ? "BUDGET_ALL" : why);

/** Aborted with this when the API stops. */
export const STOPPING = "STOPPING";

const stateOf = (code: ReasonCode) =>
  code.startsWith("BUDGET_") || code === "MODEL_REFUSED" ? "REFUSED" as const
    : code === "STOPPED" || code === "AI_OFF" || code === "GROUP_OFF" ? "STOPPED" as const : "FAILED" as const;

const STOPPED_BY: Partial<Record<StopReason, ReasonCode>> = {
  refusal: "MODEL_REFUSED", max_tokens: "CUT_OFF", model_context_window_exceeded: "CUT_OFF", schema_enforcement_failed: "ANSWER_REFUSED",
};

type Asked = { readonly ok: true; readonly content: Block[]; readonly stopReason: "end_turn" | "tool_use" } | { readonly ok: false; readonly code: ReasonCode };
type ToolUse = Extract<Block, { type: "tool_use" }>;

const textOf = (content: readonly Block[]): string => content.findLast((b) => b.type === "text")?.text ?? "";

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
});

export async function runTurn(deps: TurnDeps, claimed: ClaimedTurn, stopping: AbortSignal): Promise<void> {
  const fail = async (code: ReasonCode) => { await deps.turns.fail(claimed.id, stateOf(code), code); };
  try {
    await deps.checkpoint?.("CLAIMED");
    const open = await deps.reads.openTurn(claimed.id);
    if (!open || claimed.kind === "UNDERSTAND") return await fail("STOPPED");
    const gathered = await gather(deps, claimed, roomFor(deps, claimed.kind, claimed.groupId !== null));
    if (!gathered) return await fail("SOURCE_GONE");
    if (!gathered.packed.ok) return await fail(gathered.packed.code);
    await deps.checkpoint?.("PACKED");
    await converse(deps, claimed, claimed.kind, gathered, gathered.packed.pack, stopping);
  } catch {
    deps.report("TURN_FAILED", claimed.id);
    await fail(stopping.aborted ? "INTERRUPTED" : "CONTEXT_FAILED").catch(() => deps.report("TURN_NOT_ENDED", claimed.id));
  }
}

const placeOf = (kind: Exclude<TurnKind, "UNDERSTAND">, aboutGroup: boolean): ToolPlace => toolPlace(kind === "PRIVATE" ? { kind, aboutGroup }
  : kind === "CATCH_UP" ? { kind, window: "LAST_200" } : { kind });

/** The bytes of a request with this list, and of the rules and tools alone. */
const sizes = (deps: TurnDeps, kind: Exclude<TurnKind, "UNDERSTAND">, place: ToolPlace, messages: readonly Message[]) => ({
  sent: Buffer.byteLength(deps.claude.body({ kind, place, messages })),
  standing: Buffer.byteLength(deps.claude.body({ kind, place, messages: [] })),
});

/**
 * Whether a first request with this list leaves a quarter of the question's money for going on: a look-up or a repair.
 * What does not fit is cut from the pack before anything is held.
 */
const roomFor = (deps: TurnDeps, kind: Exclude<TurnKind, "UNDERSTAND">, aboutGroup: boolean) => (messages: readonly Message[]): boolean => {
  const { sent, standing } = sizes(deps, kind, placeOf(kind, aboutGroup), messages);
  return sent <= largestRequest("TALK", standing, MONEY_LIMITS.QUESTION / 4n);
};

async function converse(deps: TurnDeps, claimed: ClaimedTurn, kind: Exclude<TurnKind, "UNDERSTAND">, gathered: Gathered, pack: Pack, stopping: AbortSignal): Promise<void> {
  const limits = TURN_LIMITS[kind];
  const startedAt = Date.now();
  const timeLeft = () => Math.min(claimed.deadlineAt.getTime() - Date.now(), limits.timeMs - (Date.now() - startedAt));
  const ended = AbortSignal.any([stopping, AbortSignal.timeout(Math.max(1, timeLeft()))]);
  const interrupted = (): ReasonCode => (stopping.aborted ? "INTERRUPTED" : "TIMED_OUT");
  const place = placeOf(kind, claimed.groupId !== null);
  /** What the question's requests have been booked at. */
  let spent = 0n;

  const record: Message[] = openingMessages(pack);
  const toolTurn: Omit<ToolTurn, "signal"> & { readonly looks: LookRecord[]; readonly cards: Map<string, Card> } = {
    id: claimed.id, kind, place, groupId: claimed.groupId, asker: claimed.asker, question: gathered.question,
    names: pack.names, clean: pack.clean, reads: deps.reads, searched: [], passages: new Map(), looks: [], cards: new Map(), lookups: deps.lookups,
    ahead: new Map(),
  };
  let requests = 0;
  let toolCalls = 0;
  let retried = false;
  /** Claude's tool calls of its last reply, and the results so far. */
  let uses: ToolUse[] = [];
  const results = new Map<string, ToolResult>();
  /** The words of the reply that ended Claude's turn. */
  let final: string | null = null;

  /** Sends the record as it stands. Order: size, reserve, last look, send, book. */
  const ask = async (): Promise<Asked> => {
    for (;;) {
      if (requests >= limits.requests) return { ok: false, code: "TURN_LIMIT" };
      if (ended.aborted || timeLeft() <= 0) return { ok: false, code: interrupted() };
      if (Buffer.byteLength(JSON.stringify(record)) > limits.requestBytes) return { ok: false, code: "TURN_LIMIT" };
      const body = deps.claude.body({ kind, place, messages: record });
      const sentBytes = Buffer.byteLength(body);
      const held = await deps.budget.reserve(claimed.id, sentBytes, sizes(deps, kind, place, []).standing);
      if (!held.ok) return { ok: false, code: held.code };
      await deps.checkpoint?.("RESERVED");
      const may = await deps.store.mayStillSend(claimed.id);
      if (may !== "YES" || ended.aborted) {
        await deps.budget.settle(held.callId, { kind: "NOTHING_SENT" });
        return { ok: false, code: may === "YES" ? interrupted() : may };
      }
      // Only once the turn is going ahead: its budget held and everything still allowed.
      if (requests === 0) deps.tools.ahead?.(toolTurn);
      requests++;
      const sending = deps.claude.send(body, toolTurn.cards.size === 0 ? ended : AbortSignal.any([ended, AbortSignal.timeout(Math.max(1, timeLeft() - SAVE_MS))]));
      await deps.checkpoint?.("SENT");
      const reply = await sending;
      const outcome: Outcome = reply.cost === "NOTHING" ? { kind: "NOTHING_SENT" }
        : reply.cost === "UNKNOWN" ? { kind: "NO_COUNTS", sentBytes } : { kind: "COUNTED", usage: reply.cost };
      spent += book("TALK", outcome).spent;
      await deps.budget.settle(held.callId, outcome, reply.ok ? reply.stopReason : null);
      await deps.checkpoint?.("SETTLED");
      if (reply.ok) {
        const { stopReason, content } = reply;
        if (stopReason !== "end_turn" && stopReason !== "tool_use") return { ok: false, code: STOPPED_BY[stopReason] ?? "REQUEST_REFUSED" };
        return { ok: true, content, stopReason };
      }
      // So that an operator can tell a wrong key from a limit.
      if (reply.status !== undefined) deps.report(reply.detail ? `CLAUDE_${reply.status} ${reply.detail}` : `CLAUDE_${reply.status}`);
      else if (reply.detail !== undefined) deps.report(`CLAUDE_REPLY ${reply.detail}`);
      if (ended.aborted) return { ok: false, code: interrupted() };
      if (reply.retryInMs === null || retried || reply.retryInMs >= timeLeft()) return { ok: false, code: reply.code };
      retried = true;
      await pause(reply.retryInMs, ended);
    }
  };

  let problem: ReasonCode | null = null;
  let answered = false;
  const refuse = (code: ReasonCode): Step => {
    problem ??= code;
    return { end: true };
  };

  /** Puts Claude's reply on the record, with the tool calls in it. */
  const take = (reply: Extract<Asked, { ok: true }>): boolean => {
    uses = reply.content.filter((block): block is ToolUse => block.type === "tool_use");
    if ((reply.stopReason === "tool_use") !== (uses.length > 0) || new Set(uses.map((u) => u.id)).size !== uses.length) return false;
    results.clear();
    record.push({ role: "assistant", content: reply.content });
    return true;
  };

  const call = async (frame: Extract<FromCage, { type: "call" }>): Promise<Step> => {
    const last = record.at(-1)!;
    // A list that ends in Claude's words has nothing for it to answer.
    if (last.role !== "user" || final !== null || !isRecord(frame.messages, record)) return refuse("REQUEST_REFUSED");
    const reply = await ask();
    if (!reply.ok) return refuse(reply.code);
    if (!take(reply)) return refuse("REQUEST_REFUSED");
    if (reply.stopReason === "end_turn") final = textOf(reply.content);
    return { send: encodeFrame({ type: "reply", id: frame.id, content: reply.content, stopReason: reply.stopReason }).trimEnd() };
  };

  const resultsBlock = (given: readonly (readonly [string, ToolResult])[]): Message =>
    ({ role: "user", content: given.map(([id, result]) => ({ type: "tool_result" as const, tool_use_id: id, content: JSON.stringify(result) })) });

  /** Whole messages are left out, from the end, until the next request can still be paid for. */
  const fitted = (result: ToolResult, id: string): ToolResult => {
    let cut = result;
    while (cut.ok && cut.messages.length > 0) {
      const { sent, standing } = sizes(deps, kind, place, [...record, resultsBlock([...results, [id, cut]])]);
      if (sent <= largestRequest("TALK", standing, spent)) break;
      cut = { ...cut, messages: cut.messages.slice(0, -1), more: true };
    }
    return cut;
  };

  const tool = async (frame: Extract<FromCage, { type: "tool" }>): Promise<Step> => {
    const use = uses.find((u) => !results.has(u.id) && u.name === frame.name && isDeepStrictEqual(u.input, frame.input));
    if (!use) return refuse("REQUEST_REFUSED");
    const parsed = parseToolCall(place, frame.name, frame.input, deps.lookups?.cards);
    // `context` is already in the opening messages; a model that calls it again gets a refusal and the turn goes on.
    if (!parsed.ok && frame.name !== "context" && parsed.code !== "TOOL_INPUT") return refuse(parsed.code);
    if (++toolCalls > limits.toolCalls) return refuse("TURN_LIMIT");
    const ran = parsed.ok
      ? await callToolWithLooks(deps.tools, toolTurn, parsed.call, Math.min(limits.toolTimeMs, timeLeft()), ended)
      : { result: refused(parsed.code), looks: [] };
    const result = fitted(ran.result, use.id);
    if (result.ok && ran.result.ok && result.messages.length < ran.result.messages.length) {
      for (const entry of ran.looks) {
        const idx = toolTurn.looks.indexOf(entry);
        if (idx !== -1) toolTurn.looks[idx] = { ...entry, status: "CUT", span: "LIMITED" };
      }
    }
    results.set(use.id, result);
    await deps.checkpoint?.("TOOL_RUN");
    if (results.size === uses.length) {
      record.push(resultsBlock(uses.map((u) => [u.id, results.get(u.id)!] as const)));
    }
    return { send: encodeFrame({ type: "tool_result", id: frame.id, result }).trimEnd() };
  };

  const reader = createCageReader(kind, startedAt);
  const onLine = async (line: string): Promise<Step> => {
    try {
      if (problem !== null) return { end: true };
      if (ended.aborted) return refuse(interrupted());
      const read = reader.push(Buffer.from(`${line}\n`), Date.now());
      if (!read.ok) return refuse(read.failure === "TOO_LONG_RUNNING" ? "TIMED_OUT" : "REQUEST_REFUSED");
      const frame = read.frames[0];
      if (!frame) return undefined;
      switch (frame.type) {
        case "call": return await call(frame);
        case "tool": return await tool(frame);
        case "failed": return refuse(frame.code === "LIMIT" ? "TURN_LIMIT" : "WORKER_FAILED");
        case "answer":
          if (final === null) return refuse("REQUEST_REFUSED");
          // The end comes after the process is gone, so that a second answer can still refuse the turn.
          answered = true;
          return { send: encodeFrame({ type: "stop" }).trimEnd() };
      }
    } catch {
      deps.report("TURN_STEP_FAILED", claimed.id);
      return refuse(ended.aborted ? interrupted() : "CONTEXT_FAILED");
    }
  };

  const wallMs = Math.floor(timeLeft());
  if (wallMs < 100) return void await deps.turns.fail(claimed.id, "FAILED", "TIMED_OUT");
  try {
    await deps.cage.run(
      { bundle: deps.bundle, first: encodeFrame({ type: "begin", kind, messages: record }).trimEnd(), onLine },
      { ...DEFAULT_LIMITS, wallMs, maxLineBytes: CAGE_LIMITS.lineBytes, maxLines: CAGE_LIMITS.lines, maxTotalBytes: CAGE_LIMITS.totalBytes });
  } catch (error) {
    // A worker that was told to stop and left is not a failure.
    if (!(answered && error instanceof CageError && error.code === "DIED")) {
      problem ??= error instanceof CageError && error.code === "TIME" ? "TIMED_OUT" : "WORKER_FAILED";
    }
  }
  if (problem === null && !answered) problem = "WORKER_FAILED";
  if (problem !== null) {
    if (toolTurn.cards.size === 0 || !CARDS_STAND.has(problem)) return void await deps.turns.fail(claimed.id, stateOf(problem), problem);
    // The model gave no answer; what our code looked up stands without it.
    const alone = await cardsAlone(deps, pack, toolTurn, claimed.groupId, unnamed(problem), gathered.catchUp);
    if (!alone) return void await deps.turns.fail(claimed.id, stateOf(problem), problem);
    return void await deps.turns.finish(claimed.id, alone);
  }
  await deps.checkpoint?.("ANSWERED");

  const now = new Date().toISOString();
  /** What was read up to now, for the check and for showing. */
  const readSoFar = async (): Promise<{ found: ShowLookup; context: CheckInput }> => {
    const found = await lookup(deps.store, pack, toolTurn.passages, claimed.groupId, toolTurn.looks, toolTurn.cards);
    const messageTexts = new Map<string, string>();
    for (const ref of pack.names.messages.keys()) {
      const message = found.message(ref);
      if (message) messageTexts.set(ref, message.text);
    }
    return {
      found,
      context: {
        ...pack.names.checkContext(kind, claimed.asker),
        messageTexts,
        groupId: claimed.groupId,
        now,
        looks: toolTurn.looks,
        cards: toolTurn.cards,
      },
    };
  };
  let { found: initialLookup, context } = await readSoFar();
  const check = () => {
    let raw: unknown = null;
    try { raw = JSON.parse(final!); } catch { /* not the shape: the check says so */ }
    return checkAnswer(raw, context);
  };
  let checked = check();
  if (!checked.ok) {
    // One repair, inside the limit of requests. Claude is told the codes and what they mean, and nothing else.
    record.push({ role: "user", content: [{ type: "text", text: repairWords(checked.failures) }] });
    let reply = await ask();
    // The look-up it left out before: run and refused as ever, inside the same limits, and then one last answer.
    if (reply.ok && reply.stopReason === "tool_use" && take(reply)) {
      for (const [id, use] of uses.entries()) if (problem === null) await tool({ type: "tool", id, name: use.name, input: use.input });
      if (problem === null) reply = await ask();
      ({ found: initialLookup, context } = await readSoFar());
    }
    if (reply.ok && reply.stopReason === "end_turn") {
      final = textOf(reply.content);
      checked = check();
    } else if (!reply.ok && (reply.code === "STOPPED" || reply.code === "SOURCE_GONE" || reply.code === "INTERRUPTED")) {
      return void await deps.turns.fail(claimed.id, stateOf(reply.code), reply.code);
    }
  }

  const shown = checked.ok
    ? showAnswer({
      answer: checked.answer, now, catchUp: gathered.catchUp, reason: null,
      searched: toolTurn.searched,
      closing: asksAdvice(gathered.question) ? "NO_ADVICE" : null,
    }, initialLookup)
    : await factsAlone(deps, pack, toolTurn, claimed.groupId, final, context, checked.failures.every((f) => f.code === "LANGUAGE") ? "LANGUAGE" : "ANSWER_REFUSED", gathered.catchUp);
  if (!shown) return void await deps.turns.fail(claimed.id, "FAILED", "SOURCE_GONE");
  // Refuses, inside one transaction, an answer whose turn has ended or whose sources may no longer be read.
  await deps.turns.finish(claimed.id, shown);
}

/** No word of the model: only why there is no answer. */
export const readyAnswer = (reason: ReasonCode, catchUp: ShownAnswer["catchUp"]): ShownAnswer => ({
  outcome: "CANNOT_ANSWER", ask: "NOTHING", reason, blocks: [], unknown: [], buttons: [], searched: [], catchUp, closing: null, noAi: true,
});

/** A refused answer leaves the figures it pointed at, each printed by our code. None of the model's words. */
async function factsAlone(
  deps: TurnDeps, pack: Pack, toolTurn: ToolRecord, groupId: string | null, final: string | null, context: CheckInput,
  reason: "LANGUAGE" | "ANSWER_REFUSED", catchUp: ShownAnswer["catchUp"],
): Promise<ShownAnswer> {
  const named = new Set<FactRef>();
  for (const ref of final?.match(SLOT_PATTERN_REFS) ?? []) if (context.facts.has(ref)) named.add(ref as FactRef);
  const alone = toolTurn.cards.size === 0 ? null : await cardsAlone(deps, pack, toolTurn, groupId, reason, catchUp);
  const ready = alone ?? readyAnswer(reason, catchUp);
  const shown = showAnswer({
    answer: {
      outcome: "CANNOT_ANSWER", ask: "NOTHING", unknown: [], buttons: [],
      blocks: [...named].slice(0, ANSWER_LIMITS.blocks).map((ref) => ({ kind: "SENTENCE" as const, text: `{{${ref}}}`, refs: [ref] })),
    },
    now: new Date().toISOString(), catchUp, reason, searched: [], closing: null,
  }, await lookup(deps.store, pack, toolTurn.passages, groupId, toolTurn.looks, toolTurn.cards));
  // Shown together, the cards are put after the figures, with the line between test money and the real market.
  return shown ? { ...ready, blocks: shown.blocks, ...(shown.cards ? { cards: shown.cards } : {}) } : ready;
}

type ToolRecord = Omit<ToolTurn, "signal"> & { readonly looks: LookRecord[]; readonly cards: Map<string, Card> };

/** Every card of the turn and why there is no answer beside them. */
async function cardsAlone(
  deps: TurnDeps, pack: Pack, toolTurn: ToolRecord, groupId: string | null, reason: ReasonCode, catchUp: ShownAnswer["catchUp"],
): Promise<ShownAnswer | null> {
  const shown = showAnswer({
    answer: { outcome: "CANNOT_ANSWER", ask: "NOTHING", unknown: [], buttons: [], blocks: [] },
    now: new Date().toISOString(), catchUp, reason, searched: [], closing: null,
  }, await lookup(deps.store, pack, toolTurn.passages, groupId, toolTurn.looks, toolTurn.cards));
  return shown && { ...shown, noAi: true };
}

/** The names and messages of this turn, read again at the moment of showing. */
async function lookup(store: Store, pack: Pack, passages: ToolTurn["passages"], groupId: string | null, looks: LookRecord[], cards: ReadonlyMap<string, Card>): Promise<ShowLookup> {
  const { names } = pack;
  const users = new Map([...names.persons].map(([userId, ref]) => [ref as string, userId]));
  const display = shownNames(await store.people([...names.persons.keys()]));
  const said = await store.messages([...names.messages.values()].map((m) => m.id));
  const personName = (ref: string) => display.get(users.get(ref) ?? "");
  const messages = new Map([...names.messages].map(([ref, m]) => [ref as string, m]));
  const wishes = new Map([...names.wishes].map(([ref, w]) => [ref as string, w.owner]));
  return {
    facts: names.facts,
    personName,
    message(ref) {
      const known = messages.get(ref);
      const row = known && said.get(known.id);
      return known && row ? { messageId: known.id, name: personName(known.author) ?? "", at: row.at, text: row.text } : undefined;
    },
    passage: (ref) => (passages as ReadonlyMap<string, { title: string; text: string }>).get(ref),
    wishOwnerName: (ref) => { const owner = wishes.get(ref); return owner === undefined ? undefined : personName(owner) ?? ""; },
    draft: () => undefined,
    messagesRead: messages.size,
    groupId,
    looks,
    cards,
  };
}
