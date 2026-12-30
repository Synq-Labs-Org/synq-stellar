/** Earlier messages, who somebody is, the help texts, what works now, and a button to a screen. */
import { cutText } from "@sync-stellar/assistant/clean";
import {
  LIMITS, locate, type MessageRef, type PassageRef, type ToolInput, type ToolResult, type UntrustedMessage,
} from "@sync-stellar/assistant/shapes";
import { done, must, read, refuse, sizeRef, Stop, words, type Ctx, type Draft } from "./kit.ts";

/** Words to look for: what the chat search takes, at most six of two letters and more. */
/** The search looks for letters in a row, so a longer English word loses its ending: "painting" also finds "painter". */
const stem = (word: string): string => {
  const cut = word.replace(/(ings?|ers?|ed|es|s)$/i, "");
  return cut.length >= 4 ? cut : word;
};
const sought = (search: string): string[] =>
  [...new Set(search.split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter((w) => w.length >= 2 && w.length <= 40).map(stem))].slice(0, 6);
/** Room kept for the result around its messages or passages. */
const ROOM = 200;

export async function groupChat(ctx: Ctx, input: ToolInput<"group_chat">) {
  const before = input.before === "" ? undefined : ctx.turn.names.messages.get(input.before)?.id;
  if (input.before !== "" && before === undefined) return refuse("TOOL_INPUT");
  const looked = sought(input.search);
  if (input.search.trim() !== "" && looked.length === 0) return refuse("TOOL_INPUT");
  const found = await must(ctx, () => ctx.turn.reads.searchChat(ctx.turn.id, {
    ...(looked.length ? { words: looked } : {}),
    // With no words the newest messages are meant: everything up to now.
    ...(looked.length === 0 && before === undefined ? { to: new Date(ctx.now.getTime() + 60_000) } : {}),
    ...(before === undefined ? {} : { before }),
    limit: input.limit,
  }));
  if (ctx.turn.signal.aborted) throw new Stop("READ_UNAVAILABLE");

  // Measured with stand-in names first, so that only a message that is handed over gets a name.
  const fits: { id: string; author: string; at: string; text: string; cut: boolean }[] = [];
  let size = ROOM;
  let more = found.leftOut > 0;
  for (const message of found.messages) {
    const { text, cut } = cutText(ctx.turn.clean(message.text), 4_000);
    const at = message.at.toISOString();
    const one = JSON.stringify({ ref: sizeRef(ctx, "MESSAGE"), who: ctx.turn.names.person(message.author), at, cut, untrustedText: text }).length + 1;
    if (size + one > LIMITS.toolResultLetters) {
      more = true;
      break;
    }
    size += one;
    fits.push({ id: message.id, author: message.author, at, text, cut });
  }
  const messages: UntrustedMessage[] = fits.map((m) => ({
    ref: ctx.turn.names.message(m.id, m.author) as MessageRef, who: ctx.turn.names.person(m.author), at: m.at, cut: m.cut, untrustedText: m.text,
  }));
  // Shown under the answer, to the whole group for a group question: what was looked through, never the model's words.
  const kind = looked.length ? "words in the chat" : before === undefined ? "the newest messages" : "earlier messages";
  if (!ctx.turn.searched.includes(kind)) ctx.turn.searched.push(kind);
  return done(ctx, { messages, more });
}

const plain = (text: string): string => text.normalize("NFKC").trim().replace(/^@/, "").toLowerCase();
const MOST_PEOPLE = 5;

export async function whoIs(ctx: Ctx, input: ToolInput<"who_is">) {
  // Only words that stand in the question are matched: the model cannot bring a name of its own.
  if (locate(ctx.turn.question, input.words) === null) return refuse("NOT_YOUR_WORDS");
  const needle = plain(input.words);
  if (needle === "") return refuse("NOT_YOUR_WORDS");

  let known: { userId: string; username: string | null; displayName: string }[];
  if (ctx.groupId === null) {
    known = [...(await must(ctx, () => ctx.deps.people(ctx.userId))).contacts];
  } else {
    const groupId = ctx.groupId;
    const [members, handles] = await Promise.all([
      must(ctx, () => ctx.deps.ports.conversation.listMembers(ctx.userId, groupId)),
      read(ctx, () => ctx.turn.reads.members(ctx.turn.id)),
    ]);
    const usernames = new Map(handles.ok ? handles.value.map((m) => [m.userId, m.username]) : []);
    known = members.map((m) => ({ userId: m.userId, username: usernames.get(m.userId) ?? null, displayName: m.displayName }));
  }

  const matches: { userId: string; exact: boolean }[] = [];
  for (const one of known) {
    const username = one.username === null ? null : plain(one.username);
    const name = plain(one.displayName);
    // Only a username is one person's alone, so only a username is ever an exact match.
    if (username === needle) matches.push({ userId: one.userId, exact: true });
    else if (name === needle || name.split(/\s+/).includes(needle) || (needle.length >= 3 && (username?.startsWith(needle) || name.startsWith(needle)))) {
      matches.push({ userId: one.userId, exact: false });
    }
  }
  matches.sort((a, b) => Number(b.exact) - Number(a.exact));
  return done(ctx, {
    people: matches.slice(0, MOST_PEOPLE).map((m) => ({ person: ctx.turn.names.person(m.userId), exact: m.exact })),
    more: matches.length > MOST_PEOPLE,
  });
}

export async function explain(ctx: Ctx, input: ToolInput<"explain">) {
  const found = await must(ctx, async () => ctx.deps.passages.find(input.topics));
  if (found.length === 0) return refuse("NOT_FOUND");
  const fits: { id: string; title: string; text: string }[] = [];
  let size = ROOM;
  let more = found.length > 4;
  for (const passage of found.slice(0, 4)) {
    const { text } = cutText(passage.text, 4_000);
    const one = JSON.stringify({ ref: sizeRef(ctx, "PASSAGE"), title: passage.title, text }).length + 1;
    if (size + one > LIMITS.toolResultLetters) {
      more = true;
      break;
    }
    size += one;
    fits.push({ id: passage.id, title: passage.title, text });
  }
  const passages = fits.map((p) => {
    const ref = ctx.turn.names.passage(p.id) as PassageRef;
    ctx.turn.passages.set(ref, { title: p.title, text: p.text });
    return { ref, title: p.title, text: p.text };
  });
  return done(ctx, { passages, more });
}

type Topic = ToolInput<"whats_available">["about"];
/** The server's capabilities in our words, and what each is about. One that is not listed here is not spoken of. */
const CAPABILITIES: Record<string, readonly [string, ...Topic[]]> = {
  "payments": ["Sending money", "SEND"], "payments.relayed": ["Sending with the fee paid for you", "SEND"],
  "payments.activation": ["Creating your account with a first payment", "SEND"], "payments.wallet": ["Paying from a linked wallet", "SEND"],
  "payments.deposits": ["Adding money to a group with a payment", "MONEY_IN"], "funding": ["Adding money to a group", "MONEY_IN"],
  "funding.cctp": ["Adding USDC from another chain", "MONEY_IN", "OTHER_CHAINS"], "bridge.arrivals": ["Receiving from another chain", "MONEY_IN", "OTHER_CHAINS"],
  "vault": ["Group money in its contracts, and taking it out", "MONEY_OUT", "MONEY_IN"], "group.deployment": ["Setting up a group's contracts", "MONEY_OUT", "RULES"],
  "requests": ["Asking for money", "REQUEST"], "swaps": ["Swapping one coin for the other", "SWAP"],
  "preferences": ["Saying what you want of the rules", "RULES"], "mandate.compile": ["Making rules from what members want", "RULES"],
  "agent": ["The lending agent", "AGENT"], "strategies": ["Lending group money", "AGENT"], "executions": ["Sending the group's transactions", "AGENT"],
  "market": ["Reading prices and rates", "AGENT"], "recurring_buys": ["Recurring buys", "RECURRING"],
  "invoices": ["Invoices", "INVOICE"], "checkout.guest": ["Paying an invoice without an account", "INVOICE"],
  "sign_in.email": ["Signing in with an email code", "SIGN_IN"], "sign_in.wallet": ["Signing in with a wallet", "SIGN_IN"],
  "identity": ["Signing in with a passkey", "SIGN_IN"],
};

export async function whatsAvailable(ctx: Ctx, input: ToolInput<"whats_available">) {
  const list = await must(ctx, () => ctx.deps.capabilities());
  const facts: Draft[] = [];
  for (const { capability, status, working } of list) {
    const known = Object.hasOwn(CAPABILITIES, capability) ? CAPABILITIES[capability] : undefined;
    if (!known) continue;
    const [name, ...topics] = known;
    if (input.about !== "ANY" && !topics.includes(input.about)) continue;
    const state = status === "ENABLED" ? (working === false ? "switched on, but its service is not running" : "switched on")
      : status === "DISABLED" ? "switched off" : status === "BLOCKED_PROVIDER" ? "not available: an outside provider is not there" : "has not been run here yet";
    facts.push(words(ctx, "AVAILABILITY", `${name}: ${state}`, { source: "RECORDS" }));
  }
  return done(ctx, { facts });
}

/** The button itself comes with the answer, which names its screen. A draft is a later step. */
export async function openScreen(ctx: Ctx, input: ToolInput<"open_screen">): Promise<ToolResult> {
  return input.draft === "" ? done(ctx, {}) : refuse("NOT_OFFERED");
}
