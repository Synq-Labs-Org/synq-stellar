/** What a member must be told before approving a mandate that lets the group use a strategy. */
import { Notice } from "../components.tsx";

export function StrategyConsent({ pools, kinds }: {
  /** Contract addresses named by the mandate. */
  pools: readonly string[];
  /** What the server knows about each. An address missing here is treated as possibly a strategy. */
  kinds: ReadonlyMap<string, { kind: "LENDING" | "STRATEGY"; name: string }>;
}) {
  const strategies = pools.filter((p) => kinds.get(p)?.kind === "STRATEGY");
  const unknown = pools.filter((p) => !kinds.has(p));
  if (strategies.length === 0 && unknown.length === 0) return null;
  return (
    <Notice tone="warn">
      {strategies.length > 0 && (
        <p><strong>This mandate lets the group use a strategy:</strong> {strategies.map((p) => kinds.get(p)!.name).join(", ")}.</p>
      )}
      {unknown.length > 0 && (
        <p><strong>It is not known whether {unknown.length === 1 ? "one contract here is" : `${unknown.length} contracts here are`} a strategy.</strong> Read this as if so.</p>
      )}
      <p>
        If you leave the group in kind, you may be paid the strategy&apos;s own tokens instead of USDC. Selling or redeeming
        them is then up to you. They may be worth less than shown, and you may not be able to sell them for a while.
      </p>
      <p>
        If the strategy cannot be priced, normal withdrawals are blocked. Leaving in kind stays open. A token that cannot
        be moved has to be given up to leave.
      </p>
    </Notice>
  );
}
