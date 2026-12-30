/**
 * The pools of the rules about to be signed or proposed, looked at against both the code hash inside the signed Params
 * and the code each pool runs on the ledger. A hash in the signed bytes that is not the reviewed one, or a pool running
 * other code, holds the button and cannot be ticked away. Where the ledger cannot be read, that is said, and the member
 * may go on after reading it.
 */
import { useEffect, useState, type ReactNode } from "react";
import { PoolNotes } from "../group/start/lines.tsx";
import { REVIEWED_POOL_CODE, usePoolCode, type CodeCheck } from "../group/start/pools.ts";
import "../group/start/start.css";

export interface CheckedPool { pool: string; wasmHash: string }

export function useSignedPools(pools: readonly CheckedPool[]): { held: boolean; view: ReactNode } {
  const addresses = [...new Set(pools.map((p) => p.pool))];
  const key = [...pools].map((p) => `${p.pool}:${p.wasmHash}`).sort().join();
  const code = usePoolCode(addresses);
  const [readFor, setReadFor] = useState<string | null>(null);
  useEffect(() => { setReadFor(null); }, [key]);
  const read = readFor === key;
  const otherHash = (address: string) => pools.some((p) => p.pool === address && p.wasmHash !== REVIEWED_POOL_CODE);
  const check = (address: string): CodeCheck => (otherHash(address) ? "other" : code.of(address));
  const checks = addresses.map(check);
  const unread = checks.includes("unread");
  return {
    held: checks.includes("other") || checks.includes("reading") || (unread && !read),
    view: addresses.length > 0 && (
      <>
        <PoolNotes signing addresses={addresses} known={[]} check={check} otherHash={otherHash} onAgain={() => { setReadFor(null); code.again(); }} />
        {unread && <label className="check"><input type="checkbox" checked={read} onChange={(e) => setReadFor(e.target.checked ? key : null)} />I have read this and will sign without the check</label>}
      </>
    ),
  };
}
