/**
 * Every word of "Who can see this", and nothing else. Each line rests on a fact of the code, and
 * `tests/unit/who-can-see.test.ts` fails when one stops being true. Change the code, change the line.
 */

/** `sees`: always. `asked`: only when somebody asks. `no`: sees nothing. */
export type Mark = "sees" | "asked" | "no";
export type Face = "anyone" | "person" | "people" | "sync" | "ai" | "link" | "circle";
export interface Line { face: Face; mark: Mark; who: string; text: string; /** Names behind the initials in a face. */ names?: readonly string[] }
export interface Said { subtitle: string; lines: Line[]; foot?: string }

export const BUTTON = "Who can see this";
/** A contact paid by a linked wallet, until their name is read. */
export const UNNAMED = "The person you are paying";
export const MARK_WORDS: Record<Mark, string> = { sees: "Sees it.", asked: "Only when asked.", no: "Sees nothing." };

/** Where a payment stands: `before` only where it is certain that nothing is on the ledger. */
export type Stage = "before" | "unsure" | "paid" | "ended";
export type To = { type: "PERSON"; name: string } | { type: "ADDRESS" } | { type: "BUSINESS"; name: string } | { type: "SELF" };

/** `off`: AI is off on this server. `group-off`: off in this group. `unread`: it could not be read. */
export type Ai = "reading" | "unread" | "off" | "group-off" | "on" | "no-yes";
/** Null while the members are being read; "unread" when they could not be. */
export type Others = readonly string[] | null | "unread";

const AI = "Sync's AI";
const SERVER_OFF = "Off on this server.";
const GROUP_OFF = "Off in this group.";

const list = (names: readonly string[]): string =>
  names.length <= 1 ? names[0] ?? "" : names.length <= 3 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
    : `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;

/** The AI's line for a payment, a chat or a transfer: it reads nothing unless somebody asks it. */
function aiLine(ai: Ai, text: string): Line {
  if (ai === "off") return { face: "ai", mark: "no", who: AI, text: SERVER_OFF };
  if (ai === "reading") return { face: "ai", mark: "asked", who: AI, text: "…" };
  return { face: "ai", mark: "asked", who: AI, text: ai === "unread" ? `Not known if it is on. ${text}` : text };
}

const anyone = (text: string, mark: Mark = "sees"): Line => ({ face: "anyone", mark, who: "Anyone", text });
const sync = (text: string): Line => ({ face: "sync", mark: "sees", who: "Sync", text });

export function payment(p: { to: To; stage: Stage; amount: string; wallet: boolean; ai: Ai; link: boolean }): Said {
  const { to, stage, wallet } = p;
  const name = to.type === "PERSON" || to.type === "BUSINESS" ? to.name : null;
  const what = wallet && to.type !== "SELF" ? "the amount, your wallet's address and theirs" : "the amount and both addresses";
  const self = to.type === "SELF" ? " That ties this wallet to your Sync address." : "";
  const public_ = {
    before: `Nothing is on the ledger yet. Once paid: ${what}, for good. Not your names.${self}`,
    unsure: `If it goes through: ${what}, for good. An attempt may already show. Not your names.${self}`,
    paid: `Can look up ${what}, and when, for good. Not your names.${self}`,
    ended: `If an attempt reached the network, it can be looked up: ${what}. Not your names.${self}`,
  }[stage];
  const follow = wallet ? "that wallet's other money" : "your other money";
  const theirs = stage === "ended"
    ? "If any of it reached the network, can look it up and follow your money."
    : `All of it. With your address, ${name ?? "they"} can follow ${follow}.`;
  const lines: Line[] = [anyone(public_)];
  if (to.type === "ADDRESS") {
    lines.push({ face: "person", mark: "sees", who: "That address", text: stage === "ended" ? theirs : `Whoever holds it sees all of it, and can follow ${follow}.` });
  } else if (name !== null) lines.push({ face: "person", mark: "sees", who: name, names: [name], text: theirs });
  lines.push(sync(to.type === "ADDRESS" || to.type === "SELF" ? "All of it, with your name." : "All of it, with your names."));
  lines.push(aiLine(p.ai, `${name !== null ? "Only if one of you asks" : "Only if you ask"} about money. An outside AI service then reads the figures.`));
  if (p.link) lines.push({ face: "link", mark: "asked", who: "Ledger link", text: "Opening it shows that site your internet address." });
  const amount = stage === "paid" ? "Sent" : stage === "ended" ? "Not paid:" : "Sending";
  return {
    subtitle: `${amount} ${p.amount}${to.type === "SELF" ? " to your account" : name !== null ? ` to ${name}` : ""}`,
    lines,
    ...(to.type === "BUSINESS" ? { foot: "Whoever has the invoice link can see it was paid, and look it up." } : {}),
  };
}

/** The AI's line in a group. */
function groupAi(ai: Ai): Line {
  if (ai === "off" || ai === "group-off") return { face: "ai", mark: "no", who: AI, text: ai === "off" ? SERVER_OFF : GROUP_OFF };
  if (ai === "reading") return { face: "ai", mark: "asked", who: AI, text: "…" };
  const reads = "Only when asked. An outside AI service reads figures, and words of members who said yes.";
  return { face: "ai", mark: "asked", who: AI, text: ai === "no-yes" ? `${reads} Not yours: you haven't.` : ai === "unread" ? `Not known if it is on. ${reads}` : reads };
}

function membersLine(others: Others, sees: string, alone: string): Line {
  if (others === null) return { face: "people", mark: "sees", who: "Members", text: "…" };
  if (others === "unread") return { face: "people", mark: "sees", who: "The other members", text: sees };
  if (others.length === 0) return { face: "people", mark: "sees", who: "Nobody else yet", text: alone };
  return { face: "people", mark: "sees", who: list(others), names: others, text: sees };
}

const MEMBERS = "All of it, and your address. New members can read the old chat too.";
const ALONE = "Whoever joins sees all of it and your address, and can read the old chat.";

export function group(g: { name: string; others: Others; ai: Ai; unset: boolean }): Said {
  const ledger = "money, moves, votes, rules, each member's address and share. Not names or chat.";
  return {
    subtitle: g.name,
    lines: [
      anyone(g.unset ? `Once it is set up: ${ledger}` : `On the ledger: ${ledger}`),
      membersLine(g.others, MEMBERS, ALONE),
      sync("All of it, and it can read the chat."),
      groupAi(g.ai),
    ],
    foot: "Someone invited sees the name. Someone who left can still follow the money.",
  };
}

export function deposit(d: { name: string; amount: string; stage: Stage; wallet: boolean; others: Others; ai: Ai; link: boolean }): Said {
  const tie = d.wallet ? " Your wallet too, which ties it to your Sync address." : "";
  const what = `the amount, your address and your share of the group. Not your names.${tie}`;
  const public_ = {
    before: `Nothing is on the ledger yet. Once paid: ${what}`,
    unsure: `If it goes through: ${what} An attempt may already show.`,
    paid: `Can look up ${what}`,
    ended: `If an attempt reached the network, it can be looked up: your address and the amount.${tie}`,
  }[d.stage];
  const lines: Line[] = [
    anyone(public_),
    membersLine(d.others, "All of it, and your address.", "Whoever joins sees it, and your address."),
    sync("All of it, with your names."),
    groupAi(d.ai),
  ];
  if (d.link) lines.push({ face: "link", mark: "asked", who: "Ledger link", text: "Opening it shows that site your internet address." });
  return { subtitle: `${d.stage === "paid" ? "Put" : d.stage === "ended" ? "Not paid:" : "Putting"} ${d.amount} into ${d.name}`, lines };
}

export function join(j: { name: string; ai: Ai }): Said {
  const ai: Line = j.ai === "off"
    ? { face: "ai", mark: "no", who: AI, text: SERVER_OFF }
    : { face: "ai", mark: "asked", who: AI, text: j.ai === "reading" ? "…" : "If a member asks about money, an outside AI service reads figures. Your words only if you say yes." };
  return {
    subtitle: `Before you join ${j.name}`,
    lines: [
      anyone("Joining puts nothing on the ledger. Group money and rules show there, with members' addresses and shares. Not names."),
      { face: "people", mark: "sees", who: "The members", text: "Get your name and address, and you get theirs. You read the earlier chat; later members read yours." },
      sync("All of it, and it can read the chat."),
      ai,
    ],
    foot: "Leaving later does not take back what members saw.",
  };
}

export function contact(c: { name: string; open: boolean; ai: Ai }): Said {
  return {
    subtitle: `You and ${c.name}`,
    lines: [
      anyone("Not that you are contacts. Payments between you show, without names.", "no"),
      {
        face: "person", mark: "sees", who: c.name, names: [c.name],
        text: c.open ? "Your name, photo and this chat. Can get your address, which shows your money history."
          : "The old chat, and your address if they got it.",
      },
      sync("All of it, and it can read this chat."),
      aiLine(c.ai, "Does not read this chat. Ask about a payment or request and an outside AI service reads its figures."),
    ],
    foot: c.open ? `Removing ${c.name} does not take back old messages or your address.` : "You are no longer contacts. That took nothing back.",
  };
}

export function ask(a: { name: string; others: Others; only: boolean; ai: Ai }): Said {
  const off = a.ai === "off" || a.ai === "group-off";
  const note: Line = off ? { face: "ai", mark: "no", who: AI, text: a.ai === "off" ? SERVER_OFF : GROUP_OFF } : {
    face: "ai", mark: "sees", who: AI,
    text: a.ai === "reading" ? "…" : a.only ? "An outside AI service may read your question and the facts it needs, and may keep them."
      : "An outside AI service may read the question, figures and words of members who said yes, and may keep them.",
  };
  if (a.only) {
    const members = membersLine(a.others, "Nothing. Ask in the group and they see it.", "Nobody else sees it.");
    return {
      subtitle: "Asking Sync, only you",
      lines: [anyone("Nothing.", "no"), { ...members, mark: "no" }, sync("Your question and the answer. It can read both."), note],
      foot: "Names you type may go with it.",
    };
  }
  return {
    subtitle: `Asking Sync in ${a.name}`,
    lines: [
      anyone("Nothing.", "no"),
      membersLine(a.others, "Your question and the answer.", "Whoever joins can read both."),
      sync("Both, and it can read them."),
      note,
    ],
    foot: "New members can read it too.",
  };
}

/** Money from another chain, before the source wallet approves. */
export function cross(c: { into: "you" | "group"; ai: Ai }): Said {
  return {
    subtitle: c.into === "you" ? "Adding money from another chain" : "Paying the group from another chain",
    lines: [
      anyone("Your wallet, your Sync address and the amount. Anyone can link that wallet to your Sync address. Can't be erased."),
      { face: "circle", mark: "sees", who: "Circle", text: "Carries the money over, so it sees the same." },
      sync("Your wallet, the amount and your address, with your name."),
      aiLine(c.ai, "Only if you ask about money. An outside AI service then reads the figures."),
    ],
  };
}
