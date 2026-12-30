/** Lending rates as the server's market reader last read them. A rate is what the pool paid lately, not a promise. */
import type { Market } from "@sync-stellar/schemas";
import { percent } from "../../lib/amount.ts";
import { Section } from "../../ui/components.tsx";
import { DataClass, DeveloperLiquidity, Estimate, Loaded, words } from "../../ui/strategies/parts.tsx";
import type { Resource } from "../../ui/strategies/types.ts";

export function Rates({ resource, onRetry }: { resource: Resource<Market["rates"]>; onRetry?: () => void }) {
  return (
    <Section title="Rates">
      <Loaded resource={resource} what="Rates" onRetry={onRetry}>
        {(rates) => rates.length === 0
          ? <p className="pad muted">No rate is read for this group.</p>
          : rates.map((r) => (
            <div className="row" key={`${r.pool}:${r.id}`}>
              <span className="grow">{r.id} <span className="muted">pool <code>{r.pool}</code></span></span>
              <DataClass evidence={r.evidence} />
              {r.developerLiquidity && <DeveloperLiquidity />}
              {r.quality === "OK"
                // 1e18 is 100%, so 1e14 is one basis point.
                ? <><strong>{percent(Number(r.rateWad) / 1e14)} {r.type === "FIXED_MATURITY" ? "to maturity" : r.type}</strong> <Estimate /> <span className="muted">ledger {r.ledger}</span></>
                : <span className="bad">{words(r.quality)}: {r.reason}</span>}
            </div>
          ))}
      </Loaded>
    </Section>
  );
}
