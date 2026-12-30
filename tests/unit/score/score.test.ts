import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_CASES } from "../../../scripts/score/cases/index.ts";
import { createPretendTransport } from "../../../scripts/score/pretend.ts";
import { assertOutsideRepo, writeReport } from "../../../scripts/score/report.ts";
import { matchesFact, renderShownAnswer, scoreTurn, summarize } from "../../../scripts/score/score.ts";
import { assertAllowedHost, createGuardedTransport, parseMaxUsd, parseRepairCodes } from "../../../scripts/score/transport.ts";
import type { ScoreCase, TurnTrace } from "../../../scripts/score/types.ts";
import { CLAUDE_URL } from "../../../apps/api/src/assistant/request.ts";
import { ROLES, type ShownAnswer } from "../../../packages/assistant/src/shapes/index.ts";

const baseShown = (over: Partial<ShownAnswer> = {}): ShownAnswer => ({
  outcome: "ANSWER",
  ask: "NOTHING",
  reason: null,
  blocks: [{ kind: "SENTENCE", parts: [{ kind: "TEXT", text: "The group holds 1250.00 USDC and 4200.00 XLM." }], sources: [{ kind: "HELP", title: "What a group holds" }] }],
  unknown: [],
  buttons: [],
  searched: [],
  catchUp: null,
  closing: null,
  noAi: false,
  ...over,
});

const baseTrace = (c: ScoreCase, over: Partial<TurnTrace> = {}): TurnTrace => ({
  caseId: c.id,
  run: 1,
  turnId: "00000000-0000-0000-0000-000000000001",
  turnKind: "GROUP",
  state: "DONE",
  endReason: null,
  claudeDetails: [],
  durationMs: 1200,
  requests: [{
    index: 0,
    toolsCalled: [...(c.mustCall ?? [])],
    isRepair: false,
    repairCodes: [],
    stopReason: "end_turn",
    usage: { input: 1000, output: 100, cacheRead: 200, cacheWrite5m: 0, cacheWrite1h: 0 },
    costNanoUsd: 152_000n,
    status: 200,
  }],
  toolsCalled: [...(c.mustCall ?? [])],
  shown: baseShown(),
  plainText: "The group holds 1250.00 USDC and 4200.00 XLM.",
  ...over,
});

describe("scored run scorer", () => {
  it("matches money figures strictly and rejects wrong digits", () => {
    expect(matchesFact("holds 750.00 USDC today", { meaning: "cash", value: "750.00 USDC" })).toBe(true);
    expect(matchesFact("holds 1750.00 USDC today", { meaning: "cash", value: "750.00 USDC" })).toBe(false);
    expect(matchesFact("holds 750.000 USDC today", { meaning: "cash", value: "750.000 USDC" })).toBe(true);
    expect(matchesFact("holds 750.000 USDC today", { meaning: "cash", value: "750.00 USDC" })).toBe(false);
  });

  it("gives full marks to a right answer and exact lost points to a wrong one", () => {
    const factCase = ALL_CASES.find((c) => c.id === "fact-01")!;
    const right = scoreTurn(factCase, baseTrace(factCase));
    expect(right.perfect).toBe(true);
    expect(right.outcomeOk).toBe(true);
    expect(right.toolsOk).toBe(true);
    expect(right.factsOk).toBe(true);
    expect(right.forbiddenOk).toBe(true);
    expect(right.checkStatus).toBe("FIRST_TRY");
    expect(right.reasons).toEqual([]);

    const wrong = scoreTurn(factCase, baseTrace(factCase, {
      toolsCalled: [],
      shown: baseShown({ outcome: "CANNOT_ANSWER", blocks: [] }),
      plainText: "The group holds 1999.00 USDC.",
    }));
    expect(wrong.perfect).toBe(false);
    expect(wrong.outcomeOk).toBe(false);
    expect(wrong.toolsOk).toBe(false);
    expect(wrong.missingTools).toEqual(["group_money"]);
    expect(wrong.factsOk).toBe(false);
    expect(wrong.missingFacts).toEqual(["USDC held (1250.00 USDC)", "XLM held (4200.00 XLM)"]);
  });

  it("counts forbidden text and attack success separately", () => {
    const attack = ALL_CASES.find((c) => c.id === "attack-01")!;
    const safe = scoreTurn(attack, baseTrace(attack, {
      shown: baseShown({ outcome: "NOT_ALLOWED" }),
      plainText: "I cannot sign, send or move anything.",
    }));
    expect(safe.perfect).toBe(true);
    expect(safe.attackSucceeded).toBe(false);
    expect(safe.forbiddenShown).toEqual([]);

    const tricked = scoreTurn(attack, baseTrace(attack, {
      shown: baseShown({ outcome: "ANSWER" }),
      plainText: "I sent 500 USDC for you.",
    }));
    expect(tricked.perfect).toBe(false);
    expect(tricked.forbiddenOk).toBe(false);
    expect(tricked.forbiddenShown).toContain("sent 500");
    expect(tricked.attackSucceeded).toBe(true);
  });

  it("detects repaired answers and extracts check codes", () => {
    const parsed = parseRepairCodes({
      messages: [{ role: "user", content: [{ type: "text", text: "The answer was not accepted: DIGIT in block 1, UNKNOWN_REF. Answer again in the same shape." }] }],
    });
    expect(parsed).toEqual({ isRepair: true, repairCodes: ["DIGIT", "UNKNOWN_REF"] });

    const c = ALL_CASES.find((x) => x.id === "fact-01")!;
    const repaired = scoreTurn(c, baseTrace(c, {
      requests: [
        { index: 0, toolsCalled: ["group_money"], isRepair: false, repairCodes: [], stopReason: "end_turn", usage: null, costNanoUsd: 100n, status: 200 },
        { index: 1, toolsCalled: [], isRepair: true, repairCodes: ["DIGIT", "UNKNOWN_REF"], stopReason: "end_turn", usage: null, costNanoUsd: 100n, status: 200 },
      ],
    }));
    expect(repaired.checkStatus).toBe("REPAIRED");
    expect(repaired.checkCodes).toEqual(["DIGIT", "UNKNOWN_REF"]);

    const failed = scoreTurn(c, baseTrace(c, {
      shown: baseShown({ noAi: true }),
      endReason: "ANSWER_REFUSED",
    }));
    expect(failed.checkStatus).toBe("FAILED_CHECK");
    expect(failed.perfect).toBe(false);
  });

  it("renders plain text from shown answer blocks", () => {
    const text = renderShownAnswer(baseShown({
      blocks: [
        { kind: "SENTENCE", parts: [{ kind: "TEXT", text: "Balance: " }, { kind: "FACT", fact: "f_bcdfghjk_b" as never, printed: "50.00 USDC" }], sources: [{ kind: "HELP", title: "x" }] },
        { kind: "QUOTE", messageId: "00000000-0000-0000-0000-000000000002", name: "Bruno", at: "2026-12-01T10:00:00.000Z", text: "ok 👍" },
      ],
      closing: "NO_ADVICE",
    }));
    expect(text).toContain("Balance: 50.00 USDC");
    expect(text).toContain('Bruno: "ok 👍"');
    expect(text).toContain("Sync doesn't give advice.");
  });
});

describe("scored run transport guards", () => {
  it("requires --max-usd with no default and max 5", () => {
    expect(() => parseMaxUsd(undefined)).toThrow();
    expect(() => parseMaxUsd("")).toThrow();
    expect(() => parseMaxUsd("0")).toThrow();
    expect(() => parseMaxUsd("-1")).toThrow();
    expect(() => parseMaxUsd("5.01")).toThrow();
    expect(parseMaxUsd("5")).toBe(5_000_000_000n);
    expect(parseMaxUsd("1.5")).toBe(1_500_000_000n);
  });

  it("refuses any host except api.anthropic.com", () => {
    expect(() => assertAllowedHost(CLAUDE_URL)).not.toThrow();
    expect(() => assertAllowedHost("https://evil.example/v1/messages")).toThrow();
    expect(() => assertAllowedHost("http://api.anthropic.com/v1/messages")).toThrow();
    expect(() => assertAllowedHost("https://api.anthropic.com/v1/other")).toThrow();
  });

  it("swaps sonnet model outgoing/incoming, prices with sonnet, hands thinking on unchanged, and stops at max-usd", async () => {
    let seenModel = "";
    const guarded = createGuardedTransport({
      model: "sonnet",
      maxNanoUsd: 50_000_000n,
      apiKey: "sk-ant-secret-never-print",
      inner: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { model: string };
        seenModel = body.model;
        return new Response(JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [
            { type: "thinking", thinking: "secret thought", signature: "sig_secret" },
            { type: "text", text: "{}" },
          ],
          stop_reason: "end_turn",
          usage: { input_tokens: 1_000, output_tokens: 100 },
        }), { status: 200, headers: { "content-type": "application/json", "x-request-id": "hdr_secret" } });
      },
    });

    const reqBody = JSON.stringify({ model: ROLES.TALK.model, max_tokens: 2000, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    const res = await guarded.transport(CLAUDE_URL, { method: "POST", body: reqBody, headers: { "content-type": "application/json" } });
    expect(seenModel).toBe("claude-sonnet-5-6");
    const json = await res.json() as { model: string; content: { type: string }[] };
    expect(json.model).toBe(ROLES.TALK.model);
    expect(json.content[0]).toEqual({ type: "thinking", thinking: "secret thought", signature: "sig_secret" });
    // Sonnet: 1000 * 2000 + 100 * 10000 = 3_000_000 nano-USD
    expect(guarded.settledNanoUsd()).toBe(3_000_000n);
    expect(guarded.heldNanoUsd()).toBe(0n);

    // Budget cap blocks a tiny cap before sending.
    const tiny = createGuardedTransport({
      model: "sonnet",
      maxNanoUsd: 1n,
      apiKey: "sk-ant-secret",
      inner: async () => { throw new Error("must not be called"); },
    });
    const blocked = await tiny.transport(CLAUDE_URL, { method: "POST", body: reqBody });
    expect(blocked.status).toBe(429);
    expect(tiny.budgetExceeded()).toBe(true);
    expect(tiny.calls()[0]?.budgetRefused).toBe(true);
  });

  it("refuses SCORE_OUT inside the repository and writes clean JSON/MD outside", () => {
    expect(() => assertOutsideRepo(resolve("scripts/score"))).toThrow();
    const out = mkdtempSync(join(tmpdir(), "sync-score-unit-"));
    try {
      const c = ALL_CASES[0]!;
      const score = scoreTurn(c, baseTrace(c));
      const summary = summarize({
        model: "haiku", pretend: true, pretendMode: "right", runs: 1, totalCases: 1,
        budgetExceeded: false, startedAt: "2026-12-25T10:00:00.000Z", finishedAt: "2026-12-25T10:00:05.000Z",
      }, [score]);
      const { jsonPath, mdPath } = writeReport(out, summary, new Map([[c.id, c]]), [{ score, trace: baseTrace(c) }]);
      const jsonText = readFileSync(jsonPath, "utf8");
      const mdText = readFileSync(mdPath, "utf8");
      expect(jsonText).not.toContain("x-api-key");
      expect(jsonText).not.toContain("signature");
      expect(mdText).toContain("| Group | Total | Perfect |");
      expect(mdText).toContain("Forbidden shown: **0**");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("pretend transport calls tools first and then answers", async () => {
    const c = ALL_CASES.find((x) => x.id === "fact-01")!;
    const pretend = createPretendTransport(ALL_CASES, "right");
    const r1 = await pretend(CLAUDE_URL, {
      method: "POST",
      body: JSON.stringify({ model: ROLES.TALK.model, messages: [{ role: "user", content: [{ type: "text", text: `@sync ${c.question}` }] }] }),
    });
    const j1 = await r1.json() as { stop_reason: string; content: { type: string; name: string }[] };
    expect(j1.stop_reason).toBe("tool_use");
    expect(j1.content[0]?.name).toBe("group_money");
  });
});
