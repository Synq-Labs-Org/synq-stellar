/** Contract IDs come only from the registry manifest. An undeployed vault is a refusal, never a placeholder. */
import { Refusal } from "@sync-stellar/domain";
import { assertEnabled, probePlugin, type Manifest } from "@sync-stellar/registry";
import type { ChainClient } from "@sync-stellar/chain-stellar";

export const VAULT_PLUGIN = "sync-vault";
export interface Deployment { readonly vault: string; readonly mandate: string; readonly authority: string }

export function loadDeployment(manifest: Manifest): Deployment {
  const plugin = manifest.plugins.find((p) => p.pluginId === VAULT_PLUGIN);
  const address = (role: string) => {
    const found = plugin?.contracts.find((c) => c.role === role);
    if (found?.status !== "PINNED" || found.wasmHash === null) {
      throw new Refusal("VAULT_NOT_DEPLOYED", { pluginId: VAULT_PLUGIN, role, status: found?.status ?? "ABSENT" });
    }
    return found.address;
  };
  return { vault: address("vault"), mandate: address("mandate"), authority: address("authority") };
}

/** The manifest's pins must match what is on chain before the worker will run. */
export async function assertDeployed(client: ChainClient, manifest: Manifest): Promise<Deployment> {
  const deployment = loadDeployment(manifest);
  const plugin = manifest.plugins.find((p) => p.pluginId === VAULT_PLUGIN)!;
  assertEnabled([await probePlugin(client, plugin)], VAULT_PLUGIN);
  return deployment;
}
