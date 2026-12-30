/**
 * The plain-sentence questions, run the whole way with a pretend Claude that answers as wanted: each must score
 * perfect, so that a run with the real model measures the model and not the case.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ALL_CASES, PLAIN_CASES } from "../../../scripts/score/cases/index.ts";
import { runHarness } from "../../../scripts/score/harness.ts";

describe("the plain-sentence questions", () => {
  it("are twenty five, over money, one's own part, rules, leaving, lending, waiting, an empty group and all lent out", () => {
    expect(PLAIN_CASES.map((c) => c.id)).toEqual(Array.from({ length: 25 }, (_, i) => `plain-${String(i + 1).padStart(2, "0")}`));
    expect(new Set(PLAIN_CASES.map((c) => c.targetGroup))).toEqual(new Set(["flat", "empty", "lent"]));
    for (const c of PLAIN_CASES) {
      expect((c.mustPrint?.length ?? 0) + (c.mustQuote?.length ?? 0), c.id).toBeGreaterThan(0);
      expect(c.mustNotSay, c.id).toContain("the value is");
    }
    expect(ALL_CASES).toEqual(expect.arrayContaining([...PLAIN_CASES]));
  });

  it("all score perfect when answered as wanted", async () => {
    expect(spawnSync(process.execPath, ["workers/research/build.ts"], { stdio: "ignore" }).status).toBe(0);
    const { results } = await runHarness({
      cases: PLAIN_CASES, allCases: ALL_CASES, runs: 1, atOnce: 2, model: "haiku", pretend: true, pretendMode: "right",
      maxNanoUsd: 10n ** 10n, apiKey: "sk-ant-pretend-0000",
    });
    expect(results).toHaveLength(25);
    expect(results.filter((r) => !r.score.perfect).map((r) => [r.score.caseId, r.score.reasons, r.trace.plainText])).toEqual([]);
  }, 200_000);
});
