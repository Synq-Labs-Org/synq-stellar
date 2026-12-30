/** The page's own words about Sync. A test keeps the sentences that the server also has the same as the server's. */
import type { Screen, ShownAnswer } from "../../lib/assistant.ts";
import type { Tab } from "../Group.tsx";

/** For answers that code gave in place of the model's. */
export const READY_SENTENCES: Partial<Record<NonNullable<ShownAnswer["reason"]>, string>> = {
  ANSWER_REFUSED: "I can't answer that safely.",
  LANGUAGE: "Sync answers in English for now.",
};

export const CLARIFY: Record<ShownAnswer["ask"], string | null> = {
  NOTHING: null,
  WHICH_PERSON: "Which person do you mean?",
  HOW_MUCH: "How much?",
  WHICH_COIN: "Which coin?",
  WHICH_OF_THESE: "Which of these do you mean?",
  SAY_IT_ANOTHER_WAY: "Can you say that another way?",
};

/** Where "open this page" goes. It only opens: nothing is filled, signed or sent. */
export function screenLink(screen: Screen, groupId: string): { label: string; href: string } {
  const group = (tab: Tab, label: string) => ({ label, href: `#/g/${groupId}/${tab}` });
  switch (screen) {
    case "SEND": return { label: "Open Send", href: "#/wallet/send" };
    case "REQUEST": return { label: "Open Contacts", href: "#/people" };
    case "SWAP": return { label: "Open Swap", href: "#/wallet/swap" };
    case "RECEIVE": case "PAYMENT": case "RECEIPT": return { label: "Open Wallet", href: "#/wallet" };
    case "WALLETS": return { label: "Open your wallets", href: "#/wallet/wallets" };
    case "GROUP_MONEY": return group("vault", "Open Money");
    case "LEAVE": return group("vault", "Open Money");
    case "GROUP_RULES": case "PAUSE": case "STOP_AGENT": return group("mandate", "Open Decisions");
    case "GROUP_ACTIVITY": return group("activity", "Open Activity");
    case "GROUP_MEMBERS": return group("members", "Open Members");
    case "GROUP_STRATEGIES": case "STOP_RECURRING": case "REPAY": return group("strategies", "Open Strategies");
    case "ADD_MONEY": return group("funding", "Open Add money");
    case "HELD_SHARES": return { label: "Open your held money", href: `#/held/${groupId}` };
    case "PEOPLE": return { label: "Open Contacts", href: "#/people" };
    case "ACCOUNT": return { label: "Open You", href: "#/account" };
    case "SECURITY": return { label: "Open Security", href: "#/security" };
    case "NEW_GROUP": return { label: "Start a group", href: "#/new" };
    case "BUSINESS": return { label: "Open Business", href: "#/businesses" };
    case "SERVICES": return { label: "Open Services", href: "#/services" };
  }
}
