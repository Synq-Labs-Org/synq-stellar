/** The prover, off the page's thread. Nothing here logs, and an error says only that something failed. */
import * as glue from "../../../../../privacy/artifacts/private_prover.js";
import { proverFromModule, type ProverModule } from "@sync-stellar/private-wallet/wasm";
import type { PrivateProver } from "@sync-stellar/private-wallet/prover";
import { pinnedFile } from "./engine-load.ts";
import type { EngineCall, EngineReply } from "./engine-protocol.ts";
import { ARTIFACTS, ARTIFACTS_PATH } from "./pins.ts";

const scope = self as unknown as { postMessage(reply: EngineReply): void; onmessage: ((event: MessageEvent<EngineCall>) => void) | null };
let loaded: Promise<PrivateProver> | null = null;

async function load(): Promise<PrivateProver> {
  const wasm = await pinnedFile(ARTIFACTS_PATH, ARTIFACTS.wasm);
  await glue.default({ module_or_path: wasm });
  return proverFromModule(glue as unknown as ProverModule,
    () => pinnedFile(ARTIFACTS_PATH, ARTIFACTS.provingKey, (progress) => scope.postMessage({ progress })));
}

scope.onmessage = async ({ data: { id, method, args } }) => {
  try {
    loaded ??= load().catch((error: unknown) => { loaded = null; throw error; });
    const prover = await loaded;
    scope.postMessage({ id, value: await (prover[method] as (...a: unknown[]) => Promise<unknown>)(...args) });
  } catch {
    scope.postMessage({ id, error: true });
  }
};
