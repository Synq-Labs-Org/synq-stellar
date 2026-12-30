/**
 * The ready-made answers: our own fixed words, the reviewed help passages and the figures of the same lookups Sync's AI
 * uses, each printed by code with its label, source and time. No model writes any of it.
 */
import { randomUUID } from "node:crypto";
import * as passages from "@sync-stellar/assistant/knowledge";
import { createTurnNames } from "@sync-stellar/assistant/pack";
import {
  ANSWER_LIMITS, newTurnSalt, printFact, shownFactSource, type FactLabel, type ReasonCode, type ShownAnswer, type ToolCall, type ToolPlace,
} from "@sync-stellar/assistant/shapes";
import type { Reads } from "@sync-stellar/assistant/postgres";
import { DISTRESS_ANSWER } from "@sync-stellar/assistant/words";
import { shownNames } from "../names.ts";
import type { ToolPort, ToolTurn } from "../port.ts";
import type { Store } from "../store.ts";
import type { Topic } from "./topics.ts";

type Block = ShownAnswer["blocks"][number];
type Button = ShownAnswer["buttons"][number];
type Screen = Extract<Button, { kind: "SCREEN" }>["screen"];

/** A lookup that takes longer than this is "not known": the answer is wanted within a second or two. */
const LOOK_MS = 2_000;
/** Every word of our own in these answers, but the distress ones, which are `DISTRESS_ANSWER` in the words package. */
const SAID = {
  notSentAgain: "Don't send it again.",
  notKnownYet: "Whether it went through is not known yet.",
  checkFirst: "Check what happened to it first.",
  balance: "Your balance",
  groupMoney: "The group's money",
  share: "Your share",
  rules: "The group's rules",
  payment: "Your last payment",
  notKnown: "Not known right now. The page for it shows what can be read.",
  paymentNotKnown: "Not known yet. Don't send it again.",
  noAiTitle: "Sync's AI can't answer this just now",
  noAi: "The pages still work. Balances, rules, payments and taking your money out need no AI.",
} as const;

export interface Asked {
  readonly asker: string;
  readonly groupId: string | null;
}
export interface Ready {
  readonly distress: boolean;
  readonly leave: boolean;
  readonly sendAgain: boolean;
  readonly topics: readonly Topic[];
  /** Why this stands where the AI would, or null when it stands beside it. */
  readonly why: ReasonCode | null;
}

export interface AnswerDeps {
  readonly tools: ToolPort;
  readonly store: Pick<Store, "people">;
}

const answer = (why: ReasonCode | null, blocks: Block[], screens: readonly Screen[]): ShownAnswer => ({
  outcome: "ANSWER", ask: "NOTHING", reason: why, blocks: blocks.slice(0, ANSWER_LIMITS.blocks), unknown: [],
  buttons: screens.slice(0, ANSWER_LIMITS.buttons).map((screen): Button => ({ kind: "SCREEN", screen })),
  searched: [], catchUp: null, closing: null, noAi: true,
});
const help = (title: string, text: string): Block => ({ kind: "HELP", title, text });
const passage = (id: string): Block[] => passages.find([id]).map((found) => help(found.title, found.text));

interface Figures { readonly blocks: Block[]; readonly missing: boolean }

/** The figures of one lookup. `missing` when it could not be asked at all. */
async function figures(deps: AnswerDeps, asked: Asked, call: ToolCall, only?: readonly FactLabel[]): Promise<Figures> {
  if (!deps.tools.look) return { blocks: [], missing: true };
  // A person's own money and payments are looked up apart from any group, as in a private question about none.
  const groupId = call.name === "my_money" || call.name === "my_activity" ? null : asked.groupId;
  const place: ToolPlace = groupId === null ? "PRIVATE" : "PRIVATE_ABOUT_GROUP";
  const names = createTurnNames(newTurnSalt());
  const turn: ToolTurn = {
    id: randomUUID(), kind: "PRIVATE", place, groupId, asker: asked.asker, question: "", names,
    // A lookup for a ready-made answer reads no chat.
    clean: (text) => text, reads: {} as Reads, searched: [], passages: new Map(), looks: [], signal: AbortSignal.timeout(LOOK_MS),
  };
  const result = await deps.tools.look(turn, call);
  if (!result.ok) return { blocks: [], missing: true };
  const users = new Map([...names.persons].map(([userId, ref]) => [ref as string, userId]));
  const display = shownNames(await deps.store.people([...names.persons.keys()]));
  const now = new Date().toISOString();
  const blocks = [...names.facts.values()].filter((fact) => !only || only.includes(fact.label)).map((fact): Block => {
    const who = fact.person === null ? "" : display.get(users.get(fact.person) ?? "") ?? "";
    const printed = printFact(fact, now, who);
    return { kind: "SENTENCE", parts: [{ kind: "FACT", fact: fact.ref, printed }], sources: [shownFactSource(fact, now, who)] };
  });
  return { blocks, missing: blocks.length === 0 };
}

const notKnown = (what: string): Block => help(what, SAID.notKnown);

const lastPayment = async (deps: AnswerDeps, asked: Asked, mode: "UNFINISHED" | "RECENT"): Promise<Figures> =>
  // Anything unfinished, whatever it is. The last one is a payment alone, so that another list that fails cannot take its place.
  figures(deps, asked, { name: "my_activity", input: mode === "UNFINISHED" ? { mode, kind: "ANY", ref: "", limit: 3 } : { mode, kind: "PAYMENT", ref: "", limit: 1 } });

async function topic(deps: AnswerDeps, asked: Asked, wanted: Topic): Promise<{ blocks: Block[]; screen: Screen }> {
  const inGroup = asked.groupId !== null;
  const look = async (screen: Screen, what: string, from: () => Promise<Figures>) => {
    const found = await from();
    return { screen, blocks: found.missing ? [notKnown(what)] : found.blocks };
  };
  switch (wanted) {
    case "MY_BALANCE":
      return look("WALLETS", SAID.balance, () => figures(deps, asked, { name: "my_money", input: { include: ["ACCOUNT", "WALLETS"] } }));
    case "GROUP_HOLDS":
      return look("GROUP_MONEY", SAID.groupMoney, () => inGroup
        ? figures(deps, asked, { name: "group_money", input: { parts: ["HOLDINGS"] } }) : Promise.resolve({ blocks: [], missing: true }));
    case "MY_SHARE":
      return look("GROUP_MONEY", SAID.share, () => inGroup
        ? figures(deps, asked, { name: "group_money", input: { parts: ["SHARES"] } }, ["YOUR_SHARE", "YOUR_SHARE_VALUE"])
        : Promise.resolve({ blocks: [], missing: true }));
    case "RULES":
      return look("GROUP_RULES", SAID.rules, () => inGroup
        ? figures(deps, asked, { name: "group_rules", input: { part: "IN_FORCE", rule: "NONE" } }) : Promise.resolve({ blocks: [], missing: true }));
    case "MY_PAYMENT": {
      const found = await lastPayment(deps, asked, "RECENT");
      return { screen: "PAYMENT", blocks: found.missing ? [help(SAID.payment, SAID.paymentNotKnown)] : found.blocks };
    }
  }
}

export async function readyAnswerFor(deps: AnswerDeps, asked: Asked, ready: Ready): Promise<ShownAnswer> {
  // Nothing about money, and no number or organisation that nobody has checked.
  if (ready.distress) return answer(null, [help(DISTRESS_ANSWER[0]!, DISTRESS_ANSWER.slice(1).join("\n"))], []);

  const blocks: Block[] = [];
  const screens: Screen[] = [];
  if (ready.sendAgain) {
    const open = await lastPayment(deps, asked, "UNFINISHED");
    const found = open.missing ? await lastPayment(deps, asked, "RECENT") : open;
    // "Don't send it again" stands first, whatever the records say or fail to say.
    blocks.push(help(SAID.notSentAgain, found.missing ? SAID.notKnownYet : SAID.checkFirst));
    blocks.push(...found.blocks.slice(0, 3), ...passage("send.unknown"));
    screens.push("PAYMENT");
  }
  if (ready.leave) {
    // The way out first: no question and no reason to stay.
    blocks.push(...passage("exit.anytime"));
    screens.unshift("LEAVE");
  }
  if (!ready.sendAgain && !ready.leave) {
    // Side by side, so that the answer waits for the slowest lookup and not for all of them.
    for (const found of await Promise.all(ready.topics.slice(0, 3).map((wanted) => topic(deps, asked, wanted)))) {
      blocks.push(...found.blocks);
      if (!screens.includes(found.screen)) screens.push(found.screen);
    }
    if (ready.topics.length === 0) {
      blocks.push(help(SAID.noAiTitle, SAID.noAi));
      screens.push(...(asked.groupId === null ? ["WALLETS" as const] : ["GROUP_MONEY" as const, "GROUP_RULES" as const]), "LEAVE");
    }
  }
  return answer(ready.why, blocks, screens);
}
