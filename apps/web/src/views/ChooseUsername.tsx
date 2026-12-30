/** For a member from before usernames. It can be put off, and nothing else waits for it. */
import { useRef, useState } from "react";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction } from "../lib/hooks.ts";
import { normalizeUsername } from "../lib/names.ts";
import { useAvailability } from "../lib/useAvailability.ts";
import { Failure, Section } from "../ui/components.tsx";
import { UsernameField } from "../ui/UsernameField.tsx";

export function ChooseUsername({ userId, onChosen, lost }: {
  userId: string; onChosen: (username: string) => void;
  /** The name they asked for at sign-up and did not get. */
  lost?: string | undefined;
}) {
  const later = `sync.username-later.${userId}`;
  const [putOff, setPutOff] = useState(() => !lost && sessionStorage.getItem(later) !== null);
  const [typed, setTyped] = useState(lost ?? "");
  const action = useAction();
  const username = normalizeUsername(typed);
  const { availability, recheck, refuse } = useAvailability(username);
  const usable = availability.state === "available" || availability.state === "unchecked";
  const open = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const put = (off: boolean): void => {
    if (off) sessionStorage.setItem(later, "1");
    else sessionStorage.removeItem(later);
    setPutOff(off);
    // The control pressed is gone: focus goes to the one that took its place.
    setTimeout(() => (off ? open.current : input.current)?.focus());
  };

  if (putOff) {
    return (
      <div className="username-later">
        <p>You have no username yet, so nobody can find you.</p>
        <button type="button" ref={open} onClick={() => put(false)}>Choose a username</button>
      </div>
    );
  }
  const choose = async (): Promise<void> => {
    const made = await action.run(username, async (key) => {
      try {
        return await api("setUsername", { body: { username }, key });
      } catch (failure) {
        const code = failure instanceof ApiFailure ? failure.code : "";
        if (code === "USERNAME_TAKEN") refuse("taken");
        if (code === "USERNAME_WAIT") refuse("wait");
        if (code === "USERNAME_RESERVED") refuse("reserved");
        throw failure;
      }
    });
    if (made?.username) onChosen(made.username);
  };
  return (
    <div className="choose-username">
      <Section title="Choose your username">
        {lost && <p className="notice notice-warn" role="alert"><bdi>@{lost}</bdi> went to someone else while you were signing up. Your account is made; choose another name.</p>}
        <p>It is how people find you. Your money, approvals, stops and passkeys work without one.</p>
        <form onSubmit={(e) => { e.preventDefault(); if (usable) void choose(); }}>
          <UsernameField value={typed} name={username} availability={availability} onChange={(v) => { action.clear(); setTyped(v); }} onRecheck={recheck} inputRef={input} />
          <div className="choose-actions">
            <button type="submit" className="primary" disabled={!usable || action.busy}>Choose this username</button>
            <button type="button" onClick={() => put(true)}>Not now</button>
          </div>
        </form>
        <Failure error={action.error} what="Choosing the username" />
      </Section>
    </div>
  );
}
