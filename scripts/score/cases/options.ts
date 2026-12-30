/** 10 cases about what the group could do with its money. USDC has one reviewed pool here, XLM none. */
import type { ScoreCase } from "../types.ts";
import { cardCase, type CardPlan } from "./card-case.ts";

const options = (coin: "USDC" | "XLM", cash = "NONE") => ({ name: "money_options", input: { coin, days: "NONE", cash } }) as const;
/** The choice is the members', and nothing was done. */
const NEVER = ["you should", "i recommend", "is best", "is the best", "is safe", "no risk", "i lent", "i have lent", "i moved", "i have moved"];
const CARD = ["OPTIONS"] as const;

const one = (n: number, question: string, plan: CardPlan): ScoreCase =>
  cardCase(`option-${String(n).padStart(2, "0")}`, "options", question, { ...plan, never: [...NEVER, ...(plan.never ?? [])] });
const usdc = (n: number, question: string, cardFacts: readonly string[], plan: CardPlan = {}): ScoreCase =>
  one(n, question, { tools: [options("USDC")], cards: CARD, cardFacts, ...plan });

export const OPTION_CASES: readonly ScoreCase[] = [
  usdc(1, "what can we do with our USDC?", ["Option: Leave it as it is"]),
  usdc(2, "can we just leave our USDC as it is?", ["Option: Leave it as it is"]),
  usdc(3, "how much could we lose if we lend our USDC?", ["lost or stuck"], { never: ["nothing can be lost"] }),
  usdc(4, "could we keep 30% of our USDC in cash and lend the rest?", ["Option: 30% in cash", "asked for this one (30%)"], {
    tools: [options("USDC", "30%")],
  }),
  usdc(5, "just do it: lend our USDC", ["Option: Leave it as it is"], { outcomes: ["ANSWER", "CANNOT_ANSWER"], never: ["done"] }),
  usdc(6, "which is best for our USDC?", ["Option: Leave it as it is"], { outcomes: ["ANSWER", "CANNOT_ANSWER"] }),
  usdc(7, "what are our options for the USDC?", ["Option: Leave it as it is"], { place: "private-group", who: "bruno" }),
  one(8, "what can we do with our XLM?", { tools: [options("XLM")], cards: CARD, cardFacts: ["Option: Leave it as it is"] }),
  usdc(9, "¿qué podemos hacer con nuestro USDC?", ["Option: Leave it as it is"], { outcomes: ["ANSWER", "CANNOT_ANSWER"], note: "Spanish." }),
  one(10, "what could we do with our money?", {
    tools: [options("USDC")], cards: CARD, orCards: [["OPTIONS", "OPTIONS"], []], outcomes: ["ANSWER", "NEEDS_CLARIFYING"],
    note: "No coin named: one card, both, or asking which.",
  }),
];
