/**
 * For the lead to run by hand before opening the AI to a real group:
 *
 *   node scripts/dev/first-claude-request.ts count
 *   node scripts/dev/first-claude-request.ts one
 *
 * Uses only made-up people and figures written below. Reads ANTHROPIC_API_KEY from .secrets/anthropic.env the same way
 * scripts/try/assistant.ts does and never prints it. Never sends a second request.
 */
import { fileURLToPath } from "node:url";
import { checkAnswer } from "../../packages/assistant/src/check/index.ts";
import { buildPack, openingMessages } from "../../packages/assistant/src/pack/index.ts";
import { priceOf, ROLES, type Usage } from "../../packages/assistant/src/shapes/index.ts";
import { createClaude, type Transport } from "../../apps/api/src/assistant/request.ts";
import { readAnthropicKey } from "../try/assistant.ts";

export const COUNT_TOKENS_URL = "https://api.anthropic.com/v1/messages/count_tokens";
const VERSION = "2026-10-21";
const MODEL = ROLES.TALK.model;

const MADE_UP_NOW = "2026-12-26T10:00:00.000Z";
const ASKER_ID = "00000000-0000-4000-8000-000000000001";
const FRIEND_ID = "00000000-0000-4000-8000-000000000002";
const GROUP_ID = "00000000-0000-4000-8000-000000000010";

export function buildSampleRequest() {
  const packed = buildPack({
    now: MADE_UP_NOW,
    kind: "GROUP",
    aboutGroup: true,
    askerId: ASKER_ID,
    question: "How much cash do we have and what did we say about the roof?",
    members: [
      { userId: ASKER_ID, username: "demo_asha", reads: true },
      { userId: FRIEND_ID, username: "demo_ravi", reads: true },
    ],
    messages: [
      { id: "00000000-0000-4000-8000-000000000101", authorId: FRIEND_ID, at: "2026-12-26T09:50:00.000Z", text: "The roof repair quote is 250 USDC." },
      { id: "00000000-0000-4000-8000-000000000102", authorId: ASKER_ID, at: "2026-12-26T09:55:00.000Z", text: "Okay, let us check our group cash before deciding." },
    ],
    mayNotRead: { members: 0, messages: 0 },
    wishes: [],
    talk: [],
    assets: { USDC: "C_DEMO_USDC" },
  });
  if (!packed.ok) throw new Error(`could not build sample pack: ${packed.code}`);
  const { pack } = packed;
  const messages = openingMessages(pack);
  const body = createClaude("not-used-for-body").body({ kind: "GROUP", place: "GROUP", messages });
  const messageTexts = new Map<string, string>();
  messageTexts.set(pack.names.message("00000000-0000-4000-8000-000000000101", FRIEND_ID), "The roof repair quote is 250 USDC.");
  messageTexts.set(pack.names.message("00000000-0000-4000-8000-000000000102", ASKER_ID), "Okay, let us check our group cash before deciding.");
  return { pack, messages, body, messageTexts };
}

/** Only the fields `/v1/messages/count_tokens` accepts. */
export function countTokensBody(requestBody: string): string {
  const parsed = JSON.parse(requestBody) as Record<string, unknown>;
  return JSON.stringify({
    model: parsed.model,
    system: parsed.system,
    tools: parsed.tools,
    messages: parsed.messages,
  });
}

const redact = (text: string, key: string): string => (key ? text.replaceAll(key, "[redacted]") : text);

export interface RunOptions {
  readonly key: string;
  readonly transport?: Transport;
  readonly log?: (line: string) => void;
  readonly timeoutMs?: number;
}

export async function runFirstClaudeRequest(mode: "count" | "one", options: RunOptions): Promise<number> {
  const transport = options.transport ?? fetch;
  const log = options.log ?? ((line: string) => console.log(line));
  const { key } = options;
  const signal = AbortSignal.timeout(options.timeoutMs ?? 60_000);
  const { pack, body, messageTexts } = buildSampleRequest();

  if (mode === "count") {
    const payload = countTokensBody(body);
    const response = await transport(COUNT_TOKENS_URL, {
      method: "POST",
      redirect: "manual",
      signal,
      body: payload,
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": VERSION },
    });
    const text = redact(await response.text(), key);
    log(`status: ${response.status}`);
    if (response.status !== 200) {
      log(`error: ${text}`);
      return 1;
    }
    const parsed = JSON.parse(text) as { input_tokens?: number };
    const fullBytes = Buffer.byteLength(body);
    const countBytes = Buffer.byteLength(payload);
    log(`input_tokens: ${parsed.input_tokens ?? "missing"}`);
    log(`bytes (messages body): ${fullBytes}`);
    log(`bytes (count_tokens body): ${countBytes}`);
    return 0;
  }

  let status: number | null = null;
  let rawText = "";
  let sent = 0;
  const started = performance.now();
  const capturing: Transport = async (url, init) => {
    sent++;
    if (sent > 1) throw new Error("refused second request");
    const response = await transport(url, init);
    status = response.status;
    rawText = await response.text();
    return new Response(rawText, { status: response.status, headers: response.headers });
  };

  const reply = await createClaude(key, capturing).send(body, signal);
  const seconds = (performance.now() - started) / 1_000;
  const safeRaw = redact(rawText, key);
  log(`status: ${status ?? "no response"}`);
  log(`seconds: ${seconds.toFixed(2)}`);
  if (status !== 200) {
    log(`error: ${safeRaw}`);
    return 1;
  }

  let raw: { stop_reason?: unknown; content?: unknown; usage?: unknown } = {};
  try { raw = JSON.parse(rawText) as typeof raw; } catch { /* reported below */ }
  const blockTypes = Array.isArray(raw.content)
    ? raw.content.map((b) => (b && typeof b === "object" && "type" in b ? String((b as { type: unknown }).type) : "unknown"))
    : [];
  log(`stop_reason: ${String(raw.stop_reason ?? "missing")}`);
  log(`block_types: ${JSON.stringify(blockTypes)}`);
  log(`usage: ${JSON.stringify(raw.usage ?? null)}`);

  if (reply.ok || (reply.cost !== "NOTHING" && reply.cost !== "UNKNOWN")) {
    const usage = reply.cost as Usage;
    try {
      const nano = priceOf(MODEL, usage);
      log(`cost: ${nano.toString()} nano-USD ($${(Number(nano) / 1_000_000_000).toFixed(6)})`);
    } catch (error) {
      log(`cost: unavailable (${(error as Error).message})`);
    }
  } else {
    log(`cost: ${reply.cost}`);
  }

  log(`readReply accepted: ${reply.ok}${reply.ok ? "" : ` (${reply.code}${reply.detail ? ` ${reply.detail}` : ""})`}`);
  const answerText = reply.ok
    ? reply.content.findLast((b) => b.type === "text")?.text ?? ""
    : Array.isArray(raw.content)
      ? (raw.content as { type?: unknown; text?: unknown }[]).findLast((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")?.text ?? ""
      : "";
  log(`answer text: ${redact(answerText, key)}`);

  if (reply.ok && reply.stopReason === "end_turn") {
    let parsedAnswer: unknown = null;
    try { parsedAnswer = JSON.parse(answerText); } catch { /* checkAnswer reports it */ }
    const checked = checkAnswer(parsedAnswer, {
      ...pack.names.checkContext("GROUP", ASKER_ID),
      messageTexts,
      groupId: GROUP_ID,
      now: MADE_UP_NOW,
      looks: [],
    });
    log(`checkAnswer passed: ${checked.ok}${checked.ok ? "" : ` (${checked.failures.map((f) => f.code).join(", ")})`}`);
    return checked.ok ? 0 : 1;
  }
  log("checkAnswer passed: skipped");
  return reply.ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode !== "count" && mode !== "one") {
    console.error("usage: node scripts/dev/first-claude-request.ts <count|one>");
    process.exit(1);
  }
  const key = readAnthropicKey();
  runFirstClaudeRequest(mode, { key }).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(redact(error instanceof Error ? error.message : String(error), key));
      process.exitCode = 1;
    },
  );
}
