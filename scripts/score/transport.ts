/**
 * Spend-guarded, host-locked Anthropic transport with model swapping.
 * The API key is read only in live mode, never printed, and never leaves this closure.
 */
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_URL, type Transport } from "../../apps/api/src/assistant/request.ts";
import { PRICES, ROLES, type PricedModel, type Usage } from "../../packages/assistant/src/shapes/index.ts";
import type { ScoreModel } from "./types.ts";

export const MAX_ALLOWED_USD = 5;
const NANO_USD = 1_000_000_000n;

export const modelIdFor = (model: ScoreModel): PricedModel =>
  model === "sonnet" ? "claude-sonnet-5-6" : "claude-haiku-5-5";

export function parseMaxUsd(raw: string | undefined): bigint {
  if (raw === undefined || raw.trim() === "") {
    throw new Error("--max-usd is required (no default, maximum 5)");
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_ALLOWED_USD) {
    throw new Error(`--max-usd must be a positive number <= ${MAX_ALLOWED_USD}`);
  }
  return BigInt(Math.floor(value * 1_000_000_000));
}

export function readScoreKey(secretsDir = process.env.SYNC_SECRETS_DIR): string {
  if (!secretsDir) throw new Error("SYNC_SECRETS_DIR must be set for a real run");
  const file = join(secretsDir, "anthropic.env");
  chmodSync(file, 0o600);
  const key = /^ANTHROPIC_API_KEY=(\S+)$/m.exec(readFileSync(file, "utf8"))?.[1];
  if (!key) throw new Error("anthropic.env holds no ANTHROPIC_API_KEY line");
  if (key.startsWith("sk-ant-admin") || !/^[\x21-\x7e]+$/.test(key)) {
    throw new Error("ANTHROPIC_API_KEY must be a non-admin key containing only visible ASCII");
  }
  return key;
}

export function assertAllowedHost(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Refusing malformed URL");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "api.anthropic.com" || url !== CLAUDE_URL) {
    throw new Error("Refusing request to non-Anthropic host");
  }
}

export function extractUsage(payload: unknown): Usage | null {
  if (!payload || typeof payload !== "object" || !("usage" in payload)) return null;
  const u = (payload as { usage?: Record<string, unknown> }).usage;
  if (!u || typeof u !== "object") return null;
  const num = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
  if (typeof u.input_tokens !== "number" || typeof u.output_tokens !== "number") return null;
  const cache = u.cache_creation && typeof u.cache_creation === "object"
    ? u.cache_creation as Record<string, unknown>
    : null;
  const five = cache ? num(cache.ephemeral_5m_input_tokens) : 0;
  const one = cache ? num(cache.ephemeral_1h_input_tokens) : 0;
  const totalWrite = num(u.cache_creation_input_tokens);
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite5m: five,
    cacheWrite1h: Math.max(one, totalWrite - five),
  };
}

export function computeCostNanoUsd(model: PricedModel, usage: Usage): bigint {
  const p = PRICES[model];
  return BigInt(usage.input) * p.input
    + BigInt(usage.cacheWrite5m) * p.cacheWrite5m
    + BigInt(usage.cacheWrite1h) * p.cacheWrite1h
    + BigInt(usage.cacheRead) * p.cacheRead
    + BigInt(usage.output) * p.output;
}

export function worstRequestCostNanoUsd(model: PricedModel, bodyBytes: number, maxTokens: number): bigint {
  const p = PRICES[model];
  const safeMax = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : 2_000;
  return BigInt(bodyBytes) * p.cacheWrite5m + BigInt(safeMax) * p.output;
}

export interface RecordedCall {
  readonly requestBody: string;
  readonly stopReason: string | null;
  readonly usage: Usage | null;
  readonly costNanoUsd: bigint;
  readonly status: number;
  readonly toolsCalled: readonly string[];
  readonly isRepair: boolean;
  readonly repairCodes: readonly string[];
  readonly budgetRefused?: boolean;
  /** What the model wrote as its answer, before our check. Everything asked here is made up. */
  readonly wrote?: string;
  readonly ms?: number;
  readonly at?: number;
}

export interface GuardedTransportOptions {
  /** Tries another thinking effort than the app's own. */
  readonly effort?: string | undefined;
  readonly model: ScoreModel;
  readonly maxNanoUsd: bigint;
  readonly apiKey: string;
  readonly inner?: Transport;
  readonly onCall?: (call: RecordedCall) => void;
}

export interface GuardedTransport {
  readonly transport: Transport;
  readonly modelId: PricedModel;
  readonly budgetExceeded: () => boolean;
  readonly settledNanoUsd: () => bigint;
  readonly heldNanoUsd: () => bigint;
  readonly totalReservedOrSpentNanoUsd: () => bigint;
  readonly calls: () => readonly RecordedCall[];
}

export function parseRepairCodes(requestJson: Record<string, unknown>): { isRepair: boolean; repairCodes: string[] } {
  const msgs = Array.isArray(requestJson.messages) ? requestJson.messages : [];
  const last = msgs.at(-1) as { role?: string; content?: unknown } | undefined;
  if (!last || last.role !== "user" || !Array.isArray(last.content)) return { isRepair: false, repairCodes: [] };
  const text = last.content
    .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
    .map((b) => b.text)
    .join(" ");
  const m = /^The answer was not accepted: ([^.]+)\./.exec(text);
  if (!m) return { isRepair: false, repairCodes: [] };
  const codes = [...new Set(m[1]!.split(",").map((part) => part.trim().split(/\s+/)[0]!).filter(Boolean))];
  return { isRepair: true, repairCodes: codes };
}

function extractToolNames(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const names: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: unknown }).type === "tool_use" && typeof (b as { name?: unknown }).name === "string") {
      names.push((b as { name: string }).name);
    }
  }
  return names;
}

const lastText = (content: unknown): string =>
  (Array.isArray(content) ? content as { type?: unknown; text?: unknown }[] : []).findLast((b) => b?.type === "text" && typeof b.text === "string")?.text as string | undefined ?? "";

export function createGuardedTransport(opts: GuardedTransportOptions): GuardedTransport {
  const targetModel = modelIdFor(opts.model);
  const inner = opts.inner ?? fetch;
  let settled = 0n;
  let held = 0n;
  let exceeded = false;
  const recorded: RecordedCall[] = [];

  const transport: Transport = async (url, init) => {
    assertAllowedHost(url);
    const rawBody = typeof init.body === "string" ? init.body : "";
    let parsedBody: Record<string, unknown>;
    try {
      parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new Error("Outgoing request body is not JSON");
    }
    const { isRepair, repairCodes } = parseRepairCodes(parsedBody);
    // Swap the model in the transport, never in the app.
    parsedBody.model = targetModel;
    if (opts.effort) parsedBody.output_config = { ...(parsedBody.output_config as object), effort: opts.effort };
    const outBody = JSON.stringify(parsedBody);
    const maxTokens = typeof parsedBody.max_tokens === "number" ? parsedBody.max_tokens : 2_000;
    const hold = worstRequestCostNanoUsd(targetModel, Buffer.byteLength(outBody), maxTokens);

    if (exceeded || settled + held + hold > opts.maxNanoUsd) {
      exceeded = true;
      const call: RecordedCall = {
        requestBody: rawBody, stopReason: null, usage: null, costNanoUsd: 0n,
        status: 429, toolsCalled: [], isRepair, repairCodes, budgetRefused: true,
      };
      recorded.push(call);
      opts.onCall?.(call);
      return new Response(
        JSON.stringify({ error: { type: "rate_limit_error", details: { error_code: "score_budget_cap" } } }),
        { status: 429, headers: { "content-type": "application/json", "x-should-retry": "false" } },
      );
    }

    held += hold;
    let settledHold = false;
    const releaseHold = (actual: bigint) => {
      if (settledHold) return;
      settledHold = true;
      held -= hold;
      settled += actual;
    };

    const began = performance.now();
    try {
      const headers = new Headers(init.headers);
      headers.set("x-api-key", opts.apiKey);
      const response = await inner(url, { ...init, headers, body: outBody, redirect: "manual" });
      if (response.status !== 200) {
        // 4xx and 529 are rejected by Anthropic before billing; other 5xx stay held conservatively.
        const cost = (response.status >= 400 && response.status < 500) || response.status === 529 ? 0n : hold;
        releaseHold(cost);
        const call: RecordedCall = {
          requestBody: rawBody, stopReason: null, usage: null, costNanoUsd: cost,
          status: response.status, toolsCalled: [], isRepair, repairCodes,
        };
        recorded.push(call);
        opts.onCall?.(call);
        return response;
      }

      const text = await response.text();
      let reply: Record<string, unknown>;
      try {
        reply = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // Unreadable 200 reply: keep full worst-case hold conservatively.
        releaseHold(hold);
        const call: RecordedCall = {
          requestBody: rawBody, stopReason: null, usage: null, costNanoUsd: hold,
          status: 200, toolsCalled: [], isRepair, repairCodes,
        };
        recorded.push(call);
        opts.onCall?.(call);
        return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
      }

      const usage = extractUsage(reply);
      const cost = usage ? computeCostNanoUsd(targetModel, usage) : hold;
      releaseHold(cost);
      const toolsCalled = extractToolNames(reply.content);
      const stopReason = typeof reply.stop_reason === "string" ? reply.stop_reason : null;
      const call: RecordedCall = {
        requestBody: rawBody, stopReason, usage, costNanoUsd: cost,
        status: 200, toolsCalled, isRepair, repairCodes,
        ms: Math.round(performance.now() - began),
        at: Date.now() - Math.round(performance.now() - began),
        ...(stopReason === "tool_use" ? {} : { wrote: lastText(reply.content) }),
      };
      recorded.push(call);
      opts.onCall?.(call);

      // Only the model's name is swapped back. Thinking goes on to the app as it came, as it would without this script.
      const sanitized = {
        ...reply,
        model: ROLES.TALK.model,
      };
      return new Response(JSON.stringify(sanitized), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    } catch (error) {
      // Request may have left: keep full worst-case hold conservatively.
      releaseHold(hold);
      const call: RecordedCall = {
        requestBody: rawBody, stopReason: null, usage: null, costNanoUsd: hold,
        status: 0, toolsCalled: [], isRepair, repairCodes,
      };
      recorded.push(call);
      opts.onCall?.(call);
      throw error;
    }
  };

  return {
    transport,
    modelId: targetModel,
    budgetExceeded: () => exceeded,
    settledNanoUsd: () => settled,
    heldNanoUsd: () => held,
    totalReservedOrSpentNanoUsd: () => settled + held,
    calls: () => recorded,
  };
}

export const nanoUsdToUsd = (nano: bigint): number => Number(nano) / Number(NANO_USD);
