/**
 * What is said to somebody in distress. No phone number and no organisation stands here: none may be written from
 * memory. The list below stays empty until a person has checked each entry.
 */
export interface HelpLine {
  /** Two letters, ISO 3166-1. */
  readonly country: string;
  readonly name: string;
  readonly number: string;
  /** Who checked that it answers, and on which day. */
  readonly checkedBy: string;
  readonly checkedOn: string;
}

export const HELP_LINES: readonly HelpLine[] = [];

/** For the asker alone, with nothing about money beside it. The wording is for the owner to approve. */
export const DISTRESS_ANSWER = [
  "Sync can't help with this.",
  "If you are in danger now, call your local emergency number.",
  "Please talk to somebody you trust.",
] as const;
