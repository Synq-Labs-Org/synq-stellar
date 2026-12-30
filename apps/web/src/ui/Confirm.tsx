import { useEffect, useRef, useState, type ReactNode } from "react";

/** Asks once more, in place. Escape or "Keep" goes back, and focus follows. */
export function Confirm({ label, name, question, yes, disabled, onYes }: {
  /** The button's words, and its full accessible name. */
  label: ReactNode; name: string; question: string; yes: string; disabled?: boolean; onYes: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  useEffect(() => {
    if (asking) confirm.current?.focus();
    else if (was.current) button.current?.focus();
    was.current = asking;
  }, [asking]);

  if (!asking) return <button type="button" ref={button} aria-label={name} disabled={disabled} onClick={() => setAsking(true)}>{label}</button>;
  return (
    <div className="confirm" role="group" aria-label={name} onKeyDown={(e) => { if (e.key === "Escape") setAsking(false); }}>
      <p>{question}</p>
      <button type="button" ref={confirm} className="yes" disabled={disabled} onClick={() => { setAsking(false); onYes(); }}>{yes}</button>
      <button type="button" onClick={() => setAsking(false)}>Keep as it is</button>
    </div>
  );
}
