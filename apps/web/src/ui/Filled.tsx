/**
 * What a form says when it was opened from a card: what became of the filling, the person's own words beside a filled
 * field, the server's sentence beside an empty one, and whom the words named. Text only; nothing here signs or sends.
 */
import type { DraftSaid, Profile } from "@sync-stellar/schemas";
import { oneLine, type FillNote as Note } from "../lib/draft.ts";
import { Notice } from "./components.tsx";
import { Face, Names } from "./Person.tsx";
import "./filled.css";

const LINES: Record<Exclude<Note["state"], "none" | "gone">, string> = {
  reading: "Reading what you wrote…",
  filled: "Filled from what you wrote. Check it before you go on.",
  partly: "Only part of this is filled. Check it before you go on.",
  nothing: "Nothing is filled in.",
  started: "You had already started, so nothing was filled in.",
  failed: "This form could not be filled. Nothing is filled in.",
  changed: "The group's rules have changed since this was made. Nothing is filled in.",
  moved: "The group's rules have changed since this was filled. Check every figure.",
};

export function FillNote({ note }: { note: Note }) {
  if (note.state === "none") return null;
  if (note.state === "gone") return <Notice tone="warn"><p role="status">{note.sentence}</p></Notice>;
  if (note.state === "failed" || note.state === "changed" || note.state === "moved") return <Notice tone="warn"><p role="status">{LINES[note.state]}</p></Notice>;
  return <p className="filled-note" role="status">{LINES[note.state]}</p>;
}

/** The words a field was filled from, as they were written. */
export function Wrote({ words, more }: { words: string; more?: string }) {
  return <p className="filled-words">You wrote <bdi>“{oneLine(words)}”</bdi>{more ? `. ${more}` : ""}</p>;
}

/** Why a field was left empty, in the server's sentence. */
export const Missing = ({ sentence }: { sentence: string }) => <p className="filled-words filled-empty">{sentence}</p>;

const saidDay = (at: string): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** What one person wrote, with their name and the day. A figure it names is put in the field only by a press. */
export function Said({ said, figure, onUse }: { said: DraftSaid; figure?: string; onUse?: () => void }) {
  return (
    <div className="filled-said">
      <p className="filled-words">{said.who === "YOU" ? "You" : <bdi>{oneLine(said.name)}</bdi>} wrote <bdi>“{oneLine(said.words)}”</bdi> · {saidDay(said.at)}</p>
      {figure && onUse && <button type="button" className="link" onClick={onUse}>Use {figure}</button>}
    </div>
  );
}

const paidDay = (at: string): string => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The person the words named, as the contacts list knows them, and whether money has reached them before. */
export function NamedPerson({ person, words, lastPaidAt, onOther }: {
  person: Pick<Profile, "userId" | "username" | "displayName" | "photo">; words: string; lastPaidAt: string | null; onOther: () => void;
}) {
  return (
    <div className="filled-person">
      <Face person={person} size={44} />
      <Names person={person} />
      <Wrote words={words} />
      <p className={lastPaidAt === null ? "filled-never" : "filled-words"}>{lastPaidAt === null ? "You have never paid them through Sync." : `You last paid them on ${paidDay(lastPaidAt)}.`}</p>
      <button type="button" className="link" onClick={onOther}>Choose someone else</button>
    </div>
  );
}