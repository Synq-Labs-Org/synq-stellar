import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Person } from "@sync-stellar/schemas";
import type { SessionResponse } from "../types.ts";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { normalizeUsername } from "../lib/names.ts";
import { lineProblem } from "../lib/plain.ts";
import { login, register } from "../lib/signing.ts";
import { useAvailability } from "../lib/useAvailability.ts";
import { explain } from "../lib/messages.ts";
import { Failure, Field, Notice, Pill } from "../ui/components.tsx";
import { Orb } from "../ui/Orb.tsx";
import { callName, PersonRow } from "../ui/Person.tsx";
import { UsernameField } from "../ui/UsernameField.tsx";
import { EmailCode } from "./EmailCode.tsx";
import { WalletSignIn } from "./WalletSignIn.tsx";
import "../styles/entry.css";

/** Decoration, with no figures: the app's face. */
export const Scene = () => (
  <div className="scene" aria-hidden="true">
    <Orb look="halo" size={560} spin live />
  </div>
);

/** Who sent the invite link, for someone not signed in. */
export function Inviter({ sender, note }: { sender: Person; note?: ReactNode | undefined }) {
  return (
    <div className="inviter">
      <p className="muted">You have an invite from</p>
      <PersonRow person={sender} />
      <p>
        {note ?? <><strong>Signing up sends <bdi>{callName(sender)}</bdi> a contact request.</strong> They accept it or not. It commits no funds and approves nothing.</>}
      </p>
    </div>
  );
}

type Mode = "welcome" | "email" | "wallet";

export function Auth({ onSignedIn, notice, invite = null }: {
  /** `lost`: a name asked for at sign-up that went to someone else while the passkey was made. */
  onSignedIn: (session: SessionResponse, lost?: string) => void; notice: string | null;
  /** The token of the personal invite link this page was opened with. */
  invite?: string | null;
}) {
  // Always read first: this also gives the browser the cookie that ties an email code or wallet challenge to it.
  const options = useResource("auth-options", (signal) => api("signInOptions", { signal }));
  const emailOn = options.data?.email === true;
  const walletOn = options.data?.wallet === true;
  const modernOn = emailOn || walletOn;
  const optionsDone = !options.loading;
  const legacyOpen = optionsDone && !modernOn;

  const [mode, setMode] = useState<Mode>("welcome");
  const [step, setStep] = useState<1 | 2>(1);
  const [typed, setTyped] = useState("");
  const [name, setName] = useState("");
  /** The display name the server last refused as Sync's own. */
  const [kept, setKept] = useState<string | null>(null);
  const action = useAction();
  const [what, setWhat] = useState("Sign-in");
  const username = normalizeUsername(typed);
  const { availability, recheck, refuse } = useAvailability(username);
  const opened = useResource(`invite:${invite ?? ""}`, (signal) => (invite ? api("openInviteLink", { params: { token: invite }, signal }) : Promise.resolve(null)));
  const sender = opened.data?.person ?? null;
  const usernameInput = useRef<HTMLInputElement>(null);
  const displayInput = useRef<HTMLInputElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current) return;
    (step === 1 ? usernameInput : displayInput).current?.focus();
  }, [step]);
  const to = (next: 1 | 2): void => { moved.current = true; setStep(next); };
  const nameProblem = lineProblem(name) ?? (name.trim() === kept ? explain("DISPLAY_NAME_RESERVED") : null);
  // A name that could not be checked may still be tried: the server holds it or refuses it.
  const usable = availability.state === "available" || availability.state === "unchecked";

  const signInPasskey = async (): Promise<void> => {
    setWhat("Sign-in");
    // A challenge is single use, so every attempt takes a new one.
    const session = await action.run(crypto.randomUUID(), async () => {
      const challenge = await api("authChallenge", { body: { purpose: "LOGIN" } });
      return api("authVerify", { body: await login(challenge) });
    });
    if (session) onSignedIn(session);
  };

  const signUpPasskey = async (): Promise<void> => {
    setWhat("Sign-up");
    const session = await action.run(crypto.randomUUID(), async () => {
      try {
        // A link that could not be read sends nothing with the sign-up.
        const challenge = await api("authChallenge", { body: { purpose: "REGISTER", displayName: name.trim(), username, ...(invite && sender ? { invite } : {}) } });
        return await api("authVerify", { body: await register(challenge) });
      } catch (failure) {
        // The name went between the check and now: back to it, with everything typed kept.
        const code = failure instanceof ApiFailure ? failure.code : "";
        // Refused before any passkey was asked for.
        if (code === "DISPLAY_NAME_RESERVED") {
          setKept(name.trim());
          displayInput.current?.focus();
          return null;
        }
        if (code === "USERNAME_TAKEN" || code === "USERNAME_WAIT" || code === "USERNAME_RESERVED" || code === "USERNAME_INVALID") {
          if (code !== "USERNAME_INVALID") refuse(code === "USERNAME_TAKEN" ? "taken" : code === "USERNAME_WAIT" ? "wait" : "reserved");
          to(1);
        }
        throw failure;
      }
    });
    if (session) onSignedIn(session, session.user.username === username ? undefined : username);
  };

  return (
    <main className="auth">
      <div className="auth-side">
        <div className="brand"><span className="wordmark">Sync</span> <span className="badge">Testnet</span></div>
        <div className="auth-card">
          {/* A new key for each screen, so that it arrives with a soft rise. */}
          <div className="auth-step" key={mode}>
            {mode === "email" && emailOn ? (
              <EmailCode
                purpose="SIGN_IN"
                heading="Continue with email"
                lead="Use your email address to sign in or start a Sync profile. No wallet is made until you ask for one."
                cancelLabel="Back to all sign-in options"
                onCancel={() => { action.clear(); setMode("welcome"); }}
                onResult={(result) => {
                  if (result.result === "SIGNED_IN") onSignedIn(result.session);
                }}
              />
            ) : mode === "wallet" && walletOn ? (
              <WalletSignIn
                purpose="SIGN_IN"
                heading="Connect an existing wallet"
                lead="Sign in using a Stellar wallet you already have. It never becomes a signer for any Sync account automatically."
                cancelLabel="Back to all sign-in options"
                onCancel={() => { action.clear(); setMode("welcome"); }}
                onResult={(result) => {
                  if (result.result === "SIGNED_IN") onSignedIn(result.session);
                }}
              />
            ) : (
              <>
                <h1>{sender ? "You are invited to Sync" : modernOn ? "Welcome to Sync" : "Money your group decides on together"}</h1>
                <p className="muted">
                  {modernOn
                    ? "Group money on Stellar testnet. Signing in costs nothing and creates no wallet."
                    : "Group treasury on Stellar testnet. No real assets."}
                </p>
                {notice && <p className="notice notice-warn" role="status">{notice}</p>}
                {sender && (
                  <Inviter
                    sender={sender}
                    note={modernOn
                      ? <><strong>After you choose a username, a contact request goes to <bdi>{callName(sender)}</bdi>.</strong> They accept it or not. Signing in commits no funds.</>
                      : undefined}
                  />
                )}
                {invite && !!opened.error && (
                  <Notice tone="warn">{opened.error instanceof ApiFailure && opened.error.code === "RESOURCE_NOT_FOUND"
                    ? "This invite link no longer works. You can still sign up, and no request is sent."
                    : <>Who sent this invite could not be read, so no request is sent if you sign up now. <button type="button" className="link" onClick={opened.reload}>Try again</button></>}</Notice>
                )}

                {modernOn ? (
                  <div className="auth-choices">
                    {emailOn && (
                      <Pill kind="pri" icon="right" disabled={action.busy} onClick={() => { action.clear(); setMode("email"); }}>
                        Continue with email
                      </Pill>
                    )}
                    {walletOn && (
                      <Pill kind={emailOn ? "ink" : "pri"} icon="key" disabled={action.busy} onClick={() => { action.clear(); setMode("wallet"); }}>
                        Connect an existing wallet
                      </Pill>
                    )}
                    <Pill kind="sur" icon="key" disabled={action.busy} onClick={() => void signInPasskey()}>
                      Sign in with passkey
                    </Pill>
                    <p className="auth-foot muted">Signing in sends nothing to the network. Test money only — no real assets.</p>
                  </div>
                ) : (
                  <>
                    {options.loading && <p className="muted sr-only" role="status">Loading sign-in options…</p>}
                    {!!options.error && (
                      <Notice tone="warn">Other sign-in options could not be loaded just now. Passkey sign-in is still available.</Notice>
                    )}
                    <Pill kind="pri" icon="key" disabled={action.busy} onClick={() => void signInPasskey()}>Sign in with passkey</Pill>
                    {legacyOpen && (step === 1 ? (
                      <form key="step-1" aria-label="New here, step 1 of 2" onSubmit={(e) => { e.preventDefault(); if (usable) { action.clear(); to(2); } }}>
                        <p className="step">New here · step 1 of 2</p>
                        <UsernameField value={typed} name={username} availability={availability} onChange={(v) => { action.clear(); setTyped(v); }} onRecheck={recheck} inputRef={usernameInput} />
                        <Pill kind="sur" type="submit" disabled={!usable}>Continue</Pill>
                      </form>
                    ) : (
                      <form key="step-2" aria-label="New here, step 2 of 2" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !nameProblem) void signUpPasskey(); }}>
                        <p className="step">Step 2 of 2 · <bdi>@{username}</bdi> <button type="button" className="link" disabled={action.busy} onClick={() => to(1)}>Change</button></p>
                        <Field label="Display name" hint="What others see beside your username.">
                          {(id) => <input id={id} ref={displayInput} value={name} maxLength={60} autoComplete="nickname" aria-invalid={!!nameProblem || undefined} onChange={(e) => setName(e.target.value)} />}
                        </Field>
                        {nameProblem && <Notice tone="warn">{nameProblem}</Notice>}
                        <Pill kind="sur" icon="plus" type="submit" disabled={action.busy || !name.trim() || !!nameProblem}>Create passkey</Pill>
                      </form>
                    ))}
                  </>
                )}
                <Failure error={action.error} what={what} />
              </>
            )}
          </div>
        </div>
      </div>
      <Scene />
    </main>
  );
}
