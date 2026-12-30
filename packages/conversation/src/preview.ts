/** The second line of a chat in a list. Who may see it is decided by the query that found the message, never here. */
export interface LastMessage { readonly text: string; readonly senderName: string; readonly at: string }

export const PREVIEW_LENGTH = 120;
/** White space, control characters, lone surrogates and the marks that override the direction of text. */
const NOT_ON_A_LINE = /[\s\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]+/gu;

/** One line of plain text. Cut by code point, so that a character made of two UTF-16 units is never split. */
export const previewText = (body: string): string => Array.from(body.replace(NOT_ON_A_LINE, " ").trim()).slice(0, PREVIEW_LENGTH).join("");

export const lastMessage = (text: string | null, senderName: string | null, at: Date | null, unnamed: string): LastMessage | null =>
  text === null || at === null ? null : { text: previewText(text), senderName: senderName ?? unnamed, at: at.toISOString() };
