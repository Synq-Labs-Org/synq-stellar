/**
 * First-time profile step for a member who signed in with email or an outside wallet and has no username yet. Sent once
 * to POST /v1/me/profile with any opened invite link. Creates no wallet and sends nothing to the network.
 */
import { useRef, useState } from "react";
import type { Profile } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { normalizeUsername } from "../lib/names.ts";
import { lineProblem } from "../lib/plain.ts";
import { useAvailability } from "../lib/useAvailability.ts";
import { explain } from "../lib/messages.ts";
import { Failure, Field, Notice, Pill } from "../ui/components.tsx";
import { callName } from "../ui/Person.tsx";
import { UsernameField } from "../ui/UsernameField.tsx";
import { Inviter, Scene } from "./Auth.tsx";
import "../styles/entry.css";

export function ChooseProfile({
  invite = null,
  onComplete,
  onSignOut,
}: {
  invite?: string | null;
  onComplete: (profile: Profile) => void;
  onSignOut: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [displayName, setDisplayName] = useState("");
  const action = useAction();
  const logout = useAction();
  /** The display name the server last refused as Sync's own. */
  const [kept, setKept] = useState<string | null>(null);
  const displayInput = useRef<HTMLInputElement>(null);
  const username = normalizeUsername(typed);
  const { availability, recheck, refuse } = useAvailability(username);
  const opened = useResource(`invite:${invite ?? ""}`, (signal) =>
    invite ? api("openInviteLink", { params: { token: invite }, signal }) : Promise.resolve(null),
  );
  const sender = opened.data?.person ?? null;
  const usernameInput = useRef<HTMLInputElement>(null);

  const usable = availability.state === "available" || availability.state === "unchecked";
  const nameProblem = lineProblem(displayName) ?? (displayName.trim() === kept ? explain("DISPLAY_NAME_RESERVED") : null);
  const canSubmit = usable && displayName.trim().length > 0 && !nameProblem && !action.busy;

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    const body = {
      username,
      displayName: displayName.trim(),
      ...(invite && sender ? { invite } : {}),
    };
    const profile = await action.run(["complete-profile", body], async (key) => {
      try {
        return await api("completeProfile", { body, key });
      } catch (failure) {
        const code = failure instanceof ApiFailure ? failure.code : "";
        if (code === "DISPLAY_NAME_RESERVED") {
          setKept(body.displayName);
          displayInput.current?.focus();
          return null;
        }
        if (code === "USERNAME_TAKEN" || code === "USERNAME_WAIT" || code === "USERNAME_RESERVED" || code === "USERNAME_INVALID") {
          if (code !== "USERNAME_INVALID") {
            refuse(code === "USERNAME_TAKEN" ? "taken" : code === "USERNAME_WAIT" ? "wait" : "reserved");
          }
          usernameInput.current?.focus();
        }
        throw failure;
      }
    });
    if (profile) onComplete(profile);
  };

  return (
    <main className="auth">
      <div className="auth-side">
        <div className="brand"><span className="wordmark">Sync</span> <span className="badge">Testnet</span></div>
        <div className="auth-card">
          <div className="auth-step">
            <h1>Choose your name</h1>
            <p className="muted">Pick a username and display name. No wallet is made yet, and nothing is sent to the network.</p>

            {sender && (
              <Inviter
                sender={sender}
                note={<><strong>Finishing sends <bdi>{callName(sender)}</bdi> a contact request.</strong> They accept it or not. It commits no funds.</>}
              />
            )}
            {invite && !!opened.error && (
              <Notice tone="warn">
                {opened.error instanceof ApiFailure && opened.error.code === "RESOURCE_NOT_FOUND"
                  ? "This invite link no longer works. You can still finish setting up your profile, and no request is sent."
                  : <>Who sent this invite could not be read, so no request is sent now. <button type="button" className="link" onClick={opened.reload}>Try again</button></>}
              </Notice>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
              noValidate
            >
              <UsernameField
                value={typed}
                name={username}
                availability={availability}
                onChange={(v) => { action.clear(); setTyped(v); }}
                onRecheck={recheck}
                inputRef={usernameInput}
              />
              <Field label="Display name" hint="What others see beside your username.">
                {(id) => (
                  <input
                    id={id}
                    ref={displayInput}
                    value={displayName}
                    maxLength={60}
                    autoComplete="name"
                    aria-invalid={!!nameProblem || undefined}
                    onChange={(e) => { action.clear(); setDisplayName(e.target.value); }}
                  />
                )}
              </Field>
              {nameProblem && <Notice tone="warn">{nameProblem}</Notice>}
              <Failure error={action.error} what="Saving your profile" />
              <div className="auth-actions">
                <Pill kind="pri" type="submit" disabled={!canSubmit}>
                  {action.busy ? "Saving…" : "Continue to Sync"}
                </Pill>
                <button
                  type="button"
                  className="link auth-back"
                  disabled={logout.busy || action.busy}
                  onClick={() => void logout.run("logout", async (key) => {
                    await api("authLogout", { body: {}, key });
                    onSignOut();
                  })}
                >
                  Sign out
                </button>
              </div>
              <Failure error={logout.error} what="Signing out" />
            </form>
          </div>
        </div>
      </div>
      <Scene />
    </main>
  );
}
