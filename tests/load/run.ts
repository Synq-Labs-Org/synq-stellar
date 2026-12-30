/**
 * node tests/load/run.ts [--groups 50] [--samples 20] [--external]
 * Needs the local Postgres. Prints milliseconds to stdout and writes no file.
 */
import { loadavg, cpus } from "node:os";
import { parseArgs } from "node:util";
import { runLoad } from "./harness.ts";

const { values } = parseArgs({ options: { groups: { type: "string", default: "50" }, samples: { type: "string", default: "20" }, external: { type: "boolean", default: false } } });
const options = { groups: Number(values.groups), samples: Number(values.samples), external: values.external };
if (!(options.groups >= 1 && options.samples >= 1)) throw new Error("--groups and --samples must be positive numbers");

const report = await runLoad(options);
const round = (v: number | null) => (v === null ? "-" : Number(v.toFixed(1)));
console.log(`node ${process.version}, ${cpus().length} cpus, load average ${loadavg().map((v) => v.toFixed(1)).join(" ")}, ${JSON.stringify(options)}`);
console.table(Object.fromEntries(Object.entries(report).map(([name, s]) =>
  [name, { n: s.n, failed: s.failed, p50: round(s.p50), p95: round(s.p95), p99: s.n >= 100 ? round(s.p99) : `${round(s.p99)} (n<100)` }])));
