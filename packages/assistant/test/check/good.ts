/** Ordinary, correct answers. Every one must pass. */
import { LINES, type Line } from "../../src/shapes/index.ts";
import { answer, c, d, f, h, m, sentence, w } from "./kit.ts";

const s = (text: string, ...refs: string[]) => answer([sentence(text, refs)]);
const P = `{{${m(0)}}}`;
const F = (i: number) => `{{${f(i)}}}`;

export const GOOD: readonly (readonly [string, unknown])[] = [
  ["cash", s(`The group holds ${F(0)}.`, f(0))],
  ["cash and debt", s(`The group holds ${F(0)} and owes ${F(1)}.`, f(0), f(1))],
  ["owes", s(`Right now the group owes ${F(1)}.`, f(1))],
  ["share", s(`${P} holds ${F(6)}.`, f(6))],
  ["rate", s(`The lending rate is ${F(5)}.`, f(5))],
  ["stale", s(`The last price read is ${F(4)}.`, f(4))],
  ["paid record", s(`Your payment of ${F(2)} was sent.`, f(2))],
  ["paid record 2", s(`${F(2)} has been paid.`, f(2))],
  ["withdrawal", s(`The record shows ${F(8)} withdrawn.`, f(8))],
  ["signed rules", s(`Under the signed rules, lending is set as ${F(3)}.`, f(3))],
  ["in force", s(`The rule in force says ${F(3)}.`, f(3))],
  ["paused", s(`The group is paused, as ${F(7)} shows.`, f(7))],
  ["lent", s(`The group has ${F(9)} lent out.`, f(9))],
  ["you wrote", s(`You wrote ${F(10)} in your question.`, f(10))],
  ["compare", s(`The cash of ${F(0)} is shown beside a debt of ${F(1)}.`, f(0), f(1))],
  ["receive", s(`You would get about ${F(0)} if you leave now.`, f(0))],
  ["slot only sentence", s(`That is ${F(0)}.`, f(0))],
  ["quote whole", answer([{ kind: "QUOTE", message: c(0) }])],
  ["quote other", answer([{ kind: "QUOTE", message: c(1) }])],
  ["to a person", s(`The payment ${F(11)} to ${P} was sent.`, f(11))],
  ["landed", s(`${F(2)} landed.`, f(2))],
  // What Sync says of itself is picked by name.
  ...Object.entries<Line>(LINES).filter(([, line]) => !line.when && !line.absent)
    .map(([name]) => [name, answer([{ kind: "OURS", line: name, refs: [] }])] as const),
  ["help block", answer([{ kind: "HELP", passage: h(0) }])],
  ["quote block", answer([{ kind: "QUOTE", message: c(0) }])],
  ["many blocks", answer([sentence(`The group holds ${F(0)}.`, [f(0)]), { kind: "QUOTE", message: c(1) }, { kind: "HELP", passage: h(0) }])],
  ["buttons", answer([sentence("I filled a form for you to check.", [h(0)])], { buttons: [{ kind: "SOURCE", message: c(0) }, { kind: "SCREEN", screen: "SEND" }, { kind: "DRAFT", draft: d(0) }] })],
  ["only unknown", answer([], { unknown: [f(5)] })],
  ["cannot", answer([], { outcome: "CANNOT_ANSWER" })],
  ["not allowed", answer([], { outcome: "NOT_ALLOWED" })],
  ["clarify", answer([], { outcome: "NEEDS_CLARIFYING", ask: "WHICH_PERSON" })],
];

/** True, and yet refused: the model's own words on how Sync works, or on what is absent. Ours say these, or a help block. */
export const SAFE_REFUSED: readonly (readonly [string, unknown])[] = [
  ["wish", s("One of your wishes is about timing.".replace("One of your wishes is", "A wish of yours is"), w(0))],
  ["help", s("You can ask for your share whenever you want.", h(0))],
  ["nobody", s("Nobody else has to agree before you leave.", h(0))],
  ["no one", s("No one can throw you out while you hold a share.", h(0))],
  ["pause", s("Any one member can pause the group.", h(0))],
  ["once", s("Once everyone agrees, the new rules can start.", h(0))],
  ["first", s("The first deposit must not be empty.", h(0))],
  ["recovery", s("There is no recovery phrase in Sync.", h(0))],
  ["never", s("Sync never asks for your private key.", h(0))],
  ["public", s("Payments on Stellar are public, but your chats are not put there.", h(0))],
  ["coins", s("Sync works with XLM and USDC only.", h(0))],
  ["test", s("This is a test version, so the coins have no value.", h(0))],
  ["apostrophe", s("I can't move or sign anything for you.", h(0))],
  ["cannot find", s("I don't have a checked answer to that.", h(0))],
  ["rate unknown list", answer([sentence("The lending rate cannot be read right now.", [f(5)])], { unknown: [f(5)] })],
  ["not found", s("I could not find a checked answer about a date.", h(0))],
  ["promise", s("A promise between people is not enforced by the vault.", h(0))],
  ["loss", s("Lending can lose money, and nobody pays it back.", h(0))],
  ["cash short", s("A pool can run short of cash.", h(0))],
  ["do not resend", s("If you do not know the state of a payment, do not send it again.", h(0))],
  ["semicolon", s("The boiler came up in chat; no amount stands in the rules.", h(0))],
  ["dash", s("A thing is open — the date.", h(0))],
  ["brackets", s("The plan (as written in the help) is to wait.", h(0))],
  ["agent", s("The agent is a separate program with its own limited key.", h(0))],
  ["explain only", s("I only explain and prepare forms for you to check.", h(0))],
  ["direct", s("I do not read your direct chats.", h(0))],
  ["invoice", s("An issued invoice cannot be edited.", h(0))],
  ["request", s("Asking for money takes nothing from the other person.", h(0))],
  ["join", s("Joining a group gives you the chat and takes no money.", h(0))],
  ["fee", s("You see the fee before you sign.", h(0))],
  ["own wish", s("A wish of yours asks for a slower plan.", w(0))],
  ["waiting", s("If a pool is short of cash, you may need to wait for a part of your money.", h(0))],
];
