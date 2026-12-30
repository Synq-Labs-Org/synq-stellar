import { useId, type Ref } from "react";
import type { Availability } from "../lib/useAvailability.ts";
import { Icon } from "./icons.tsx";
import "../styles/people.css";

const SAID: Record<Availability["state"], (name: string) => string> = {
  empty: () => "",
  checking: () => "Checking…",
  available: (name) => `@${name} is available.`,
  taken: (name) => `@${name} is taken.`,
  reserved: (name) => `@${name} is reserved.`,
  wait: (name) => `You can use @${name} again in a few minutes. Or pick another.`,
  invalid: () => "Not allowed.",
  unchecked: () => "Could not check.",
};

/** A username, typed, with what the server says about it. The answer is announced politely. */
export function UsernameField({ value, name, availability, onChange, onRecheck, inputRef }: {
  value: string; name: string; availability: Availability; onChange: (typed: string) => void; onRecheck: () => void; inputRef?: Ref<HTMLInputElement>;
}) {
  const id = useId();
  const { state } = availability;
  const bad = state === "taken" || state === "reserved" || state === "invalid" || state === "wait";
  return (
    <div className="field username">
      <label htmlFor={id}>Username</label>
      <div className="at">
        <span aria-hidden="true">@</span>
        <input id={id} ref={inputRef} value={value} maxLength={21} autoComplete="off" autoCapitalize="none" spellCheck={false}
          aria-invalid={bad || undefined} aria-describedby={`${id}-hint ${id}-said`} onChange={(e) => onChange(e.target.value.replace(/^@/, ""))} />
      </div>
      <span id={`${id}-hint`} className="muted">3 to 20 characters: a to z, 0 to 9 and underscore, starting with a letter. It cannot be changed for now.</span>
      <p id={`${id}-said`} className={`said said-${state}`} role="status" aria-live="polite">
        {state === "available" && <Icon name="check" />}
        {bad && <Icon name="cross" />}
        <span>{SAID[state](name)}{(state === "invalid" || state === "unchecked") && ` ${availability.reason}`}</span>
      </p>
      {(state === "unchecked" || state === "wait") && <button type="button" className="link" onClick={onRecheck}>Check again</button>}
    </div>
  );
}
