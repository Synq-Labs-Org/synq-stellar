/**
 * Whether a DeFindex venue may take new money, as a STATUS observation for the decision snapshot. A deposit ends up in
 * the Blend pools under the vault's strategies, and a pool on hold still accepts it on chain.
 *
 * Open only when everything below was read and holds. A strategy that is paused or not expected, a pool that is not the
 * expected one, a closed or unreadable pool and changed code all count as closed. Exits do not depend on this.
 *
 * The pools are judged by the Blend adapter, which the caller passes in (`readPoolOpen` of plugin-blend): a plugin does
 * not import another plugin.
 */
import { createHash } from "node:crypto";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { CIRCLE_USDC, PLUGIN_ID, POOL, STRATEGY, VAULT } from "./pins.ts";
import { readStrategyPool } from "./reads.ts";

export type PoolGate = (pool: string) => Promise<{ readonly open: boolean; readonly ledger: number; readonly digest: string }>;

export interface ExpectedStrategy {
  readonly address: string;
  readonly wasmHash: string;
  readonly pool: string;
}

export const EXPECTED_STRATEGIES: readonly ExpectedStrategy[] = [{ ...STRATEGY, pool: POOL.address }];

/** Field for field an intelligence `Observation`. */
export interface VenueStatusObservation {
  readonly id: string;
  readonly kind: "STATUS";
  readonly source: typeof PLUGIN_ID;
  readonly contract: string;
  readonly wasmHash: string | null;
  readonly unit: "open";
  readonly decimals: 0;
  /** 1 open, 0 closed, null when it could not be established; only 1 lets the venue be entered. */
  readonly value: bigint | null;
  readonly ledger: number;
  readonly observedAt: bigint;
  readonly feedTime: null;
  readonly digest: string;
  readonly quality: "OK" | "MISSING";
}

export interface VenueStatus {
  readonly observation: VenueStatusObservation;
  /** Why it is not open; empty when it is. */
  readonly reasons: readonly string[];
}

interface Listed { readonly address: string; readonly paused: boolean }

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : null;

/** The strategies of the vault's single base asset, or null when `get_assets` says anything else. */
function strategiesOf(value: unknown): Listed[] | null {
  const asset = Array.isArray(value) && value.length === 1 ? record(value[0]) : null;
  const list = asset?.["address"] === CIRCLE_USDC ? asset["strategies"] : null;
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = list.map(record);
  return out.every((s) => typeof s?.["address"] === "string" && typeof s["paused"] === "boolean")
    ? out.map((s) => ({ address: s!["address"] as string, paused: s!["paused"] as boolean }))
    : null;
}

/**
 * Throws only when the venue itself cannot be identified, as then there is nothing to observe. `observedAt` is the time
 * in seconds the reads were started.
 */
export async function readVenueStatus(
  client: ChainClient, venue: string, poolGate: PoolGate,
  options: { now?: bigint; expected?: readonly ExpectedStrategy[] } = {},
): Promise<VenueStatus> {
  const observedAt = options.now ?? BigInt(Math.floor(Date.now() / 1000));
  const expected = options.expected ?? EXPECTED_STRATEGIES;
  const venueId = await readContractIdentity(client, venue);
  const ledgers = [venueId.ledger];
  const closed: string[] = [];
  const unread: string[] = [];
  const facts: string[] = [`venue:${venue}:${venueId.wasmHash}`];

  const attempt = async (name: string, test: () => Promise<void>) => {
    try {
      await test();
    } catch (error) {
      unread.push(`${name}: ${error instanceof Refusal ? error.code : "READ_FAILED"}`);
    }
  };
  const sameCode = async (name: string, address: string, wasmHash: string) => {
    const seen = await readContractIdentity(client, address);
    ledgers.push(seen.ledger);
    facts.push(`${name}:${address}:${seen.wasmHash}`);
    if (seen.wasmHash !== wasmHash) closed.push(`${name}: CODE_MISMATCH`);
  };
  const call = async (contract: string, fn: string) => {
    const out = await readContract(client, contract, fn);
    ledgers.push(out.ledger);
    facts.push(`${contract}.${fn}:${out.raw.toXdr("base64")}`);
    return out.value;
  };

  await Promise.all([
    attempt("venue.config", async () => {
      const config = record(await call(venue, "config"));
      const strategy = expected.find((s) => s.address === config?.["strategy"]);
      if (config?.["receipt"] !== VAULT.address || !strategy || config["pool"] !== strategy.pool) closed.push("venue: NOT_THIS_VAULT");
    }),
    attempt("vault", () => sameCode("vault", VAULT.address, VAULT.wasmHash)),
    attempt("vault.get_assets", async () => {
      const listed = strategiesOf(await call(VAULT.address, "get_assets"));
      if (listed === null) {
        closed.push("vault: UNEXPECTED_ASSETS");
        return;
      }
      await Promise.all(listed.map(async (s) => {
        const pin = expected.find((e) => e.address === s.address);
        if (!pin) {
          closed.push(`strategy ${s.address}: UNEXPECTED`);
          return;
        }
        if (s.paused) closed.push(`strategy ${s.address}: PAUSED`);
        await attempt(`strategy ${s.address}`, async () => {
          await sameCode(`strategy ${s.address}`, s.address, pin.wasmHash);
          const pool = await readStrategyPool(client, s.address);
          if (pool !== pin.pool) {
            closed.push(`strategy ${s.address}: UNEXPECTED_POOL`);
            return;
          }
          const gate = await poolGate(pool);
          ledgers.push(gate.ledger);
          facts.push(`pool:${pool}:${gate.open}:${gate.digest}`);
          if (!gate.open) closed.push(`pool ${pool}: NOT_OPEN`);
        });
      }));
    }),
  ]);

  const reasons = [...closed, ...unread].sort();
  // Something read as closed is a fact even if something else was unreadable.
  const value = closed.length > 0 ? 0n : unread.length > 0 ? null : 1n;
  return {
    reasons,
    observation: {
      id: `status:defindex:${venue}`, kind: "STATUS", source: PLUGIN_ID, contract: venue, wasmHash: venueId.wasmHash,
      unit: "open", decimals: 0, value, ledger: Math.min(...ledgers), observedAt, feedTime: null,
      digest: createHash("sha256").update([...facts.sort(), ...reasons].join("\n")).digest("hex"),
      quality: value === null ? "MISSING" : "OK",
    },
  };
}
