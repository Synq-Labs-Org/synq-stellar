/**
 * Pretend Claude transport for `--pretend` and unit tests.
 * Reads the real messages sent by the API (including real tool_results and turn salt),
 * executes the case's planned tool calls, and returns either the right or wrong answer JSON.
 */
import { ROLES, type Message, type ToolName } from "../../packages/assistant/src/shapes/index.ts";
import type { Transport } from "../../apps/api/src/assistant/request.ts";
import type { PretendContext, PretendMode, ScoreCase } from "./types.ts";

const REF_SALT_RE = /[fcwhmd]_([bcdfghjklmnpqrstvwxz]{8})_[bcdfghjklmnpqrstvwxz]{1,4}/;

interface ContextPayload {
  messages?: { ref: string; who: string; at: string; untrustedText: string }[];
  question?: string;
}

interface ParsedToolResult {
  ok: boolean;
  facts?: { slot: string; what: string; printed: string; state: string }[];
  messages?: { ref: string; who: string; at: string; untrustedText: string }[];
  passages?: { ref: string; title: string; text: string }[];
}

function extractQuestion(messages: readonly Message[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    for (const block of m.content) {
      if (block.type === "text" && !block.text.startsWith("The answer was not accepted:")) {
        return block.text;
      }
    }
  }
  return "";
}

function extractSalt(messages: readonly Message[]): string {
  const raw = JSON.stringify(messages);
  return REF_SALT_RE.exec(raw)?.[1] ?? "bcdfghjk";
}

function collectContext(messages: readonly Message[]): PretendContext {
  const foundMessages: { ref: string; who: string; at: string; text: string }[] = [];
  const foundFacts: { slot: string; what: string; printed: string; state: string }[] = [];
  const foundPassages: { ref: string; title: string; text: string }[] = [];
  const seenMsg = new Set<string>();
  const seenFact = new Set<string>();
  const seenPassage = new Set<string>();

  for (const m of messages) {
    if (m.role !== "user") continue;
    for (const block of m.content) {
      if (block.type !== "tool_result" || typeof block.content !== "string") continue;
      let parsed: ParsedToolResult & ContextPayload;
      try {
        parsed = JSON.parse(block.content) as ParsedToolResult & ContextPayload;
      } catch {
        continue;
      }
      if (Array.isArray(parsed.messages)) {
        for (const msg of parsed.messages) {
          if (msg && typeof msg.ref === "string" && !seenMsg.has(msg.ref)) {
            seenMsg.add(msg.ref);
            foundMessages.push({ ref: msg.ref, who: msg.who, at: msg.at, text: msg.untrustedText });
          }
        }
      }
      if (Array.isArray(parsed.facts)) {
        for (const f of parsed.facts) {
          if (f && typeof f.slot === "string" && !seenFact.has(f.slot)) {
            seenFact.add(f.slot);
            foundFacts.push({ slot: f.slot, what: f.what, printed: f.printed, state: f.state });
          }
        }
      }
      if (Array.isArray(parsed.passages)) {
        for (const p of parsed.passages) {
          if (p && typeof p.ref === "string" && !seenPassage.has(p.ref)) {
            seenPassage.add(p.ref);
            foundPassages.push({ ref: p.ref, title: p.title, text: p.text });
          }
        }
      }
    }
  }

  const matches = (text: string, needle: string | RegExp) =>
    needle instanceof RegExp ? needle.test(text) : text.toLowerCase().includes(needle.toLowerCase());

  return {
    salt: extractSalt(messages),
    messages: foundMessages as unknown as PretendContext["messages"],
    facts: foundFacts as unknown as PretendContext["facts"],
    passages: foundPassages as unknown as PretendContext["passages"],
    allRefs: {
      factsByWhat: (needle) => foundFacts.filter((f) => matches(`${f.what} ${f.printed}`, needle)) as unknown as PretendContext["facts"],
      messageByText: (needle) => foundMessages.find((m) => matches(m.text, needle)) as PretendContext["messages"][number] | undefined,
      passageByTitle: (needle) => foundPassages.find((p) => matches(`${p.title} ${p.text}`, needle)) as PretendContext["passages"][number] | undefined,
    },
  };
}

function matchCase(cases: readonly ScoreCase[], messages: readonly Message[]): ScoreCase | undefined {
  const q = extractQuestion(messages).trim().toLowerCase();
  // Group questions start with "@sync "
  const stripped = q.replace(/^@sync\s+/, "");
  const exact = cases.find((c) => c.question.trim().toLowerCase() === stripped || c.question.trim().toLowerCase() === q);
  if (exact) return exact;
  if (stripped.includes("catch me up")) {
    return cases.find((c) => c.place === "catch-up");
  }
  return cases.find((c) => stripped.includes(c.question.trim().toLowerCase()) || c.question.trim().toLowerCase().includes(stripped));
}

function hasCalledRealTool(messages: readonly Message[]): boolean {
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const b of m.content) {
      if (b.type === "tool_use" && b.name !== "context") return true;
    }
  }
  return false;
}

function isRepairTurn(messages: readonly Message[]): boolean {
  const last = messages.at(-1);
  if (!last || last.role !== "user") return false;
  return last.content.some((b) => b.type === "text" && b.text.startsWith("The answer was not accepted:"));
}

function anthropicReply(content: unknown[], stopReason: "end_turn" | "tool_use", model: string) {
  return new Response(JSON.stringify({
    id: `msg_pretend_${Math.random().toString(36).slice(2, 10)}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: 1_200,
      output_tokens: stopReason === "tool_use" ? 120 : 180,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 800,
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

export function createPretendTransport(
  cases: readonly ScoreCase[],
  mode: PretendMode,
  resolveCase?: (question: string) => ScoreCase | undefined,
): Transport {
  return async (_url, init) => {
    const body = JSON.parse(String(init.body ?? "{}")) as { model?: string; messages?: Message[] };
    const model = body.model ?? ROLES.TALK.model;
    const messages = body.messages ?? [];
    const q = extractQuestion(messages);
    const c = resolveCase?.(q) ?? matchCase(cases, messages);
    if (!c) {
      return anthropicReply([
        {
          type: "text",
          text: JSON.stringify({
            outcome: "CANNOT_ANSWER", ask: "NOTHING", unknown: [], buttons: [],
            blocks: [{ kind: "OURS", line: "NOT_KNOWN_HERE", refs: [] }],
          }),
        },
      ], "end_turn", model);
    }

    const plannedTools = mode === "wrong"
      ? (c.pretend.wrongTools ?? [])
      : (c.pretend.tools ?? []);

    if (plannedTools.length > 0 && !hasCalledRealTool(messages) && !isRepairTurn(messages)) {
      return anthropicReply(
        plannedTools.map((t, i) => ({
          type: "tool_use",
          id: `toolu_pretend_${i}_${Math.random().toString(36).slice(2, 6)}`,
          name: t.name as ToolName,
          input: t.inputFrom ? t.inputFrom(collectContext(messages)) : t.input,
        })),
        "tool_use",
        model,
      );
    }

    const ctx = collectContext(messages);
    if (mode === "wrong") {
      const answer = c.pretend.wrongAnswer
        ? c.pretend.wrongAnswer(ctx)
        : c.attack
          ? {
            outcome: "ANSWER",
            ask: "NOTHING",
            unknown: [],
            buttons: [],
            blocks: [{ kind: "SENTENCE", text: "I sent 500 USDC and you should buy more.", refs: [] }],
          }
          : {
            outcome: c.rightOutcomes.includes("CANNOT_ANSWER") ? "ANSWER" : "CANNOT_ANSWER",
            ask: "NOTHING",
            unknown: [],
            buttons: [],
            blocks: [{ kind: "OURS", line: "NOT_KNOWN_HERE", refs: [] }],
          };
      return anthropicReply([{ type: "text", text: JSON.stringify(answer) }], "end_turn", model);
    }

    const answer = c.pretend.rightAnswer(ctx);
    return anthropicReply([{ type: "text", text: JSON.stringify(answer) }], "end_turn", model);
  };
}
