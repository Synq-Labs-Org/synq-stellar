import { usdc } from "../../lib/amount.ts";
import type { Status } from "../../lib/status.ts";
import { Facts, Section, StatusTag } from "../../ui/components.tsx";
import { Hash, Loaded, words } from "../../ui/strategies/parts.tsx";
import type { Research as Data, Resource } from "../../ui/strategies/types.ts";

type Receipt = Data["receipts"][number];

const PAYMENT: Record<Receipt["state"], [Status, string]> = {
  RESERVED: ["pending", "Reserved"], PAYING: ["submitted", "Paying"], UNCERTAIN: ["unknown", "Unknown"],
  SETTLED: ["confirmed", "Paid"], RELEASED: ["pending", "Not paid"],
};

function delivery(r: Receipt): string {
  if (r.delivery === "QUARANTINED") return `Quarantined: ${words(r.quarantineReason ?? "UNSTATED").toLowerCase()}. The content is not used.`;
  if (r.delivery === "ACCEPTED") return "Content checked and accepted.";
  return r.state === "UNCERTAIN" ? "Not known whether it was paid. The amount stays held." : "No content.";
}

export function Research({ resource, onRetry }: { resource: Resource<Data>; onRetry?: () => void }) {
  return (
    <Section title="Paid research">
      <Loaded resource={resource} what="Paid research" onRetry={onRetry}>
        {(data, origin) => {
          const left = BigInt(data.totalAtoms) - BigInt(data.spentAtoms) - BigInt(data.heldAtoms);
          return (
            <>
              <Facts items={[
                ["Left of budget", `${usdc(left > 0n ? left : 0n)} of ${usdc(data.totalAtoms)}`],
                ["Spent", usdc(data.spentAtoms)],
                ["Held for unfinished payments", usdc(data.heldAtoms)],
                ["Limits", `${usdc(data.perCallAtoms)} a call, ${usdc(data.perPeriodAtoms)} a period`],
              ]} />
              <h3 className="sub">Receipts</h3>
              {data.receipts.length === 0 && <p className="pad muted">Nothing has been bought.</p>}
              {data.receipts.map((r) => (
                <div className="row" key={r.requestKey}>
                  <StatusTag status={PAYMENT[r.state][0]} label={PAYMENT[r.state][1]} />
                  <span className="grow">
                    {r.service} {r.developerRun && <span className="tag warn">Developer-run service</span>}
                    <span className={r.delivery === "QUARANTINED" ? "was" : "muted"}> {delivery(r)}</span>
                  </span>
                  <span>{usdc(r.amountAtoms)}</span>
                  {r.txHash && <Hash hash={r.txHash} origin={origin} />}
                </div>
              ))}
            </>
          );
        }}
      </Loaded>
    </Section>
  );
}
