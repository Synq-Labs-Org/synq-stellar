// Run in a separate process by the replay test: builds from reversed input and prints the decision input bytes.
import { canonical } from "@sync-stellar/kernel";
import * as m from "../src/index.ts";
import * as f from "./fixtures.ts";

const input = f.input();
const snapshot = m.buildSnapshot(
  { ...input, required: [...input.required].reverse(), observations: [...input.observations].reverse() },
  { maxLedgerSpread: 5 },
);
process.stdout.write(`${m.serializeSnapshot(snapshot)}\n${snapshot.hash}\n${canonical(m.decisionSnapshot(snapshot, [f.guard()], 600n, f.NOW, []))}`);
