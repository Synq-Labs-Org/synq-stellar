// The proofs without a test runner: node --experimental-strip-types packages/cage/test/run-proofs.ts
import { openCage } from "../src/index.ts";
import { runProofs } from "./proofs.ts";

const started = performance.now();
await openCage();
console.log(`opened with its self-check in ${Math.round(performance.now() - started)} ms`);
const rows = await runProofs();
console.log("| proof | inside | system wall alone | outside | verdict |\n|---|---|---|---|---|");
for (const row of rows) console.log(`| ${row.proof} | ${row.inside} | ${row.alone} | ${row.outside} | ${row.verdict} |`);
console.log(`${rows.filter((r) => r.verdict === "pass").length} pass, ${rows.filter((r) => r.verdict === "uncounted").length} uncounted, ${rows.filter((r) => r.verdict === "FAIL").length} FAIL`);
process.exit(rows.some((r) => r.verdict === "FAIL") ? 1 : 0);
