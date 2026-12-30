/**
 * What every card of Sync's has: whose money it is about on its first line, where and when it was read, and the closing
 * line. Nothing on a card signs, sends or approves.
 */
import type { ReactNode } from "react";
import type { PictureCard } from "../../../lib/assistant.ts";
import { dateTime, shortTime } from "../../../lib/network.ts";
import { dateOnly } from "./words.ts";
import "../../../styles/assistant-cards.css";

export function CardFrame({ card, foot, className, children }: {
  card: PictureCard;
  /** The one short line of the card's own at its foot. */
  foot?: ReactNode;
  className?: string | undefined;
  children: ReactNode;
}) {
  const { words, at, oneSource } = card.source;
  // These figures are a whole day's, by the clock they are kept with: an hour beside them would say something untrue.
  const daily = card.type === "LOOK_BACK" || card.type === "MOOD";
  return (
    <section className={["sync-picture", className].filter(Boolean).join(" ")} aria-label={card.title}>
      <header className="sync-picture-top">
        <strong className="sync-net">{card.net}</strong>
        <p className="sync-src">{words}, <time dateTime={at} title={daily ? undefined : dateTime(at)}>{daily ? dateOnly(at) : shortTime(at)}</time>{oneSource && ", one source"}</p>
      </header>
      {children}
      <footer className="sync-picture-foot">
        {foot && <p className="sync-foot-main">{foot}</p>}
        <p className="sync-foot-closing">{card.closing}</p>
      </footer>
    </section>
  );
}

/** Sentences behind one press. They are in the page from the start, so that a search or a reader finds them. */
export function More({ lines }: { lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <details className="sync-more">
      <summary>More</summary>
      <div className="sync-more-body">{lines.map((line, i) => <p key={i}>{line}</p>)}</div>
    </details>
  );
}
