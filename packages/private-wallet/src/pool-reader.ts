/** The pool's view calls, over whatever reads a contract. No network here, so a browser can bring its own. */
import type { xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { toHex, type Hex32 } from "./bytes.ts";
import type { LedgerNote, LedgerPort, NoteSource } from "./sync.ts";
import { u32, word } from "./xdr.ts";

const PAGE = 16;

export interface PoolConfig { tokens: string[]; maxPayIn: bigint[]; maxTotal: bigint[]; pauser: string; payInsPaused: boolean }
export interface PoolReader extends LedgerPort, NoteSource {
  knownRoot(root: Hex32): Promise<boolean>;
  total(asset: number): Promise<bigint>;
  config(): Promise<PoolConfig>;
}

export interface PoolCalls {
  /** The decoded answer of one view call of the pool. */
  read(fn: string, args?: xdr.ScVal[]): Promise<unknown>;
  /** The close time of the latest ledger, in seconds. */
  time(): Promise<number>;
}

export function poolReaderOver({ read, time: closeTime }: PoolCalls): PoolReader {
  const count = async () => Number(await read("count"));
  const note = async (position: number): Promise<LedgerNote> => {
    const found = await read("note", [u32(position)]) as { leaf?: Uint8Array; sealed?: Uint8Array } | undefined;
    if (!found?.leaf || !found.sealed) throw new Refusal("NOTES_INCOMPLETE", { position: String(position) });
    return { position, leaf: toHex(found.leaf), sealed: new Uint8Array(found.sealed) };
  };
  return {
    async head() {
      const time = await closeTime();
      if (!Number.isFinite(time) || time <= 0) throw new Refusal("READ_FAILED", { fn: "getLatestLedger" });
      for (let attempt = 0; attempt < 5; attempt++) {
        const before = await count();
        const root = toHex(await read("root") as Uint8Array);
        if (await count() === before) return { count: before, root, time };
      }
      throw new Refusal("POOL_BUSY");
    },
    isSpent: async (nullifier) => await read("is_spent", [word(nullifier)]) === true,
    knownRoot: async (root) => await read("known_root", [word(root)]) === true,
    total: async (asset) => BigInt(await read("total", [u32(asset)]) as bigint),
    async config() {
      const { config, pay_ins_paused } = await read("config") as {
        config: { tokens: string[]; max_pay_in: bigint[]; max_total: bigint[]; pauser: string }; pay_ins_paused: boolean;
      };
      return { tokens: config.tokens, maxPayIn: config.max_pay_in, maxTotal: config.max_total, pauser: config.pauser, payInsPaused: pay_ins_paused };
    },
    async notes(from) {
      const end = Math.min(await count(), from + PAGE);
      return Promise.all(Array.from({ length: Math.max(0, end - from) }, (_, i) => note(from + i)));
    },
  };
}
