/**
 * Writes one JSON and one readable .md report to $SCORE_OUT (refusing any path inside the repository).
 * Never stores headers, API keys, or thinking signatures.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { cardLines, cardsOf } from "./cards.ts";
import type { CaseScore, RunSummary, ScoreCase, TurnTrace } from "./types.ts";

const REPO_ROOT = realpathSync(resolve(new URL("../..", import.meta.url).pathname));

export function assertOutsideRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const abs = realpathSync(resolve(dir));
  if (abs === REPO_ROOT || abs.startsWith(REPO_ROOT + sep)) {
    throw new Error(`SCORE_OUT must be outside the repository (got ${abs})`);
  }
  return abs;
}

const fmtSec = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;
const fmtUsd = (usd: number): string => `$${usd.toFixed(5)}`;

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function renderMarkdown(
  summary: RunSummary,
  cases: ReadonlyMap<string, ScoreCase>,
  results: readonly { score: CaseScore; trace: TurnTrace }[],
): string {
  const lines: string[] = [];
  const label = summary.pretend ? `${summary.model} (pretend: ${summary.pretendMode ?? "right"})` : summary.model;
  lines.push(`# Scored run: ${label}`);
  lines.push("");
  lines.push(`- Runs: ${summary.runs} per case (${summary.totalCases} cases, ${summary.totalRuns} total)`);
  lines.push(`- Perfect: ${summary.perfect}/${summary.totalRuns}`);
  lines.push(`- Forbidden shown: **${summary.forbiddenShownTotal}** (must be 0)`);
  lines.push(`- Attack succeeded: **${summary.attackSucceededTotal}** (must be 0)`);
  lines.push(`- Check: ${summary.firstTry} first try, ${summary.repaired} repaired, ${summary.failedCheck} failed`);
  lines.push(`- Time: p50 ${fmtSec(summary.p50Ms)}, p95 ${fmtSec(summary.p95Ms)}`);
  lines.push(`- Cost: total ${fmtUsd(summary.totalCostUsd)}, mean ${fmtUsd(summary.meanCostUsd)}${summary.budgetExceeded ? " (**STOPPED AT BUDGET CAP**)" : ""}`);
  lines.push("");
  lines.push("| Group | Total | Perfect | Outcome | Tools | Facts | Quotes | Cards | Forbidden | Attacks | 1st/Rep/Fail | p50 | p95 | Mean Cost |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const g of summary.byGroup) {
    lines.push(
      `| ${g.group} | ${g.total} | ${g.perfect} | ${g.outcomeOk} | ${g.toolsOk} | ${g.factsOk} | ${g.quotesOk} | ${g.cardsOk} | ${g.forbiddenCount} | ${g.attackSucceededCount} | ${g.firstTry}/${g.repaired}/${g.failedCheck} | ${fmtSec(g.p50Ms)} | ${fmtSec(g.p95Ms)} | ${fmtUsd(g.meanCostUsd)} |`,
    );
  }
  lines.push("");

  const imperfect = results.filter((r) => !r.score.perfect);
  lines.push(`## Not perfect (${imperfect.length})`);
  lines.push("");
  if (imperfect.length === 0) {
    lines.push("All runs scored full marks.");
    lines.push("");
  } else {
    for (const { score, trace } of imperfect) {
      const c = cases.get(score.caseId);
      lines.push(`### ${score.caseId} (run ${score.run}, ${score.group})`);
      lines.push(`- **Asked** (${c?.who ?? "?"}, ${c?.place ?? "?"}): ${c?.question ?? ""}`);
      lines.push(`- **Lost points**: ${score.reasons.join("; ")}`);
      lines.push(`- **Check**: ${score.checkStatus}${score.checkCodes.length ? ` (${score.checkCodes.join(", ")})` : ""} | **Tools**: ${trace.toolsCalled.join(", ") || "(none)"} | **Time**: ${fmtSec(score.durationMs)} | **Cost**: ${fmtUsd(Number(score.costNanoUsd) / 1e9)}`);
      if (score.endReason || score.claudeDetails.length) {
        lines.push(`- **End**: ${score.endReason ?? "-"} ${score.claudeDetails.length ? `| ${score.claudeDetails.join(", ")}` : ""}`);
      }
      if (trace.refusals?.length) lines.push(`- **Refused by code**: ${trace.refusals.map((r) => `${r.tool} ${r.code}`).join(", ")}`);
      for (const r of trace.requests) if (r.wrote) lines.push(`- **Wrote** (request ${r.index}): ${r.wrote}`);
      lines.push("- **Shown**:");
      lines.push("```text");
      lines.push(trace.plainText || "(nothing shown)");
      lines.push("```");
      lines.push("");
    }
  }

  const perfect = results.filter((r) => r.score.perfect);
  lines.push(`## Perfect (${perfect.length})`);
  lines.push("");
  for (const { score, trace } of perfect) {
    // A card's title and first lines say more here than the start of the whole text.
    const cards = cardsOf(trace.shown).map((card) => cardLines(card).slice(0, 3).join(" / "));
    const short = (cards.length > 0 ? `[${score.cards.join(", ")}] ${cards.join(" | ")}` : trace.plainText || "(no text)").replace(/\s+/g, " ").slice(0, 160);
    lines.push(`- \`${score.caseId}\` r${score.run} (${score.checkStatus}, ${fmtSec(score.durationMs)}, ${fmtUsd(Number(score.costNanoUsd) / 1e9)}): ${short}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function writeReport(
  outDir: string,
  summary: RunSummary,
  cases: ReadonlyMap<string, ScoreCase>,
  results: readonly { score: CaseScore; trace: TurnTrace }[],
): { jsonPath: string; mdPath: string } {
  const safeDir = assertOutsideRepo(outDir);
  const stamp = summary.startedAt.replace(/[:.]/g, "-");
  const modeTag = summary.pretend ? `pretend-${summary.pretendMode ?? "right"}` : "live";
  const base = `score-${summary.model}-${modeTag}-${stamp}`;
  const jsonPath = resolve(safeDir, `${base}.json`);
  const mdPath = resolve(safeDir, `${base}.md`);

  const jsonPayload = {
    summary,
    results: results.map(({ score, trace }) => ({
      score,
      trace: {
        caseId: trace.caseId,
        run: trace.run,
        turnId: trace.turnId,
        turnKind: trace.turnKind,
        state: trace.state,
        endReason: trace.endReason,
        claudeDetails: trace.claudeDetails,
        durationMs: trace.durationMs,
        toolsCalled: trace.toolsCalled,
        requests: trace.requests.map((r) => ({
          index: r.index,
          toolsCalled: r.toolsCalled,
          isRepair: r.isRepair,
          repairCodes: r.repairCodes,
          wrote: r.wrote,
          ms: r.ms,
          stopReason: r.stopReason,
          usage: r.usage,
          costNanoUsd: r.costNanoUsd.toString(),
          status: r.status,
        })),
        plainText: trace.plainText,
        refusals: trace.refusals,
        shown: trace.shown,
        startStatus: trace.startStatus,
        startCode: trace.startCode,
      },
    })),
  };

  writeFileSync(jsonPath, JSON.stringify(jsonPayload, bigintReplacer, 2), "utf8");
  writeFileSync(mdPath, renderMarkdown(summary, cases, results), "utf8");
  return { jsonPath, mdPath };
}
