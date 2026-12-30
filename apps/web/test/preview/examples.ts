/** EXAMPLE DATA for the browser preview only: a proposed move and one agent run. Nothing here is real. */
import { GROUP, contract } from "../helpers.ts";

const at = new Date(Date.now() - 30 * 60_000).toISOString();

export const proposal = { runId: "example-run", createdAt: at, evidence: "LOCAL_UNIT", state: "PROPOSED", reasons: ["HIGHER_NET_YIELD"], moves: [
  { action: "ENTER", pool: contract("K"), strategy: "Spectra principal token", amountAtoms: "1000000000", developerLiquidity: true }] };

export const runs = [{ runId: "77777777-7777-4777-8777-777777777777", groupId: GROUP, createdAt: at, planner: "example rules", verdict: "ALLOW",
  reasons: ["HIGHER_NET_YIELD"], summary: "Example run: enter Spectra principal token.", executionId: null, record: {}, evidence: "LOCAL_UNIT" }];
