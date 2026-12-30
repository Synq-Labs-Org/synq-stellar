/** The server refuses control characters and direction overrides in typed text; said here, before anything is lost. */
import { isPlainLine, isPlainText } from "@sync-stellar/schemas";

export const HIDDEN = "It holds a hidden control or text-direction character. Delete it, or type it again, and then send.";

export const lineProblem = (text: string): string | null => (isPlainLine(text) ? null : HIDDEN);
export const textProblem = (text: string): string | null => (isPlainText(text) ? null : HIDDEN);
/**
 * A stranger's text for places that cannot hold markup (an option, a button's name): controls that reorder or hide
 * characters are dropped, so it cannot rearrange what is written around it. Elsewhere such text sits in <bdi>.
 */
export const plain = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "");
