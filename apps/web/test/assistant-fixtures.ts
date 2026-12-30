/** Made-up answers and turns in the server's shapes, for unit tests only. */
export const AT = "2026-12-25T10:00:00.000Z";
const salt = "bcdfghjk";
export const MESSAGE_ID = "00000000-0000-4000-8000-000000000002";

export const BLOCKS = {
  sentence: {
    kind: "SENTENCE",
    parts: [{ kind: "TEXT", text: "The group holds " }, { kind: "FACT", fact: `f_${salt}_b`, printed: "300.00 USDC · group cash · ledger 16:40" }, { kind: "TEXT", text: " for " }, { kind: "PERSON", person: `m_${salt}_b`, name: "Mei" }],
    sources: [{ kind: "FACT", printed: "300.00 USDC · group cash · ledger 16:40" }, { kind: "MESSAGE", messageId: MESSAGE_ID, name: "Mei", at: AT }, { kind: "WISH", name: "Ravi" }, { kind: "HELP", title: "Leaving a group" }],
  },
  quote: { kind: "QUOTE", messageId: MESSAGE_ID, name: "Mei", at: AT, text: "Keep <b>20%</b> in cash\nplease: https://example.invalid ![x](https://example.invalid/x.png)" },
  help: { kind: "HELP", title: "Leaving a group", text: "You take your share with you.\nNobody can stop that." },
};

export const answer = (over: Record<string, unknown> = {}) => ({
  outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [BLOCKS.sentence], unknown: [], buttons: [], searched: [], catchUp: null, closing: null, ...over,
});

export const GOOD = {
  "a sentence with every source": answer(),
  "a sentence with structured fact source": answer({
    blocks: [{
      kind: "SENTENCE",
      parts: [{ kind: "TEXT", text: "The group holds " }, { kind: "FACT", fact: `f_${salt}_b`, printed: "300.00 USDC · group cash · ledger 16:40" }],
      sources: [{ kind: "FACT", printed: "300.00 USDC · group cash · ledger 16:40", value: "300.00 USDC", what: "group cash", source: "ledger", at: AT, state: "OK" }],
    }],
  }),
  "an unfinished structured fact source": answer({
    blocks: [{
      kind: "SENTENCE",
      parts: [{ kind: "FACT", fact: `f_${salt}_b`, printed: "40.00 USDC · payment · Sync records 16:40 · sent, not confirmed · don't send it again" }],
      sources: [{ kind: "FACT", printed: "40.00 USDC · payment · Sync records 16:40 · sent, not confirmed · don't send it again", value: "40.00 USDC", what: "payment", source: "Sync records", at: AT, state: "UNFINISHED", pending: "UNCONFIRMED" }],
    }],
  }),
  "a quote and a help passage": answer({ blocks: [BLOCKS.quote, BLOCKS.help] }),
  "unknowns, buttons, searched and the closing line": answer({
    unknown: ["Not known · free to take out now"], searched: ["cash", "lend"], closing: "NO_ADVICE",
    buttons: [{ kind: "SOURCE", messageId: MESSAGE_ID }, { kind: "SCREEN", screen: "SEND" }],
  }),
  "a catch-up": answer({ blocks: [], catchUp: { from: AT, to: AT, read: 12, mayNotRead: 2, mostUnread: false } }),
  "a ready answer": answer({ outcome: "CANNOT_ANSWER", reason: "LANGUAGE", blocks: [] }),
  "a draft": answer({ buttons: [{ kind: "DRAFT", draft: { ref: `d_${salt}_b`, endsAt: AT, fields: { kind: "DEPOSIT", coin: { value: "USDC", origin: { from: "ASKER", span: { start: 0, end: 4 } } }, amount: null } } }] }),
};

export const turn = (over: Record<string, unknown> = {}) => ({
  id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", kind: "GROUP", asker: "cccccccc-1111-4111-8111-cccccccccccc", questionEvent: MESSAGE_ID, question: null,
  state: "DONE", reason: null, sentence: null, answer: answer(), wrong: null, createdAt: AT, ...over,
});

export const NOTICE = { version: 2, lines: ["Group line one.", "Group line two."] };
export const OWN_NOTICE = { version: 1, lines: ["Own line one.", "Own line two."] };
export const status = (over: {
  available?: boolean;
  me?: boolean;
  switch?: "ON" | "OFF" | "UNSET";
  allowed?: boolean;
  on?: boolean;
  consented?: boolean;
  consentedOlder?: boolean;
  newLines?: string[];
  notice?: { version: number; lines: string[] };
  ownNotice?: { version: number; lines: string[] };
} = {}) => {
  const own = over.switch ?? (over.me === false ? "UNSET" : "ON");
  return {
    available: over.available ?? true,
    reason: over.available === false ? "AI_OFF" : null,
    sentence: over.available === false ? "Sync's AI is off. Everything else works." : null,
    me: { on: own === "ON", switch: own },
    group: {
      allowed: over.allowed ?? true,
      on: over.on ?? true,
      consented: over.consented ?? true,
      consentedOlder: over.consentedOlder ?? false,
      newLines: over.newLines ?? [],
    },
    notice: over.notice ?? NOTICE,
    ownNotice: over.ownNotice ?? OWN_NOTICE,
  };
};
