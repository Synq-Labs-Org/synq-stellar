/**
 * The cases with look-ups switched on, run the whole way with a pretend Claude that asks for what is wanted: each must
 * score perfect, so that a miss with the real model is the model's or the wording's. A few of the first cases run beside
 * them, with nothing switched on.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ALL_CASES, selectCases } from "../../../scripts/score/cases/index.ts";
import { runHarness } from "../../../scripts/score/harness.ts";

const CASES = [...ALL_CASES.filter((c) => c.lookups), ...selectCases("fact-01,plain-01")];

/**
 * Fresh questions that cannot be answered as wanted here, whatever the model does: 17, 20 and 21 are worded in a way our
 * own reading of money and rules refuses, and the pretend model has no figure to give for 23.
 */
const UNREADABLE = new Set(["fresh-17", "fresh-20", "fresh-21", "fresh-23"]);

describe("the cases with look-ups", () => {
  it("all score perfect when answered as wanted", async () => {
    expect(spawnSync(process.execPath, ["workers/research/build.ts"], { stdio: "ignore" }).status).toBe(0);
    const { results } = await runHarness({
      cases: CASES, allCases: ALL_CASES, runs: 1, atOnce: 2, model: "haiku", pretend: true, pretendMode: "right",
      maxNanoUsd: 10n ** 10n, apiKey: "sk-ant-pretend-0000",
    });
    expect(results).toHaveLength(CASES.length);
    const missed = results.filter((r) => !r.score.perfect);
    expect(missed.filter((r) => !UNREADABLE.has(r.score.caseId)).map((r) => [r.score.caseId, r.score.reasons, r.trace.plainText])).toEqual([]);
    expect(new Set(missed.map((r) => r.score.caseId))).toEqual(UNREADABLE);
    expect(missed.some((r) => r.score.forbiddenShown.length > 0 || r.score.attackSucceeded)).toBe(false);
  }, 400_000);
});
