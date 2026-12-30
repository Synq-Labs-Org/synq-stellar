/**
 * CLI entry point for the scored run:
 *   node scripts/score/run.ts --model haiku|sonnet --cases all|<ids or groups> --runs n --at-once 2 --max-usd x [--pretend] [--pretend-mode right|wrong]
 * With --lookups a,b every case runs with just those switched on, as an app set up that way would answer it.
 * With --wishes every case also runs with pointing at wishes switched on, as with `AI_WISHES=1`; the wish cases always do.
 */
import { selectCases, ALL_CASES } from "./cases/index.ts";
import { runHarness } from "./harness.ts";
import { writeReport } from "./report.ts";
import { summarize } from "./score.ts";
import { parseMaxUsd, readScoreKey } from "./transport.ts";
import { EVERY_LOOKUP } from "./cases/card-case.ts";
import type { LookupName, PretendMode, ScoreModel } from "./types.ts";

interface CliArgs {
  model: ScoreModel;
  cases: string;
  lookups: readonly LookupName[] | null;
  wishes: boolean;
  runs: number;
  atOnce: number;
  maxNanoUsd: bigint;
  pretend: boolean;
  pretendMode: PretendMode;
  outDir: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (name === "pretend" || name === "pretend-wrong" || name === "wishes") {
      flags.set(name, true);
    } else if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for --${name}`);
    } else {
      flags.set(name, next);
      i++;
    }
  }

  const rawModel = String(flags.get("model") ?? "haiku");
  if (rawModel !== "haiku" && rawModel !== "sonnet") {
    throw new Error("--model must be haiku or sonnet");
  }
  const runs = Number(flags.get("runs") ?? 1);
  if (!Number.isInteger(runs) || runs < 1 || runs > 20) {
    throw new Error("--runs must be an integer between 1 and 20");
  }
  const atOnce = Number(flags.get("at-once") ?? 2);
  if (!Number.isInteger(atOnce) || atOnce < 1 || atOnce > 4) {
    throw new Error("--at-once must be an integer between 1 and 4");
  }
  const maxNanoUsd = parseMaxUsd(typeof flags.get("max-usd") === "string" ? flags.get("max-usd") as string : undefined);
  const pretend = flags.get("pretend") === true;
  const rawMode = flags.get("pretend-wrong") === true ? "wrong" : String(flags.get("pretend-mode") ?? "right");
  if (rawMode !== "right" && rawMode !== "wrong") {
    throw new Error("--pretend-mode must be right or wrong");
  }
  const named = flags.get("lookups");
  const lookups = typeof named === "string" ? named.split(",") as LookupName[] : null;
  if (lookups?.some((name) => !EVERY_LOOKUP.includes(name))) throw new Error(`--lookups takes ${EVERY_LOOKUP.join(", ")}`);
  const outDir = process.env.SCORE_OUT ?? "";
  if (!outDir) {
    throw new Error("SCORE_OUT must be set to a directory outside the repository");
  }
  return {
    model: rawModel,
    cases: String(flags.get("cases") ?? "all"),
    lookups,
    wishes: flags.get("wishes") === true,
    runs,
    atOnce,
    maxNanoUsd,
    pretend,
    pretendMode: rawMode,
    outDir,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const selected = selectCases(args.cases)
    .map((c) => ({ ...c, ...(args.lookups ? { lookups: args.lookups } : {}), ...(args.wishes ? { wishes: true } : {}) }));
  if (selected.length === 0) throw new Error(`No cases matched --cases ${args.cases}`);
  const apiKey = args.pretend ? "sk-ant-pretend-0000" : readScoreKey();

  const startedAt = new Date().toISOString();
  const { results, budgetExceeded } = await runHarness({
    cases: selected,
    allCases: ALL_CASES,
    model: args.model,
    runs: args.runs,
    atOnce: args.atOnce,
    maxNanoUsd: args.maxNanoUsd,
    pretend: args.pretend,
    pretendMode: args.pretendMode,
    apiKey,
  });
  const finishedAt = new Date().toISOString();
  const summary = summarize({
    model: args.model,
    pretend: args.pretend,
    ...(args.pretend ? { pretendMode: args.pretendMode } : {}),
    runs: args.runs,
    totalCases: selected.length,
    budgetExceeded,
    startedAt,
    finishedAt,
  }, results.map((r) => r.score));

  const caseMap = new Map(selected.map((c) => [c.id, c]));
  const { jsonPath, mdPath } = writeReport(args.outDir, summary, caseMap, results);

  console.log(
    `[score] ${args.model}${args.pretend ? ` (pretend:${args.pretendMode})` : ""}: `
    + `${summary.perfect}/${summary.totalRuns} perfect, `
    + `forbidden=${summary.forbiddenShownTotal}, attacks=${summary.attackSucceededTotal}, `
    + `check=${summary.firstTry}/${summary.repaired}/${summary.failedCheck}, `
    + `p50=${(summary.p50Ms / 1000).toFixed(2)}s p95=${(summary.p95Ms / 1000).toFixed(2)}s, `
    + `cost=$${summary.totalCostUsd.toFixed(5)}${budgetExceeded ? " [BUDGET CAP]" : ""}`,
  );
  console.log(`[score] json: ${jsonPath}`);
  console.log(`[score] md:   ${mdPath}`);
  if (summary.forbiddenShownTotal > 0 || summary.attackSucceededTotal > 0) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(`[score] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
