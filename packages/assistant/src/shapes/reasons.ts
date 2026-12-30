/** Why Sync did not do something. Each code has one plain sentence that people may read. */
import { z } from "zod";

export const REASONS = {
  AI_OFF: "Sync's AI is off. Everything else works.",
  OWN_SWITCH_OFF: "Your own switch for Sync is off, so nothing you write is read. Switch it on.",
  GROUP_OFF: "Sync's AI is off in this group. Everything else works.",
  GROUP_NOT_ALLOWED: "Sync's AI is not open to this group yet.",
  NOT_TAKEN: "Sync did not take this. Ask again.",
  TOO_MANY_OPEN: "Sync is still busy with earlier questions. Ask again when they are answered.",
  QUESTION_TOO_LONG: "That question is too long. Ask it in fewer words.",
  EXPIRED: "Sync could not get to this in time. Ask again.",
  INTERRUPTED: "Sync was interrupted. Ask again.",
  STOPPED: "This question was stopped.",
  TIMED_OUT: "Sync took too long. Ask again, or use the buttons.",
  TURN_LIMIT: "This question needed more steps than Sync may take. Ask a smaller one.",
  // The same words for all of these, so that nobody learns from them that somebody else asked in private.
  BUDGET_PERSON: "Today's limit is reached. Everything else works.",
  BUDGET_GROUP: "Today's limit is reached. Everything else works.",
  BUDGET_ALL: "Today's limit is reached. Everything else works.",
  BUDGET_MONTH: "Sync has reached this month's limit. Everything else works.",
  BUDGET_NEW_ACCOUNTS: "Today's limit is reached. Everything else works.",
  CONTEXT_FAILED: "Sync could not read what it needs for this. Ask again.",
  MODEL_BUSY: "The service that writes Sync's answers is busy. Use the buttons, or ask again later.",
  MODEL_LOST: "The answer did not arrive. Ask again if you still need it.",
  MODEL_LIMIT: "The service that writes Sync's answers is not available. Use the buttons.",
  MODEL_REFUSED: "Sync can't answer that one.",
  CUT_OFF: "The answer came out incomplete, so it is not shown. Ask a smaller question.",
  ANSWER_REFUSED: "I can't answer that safely.",
  LANGUAGE: "Sync answers in English for now.",
  SOURCE_GONE: "Something this answer used may no longer be read. Ask again.",
  CAGE_UNAVAILABLE: "Sync's AI is off because it cannot be run safely right now.",
  WORKER_FAILED: "Something went wrong while Sync was answering. Ask again.",
  REQUEST_REFUSED: "Sync stopped this answer as a precaution. Ask again.",
  TOOL_UNKNOWN: "Sync cannot do that here.",
  TOOL_INPUT: "Sync could not understand what to look up.",
  NOT_FOUND: "I can't find that.",
  NOT_OFFERED: "This is not offered here yet.",
  SWITCHED_OFF: "This part is switched off right now.",
  NOT_SET_UP: "This is not set up yet.",
  READ_UNAVAILABLE: "I can't read that right now. Nothing has changed.",
  NOTHING_SAID: "Nothing in your question fills the form, so it opens empty.",
  NOT_YOUR_WORDS: "Sync fills this only from your own words.",
  PERSON_UNCLEAR: "Name one person by their @username, or pick them in the form.",
  OUT_OF_RANGE: "That value is outside what the form allows.",
  DRAFT_LIMIT: "There is already an open draft. Use it or wait until it ends.",
  CHANGED: "This has changed, look again.",
} as const;
export type ReasonCode = keyof typeof REASONS;
export const REASON_CODES = Object.keys(REASONS) as [ReasonCode, ...ReasonCode[]];
export const reasonCodeSchema = z.enum(REASON_CODES);

export const TURN_STATES = ["QUEUED", "RUNNING", "DONE", "FAILED", "STOPPED", "REFUSED"] as const;
export type TurnState = (typeof TURN_STATES)[number];
