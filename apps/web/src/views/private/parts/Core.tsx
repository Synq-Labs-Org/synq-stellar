/**
 * The orb in the middle. It is one element for the whole page: views move and size it, they never make it again. The
 * page's `data-view` says where it stands; the arc turns while a move under it is being worked on.
 */
import type { Balance, Snapshot } from "../../../lib/private/types.ts";
import { OneOrb } from "../../../ui/OneOrb.tsx";
import { useNarrow } from "../../../lib/media.ts";
import { Figure } from "./Figure.tsx";

export function Core({ status, balances, whose }: { status: Snapshot["status"]; balances: readonly Balance[]; whose?: string }) {
  const narrow = useNarrow();
  const [xlm, dollar] = [balances.find((b) => b.asset === 1), balances.find((b) => b.asset === 2)];
  return (
    <div className="pv-core">
      <div className="pv-glass"><OneOrb size={296} zoom={narrow ? 0.66 : 1} /></div>
      <svg className="pv-arc" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="49" /></svg>
      <div className="pv-figures" role="group" aria-label="Private balance">
        {status === "LOADING" ? <><i className="pv-skeleton" /><i className="pv-skeleton short" /><span className="sr-only">Reading the network</span></>
          : <>
            <Figure atoms={xlm?.available ?? null} asset={1} coin={28} className="pv-first" />
            <Figure atoms={dollar?.available ?? null} asset={2} coin={16} className="pv-second" />
          </>}
        {whose && <small>{whose}</small>}
      </div>
    </div>
  );
}
