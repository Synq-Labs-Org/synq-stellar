/** Outbox loop. No listener of any kind: work arrives only as rows in Postgres. */
import { createChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { configured, createPool, manifestConflicts, parseWasmPins, passRecorder, prepareSignedBytes } from "@sync-stellar/ledger";
import { loadManifest } from "@sync-stellar/registry";
import { loadExecutionEnv } from "./env.ts";
import { openLeases } from "./leases.ts";
import { DEFAULT_AGENT_LIMITS } from "./limits.ts";
import { createProcessor } from "./processor.ts";

const log = (line: string) => console.log(line);

async function main(): Promise<void> {
  const env = loadExecutionEnv();
  const client = createChainClient({ rpcUrl: env.rpcUrl, passphrase: env.passphrase });
  const pins = parseWasmPins(env.wasmHashes);
  // Each group runs on its own contracts; a manifest only checks that it names the same code.
  if (env.manifestPath && manifestConflicts(loadManifest(env.manifestPath), pins).length) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "group.wasm" });
  const pool = createPool(env.databaseUrl);
  await prepareSignedBytes(pool, log);
  const limits = configured("AGENT_LIMITS", DEFAULT_AGENT_LIMITS);
  const processor = createProcessor({ pool, client, pins, agent: env.agent, source: env.source, maxFeeStroops: env.maxFeeStroops, limits, log });
  // Recurring buys need a venue and Temporal. Without both nothing is written, and the API offers none.
  let recurring: { stop(): Promise<void> } | null = null;
  if (env.venuesFile && env.temporalAddress) {
    const { chainReads, recurringPorts, runRecurring } = await import("./recurring.ts");
    const { loadVenues } = await import("../../../apps/api/src/recurring-venue.ts");
    const venues = loadVenues(env.venuesFile);
    const ports = recurringPorts({
      pool, agent: env.agent.publicKey(), source: env.source.publicKey(), process: (id) => processor.process(id),
      reads: chainReads({ pool, client, pins, venues }),
    });
    recurring = await runRecurring({ address: env.temporalAddress, pool, agent: env.agent.publicKey(), venues, ports, log });
    log(`recurring buys ready venues=${venues.length}`);
  }
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });
  log(`execution worker ready agent=${env.agent.publicKey()} source=${env.source.publicKey()}`);
  const passed = passRecorder(pool, "agent", 1000, log);
  while (!stopping) {
    try {
      await openLeases({ pool, client, pins, agent: env.agent, source: env.source, maxFeeStroops: env.maxFeeStroops, limits, log });
      await processor.tick();
      passed();
    } catch (error) {
      log(`tick failed ${error instanceof Refusal ? error.code : "PROVIDER_ERROR"}`);
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  await recurring?.stop();
  await pool.end();
}

main().catch((error: unknown) => {
  // Refusal messages and details are secret-free by contract; anything else is not printed.
  console.error(error instanceof Refusal ? `refused: ${error.message} ${JSON.stringify(error.detail)}` : "execution worker failed to start");
  process.exitCode = 1;
});
