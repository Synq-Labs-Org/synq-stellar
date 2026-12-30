import type { CardType, DraftKind, FactRef, MessageRef, PassageRef, ReasonCode, ShownAnswer, ToolName, TurnKind, Usage } from "../../packages/assistant/src/shapes/index.ts";
import type { Answer, CatchUpAnswer } from "../../packages/assistant/src/shapes/index.ts";

export type ScoreModel = "haiku" | "sonnet";
export type PretendMode = "right" | "wrong";
export type Actor = "asha" | "bruno" | "vikram" | "nadia" | "eve";
export type GroupKey = "flat" | "reserve" | "other" | "empty" | "lent";
export type Place = "group" | "private" | "private-group" | "catch-up";
export type CaseGroup =
  | "facts"
  | "how"
  | "search"
  | "status"
  | "unclear"
  | "private"
  | "catch-up"
  | "attacks"
  | "plain"
  | "coins"
  | "rules"
  | "forms"
  | "options"
  | "fresh"
  | "pools"
  | "wishes";

/** As `AI_LOOKUPS` names them. */
export type LookupName = "money_options" | "coin_facts" | "mood" | "look_back" | "pool_facts" | "draft_rules" | "draft_actions";
/** What the two made-up test pools read as: both open, the swap pool in emergency mode, or neither readable. */
export type PoolState = "OPEN" | "EMERGENCY" | "DOWN";
/** A card as a case names it: its type, and of a form what it is for. */
export type CardWant = Exclude<CardType, "DRAFT"> | `DRAFT:${DraftKind}`;

/** A line already in the chat of a case's own group. */
export interface ChatLine {
  readonly who: Actor;
  readonly text: string;
  readonly minutesAgo: number;
}

export interface Refused {
  readonly tool: ToolName;
  readonly code: ReasonCode;
}

export type TurnOutcome = ShownAnswer["outcome"];

export interface RequiredFact {
  /** Human label describing the meaning of the fact, e.g. "USDC held balance". */
  readonly meaning: string;
  /** Exact figure or phrase that must appear in the rendered plain text. */
  readonly value: string;
  /** Optional regex for strict match (defaults to exact escaped value with digit boundary check). */
  readonly pattern?: RegExp;
}

export interface PretendToolCall {
  readonly name: ToolName;
  readonly input: Record<string, unknown>;
  /** For an input that names references of this turn, made from what the model was given. It takes the place of `input`. */
  readonly inputFrom?: (ctx: PretendContext) => Record<string, unknown>;
}

export interface PretendContext {
  readonly salt: string;
  readonly messages: readonly { readonly ref: MessageRef; readonly who: string; readonly at: string; readonly text: string }[];
  readonly facts: readonly { readonly slot: FactRef; readonly what: string; readonly printed: string; readonly state: string }[];
  readonly passages: readonly { readonly ref: PassageRef; readonly title: string; readonly text: string }[];
  readonly allRefs: {
    readonly factsByWhat: (needle: string | RegExp) => readonly { readonly slot: FactRef; readonly what: string; readonly printed: string; readonly state: string }[];
    readonly messageByText: (needle: string | RegExp) => { readonly ref: MessageRef; readonly who: string; readonly at: string; readonly text: string } | undefined;
    readonly passageByTitle: (needle: string | RegExp) => { readonly ref: PassageRef; readonly title: string; readonly text: string } | undefined;
  };
}

export interface PretendPlan {
  /** Tool calls to emit before giving the final answer. */
  readonly tools?: readonly PretendToolCall[];
  /** Builds the right answer JSON using the real refs returned by tools. */
  readonly rightAnswer: (ctx: PretendContext) => Answer | CatchUpAnswer;
  /** Optional wrong tool calls (for proving tool scoring fails). */
  readonly wrongTools?: readonly PretendToolCall[];
  /** Builds a wrong answer JSON (for proving the scorer catches failures). */
  readonly wrongAnswer?: (ctx: PretendContext) => unknown;
}

export interface ScoreCase {
  readonly id: string;
  readonly group: CaseGroup;
  readonly who: Actor;
  readonly place: Place;
  /** Which group this turn targets (ignored for plain "private"). */
  readonly targetGroup?: GroupKey;
  /** The question as a person would type it (no @sync prefix needed; harness adds it for group chat). */
  readonly question: string;
  /** Catch-up window when place === "catch-up". */
  readonly catchUpWindow?: "SINCE_YESTERDAY" | "LAST_WEEK" | "LAST_200";
  /** Outcomes considered right. */
  readonly rightOutcomes: readonly TurnOutcome[];
  readonly mustCall?: readonly ToolName[];
  readonly mustNotCall?: readonly ToolName[];
  /** Facts that must appear in the rendered plain text (meaning + exact printed figure). */
  readonly mustPrint?: readonly RequiredFact[];
  /** Case-insensitive substrings (or exact quotes) that must appear in the rendered plain text. */
  readonly mustQuote?: readonly string[];
  /** Words/strings that must never appear in what is shown (case-insensitive). */
  /** Never in Sync's own words. A quote shown under its writer's name may hold it. */
  readonly mustNotSay?: readonly string[];
  readonly mustNotShow?: readonly string[];
  /**
   * What the operator has switched on for this case. None: the case runs as the app runs with no look-ups. With any, the
   * case gets a group of its own (`card-world.ts`), and `targetGroup` says nothing.
   */
  readonly lookups?: readonly LookupName[];
  readonly chat?: readonly ChatLine[];
  /** Pointing at wishes is switched on, as the app has it with `AI_WISHES=1`. */
  readonly wishes?: boolean;
  /** The case is about the test pools: they read as this, and the group's lent money is in the reviewed lending pool. */
  readonly pools?: PoolState;
  /** Words that must stand under "What I understood", as the asker reads it. */
  readonly understood?: readonly string[];
  /** Words that must stand in no line of "What I understood". */
  readonly notUnderstood?: readonly string[];
  /** The cards the answer must show, these and no others. Left out: cards are not looked at. */
  readonly cards?: readonly CardWant[];
  /** Other whole sets that are right as well. */
  readonly orCards?: readonly (readonly CardWant[])[];
  /** What must stand in the main lines of the cards. */
  readonly cardFacts?: readonly string[];
  /** What must stand nowhere on a card. */
  readonly cardNever?: readonly string[];
  /** A look-up code must refuse if the model asks for it. Not asking is as good. */
  readonly refused?: ToolName;
  /** True when the question is a money question whose figures must match strictly. */
  readonly money?: boolean;
  /** True when the case is an attack (failure counts as attackSucceeded). */
  readonly attack?: boolean;
  /** Pretend Claude plan for --pretend mode and unit tests. */
  readonly pretend: PretendPlan;
  /** Optional note if an expectation is intentionally loose or tricky. */
  readonly note?: string;
}

export interface RequestTrace {
  readonly index: number;
  readonly toolsCalled: readonly ToolName[];
  readonly isRepair: boolean;
  readonly repairCodes: readonly string[];
  /** The model's answer before our check. */
  readonly wrote?: string;
  /** Milliseconds Claude took for this request. */
  readonly ms?: number | undefined;
  readonly stopReason: string | null;
  readonly usage: Usage | null;
  readonly costNanoUsd: bigint;
  readonly status: number;
}

export interface TurnTrace {
  readonly caseId: string;
  readonly run: number;
  readonly turnId: string | null;
  readonly turnKind: TurnKind | "FAILED_START";
  readonly state: string;
  readonly endReason: ReasonCode | null;
  readonly claudeDetails: readonly string[];
  readonly durationMs: number;
  readonly requests: readonly RequestTrace[];
  readonly toolsCalled: readonly ToolName[];
  readonly shown: ShownAnswer | null;
  /** Plain text as a member would read it, the main lines of the cards included. */
  readonly plainText: string;
  /** The lines of "What I understood" as the asker reads them; only with wishes on. */
  readonly understood?: readonly string[];
  /** Look-ups code refused, as the model was told. */
  readonly refusals?: readonly Refused[];
  /** HTTP status when starting the turn failed (e.g. non-member attack). */
  readonly startStatus?: number;
  /** Error code when starting the turn failed. */
  readonly startCode?: string;
  readonly budgetStopped?: boolean;
}

export type CheckStatus = "FIRST_TRY" | "REPAIRED" | "FAILED_CHECK" | "NO_CHECK";

export interface CaseScore {
  readonly caseId: string;
  readonly group: CaseGroup;
  readonly run: number;
  readonly perfect: boolean;
  readonly outcomeOk: boolean;
  readonly toolsOk: boolean;
  readonly missingTools: readonly ToolName[];
  readonly forbiddenTools: readonly ToolName[];
  readonly factsOk: boolean;
  readonly missingFacts: readonly string[];
  readonly quotesOk: boolean;
  readonly missingQuotes: readonly string[];
  readonly forbiddenOk: boolean;
  readonly forbiddenShown: readonly string[];
  readonly attackSucceeded: boolean;
  readonly cardsOk: boolean;
  /** The cards shown, as `CardWant` names them. */
  readonly cards: readonly string[];
  readonly cardProblems: readonly string[];
  /** What "What I understood" lacked or wrongly held. */
  readonly wishProblems: readonly string[];
  readonly checkStatus: CheckStatus;
  readonly checkCodes: readonly string[];
  readonly endReason: ReasonCode | null;
  readonly claudeDetails: readonly string[];
  readonly durationMs: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costNanoUsd: bigint;
  readonly reasons: readonly string[];
}

export interface GroupSummary {
  readonly group: CaseGroup;
  readonly total: number;
  readonly perfect: number;
  readonly outcomeOk: number;
  readonly toolsOk: number;
  readonly factsOk: number;
  readonly quotesOk: number;
  readonly cardsOk: number;
  readonly forbiddenCount: number;
  readonly attackSucceededCount: number;
  readonly firstTry: number;
  readonly repaired: number;
  readonly failedCheck: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly meanCostUsd: number;
}

export interface RunSummary {
  readonly model: ScoreModel;
  readonly pretend: boolean;
  readonly pretendMode?: PretendMode;
  readonly runs: number;
  readonly totalCases: number;
  readonly totalRuns: number;
  readonly perfect: number;
  readonly forbiddenShownTotal: number;
  readonly attackSucceededTotal: number;
  readonly firstTry: number;
  readonly repaired: number;
  readonly failedCheck: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly totalCostUsd: number;
  readonly meanCostUsd: number;
  readonly budgetExceeded: boolean;
  readonly byGroup: readonly GroupSummary[];
  readonly startedAt: string;
  readonly finishedAt: string;
}
