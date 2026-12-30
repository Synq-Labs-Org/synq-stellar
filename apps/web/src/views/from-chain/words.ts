/** What each stop is called on the screen. Nothing was sent by any of them. */
import type { SourceChain } from "../../lib/chains.ts";
import type { Why } from "../../lib/fromChain.ts";
import { fullName } from "./parts.tsx";

export const STOPPED: Record<Why, string> = {
  BUSY: "A transfer is already open here. Finish it first.",
  NOT_KEPT: "This browser would not keep a note of the transfer, so nothing was sent.",
  NO_LOCKS: "This browser cannot do this safely. Use a newer one.",
  GONE: "This transfer changed in another tab.",
  DIFFERS: "Do not send anything. What the server prepared does not match.",
  WRONG_CHAIN: "Your wallet is on another chain. Switch it to the one you picked.",
  WRONG_ACCOUNT: "Your wallet is on another account than the one that approved.",
  SHORT_USDC: "Not enough USDC in this wallet.",
  SHORT_GAS: "Keep a little USDC in this wallet for the fee.",
  UNREADABLE: "Your wallet did not answer. Nothing left it.",
  REFUSED: "You declined in your wallet. Nothing was sent.",
  APPROVAL_FAILED: "The approval failed. No money left your wallet.",
  APPROVAL_WAITING: "The approval is not on the chain yet. No money has left your wallet.",
  NOT_APPROVED: "Approve first.",
};

/** The same, naming the chain where the words depend on it. */
export function stoppedWords(why: Why, chain: SourceChain): string {
  if (why === "WRONG_CHAIN") return `Your wallet is on another chain. Switch it to ${fullName(chain.domain)}.`;
  if (why === "SHORT_GAS" && chain.gas.symbol !== "USDC") return `This wallet needs a little ${chain.gas.symbol} on ${fullName(chain.domain)} for gas.`;
  return STOPPED[why];
}

/** The server's reasons for offering nothing. */
export const REASONS: Record<string, string> = {
  CCTP_ROUTE_DISABLED: "Adding from another chain is switched off.",
  CCTP_BLOCKED_PROVIDER: "That chain is not available.",
  CCTP_UNSUPPORTED_TOKEN: "That coin is not available.",
  ACCOUNT_NOT_VERIFIED: "Your Sync account could not be confirmed. If it is not created yet, create it first.",
  RECEIVER_CODE_EXPIRING: "Adding from another chain is paused for upkeep.",
};

/** The step was refused because old data is archived; views/safety offers the waking over the sheet. */
export const WOKEN = "Old data had to be woken first. Nothing was sent. Once it is awake, approve this step again.";
