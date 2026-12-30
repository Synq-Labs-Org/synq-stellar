/** The server's reading of the network's target close time (docs: packages/domain/src/ledger-time.ts). */
import { xdr } from "@stellar/stellar-sdk";
import { boundedLedgerMs, DEFAULT_LEDGER_MS } from "@sync-stellar/domain";
import type { ChainClient } from "./client.ts";

const KEPT_MS = 5 * 60_000;
/** After a read that failed, this long before the node is asked again. */
const RETRY_MS = 30_000;
const read = new WeakMap<ChainClient, { ms: number; until: number }>();

/**
 * Never throws: nothing may be held up, least of all a way out, because this setting could not be read. The last value
 * read stands then, or five seconds if there never was one.
 */
export async function ledgerMs(client: ChainClient, now = Date.now()): Promise<number> {
  const kept = read.get(client);
  if (kept && now < kept.until) return kept.ms;
  try {
    const key = xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingScpTiming }));
    const entry = (await (await client.rpc()).getLedgerEntries(key)).entries[0];
    const value = (entry?.val as unknown as { configSetting?: { contractScpTiming?: { ledgerTargetCloseTimeMilliseconds?: unknown } } } | undefined)
      ?.configSetting?.contractScpTiming?.ledgerTargetCloseTimeMilliseconds;
    if (value === undefined) throw new Error("no timing setting");
    const ms = boundedLedgerMs(Number(value));
    read.set(client, { ms, until: now + KEPT_MS });
    return ms;
  } catch {
    const ms = kept?.ms ?? DEFAULT_LEDGER_MS;
    read.set(client, { ms, until: now + RETRY_MS });
    return ms;
  }
}
