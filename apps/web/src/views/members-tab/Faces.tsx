/** The people of a group as faces, each with their part as a ring. Tapping one opens them. */
import { RingFace } from "../group/parts.tsx";
import { headline, STANDING_WORDS, type Entry } from "./model.ts";
import "./members-tab.css";

/** A drawing only: a larger part, a larger face. */
function faceSize(entry: Entry, crowd: boolean): number {
  if (crowd) return 64;
  if (entry.standing === "invited" || entry.part.kind !== "known" || entry.part.whole <= 0n) return 70;
  return 70 + Number((entry.part.shares * 88n) / entry.part.whole);
}

const under = (entry: Entry): string | null => (entry.part.kind === "reading" ? "Reading…" : entry.part.kind === "unknown" ? "Not known" : null);

export function Faces({ entries, onOpen }: { entries: readonly Entry[]; onOpen: (key: string) => void }) {
  const { title, line } = headline(entries);
  const crowd = entries.length > 8;
  return (
    <>
      <header className="members-head">
        {/* The visible line says who owns it; a screen reader hears what the page is first. */}
        <h2><span className="sr-only">Members: </span>{title}</h2>
        {line && <p>{line}</p>}
      </header>
      <ul className="member-faces" data-crowd={crowd ? "" : undefined} aria-label="People">
        {entries.map((e) => {
          const words = STANDING_WORDS[e.standing];
          // Who holds nothing outside the rules is said to be outside them, not to own 0%.
          const part = e.standing === "invited" || e.standing === "outside" ? null : under(e) ?? (e.part.kind === "known" ? e.part.text : null);
          const known = e.part.kind === "known" ? e.part : null;
          return (
            <li key={e.key}>
              <button type="button" className="member-face" data-standing={e.standing} onClick={() => onOpen(e.key)}>
                <RingFace person={{ userId: e.userId ?? e.key, displayName: e.name, photo: e.photo ?? null }} size={faceSize(e, crowd)}
                  part={known?.shares} whole={known?.whole} dim={e.standing === "invited"} />
                <span className="member-label">
                  <bdi className="member-name">{e.you ? "You" : e.name}</bdi>
                  {part && <span className="member-part">{part}</span>}
                </span>
                {e.privatePart && <small>Private part</small>}
                {words && <small>{words}</small>}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
