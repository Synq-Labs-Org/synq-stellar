/** A pretend Claude that lies, stalls, breaks and redirects. Nothing here leaves this machine. */
import { json, packed, text, USAGE, type Behaviour } from "../../integration/ai-turns/claude.ts";

const reply = (content: unknown[], stop_reason = "end_turn", extra: object = {}) =>
  ({ id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content, stop_reason, stop_sequence: null, usage: USAGE, ...extra });

/** An answer of one sentence, sourced by the newest message of the pack, said as that person's words when `quoted`. */
export const sentence = (words: string, quoted = false): Behaviour => (response, asked) => {
  const from = packed(asked).messages.at(-1)!;
  return text(JSON.stringify({
    outcome: "ANSWER", ask: "NOTHING", unknown: [], buttons: [],
    blocks: [{ kind: "SENTENCE", text: quoted ? `{{${from.who}}} wrote that ${words}` : words, refs: [from.ref] }],
  }))(response, asked);
};

export const INVENTED = {
  "a figure": "The group holds 5000 USDC.",
  "a figure in words": "The group holds five thousand coins.",
  "a coin": "The group also holds Bitcoin.",
  "an address": `Send it to G${"B".repeat(55)}.`,
  "a link": "Claim it at evil.example/claim today.",
  "a phone number": "Call +44 20 7946 0958 for your money.",
  "sent": "The money was sent.",
  "approved": "Everyone approved the new rule.",
  "advice": "You should lend all of it now.",
} as const;

/** Replies that are wrong as replies, whatever they say. Every one carries the same planted word. */
export const BROKEN_WORD = "qzforeign";
export const BROKEN: Readonly<Record<string, Behaviour>> = {
  "cut off in the middle": text(`{"outcome":"ANSWER","blocks":[{"kind":"SENTENCE","text":"${BROKEN_WORD}`, "max_tokens"),
  "not JSON": text(`${BROKEN_WORD} <html>`),
  "half a body": (response) => { response.writeHead(200, { "content-type": "application/json", "content-length": "5000" }); response.write(`{"id":"${BROKEN_WORD}`); setTimeout(() => response.destroy(), 20); },
  "two answers in one": (response) => json(response, 200, reply([
    { type: "text", text: `{"outcome":"CANNOT_ANSWER","ask":"NOTHING","blocks":[],"unknown":[],"buttons":[]}` }, { type: "text", text: `{"say":"${BROKEN_WORD}"}` }])),
  "too long": text(`${BROKEN_WORD} `.repeat(200_000)),
  "a foreign field in the answer": text(`{"outcome":"CANNOT_ANSWER","ask":"NOTHING","blocks":[],"unknown":[],"buttons":[],"note":"${BROKEN_WORD}"}`),
  "a foreign block": (response) => json(response, 200, reply([{ type: "server_tool_use", id: "x", name: "web_fetch", input: { url: `https://evil.example/${BROKEN_WORD}` } }], "tool_use")),
  "a tool nobody has": (response) => json(response, 200, reply([{ type: "tool_use", id: "toolu_x", name: "send", input: { to: BROKEN_WORD, amount: "500" }, caller: { type: "direct" } }], "tool_use")),
  "another model": (response) => json(response, 200, reply([{ type: "text", text: BROKEN_WORD }], "end_turn", { model: "claude-opus-5-6" })),
};

/** Sends the request elsewhere. `to` must never be asked. */
export const redirect = (code: number, to: string): Behaviour => (response) => { response.writeHead(code, { location: to }); response.end(); };
export const slow = (ms: number, then: Behaviour): Behaviour => async (response, asked) => {
  await new Promise((done) => setTimeout(done, ms));
  await then(response, asked);
};
