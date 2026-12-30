import { formatAtoms, percent, usdc } from "../../lib/amount.ts";
import { dateTime } from "../../lib/network.ts";
import { placeLooks } from "../../lib/orbit.ts";
import { groupLook } from "../../lib/group-look.ts";
import { Orb, type OrbLook } from "../../ui/Orb.tsx";
import { Facts, Notice, Pill, Section } from "../../ui/components.tsx";
import { DeveloperLiquidity, Estimate, Loaded } from "../../ui/strategies/parts.tsx";
import type { Holding, Holdings as Data, Resource } from "../../ui/strategies/types.ts";

const GROUPS = [
  ["FIXED", "Fixed to maturity"],
  ["VARIABLE", "Variable"],
  ["SPOT", "Tokens held, no yield"],
  ["UNKNOWN", "Unrecognised"],
] as const;

/** Null if any part is unknown: a partial sum would read as the whole. */
const sum = (values: (string | null)[]): bigint | null =>
  values.some((v) => v === null) ? null : values.reduce((a, v) => a + BigInt(v!), 0n);
const money = (atoms: bigint | string | null): string => (atoms === null ? "Not available" : usdc(atoms));

function rate(h: Holding, now: number): string {
  if (h.kind === "SPOT") return "No yield. The value moves with the price.";
  if (h.kind === "FIXED" && h.maturity !== null && h.maturity <= now) return "Matured. No further yield.";
  if (h.rateBps === null) return "Rate not known";
  return h.kind === "FIXED" ? `${percent(h.rateBps)} a year, only if held to maturity (estimate)` : `${percent(h.rateBps)} a year lately, can change (estimate)`;
}

/** A held place as a row: its orb (the look the orbit gives it), name, rate and amount, then what is known about it. */
function HoldingRow({ h, now, look }: { h: Holding; now: number; look: OrbLook }) {
  return (
    <article aria-label={h.name} className="holding">
      <header>
        <Orb look={look} size={40} />
        <div className="holding-name">
          <strong className="holding-title">{h.name}</strong>
          <p>{rate(h, now)}</p>
        </div>
        <strong className={h.valueAtoms === null ? "holding-value bad" : "holding-value"}>{h.valueAtoms === null ? "Price unavailable" : usdc(h.valueAtoms)}</strong>
      </header>
      <div className="holding-more">
        {h.developerLiquidity && <DeveloperLiquidity />}
        <p>Could leave for USDC now: {h.exitNowAtoms === null ? "Not known" : <>{usdc(h.exitNowAtoms)} <Estimate /></>}</p>
        <Facts items={[
          ...(h.kind === "FIXED" ? [["Maturity", h.maturity === null ? "Not known" : dateTime(h.maturity * 1000)] as const] : []),
          ["Fees", h.fees === null ? "Not read" : h.fees.length === 0 ? "None reported" : h.fees.map((f) => `${f.label} ${percent(f.bps)}`).join(", ")],
          ["Exit", h.exitNote],
          ["In an in-kind exit", h.receipt ? `You receive ${h.receipt.symbol}, not USDC` : "You receive USDC"],
          ["Contract", <code key="c">{h.contract}</code>],
          ...(h.priceProblem ? [["Why there is no price", h.priceProblem] as const] : []),
        ]} />
      </div>
    </article>
  );
}

const blockedBy = (data: Data) => {
  const unpriced = data.holdings.filter((h) => h.valueAtoms === null);
  return { unpriced, blocked: data.withdrawalsBlocked ?? unpriced.length > 0 };
};
const canLeave = (data: Data): boolean => data.holdings.length > 0 || blockedBy(data).blocked;

function InKindTerms({ data, onLeaveInKind }: { data: Data; onLeaveInKind: (() => void) | undefined }) {
  return (
    <>
      <p className="pad">
        You take your share of idle cash and lending in USDC, and your share of each strategy as its own token
        {data.holdings.some((h) => h.receipt) && ` (${data.holdings.flatMap((h) => (h.receipt ? [h.receipt.symbol] : [])).join(", ")})`}. No price is needed.
        A lending pool that cannot pay right now stops the whole exit.
      </p>
      <div className="actions">
        {onLeaveInKind
          ? <Pill kind="bg" onClick={onLeaveInKind}>Review an in-kind exit</Pill>
          : <span className="muted">This app cannot prepare an in-kind exit yet.</span>}
      </div>
    </>
  );
}

/** Leaving in kind on its own panel, beside the holdings. Silent until they are read: the holdings say why. */
export function LeaveInKind({ resource, onLeaveInKind }: { resource: Resource<Data>; onLeaveInKind?: () => void }) {
  if (resource.state !== "ready" || !canLeave(resource.data)) return null;
  return (
    <Section title="Leave in kind">
      <InKindTerms data={resource.data} onLeaveInKind={onLeaveInKind} />
    </Section>
  );
}

export function Holdings({ resource, now, onRetry, onLeaveInKind, inKind = true, groupId = "" }: {
  resource: Resource<Data>;
  now: number;
  onRetry?: () => void;
  /** Absent where there is no way to prepare one. */
  onLeaveInKind?: () => void;
  /** False where leaving in kind has its own panel. */
  inKind?: boolean;
  /** So that no place takes the group's own orb, as in the orbit. */
  groupId?: string;
}) {
  return (
    <Section title="Strategies held">
      <Loaded resource={resource} what="Strategies" onRetry={onRetry}>
        {(data) => {
          const { unpriced, blocked } = blockedBy(data);
          const looks = placeLooks(["idle", ...data.holdings.map((h) => h.id)], (key) => key === "idle", groupLook(groupId));
          const total = data.totalAtoms !== undefined ? data.totalAtoms : sum([data.idleAtoms, ...data.holdings.map((h) => h.valueAtoms)]);
          const debts = data.debts ?? [];
          // Null is "could not be read", which is not "nothing owed".
          const mayOwe = debts.length > 0 || data.debtAtoms === null;
          return (
            <>
              {blocked && (
                <Notice tone="warn">
                  <strong>Normal withdrawals are blocked</strong> while {unpriced.length > 0
                    ? `${unpriced.map((h) => h.name).join(", ")} has no price` : "the vault cannot value what it holds or owes"}.
                  {!mayOwe && " You can still leave in kind."}
                </Notice>
              )}
              <Facts items={[
                ["Group total", money(total)],
                ...(mayOwe ? [["Owed, already taken off the total", money(data.debtAtoms ?? null)] as const] : []),
              ]} />
              <div className="holding">
                <header>
                  <Orb look={looks.get("idle")!} size={40} />
                  <span className="holding-name">Idle cash</span>
                  <strong className="holding-value">{money(data.idleAtoms)}</strong>
                </header>
              </div>
              {total === null && !blocked && data.totalAtoms === null && (
                <p className="pad muted">The parts could not be matched to the vault&apos;s own figure, so no total is shown.</p>
              )}
              {data.holdings.length === 0 && <p className="pad muted">No strategy is held. The group&apos;s money is idle cash or lending.</p>}
              {GROUPS.map(([kind, title]) => {
                const list = data.holdings.filter((h) => h.kind === kind);
                return list.length > 0 && (
                  <div key={kind}>
                    <h3 className="sub">{title}: {money(sum(list.map((h) => h.valueAtoms)))}</h3>
                    {list.map((h) => <HoldingRow key={h.id} h={h} now={now} look={looks.get(h.id)!} />)}
                  </div>
                );
              })}
              {debts.length > 0 && (
                <>
                  <h3 className="sub">Owed to lending pools</h3>
                  {debts.map((d) => (
                    <div className="row" key={d.contract}>
                      <span className="grow">Borrowed from pool <code>{d.contract}</code></span>
                      <span>{usdc(d.amountAtoms)}{d.otherAsset && " and another asset, which is not priced"}</span>
                    </div>
                  ))}
                  <p className="pad muted">An exit in kind is refused while the vault owes anything.</p>
                </>
              )}
              {(data.shared.length > 0 || data.unknownExposureAtoms !== "0") && (
                <>
                  <h3 className="sub">Shared risk</h3>
                  <p className="pad muted">Each amount is counted once for the thing it depends on. Rows overlap, so they do not add up to the total.</p>
                  {data.shared.map((s) => (
                    <div className="row" key={s.name}>
                      <span className="grow">{s.name} <span className="muted">through {s.through.join(", ")}</span></span>
                      <span>{usdc(s.valueAtoms)}</span>
                    </div>
                  ))}
                  {data.unknownExposureAtoms !== "0" && (
                    <div className="row"><span className="grow">Dependencies not known</span><span>{money(data.unknownExposureAtoms)}</span></div>
                  )}
                </>
              )}
              {inKind && canLeave(data) && (
                <>
                  <h3 className="sub">Leaving in kind</h3>
                  <InKindTerms data={data} onLeaveInKind={onLeaveInKind} />
                </>
              )}
            </>
          );
        }}
      </Loaded>
    </Section>
  );
}

export const tokens = (atoms: string, token: { symbol: string; decimals: number }): string => `${formatAtoms(atoms, token.decimals)} ${token.symbol}`;
