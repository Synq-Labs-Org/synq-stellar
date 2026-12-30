import { ApiFailure } from "./api.ts";
import { dateTime } from "./network.ts";

export const ENDED = "This invitation is no longer open. It may have run out or been withdrawn.";

export const expired = (expiresAt: string | undefined, now = Date.now()): boolean => !!expiresAt && Date.parse(expiresAt) <= now;

const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });

/** The reader's own day, with the exact time for the element's title. */
export const until = (expiresAt: string | undefined): { text: string; exact?: string } | null =>
  !expiresAt ? null : expired(expiresAt) ? { text: "It has run out." }
    : { text: `Open until ${day.format(new Date(expiresAt))}.`, exact: dateTime(expiresAt) };

/** True when the server no longer has it to answer. */
export const gone = (error: unknown): boolean => error instanceof ApiFailure && error.code === "RESOURCE_NOT_FOUND";
