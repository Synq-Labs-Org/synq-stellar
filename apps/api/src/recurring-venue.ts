/**
 * The spot venues an operator deployed for recurring buys, one per vault, and what the chain says about a group for one.
 * A configured venue is believed only while the chain shows it serving the group's vault with the pinned code and route.
 * Reads only. The worker and the API use the same file, so both judge a venue the same way.
 */
import { readFileSync } from "node:fs";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { ActiveMandate } from "@sync-stellar/kernel";
import { readActive, verifiedContracts, type Pool, type WasmPins } from "@sync-stellar/ledger";
import { z } from "zod";
import { mandateOf } from "./facts.ts";

const address = z.string().regex(/^C[A-Z2-7]{55}$/);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const pinned = z.strictObject({ address, wasmHash: hash });
export const venueConfigSchema = z.strictObject({
  address, wasmHash: hash, symbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/), decimals: z.number().int().min(0).max(18),
  route: z.strictObject({ label: z.enum(["official", "developer-controlled"]), router: pinned, factory: pinned, pair: pinned, base: address, receipt: address }),
});
export type VenueConfig = z.infer<typeof venueConfigSchema>;

export function loadVenues(path: string): VenueConfig[] {
  const parsed = z.array(venueConfigSchema).min(1).max(64).safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Refusal("ENV_INVALID", { invalid: "RECURRING_VENUES_FILE" });
  return parsed.data;
}

/** The first configured venue that is this vault's, or null. A venue names one vault for good, so it is asked once. */
export function venueFinder(client: ChainClient, venues: readonly VenueConfig[]) {
  const owners = new Map<string, string>();
  return async (vault: string): Promise<VenueConfig | null> => {
    for (const venue of venues) {
      if (!owners.has(venue.address)) {
        const owner = await readContract(client, venue.address, "vault").then((r) => String(r.value), () => null);
        if (owner === null) continue;
        owners.set(venue.address, owner);
      }
      if (owners.get(venue.address) !== vault) continue;
      if ((await readContractIdentity(client, venue.address)).wasmHash !== venue.wasmHash) return null;
      const config = (await readContract(client, venue.address, "config")).value as { router?: string; factory?: string; pair?: string } | null;
      const { router, factory, pair } = venue.route;
      return config?.router === router.address && config.factory === factory.address && config.pair === pair.address ? venue : null;
    }
    return null;
  };
}

export interface RecurringView {
  readonly vault: string;
  readonly mandate: ActiveMandate | null;
  readonly venue: VenueConfig | null;
}

export interface RecurringChain {
  read(groupId: string): Promise<RecurringView>;
}

export function recurringChain(deps: { pool: Pool; client: ChainClient; pins: WasmPins; find: (vault: string) => Promise<VenueConfig | null> }): RecurringChain {
  return {
    async read(groupId) {
      const contracts = await verifiedContracts(deps.pool, deps.client, deps.pins, groupId);
      const [active, venue] = await Promise.all([readActive(deps.client, contracts.mandate), deps.find(contracts.vault)]);
      return { vault: contracts.vault, mandate: active ? mandateOf(active) : null, venue };
    },
  };
}
