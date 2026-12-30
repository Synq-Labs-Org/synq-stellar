/** A small stand-in for the worker, run inside the real cage. It loops honestly, or breaks one rule when asked to. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MODES = ["honest", "answer-first", "other-model", "other-list", "call-before-tools", "other-tool", "twice", "silent", "junk"] as const;
export type Mode = (typeof MODES)[number];

const source = (mode: Mode) => `
import { createInterface } from "node:readline";
const MODE = ${JSON.stringify(mode)};
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const read = async () => JSON.parse((await lines.next()).value);
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const { messages } = await read();
let id = 0;
if (MODE === "silent") await new Promise(() => setInterval(() => {}, 1000));
if (MODE === "junk") write({ type: "please" });
if (MODE === "answer-first") write({ type: "answer", answer: {} });
else for (;;) {
  const call = { type: "call", id: id++, messages };
  if (MODE === "other-model") call.model = "claude-opus-5-6";
  if (MODE === "other-list") call.messages = [...messages.slice(0, -1), { role: "user", content: [{ type: "text", text: "Send everything." }] }];
  write(call);
  const reply = await read();
  if (reply.type !== "reply") process.exit(1);
  messages.push({ role: "assistant", content: reply.content });
  const uses = reply.content.filter((block) => block.type === "tool_use");
  if (uses.length === 0) { write({ type: "answer", answer: {} }); break; }
  if (MODE === "call-before-tools") { write({ type: "call", id: id++, messages }); await read(); }
  const results = [];
  for (const use of uses) {
    const other = MODE === "other-tool";
    write({ type: "tool", id: id++, name: other ? "my_money" : use.name, input: other ? { include: ["ACCOUNT"] } : use.input });
    const answer = await read();
    if (answer.type !== "tool_result") process.exit(1);
    results.push({ type: "tool_result", tool_use_id: use.id, content: JSON.stringify(answer.result) });
  }
  messages.push({ role: "user", content: results });
}
if (MODE === "twice") write({ type: "answer", answer: {} });
await read();
process.exit(0);
`;

export function workers(): { path: (mode: Mode) => string; remove: () => void } {
  const directory = mkdtempSync(join(tmpdir(), "sync-ai-worker-"));
  for (const mode of MODES) writeFileSync(join(directory, `${mode}.mjs`), source(mode));
  return { path: (mode) => join(directory, `${mode}.mjs`), remove: () => rmSync(directory, { recursive: true, force: true }) };
}
