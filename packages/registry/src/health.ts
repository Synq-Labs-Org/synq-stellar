import { readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Health } from "@sync-stellar/plugin-sdk";
import type { Manifest } from "./manifest.ts";

type Plugin = Manifest["plugins"][number];

/**
 * A testnet reset starts the ledger sequence again. A network that has not reached the ledger a contract was deployed
 * at does not hold that deployment. A node still catching up reads the same way, so it is refused for that long too.
 */
export const networkWasReset = (latestLedger: number, deployedLedger: number): boolean => latestLedger < deployedLedger;

async function latestLedger(client: ChainClient): Promise<number> {
  const { sequence } = await (await client.rpc()).getLatestLedger();
  // An answer that cannot be read says nothing about a reset.
  if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Refusal("LEDGER_UNREADABLE");
  return sequence;
}

/**
 * Any mismatch or unreadable identity disables the whole plugin capability, with the reason. A network reset since the
 * recorded deployment is reported as NETWORK_RESET. Health governs what may be started; no exit asks for it.
 */
export async function probePlugin(client: ChainClient, plugin: Plugin): Promise<Health> {
  const reasons: string[] = [];
  let ledger: number | null = null;
  let mismatch = false;
  let latest: number | null = null;
  for (const pin of plugin.contracts) {
    if (pin.status !== "PINNED") {
      reasons.push(`${pin.role}: ${pin.status}`);
      continue;
    }
    try {
      if (pin.deployedLedger !== undefined) {
        latest ??= await latestLedger(client);
        if (networkWasReset(latest, pin.deployedLedger)) {
          ledger = ledger === null ? latest : Math.min(ledger, latest);
          mismatch = true;
          reasons.push(`${pin.role}: NETWORK_RESET`);
          continue;
        }
      }
      const seen = await readContractIdentity(client, pin.address);
      ledger = ledger === null ? seen.ledger : Math.min(ledger, seen.ledger);
      const problem = seen.wasmHash !== pin.wasmHash ? "WASM_HASH_MISMATCH" : seen.asset !== pin.asset ? "ASSET_IDENTITY_MISMATCH" : null;
      if (problem) {
        mismatch = true;
        reasons.push(`${pin.role}: ${problem}`);
      }
    } catch (error) {
      mismatch = true;
      reasons.push(`${pin.role}: ${error instanceof Refusal ? error.code : "PROBE_FAILED"}`);
    }
  }
  const status = mismatch ? "DISABLED"
    : plugin.contracts.some((c) => c.status === "BLOCKED_PROVIDER") ? "BLOCKED_PROVIDER"
    : plugin.contracts.some((c) => c.status === "NOT_RUN") ? "NOT_RUN" : "ENABLED";
  return { pluginId: plugin.pluginId, status, reasons, ledger };
}

export async function probeRegistry(client: ChainClient, manifest: Manifest): Promise<Health[]> {
  return Promise.all(manifest.plugins.map((plugin) => probePlugin(client, plugin)));
}

/** Call before using a capability: an unknown or unhealthy plugin is refused. */
export function assertEnabled(health: readonly Health[], pluginId: string): void {
  const found = health.find((h) => h.pluginId === pluginId);
  if (found?.status !== "ENABLED") {
    throw new Refusal("CAPABILITY_DISABLED", { pluginId, status: found?.status ?? "UNKNOWN", reasons: found?.reasons.join("; ") ?? "" });
  }
}
