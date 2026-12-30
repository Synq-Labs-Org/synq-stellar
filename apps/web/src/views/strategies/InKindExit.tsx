/**
 * Leaving in kind: what would arrive now, what the member must give up if a token will not move, and then the one place
 * that signs. Amounts come from the server's trial run; the least accepted is 99% of each.
 */
import { useState } from "react";
import type { InKind } from "@sync-stellar/schemas";
import { formatAtoms, usdc } from "../../lib/amount.ts";
import { api } from "../../lib/api.ts";
import type { Expected } from "../../lib/approval.ts";
import { useResource } from "../../lib/hooks.ts";
import { ApprovalReview } from "../../ui/ApprovalReview.tsx";
import { Failure, Notice, Section } from "../../ui/components.tsx";

const least = (atoms: string | null): string => ((BigInt(atoms ?? "0") * 99n) / 100n).toString();
const REFUSED = {
  DEBT: "The group owes a loan to a lending pool. The vault refuses an exit in kind until it is repaid.",
  REFUSED: "The network refused a trial run of this exit, so there is nothing to sign. One known cause is a lending pool that cannot pay your share right now.",
} as const;

type Exit = Extract<Expected, { kind: "REDEEM_IN_KIND" }>;

function refusal(found: InKind): string | null {
  if (found.refused !== "NO_SHARES") return found.refused && REFUSED[found.refused];
  return found.lockedShares === "0" ? "You have no share to leave with."
    : "Your share is tied up in an open withdrawal. Cancel that request on the Vault tab first.";
}

export function InKindExit({ groupId, onClose }: { groupId: string; onClose: () => void }) {
  const found = useResource(`in-kind:${groupId}`, (signal) => api("inKind", { params: { id: groupId }, signal }));
  const [given, setGiven] = useState<readonly string[]>([]);
  const [review, setReview] = useState<Exit | null>(null);

  if (review) {
    const body = {
      shares: review.shares, minBaseAtoms: review.minBaseAtoms, receipts: review.receipts.map(({ receipt, minAtoms }) => ({ receipt, minAtoms })),
      forfeit: review.forfeit.map((f) => f.receipt),
    };
    return <ApprovalReview expected={review} onClose={onClose} prepare={(key) => api("redeemInKind", { params: { id: groupId }, key, body })} />;
  }

  const data = found.data;
  const why = data ? refusal(data) : null;
  const stuck = data?.tokens.filter((t) => !t.movable) ?? [];
  const start = (d: InKind) => setReview({
    kind: "REDEEM_IN_KIND", groupId, vault: d.vault, member: d.account, shares: d.freeShares, minBaseAtoms: least(d.baseAtoms),
    receipts: d.tokens.filter((t) => t.movable).map((t) => ({ receipt: t.receipt, minAtoms: least(t.amountAtoms), symbol: t.symbol, decimals: t.decimals })),
    forfeit: d.tokens.filter((t) => !t.movable).map((t) => ({ receipt: t.receipt, symbol: t.symbol, decimals: t.decimals, amountAtoms: t.amountAtoms })),
  });

  return (
    <Section title="Leave in kind" actions={<button type="button" onClick={onClose}>Close</button>}>
      {!data && !found.error && <p className="pad muted" role="status">Working out what you would receive.</p>}
      <Failure error={found.error} what="Leaving in kind" />
      {why && <Notice tone="warn">{why}</Notice>}
      {data && !why && (
        <div className="pad">
          <p>All of your free share leaves at once. Nothing is sold, and no price is needed.</p>
          <ul>
            <li>At least {usdc(least(data.baseAtoms))}</li>
            {data.tokens.filter((t) => t.movable).map((t) => (
              <li key={t.receipt}>At least {formatAtoms(least(t.amountAtoms), t.decimals)} {t.symbol} <code className="hash">{t.receipt}</code></li>
            ))}
          </ul>
          {stuck.map((t) => (
            <Notice tone="warn" key={t.receipt}>
              <p>
                {t.symbol} will not move to your account. You can only leave the rest by giving up your share of it
                {t.amountAtoms !== null && `, about ${formatAtoms(t.amountAtoms, t.decimals)} ${t.symbol}`}. It would stay with the remaining members and you could not get it back.
              </p>
              <label className="check">
                <input type="checkbox" checked={given.includes(t.receipt)}
                  onChange={(e) => setGiven(e.target.checked ? [...given, t.receipt] : given.filter((r) => r !== t.receipt))} />
                Give up my share of {t.symbol}
              </label>
            </Notice>
          ))}
          <div className="actions">
            <button type="button" className="primary" disabled={stuck.some((t) => !given.includes(t.receipt))} onClick={() => start(data)}>
              Review and sign
            </button>
          </div>
        </div>
      )}
    </Section>
  );
}
