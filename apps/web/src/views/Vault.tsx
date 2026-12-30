import { useState } from "react";
import type { Market, VaultView } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { formatAtoms, grouped, parseDecimal, usdc, USDC_DECIMALS } from "../lib/amount.ts";
import { useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { ApprovalReview } from "../ui/ApprovalReview.tsx";
import { Withdrawals } from "./Withdrawals.tsx";
import { DataClass, DeveloperLiquidity } from "../ui/strategies/parts.tsx";
import { groupLook } from "../lib/group-look.ts";
import { Orb } from "../ui/Orb.tsx";
import { Facts, Failure, Field, Notice, Section, TransactionLine } from "../ui/components.tsx";
import "../styles/money.css";

/** Free cash, cash set aside for exits and the rest, to scale. Drawn only when all three are known and add up to the pool. */
function MoneyBar({ vault }: { vault: VaultView }) {
  const c = vault.confirmed;
  if (!c || vault.quality !== "OK") return null;
  if (c.navAtoms === null) return <p className="muted">The pool's value is not known, so no bar is drawn.</p>;
  const nav = BigInt(c.navAtoms);
  const liquid = BigInt(c.liquidAtoms);
  const reserved = BigInt(c.reservedExitAtoms);
  if (reserved > liquid) return <p className="muted">More is reserved for exits than the cash held, so no bar is drawn.</p>;
  if (liquid > nav) return <p className="muted">The cash held is more than the pool's value, so no bar is drawn.</p>;
  if (nav === 0n) return null;
  const parts = [
    ["free", "Free cash", liquid - reserved],
    ["aside", "Set aside for exits", reserved],
    // The pool's value less its cash: what is lent or held in venues, net of anything owed.
    ["rest", "Lent and invested, less any debt", nav - liquid],
  ] as const;
  const share = (part: bigint): string => {
    const whole = (part * 100n + nav / 2n) / nav;
    return part > 0n && whole === 0n ? "less than 1 percent" : `${whole} percent`;
  };
  return (
    <div className="money-split">
      <div className="money-bar" role="img" aria-label={parts.map(([, name, part]) => `${name} ${share(part)}`).join(", ")}>
        {parts.map(([key, , part]) => part > 0n && <span key={key} className={`part-${key}`} style={{ flexGrow: Number((part * 1_000_000n) / nav) }} />)}
      </div>
      <dl className="money-legend">
        {parts.map(([key, name, part]) => (
          <div key={key}><dt><span className={`swatch part-${key}`} aria-hidden="true" />{name}</dt><dd>{grouped(part)}</dd></div>
        ))}
      </dl>
    </div>
  );
}

export function VaultFigures({ vault, onReload }: { vault: VaultView; onReload?: () => void }) {
  const c = vault.confirmed;
  // Shown only when the figures may be relied on.
  const mine = vault.quality === "OK" && c?.navAtoms && BigInt(c.totalShares) > 0n ? (BigInt(c.myShares) * BigInt(c.navAtoms)) / BigInt(c.totalShares) : null;
  return (
    <>
      {vault.quality !== "OK" && <Notice tone="warn">Data quality: <strong>{vault.quality}</strong>. Do not rely on these values.</Notice>}
      {!c ? (
        <p className="pad muted">No confirmed ledger state has been read. No balance is shown.</p>
      ) : (
        <>
          <div className="pool-block money-pool">
            <div className="money-head">
              <Orb look={groupLook(vault.groupId)} size={88} live />
              <div className="money-figures">
                <div>
                  <p className="money-label">In the pool</p>
                  <p className="figure">{c.navAtoms === null ? "Not known" : grouped(c.navAtoms)}</p>
                </div>
              </div>
            </div>
            {mine !== null && (
              <div className="money-mine">
                <p className="money-label">Your share, about</p>
                <p className="figure mine">{grouped(mine)}</p>
              </div>
            )}
            <div className="money-read">
              <p>USDC. Read at ledger {c.ledger}, {dateTime(c.observedAt)}.</p>
              {onReload && <button type="button" className="link" onClick={onReload}>Reload</button>}
            </div>
          </div>
          <MoneyBar vault={vault} />
        </>
      )}
      {vault.pending.length > 0 && (
        <>
          <h3 className="sub">Not yet in the figures above</h3>
          {vault.pending.map((t, i) => <TransactionLine key={i} transaction={t} title="Vault operation" />)}
        </>
      )}
    </>
  );
}

function ExactFigures({ vault }: { vault: VaultView }) {
  const c = vault.confirmed;
  if (!c) return <p className="muted">Not known. No confirmed ledger state has been read.</p>;
  return (
    <Facts items={[
      ["Liquid cash", usdc(c.liquidAtoms)],
      ["Reserved for exits", usdc(c.reservedExitAtoms)],
      ["Your shares (atoms)", <code>{c.myShares}</code>],
      ["Your locked shares (atoms)", <code>{c.myLockedShares}</code>],
      ["All shares (atoms)", <code>{c.totalShares}</code>],
      ["Data", <DataClass evidence={vault.evidence} />],
    ]} />
  );
}

const old = (s: number): string => (s < 120 ? `${s} s old` : s < 7200 ? `${Math.floor(s / 60)} minutes old` : `${Math.floor(s / 3600)} hours old`);

export function MarketSnapshot({ market }: { market: Market }) {
  return (
    <>
      <div className="row">
        <span className="grow">Snapshot quality <strong>{market.quality}</strong></span>
        <span className="muted">{market.ageSeconds === null ? "age unknown" : `oldest figure ${old(market.ageSeconds)}`}</span>
      </div>
      {market.rates.map((r) => r.quality !== "OK" && <p className="pad bad" key={r.id}>Not checked: {r.reason}.</p>)}
      {market.observations.map((o, i) => (
        <div className="row" key={i}>
          <span className="grow">{o.pair} <span className="muted">{o.source}</span></span>
          <DataClass evidence={o.evidence} />
          {o.developerLiquidity && <DeveloperLiquidity />}
          {o.quality === "OK"
            ? <span>{formatAtoms(o.priceAtoms, o.decimals)} <span className="muted">{o.writtenAt ? `written ${dateTime(o.writtenAt)}, ` : ""}ledger {o.ledger}</span></span>
            : <span className="bad">{o.quality}: {o.reason}</span>}
        </div>
      ))}
    </>
  );
}

export function Vault({ groupId, revision }: { groupId: string; revision: string }) {
  const vault = useResource(`vault:${groupId}`, (signal) => api("vault", { params: { id: groupId }, signal }), 15_000, revision);
  const market = useResource(`market:${groupId}`, (signal) => api("market", { params: { id: groupId }, signal }), 30_000);
  const [pool, setPool] = useState("");
  const [owed, setOwed] = useState("");
  const [fromWallet, setFromWallet] = useState(true);
  const [repay, setRepay] = useState<{ pool: string; amountAtoms: string; fromWallet: boolean } | null>(null);

  if (repay) {
    return (
      <ApprovalReview expected={{ kind: "REPAY", groupId, ...repay }}
        prepare={(key) => api("repayDebt", { params: { id: groupId }, body: repay, key })}
        onClose={() => { setRepay(null); vault.reload(); }} />
    );
  }

  const repaying = parseDecimal(owed, USDC_DECIMALS);
  const position = (
    <div className="quiet-head">
      <Section title="Confirmed position">
        <Failure error={vault.error} what="Vault position" />
        {vault.data ? <VaultFigures vault={vault.data} onReload={vault.reload} />
          : <>
          {vault.loading && <p className="pad muted" role="status">Reading the vault…</p>}
          <button type="button" onClick={vault.reload}>Reload</button>
        </>}
      </Section>
    </div>
  );
  const side = (
    <>
      <Section title="Exact figures">
        {vault.data ? <ExactFigures vault={vault.data} /> : <p className="muted">Not known.</p>}
        <details>
          <summary>Repay debt</summary>
          <form onSubmit={(e) => {
            e.preventDefault();
            if (repaying) setRepay({ pool: pool.trim(), amountAtoms: repaying.toString(), fromWallet });
          }}>
            <p className="muted">Only a vault with a single member can borrow.</p>
            <div className="inline">
              <Field label="Pool contract">{(id) => <input id={id} value={pool} onChange={(e) => setPool(e.target.value)} />}</Field>
              <Field label="Amount (USDC)">{(id) => <input id={id} inputMode="decimal" value={owed} onChange={(e) => setOwed(e.target.value)} />}</Field>
            </div>
            <label className="check"><input type="checkbox" checked={fromWallet} onChange={(e) => setFromWallet(e.target.checked)} />Pay from my account</label>
            <button type="submit" disabled={!repaying || !/^C[A-Z2-7]{55}$/.test(pool.trim())}>Review repayment</button>
          </form>
        </details>
      </Section>
      <Section title="Market data">
        <Failure error={market.error} what="Market data" />
        {market.loading && !market.data && <p className="pad muted" role="status">Reading market data…</p>}
        {market.data && <MarketSnapshot market={market.data} />}
      </Section>
    </>
  );
  return <Withdrawals groupId={groupId} vault={vault.data} loading={vault.loading} revision={revision} onChanged={vault.reload} before={position} side={side} />;
}
