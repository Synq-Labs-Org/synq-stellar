/** A public bill in a chat: who has paid, and what the one looking can do about it. */
import { useState } from "react";
import { amountOnly, dayAndTime, type BillCard as Card, type BillRow } from "../../lib/splits.ts";
import { CardTotal, Letter } from "./parts.tsx";

export interface BillActions {
  remind: (partId: string) => void;
  copyLink: (partId: string) => void;
  paidOutside: (partId: string) => void;
  takeBack: (partId: string) => void;
  pay: () => void;
  decline: (partId: string) => void;
}

export function BillCardView({ card, coin, actions, busy = false, link = null, problem = null }: {
  card: Card; coin: string; actions: BillActions; busy?: boolean;
  /** The link just made or copied, shown so that it can be taken by hand. */
  link?: { partId: string; url: string; copied: boolean } | null;
  problem?: string | null;
}) {
  const share = card.owed > 0n ? Number(card.back * 100n / card.owed) : 0;
  return (
    <article className="split-card" aria-label={`Bill: ${card.title}`}>
      <header>
        <div><h2><bdi>{card.title}</bdi></h2><p>{card.who}</p></div>
        <CardTotal amount={amountOnly(card.total)} coin={coin === "XLM" || coin === "USDC" ? coin : null} />
      </header>
      {!card.mine && <div className="split-bar" role="presentation"><i style={{ width: `${share}%` }} /></div>}
      <p className="split-head" data-done={card.done || undefined}><strong>{card.headline}</strong>{card.count && <span>{card.count}</span>}</p>
      {card.mine && <div className="split-bar" role="presentation"><i style={{ width: `${share}%` }} /></div>}
      {card.rows.length > 0 && (
        <ul className="split-people">
          {card.rows.map((row) => <Row key={row.partId} row={row} column={card.rows.some((r) => r.open)} actions={actions} busy={busy} link={link?.partId === row.partId ? link : null} />)}
        </ul>
      )}
      {card.mine?.canPay && !card.mine.off && <button type="button" className="pill pill-pri" disabled={busy} onClick={actions.pay}>Pay {amountOnly(card.mine.amount)}</button>}
      {card.mine?.canPay && card.mine.off && <p className="split-fine">Paying is off on this server.</p>}
      {card.mine?.canPay && <button type="button" className="split-quiet" disabled={busy} onClick={() => actions.decline(card.mine!.partId)}>Say no</button>}
      {card.mine && !card.mine.canPay && card.mine.paidAt && <p className="split-head"><span>{dayAndTime(card.mine.paidAt)}</span></p>}
      {card.mine && !card.mine.canPay && !card.mine.paidAt && <p className="split-head"><span>{card.mine.status}</span></p>}
      {problem && <p className="split-status" data-tone="warn" role="alert">{problem}</p>}
    </article>
  );
}

function Row({ row, column, actions, busy, link }: { row: BillRow; column: boolean; actions: BillActions; busy: boolean; link: { url: string; copied: boolean } | null }) {
  const [more, setMore] = useState(false);
  return (
    <li>
      <Letter name={row.name} />
      <span className="split-name"><bdi>{row.name}</bdi><small>{row.status}</small></span>
      {row.action === "remind" && <button type="button" className="pill" disabled={busy} onClick={() => actions.remind(row.partId)}>Remind</button>}
      {row.action === "link" && <button type="button" className="pill" disabled={busy} onClick={() => actions.copyLink(row.partId)}>Copy link</button>}
      <span>{amountOnly(row.amount)}</span>
      {row.open && <button type="button" className="split-dots" aria-expanded={more} aria-label={`More for ${row.name}`} onClick={() => setMore((v) => !v)}>…</button>}
      {column && !row.open && <span className="split-dots" aria-hidden="true" />}
      {more && row.open && (
        <div className="split-more">
          <button type="button" disabled={busy} onClick={() => { setMore(false); actions.paidOutside(row.partId); }}>Paid outside Sync</button>
          <button type="button" disabled={busy} onClick={() => { setMore(false); actions.takeBack(row.partId); }}>Take back</button>
        </div>
      )}
      {link && <p className="split-link" role="status">{link.copied ? "Copied. " : "Copy this link: "}<code>{link.url}</code></p>}
    </li>
  );
}
