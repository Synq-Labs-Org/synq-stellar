/**
 * When the app answers instead of Sync's AI, or beside it. Before a question becomes a turn: distress, the way out, and
 * anything asked while the AI cannot answer. After a turn: a limit, the model down or an answer refused. What is made
 * here is the asker's alone and says so nowhere else: no group turn, no count, no log of what was heard.
 */
import type { CodeAnswer, MadeTurn, Turns } from "@sync-stellar/assistant/postgres";
import type { ReasonCode } from "@sync-stellar/assistant/shapes";
import { createSteady } from "@sync-stellar/assistant/level";
import { hear } from "@sync-stellar/assistant/words";
import type { News } from "../news.ts";
import type { Store } from "../store.ts";
import { readyAnswerFor, type AnswerDeps, type Ready } from "./answers.ts";
import { topicsOf } from "./topics.ts";

/** These say the model itself is not answering. */
const MODEL_DOWN: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["MODEL_BUSY", "MODEL_LOST", "MODEL_LIMIT"]);
/** A turn that ended with one of these gets a ready answer beside it. */
const STANDS_IN: ReadonlySet<ReasonCode> = new Set<ReasonCode>([
  ...MODEL_DOWN, "MODEL_REFUSED", "ANSWER_REFUSED", "LANGUAGE", "CAGE_UNAVAILABLE", "AI_OFF",
  "BUDGET_PERSON", "BUDGET_GROUP", "BUDGET_ALL", "BUDGET_MONTH", "BUDGET_NEW_ACCOUNTS",
]);
/** Whose limit was met is nobody's business, also in a saved answer. */
const unnamed = (why: ReasonCode): ReasonCode =>
  why === "BUDGET_PERSON" || why === "BUDGET_GROUP" || why === "BUDGET_NEW_ACCOUNTS" ? "BUDGET_ALL" : why;

export interface Question {
  readonly asker: string;
  readonly groupId: string | null;
  /** The chat message asked with, when there is one. */
  readonly messageId: string | null;
  readonly clientKey: string;
  readonly text: string;
}
export interface First {
  /** Whether the question also goes on to the AI. Never for distress. */
  readonly model: boolean;
  readonly made: MadeTurn | null;
  readonly why: ReasonCode | null;
}

export interface ReadyDeps extends AnswerDeps {
  readonly turns: Pick<Turns, "answerByCode" | "ended">;
  readonly store: Pick<Store, "people" | "messages" | "everythingOn">;
  readonly news: News;
  /** Why the AI cannot answer anybody just now, or null. */
  readonly off: () => ReasonCode | null;
  readonly now?: () => number;
  readonly report: (code: string) => void;
}

export function createReady(deps: ReadyDeps) {
  const model = createSteady(deps.now ?? Date.now);
  let down: ReasonCode = "MODEL_BUSY";

  const save = async (question: Question, ready: Ready): Promise<MadeTurn | null> => {
    const input: CodeAnswer = {
      userId: question.asker, groupId: question.groupId, messageId: question.messageId,
      // A key of ours: one a person sends cannot hold a colon, so the two never meet.
      clientKey: `ready:${question.clientKey}`, question: question.text,
      answer: await readyAnswerFor(deps, question, ready),
    };
    const made = await deps.turns.answerByCode(input);
    if (made) {
      deps.news.watch({ id: made.id, kind: "PRIVATE", groupId: question.groupId, asker: question.asker });
      void deps.news.refresh();
    }
    return made;
  };

  /** A question the app has nothing for gets no answer of ours: the AI's own reason says enough. */
  const nothingFor = (ready: Ready): boolean => !ready.distress && !ready.leave && !ready.sendAgain && ready.topics.length === 0;

  const heardIn = (text: string, why: ReasonCode | null): Ready => {
    const heard = hear(text);
    return { ...heard, topics: heard.distress ? [] : topicsOf(text), why };
  };

  return {
    /** A failure here is reported and nothing else: the chat and the AI go on, but never with words of distress. */
    async first(question: Question): Promise<First> {
      const heard = hear(question.text);
      let why: ReasonCode | null = null;
      try {
        /** The model is being left alone: the AI's own routes would not say so, so something of ours always does. */
        let held = false;
        if (!heard.distress) {
          why = deps.off() ?? (await deps.store.everythingOn() ? null : "AI_OFF");
          if (why === null && !model.mayAsk()) {
            why = down;
            held = true;
          }
          if (why === null && !heard.leave && !heard.sendAgain) return { model: true, made: null, why };
        }
        const ready = heardIn(question.text, why);
        const made = nothingFor(ready) && !held ? null : await save(question, ready);
        return { model: !heard.distress && why === null, made, why };
      } catch {
        deps.report("READY_FAILED");
        return { model: !heard.distress, made: null, why };
      }
    },

    /** A turn the runner has just finished with. */
    async after(turnId: string): Promise<void> {
      try {
        const turn = await deps.turns.ended(turnId);
        if (!turn) return;
        if (turn.reason !== null && MODEL_DOWN.has(turn.reason)) {
          down = turn.reason;
          model.failed();
        } else if (turn.state === "DONE") model.worked();
        if (turn.kind === "CATCH_UP" || turn.reason === null || !STANDS_IN.has(turn.reason)) return;
        const text = turn.messageId === null ? turn.question : (await deps.store.messages([turn.messageId])).get(turn.messageId)?.text;
        if (!text) return;
        const ready = heardIn(text, unnamed(turn.reason));
        if (nothingFor(ready)) return;
        await save({ asker: turn.asker, groupId: turn.groupId, messageId: turn.messageId, clientKey: turn.messageId ?? turn.clientKey, text }, ready);
      } catch {
        deps.report("READY_FAILED");
      }
    },
  };
}
export type ReadyAnswers = ReturnType<typeof createReady>;
