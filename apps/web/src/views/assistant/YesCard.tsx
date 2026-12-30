/**
 * A member's own yes, asked before anything they write is read or before their own switch is turned on. The lines are
 * the server's notice, whole and unchanged: they are what is agreed to, and their version is sent back with the yes.
 * If the server gave no lines, there is no Yes button.
 */
import { useId } from "react";
import { Lock } from "./Pearl.tsx";
import "../../styles/assistant.css";

/** `group`: consent for this group only. `own`: turn on the person's own switch only (opens private questions, gives no group a yes). */
export type YesKind = "group" | "own";

export function YesCard({ lines, kind = "group", busy = false, loading = false, changed = false, newLines = [], error = null, onYes, onNo }: {
  lines: readonly string[];
  kind?: YesKind;
  busy?: boolean;
  /** True while notice lines are being fetched. */
  loading?: boolean;
  /** True when the notice changed since the person last saw or agreed to it. */
  changed?: boolean;
  /** Lines in this notice that are new or changed since the earlier yes. */
  newLines?: readonly string[];
  error?: string | null;
  onYes: () => void;
  onNo: () => void;
}) {
  const title = useId();
  const hasLines = lines.length > 0;
  // If any line in `newLines` is missing from `lines`, show the full text without marks rather than hiding anything.
  const canMarkNew = changed && newLines.length > 0 && newLines.every((text) => lines.includes(text));
  const added = canMarkNew ? new Set(newLines) : null;
  return (
    <section className="sync-card sync-yes" aria-labelledby={title}>
      <p className="sync-only-you"><Lock />The group doesn’t see this</p>
      <h3 id={title}>{kind === "own" ? "Turn on your own switch for Sync?" : "May Sync read what you write here?"}</h3>
      {kind === "own" && <p className="sync-note">This opens private questions and gives no group a yes.</p>}
      {changed && (
        <p className="sync-note sync-change" role="status">
          {kind === "own"
            ? "The text has changed since you last turned this on. Read the whole text before saying yes."
            : "The text has changed since your yes. Sync reads nothing of yours until you agree again."}
        </p>
      )}
      {loading ? (
        <p className="sync-note" role="status">Reading the notice…</p>
      ) : !hasLines ? (
        <p className="sync-note" role="status">The notice could not be read right now.</p>
      ) : (
        <ul>
          {lines.map((text, index) => {
            const isNew = added !== null && added.has(text);
            return (
              <li key={index} className={isNew ? "is-new" : undefined}>
                <span className="sync-dot" aria-hidden="true" />
                <span>{text}{isNew && <> <span className="sync-new-badge">New</span></>}</span>
              </li>
            );
          })}
        </ul>
      )}
      {error && <p className="sync-warn" role="alert">{error}</p>}
      <div className="sync-row">
        {hasLines && !loading && (
          <button type="button" className="primary" disabled={busy} onClick={onYes}>{busy ? "Saving…" : "Yes"}</button>
        )}
        <button type="button" disabled={busy} onClick={onNo}>{hasLines && !loading ? "No" : "Close"}</button>
      </div>
    </section>
  );
}
