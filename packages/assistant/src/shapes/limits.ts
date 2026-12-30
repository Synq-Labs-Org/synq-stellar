/** Every limit as data. Start values; they are loosened only after measuring. */
import type { TurnKind } from "./turns.ts";

export interface TurnLimits {
  /** Requests to Claude, the one repair included. */
  readonly requests: number;
  readonly toolCalls: number;
  readonly timeMs: number;
  readonly toolTimeMs: number;
  readonly outputTokens: number;
  /** Size of the list of messages taken from the caged process, in UTF-8 bytes. */
  readonly requestBytes: number;
}

export const TURN_LIMITS: Readonly<Record<TurnKind, TurnLimits>> = {
  GROUP: { requests: 4, toolCalls: 5, timeMs: 30_000, toolTimeMs: 5_000, outputTokens: 3_000, requestBytes: 60_000 },
  PRIVATE: { requests: 4, toolCalls: 5, timeMs: 30_000, toolTimeMs: 5_000, outputTokens: 3_000, requestBytes: 60_000 },
  CATCH_UP: { requests: 3, toolCalls: 6, timeMs: 30_000, toolTimeMs: 5_000, outputTokens: 3_000, requestBytes: 100_000 },
  UNDERSTAND: { requests: 2, toolCalls: 0, timeMs: 20_000, toolTimeMs: 5_000, outputTokens: 3_000, requestBytes: 60_000 },
};

export const CATCH_UP_READ = {
  messages: 200,
  letters: 24_000,
  lettersPerMessage: 400,
  /** Nobody gets more than one part in this many of the space while others have messages. */
  authorShare: 3,
} as const;

export const LIMITS = {
  questionLetters: 4_000,
  openTurnsPerPerson: 2,
  openTurnsPerGroup: 5,
  runningTurnsPerPerson: 1,
  runningTurnsPerGroup: 1,
  /** A turn still waiting after this ends as expired. */
  queueMs: 120_000,
  toolResultLetters: 24_000,
  draftMinutes: 15,
  openDraftsPerPerson: 1,
  openDraftsPerGroup: 3,
} as const;

/**
 * What may come out of the cage for one question. The time limit is the turn's own. Lines and bytes are far above
 * what an honest turn needs (at most four requests, six tools and one answer).
 */
export const CAGE_LIMITS = { lineBytes: 256 * 1024, lines: 32, totalBytes: 1024 * 1024 } as const;
export interface CageLimits { readonly lineBytes: number; readonly lines: number; readonly totalBytes: number; readonly timeMs: number }
export const cageLimits = (kind: TurnKind): CageLimits => ({ ...CAGE_LIMITS, timeMs: TURN_LIMITS[kind].timeMs });
