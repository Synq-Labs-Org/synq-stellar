/** The prover in its own thread: one proof takes seconds of work, which must not hold up every other request. */
import { parentPort, workerData } from "node:worker_threads";
import { loadArtifacts } from "@sync-stellar/private-wallet/node";

const { directory } = workerData as { directory: string };
type Call = (...args: unknown[]) => Promise<unknown>;
const loaded = loadArtifacts(directory).then(({ prover }) => prover as unknown as Record<string, Call>);

parentPort!.on("message", ({ id, method, args }: { id: number; method: string; args: unknown[] }) => {
  loaded.then((prover) => prover[method]!(...args)).then(
    (value) => parentPort!.postMessage({ id, value }),
    // Only that it failed: the prover's own words could quote a secret.
    () => parentPort!.postMessage({ id, failed: true }),
  );
});
