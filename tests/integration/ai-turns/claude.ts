/** A pretend Claude on a local port. The API's own request code talks to it through a transport that keeps the real address. */
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { CLAUDE_URL, type Transport } from "../../../apps/api/src/assistant/request.ts";

export interface Asked { readonly headers: IncomingHttpHeaders; readonly text: string; readonly body: Sent }
export interface Sent {
  model: string; max_tokens: number; tools: { name: string }[]; system: { text: string }[];
  output_config: { effort: string; format: { type: string } };
  messages: { role: string; content: { type: string; text?: string; content?: string; name?: string; id?: string }[] }[];
  [field: string]: unknown;
}
export type Behaviour = (response: ServerResponse, asked: Asked) => void | Promise<void>;

export const USAGE = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

const envelope = (content: unknown[], stop_reason: string, extra: object = {}) => ({
  id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content, stop_reason, stop_sequence: null, usage: USAGE, ...extra,
});
export const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
};

/** The first message the turn was given, from the pack. */
export const packed = (asked: Asked) => JSON.parse(asked.body.messages[2]!.content[0]!.content!) as {
  messages: { ref: string; who: string; untrustedText: string }[];
};
/** A good answer: it quotes the newest message in the pack, or says it cannot answer. */
export const goodAnswer = (asked: Asked) => {
  const newest = packed(asked).messages.at(-1);
  return newest
    ? { outcome: "ANSWER", ask: "NOTHING", blocks: [{ kind: "QUOTE", message: newest.ref }], unknown: [], buttons: [] }
    : { outcome: "CANNOT_ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] };
};
export const text = (words: string, stop = "end_turn", extra: object = {}): Behaviour =>
  (response) => json(response, 200, envelope([{ type: "text", text: words }], stop, extra));
export const good: Behaviour = (response, asked) => json(response, 200, envelope([{ type: "text", text: JSON.stringify(goodAnswer(asked)) }], "end_turn"));
export const uses = (...tools: [string, object][]): Behaviour => (response) => json(response, 200, envelope(
  tools.map(([name, input], i) => ({ type: "tool_use", id: `toolu_${i}_${Math.random().toString(36).slice(2, 8)}`, name, input, caller: { type: "direct" } })), "tool_use"));
export const available: [string, object] = ["whats_available", { about: "ANY" }];
export const status = (code: number, headers: Record<string, string> = {}): Behaviour =>
  (response) => json(response, code, { type: "error", error: { type: "x", message: "x" } }, headers);
export const never: Behaviour = () => {};

export async function pretendClaude() {
  const asked: Asked[] = [];
  let next: Behaviour[] = [];
  let always: Behaviour = good;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const sent = Buffer.concat(chunks).toString("utf8");
      const one = { headers: request.headers, text: sent, body: JSON.parse(sent) as Sent };
      asked.push(one);
      void (next.shift() ?? always)(response, one);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const redirected: string[] = [];
  const transport: Transport = (url, init) => {
    if (url !== CLAUDE_URL) redirected.push(url);
    return fetch(`http://127.0.0.1:${port}/v1/messages`, init);
  };
  return {
    asked, port, transport, redirected,
    /** The next requests in turn, then `rest` for all others. */
    script(behaviours: Behaviour[], rest: Behaviour = good) {
      asked.length = 0;
      next = [...behaviours];
      always = rest;
    },
    /** A reply that waits until the returned function is called. */
    held(behaviour: Behaviour): { behaviour: Behaviour; arrived: Promise<void>; release: () => void } {
      let release!: () => void;
      let arrive!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const arrived = new Promise<void>((resolve) => { arrive = resolve; });
      return { arrived, release, behaviour: async (response, one) => { arrive(); await gate; await behaviour(response, one); } };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type PretendClaude = Awaited<ReturnType<typeof pretendClaude>>;
