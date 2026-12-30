/** The published fear and greed figure. No needle, no slider, no red to green. */
import type { CardOf } from "../../../lib/assistant.ts";
import { CardFrame } from "./Frame.tsx";
import { parseMoodFigure, publisherOf } from "./market-format.ts";
import { dateOnly } from "./words.ts";
import "./market.css";

export function MoodCard({ card }: { card: CardOf<"MOOD"> }) {
  const parsed = parseMoodFigure(card.body.figure);
  const publisher = publisherOf(card.source.words);
  const day = dateOnly(card.source.at);

  return (
    <CardFrame card={card} className="sync-mkt-card">
      <div className="sync-mood">
        <div className="sync-mood-hero">
          {parsed ? (
            <>
              <strong className="sync-mood-num">{parsed.value}</strong>
              <span className="sync-mood-of">{" of 100, "}</span>
              <span className="sync-mood-word">{`"${parsed.word}"`}</span>
            </>
          ) : (
            <p className="sync-mood-unknown">{card.body.figure}</p>
          )}
        </div>
        <p className="sync-mood-meta">{publisher} · {day}</p>
        <p className="sync-mood-limits">{card.body.limits}</p>
      </div>
    </CardFrame>
  );
}
