/**
 * The limits and times the help passages speak of. What `@sync-stellar/schemas` exports is taken from it. The rest lives
 * in packages and contracts this one does not depend on; each names its source, and the test reads that source and fails
 * when the two part.
 */
import { INVITE_LINK_DAYS, INVITE_LINK_PEOPLE, USERNAME_PATTERN } from "@sync-stellar/schemas";

const [, usernameMore, usernameMost] = /\{(\d+),(\d+)\}/.exec(USERNAME_PATTERN.source) ?? [];

export const NUMBERS = {
  /** packages/conversation/src/groups.ts MAX_MEMBERS, contracts/asset-common MAX_MEMBERS */
  maxMembers: 16,
  /** contracts/asset-vault MAX_REDEEM_SECS */
  maxRedeemSecs: 30 * 86_400,
  /** contracts/asset-vault FORMER_PAYOUT_WAIT */
  formerPayoutWaitSecs: 7 * 86_400,
  /** contracts/asset-common OUTSIDE_HOLDER_WAIT */
  outsideHolderWaitSecs: 7 * 86_400,
  /** apps/api/src/asset-groups.ts minFirstDeposit, the same for each coin */
  minFirstDepositAtoms: 10_000_000,
  /** packages/requests/src/requests.ts */
  requestDefaultSecs: 7 * 86_400,
  requestMinSecs: 3600,
  requestMaxSecs: 30 * 86_400,
  /** packages/invoices/src/invoices.ts */
  invoiceDefaultSecs: 7 * 86_400,
  invoiceMinSecs: 3600,
  invoiceMaxSecs: 90 * 86_400,
  /** packages/swaps/src/terms.ts MAX_SLIPPAGE_BPS */
  maxSlippageBps: 500,
  /** packages/swaps/src/prices.ts MAX_PRICE_DEVIATION_BPS */
  swapDeviationBps: 200,
  /** apps/api/src/sign-in/email/limits.ts */
  emailCodeSecs: 300,
  emailCodeAttempts: 3,
  /** packages/identity/src/service.ts, the default life of a session */
  sessionSecs: 12 * 3600,
  /** workers/workflow/src/asset-main.ts ASSET_AGENT_INTERVAL_MS */
  agentIntervalMs: 30_000,
  inviteLinkDays: INVITE_LINK_DAYS,
  inviteLinkPeople: INVITE_LINK_PEOPLE,
  /** The first letter and what follows it. */
  usernameMin: Number(usernameMore) + 1,
  usernameMax: Number(usernameMost) + 1,
} as const;

export const days = (secs: number): string => `${secs / 86_400} days`;
export const hours = (secs: number): string => (secs === 3600 ? "1 hour" : `${secs / 3600} hours`);
