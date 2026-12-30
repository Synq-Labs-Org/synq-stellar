/**
 * What a failed read means. For reads only: a read can be repeated with no effect, so an expected failure is tried once
 * more and then refused as READ_UNAVAILABLE. Anything else, a programming error above all, is passed on untouched.
 */
import { transient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";

/** Refusals a second read can answer differently: the reads straddled ledgers, or the node did not answer them. */
const PASSING = new Set(["READ_FAILED", "RESTORE_REQUIRED", "INCOHERENT_SNAPSHOT", "SNAPSHOT_LEDGER_SPREAD", "CAPABILITY_DISABLED"]);
export async function retried<T>(read: () => Promise<T>, pauseMs = 250): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const refusal = error instanceof Refusal ? error : null;
      // A pinned contract that no longer matches is a fact about the chain, not a passing failure.
      if (refusal?.code === "CAPABILITY_DISABLED" && /MISMATCH/.test(refusal.detail.reasons ?? "")) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "blend" });
      if (refusal ? !PASSING.has(refusal.code) : !transient(error)) throw error;
      if (attempt === 2) throw new Refusal("READ_UNAVAILABLE", { cause: refusal?.code ?? "RPC" });
      await new Promise((done) => setTimeout(done, pauseMs));
    }
  }
}
