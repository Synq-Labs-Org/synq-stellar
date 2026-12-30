/** Every way it can fail, in one short true line, with the one useful thing to press or none. */
import type { PrivateError, PrivateErrorCode } from "../../lib/private/errors.ts";

export type Fix = "retry" | "putIn" | "turnOn" | "accept" | "ask" | null;
export interface Said { title: string; line: string; fix: Fix }

const said = (title: string, line: string, fix: Fix = null): Said => ({ title, line, fix });

export const FAILURES: Record<PrivateErrorCode, Said> = {
  OFFLINE: said("You're offline", "Nothing more happens until the connection is back.", "retry"),
  SERVER_REFUSED: said("Sync refused this", "Nothing was sent.", "retry"),
  SERVER_ANSWER_WRONG: said("Sync's answer didn't check out", "Nothing was signed.", "retry"),
  LEDGER_UNREADABLE: said("The network isn't answering", "Your money is as it was.", "retry"),
  WRONG_POOL: said("Not the pool this app knows", "Private money is stopped here."),
  WRONG_NETWORK: said("Wrong network", "This works on the test network only."),
  PROVER_FAILED: said("The proof didn't finish", "Nothing was sent. Your money is as it was.", "retry"),
  STORAGE_FAILED: said("This browser couldn't save", "Private browsing or a full disk can do this.", "retry"),
  NOT_TURNED_ON: said("Private money is off here", "Turn it on, or restore it from your words.", "turnOn"),
  RECOVERY_WORD_COUNT: said("Enter all 12 words", "One or more is missing."),
  RECOVERY_UNKNOWN_WORD: said("Check a word", "It isn't on the list."),
  RECOVERY_CHECKSUM: said("These words don't fit together", "Check each word and their order."),
  NO_ACCOUNT: said("Your account isn't ready", "Money can be put in once your account is created."),
  AMOUNT_BAD: said("That amount can't be used", "Try a smaller one."),
  NOT_ENOUGH: said("Not enough private money", "Putting in first is public.", "putIn"),
  WAITING_FOR_PENDING: said("Earlier money is still on its way", "Try again when it has arrived.", "retry"),
  ADDRESS_BAD: said("That address won't work", "Use a test network address starting with G or C."),
  PAY_INS_OFF: said("Putting in is paused", "Paying and taking out still work."),
  SIGN_CANCELLED: said("Not signed", "The passkey prompt was closed. Nothing was sent.", "retry"),
  SIGN_REFUSED: said("Not signed", "What Sync asked you to sign didn't match. Nothing was sent."),
  CONFIRMATION_REQUIRED: said("Confirm it's you", "Your passkey is needed again.", "retry"),
  LIMIT_REACHED: said("Too many tries for now", "Wait a little, then try again.", "retry"),
  EXPIRED: said("It took too long", "It can no longer go through. Nothing was moved.", "retry"),
  FAILED_ON_LEDGER: said("The network refused it", "Nothing was moved.", "retry"),
  SPENT_ELSEWHERE: said("That money was already spent", "Another device may have used it. Check your balance.", "retry"),
  INTERRUPTED: said("It stopped part way", "The page closed before it was sent. Nothing moved.", "retry"),
  NO_RECEIVING_KEY: said("They haven't turned it on", "They can't get private money yet.", "ask"),
  RECEIVING_KEY_BAD: said("Their key didn't check out", "Nothing was sent. Don't pay them privately for now."),
  CONTACT_KEY_CHANGED: said("Their private key changed", "This happens if they started again with new words. Ask them first.", "accept"),
  QUOTE_EXPIRED: said("The price ran out", "Nothing was swapped.", "retry"),
  SWAP_OFF: said("Swapping is off", "Paying and taking out still work."),
  TRADER_SHORT: said("The test trader can't cover this", "Try a smaller amount."),
  ADDRESSES_OFF: said("New addresses are off", "Nothing was moved."),
  GROUP_UNSUPPORTED: said("This group can't be joined privately", "Only groups that hold XLM alone can."),
  GROUP_ADDRESS_FIXED: said("Your group address is already set", "Nothing was moved."),
  GROUP_REFUSED: said("The group said no", "Your money is where it was."),
  GROUP_CANNOT_PAY_NOW: said("The group can't pay just now", "Try again later.", "retry"),
  LENDING_CANNOT_PAY_NOW: said("The pool can't pay just now", "It has no cash to hand back. Try again later.", "retry"),
  WRONG_WORDS: said("These words don't hold your address here", "Restore the words you used to join this group."),
  CALL_UNDER_WAY: said("An earlier one isn't finished", "Wait until it is confirmed, then try again."),
  OUTCOME_UNKNOWN: said("We don't know if it happened", "Look at the group before doing it again."),
  ALREADY_PAID: said("Already paid", "This request was paid before. Nothing was sent again."),
  REQUEST_BEING_PAID: said("It's being paid", "Another of your devices is paying it. Wait a little."),
  REQUEST_CLOSED: said("This request is closed", "Nothing was sent."),
  REQUEST_UNREADABLE: said("Can't read this request", "One of you has new private words since. Ask them to send it again."),
  NO_OPENING: said("No proof from this device", "It doesn't hold what a proof of this payment needs."),
  UNKNOWN: said("Something went wrong", "Check your balance before trying again.", "retry"),
};

export function failure(error: PrivateError | null): Said {
  const found = FAILURES[error?.code ?? "UNKNOWN"];
  return error?.code === "RECOVERY_UNKNOWN_WORD" && error.place ? { ...found, title: `Check word ${error.place}` } : found;
}
