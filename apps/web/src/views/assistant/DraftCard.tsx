/**
 * The card of a form filled by asking. It shows what would be filled or changed, beside the person's own words, and the
 * one thing on it is a link that opens the form's page: nothing here creates, proposes, signs, sends or approves.
 */
import type { DraftCardData } from "../../lib/assistant.ts";
import { DRAFT_MINUTES, draftHref, oneLine } from "../../lib/draft.ts";
import { useNow } from "../../lib/hooks.ts";
import { dateTime } from "../../lib/network.ts";
import "../../styles/assistant.css";

/** A quote longer than this folds away behind its first words. */
const LONG = 90;

function Words({ text }: { text: string }) {
  const line = oneLine(text);
  const letters = [...line];
  if (letters.length <= LONG) return <p className="sync-note"><bdi>{line}</bdi></p>;
  return (
    <details className="sync-note">
      <summary><bdi>{letters.slice(0, LONG - 20).join("")}…</bdi></summary>
      <p><bdi>{line}</bdi></p>
    </details>
  );
}

export function DraftCard({ card, groupId, mine }: {
  card: DraftCardData; groupId: string;
  /** The reader asked for it. Nobody else can open the form, so nobody else is offered it. */
  mine: boolean;
}) {
  const { what, open, only, rows, read, notes } = card.body;
  const now = useNow(15_000);
  const left = Math.min(DRAFT_MINUTES, Math.ceil((Date.parse(card.source.at) + DRAFT_MINUTES * 60_000 - now) / 60_000));
  const href = open === null ? null : draftHref(what, groupId, open);
  const offered = mine && href !== null;
  const who = only !== null ? oneLine(only) : open === null ? null : mine ? "Only you can open this" : "Only the person who asked can open this";
  return (
    <section className="sync-card sync-draft" aria-label={card.title}>
      <h3>{card.title}</h3>
      <p className="sync-note">{card.net}</p>
      {read !== null && <p className="sync-note">{oneLine(read)}</p>}
      {rows.length > 0 && (
        <dl className="sync-lines">
          {rows.map((row, i) => (
            <div key={i}>
              <dt>{oneLine(row.label)}</dt>
              <dd>
                {row.now !== null && <><s><bdi>{oneLine(row.now)}</bdi></s> </>}
                {row.next !== null ? <b><bdi>{oneLine(row.next)}</bdi></b> : <span className="sync-note">{what === "RULES" ? "Stays as it is" : "Not filled"}</span>}
              </dd>
              {row.said.length > 0 && <dd className="sync-said">{row.said.map((said, j) => <Words key={j} text={said} />)}</dd>}
            </div>
          ))}
        </dl>
      )}
      {notes.map((note, i) => <p key={i} className="sync-note">{oneLine(note)}</p>)}
      {who !== null && <p className="sync-note">{who}</p>}
      {offered && <p className="sync-note">{left > 0 ? `Gone in ${left} ${left === 1 ? "minute" : "minutes"}.` : "This draft has ended. Ask again."}</p>}
      {offered && left > 0 && <div className="sync-row"><a className="button sync-open" href={href}>Open the form</a></div>}
      <p className="sync-note">Source: {oneLine(card.source.words)}, {dateTime(card.source.at)}{card.source.oneSource ? ", one source" : ""}</p>
      <p className="sync-note">{card.closing}</p>
    </section>
  );
}
