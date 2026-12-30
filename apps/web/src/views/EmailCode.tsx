/**
 * Email address and six-digit code entry. Used for signing in, linking or changing an email address, and confirming a
 * security change. Never puts the email address or code in the URL, localStorage or sessionStorage, and never says
 * whether an address is already known.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { EmailStarted, SignInResult, StepRequest } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useNow, useResource } from "../lib/hooks.ts";
import { formatCountdown, maskEmailLocal, validEmailInput } from "../lib/signIn.ts";
import { Failure, Notice, Pill } from "../ui/components.tsx";

type EmailPurpose = "SIGN_IN" | "LINK" | "CHANGE" | "STEP_UP";

interface SentState {
  challengeId: string;
  masked: string;
  expiresAtMs: number;
  resendAtMs: number;
  expiresMax: number;
  resendMax: number;
}

const cleanCode = (raw: string): string => raw.replace(/\D/g, "").slice(0, 6);

export function EmailCode({
  purpose,
  step,
  lockedEmail,
  heading,
  lead,
  submitLabel = "Verify code",
  cancelLabel = "Back",
  onCancel,
  onResult,
}: {
  purpose: EmailPurpose;
  step?: StepRequest;
  /** For LINK/CHANGE after step-up confirmation: keeps the address locked to the one confirmed. */
  lockedEmail?: string;
  heading?: string;
  lead?: string;
  submitLabel?: string;
  cancelLabel?: string;
  onCancel?: () => void;
  onResult: (result: SignInResult) => void;
}) {
  const [address, setAddress] = useState(lockedEmail ?? "");
  const [code, setCode] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [sent, setSent] = useState<SentState | null>(null);
  const [status, setStatus] = useState("");
  const action = useAction();
  const now = useNow(1000);
  const emailRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const moved = useRef(false);
  const emailId = useId();
  const codeId = useId();
  const hintId = useId();

  const isStepUp = purpose === "STEP_UP";
  const expiresLeft = sent ? Math.min(sent.expiresMax, Math.ceil((sent.expiresAtMs - now) / 1000)) : 0;
  const resendLeft = sent ? Math.min(sent.resendMax, Math.ceil((sent.resendAtMs - now) / 1000)) : 0;
  const expired = !!sent && expiresLeft <= 0;

  // Sending happens after the answer above. Only a signed-in member's own confirmation code is asked about.
  const asking = isStepUp && !!sent && !expired;
  const delivery = useResource(`code-delivery:${asking ? `${sent.challengeId}:${sent.expiresAtMs}` : ""}`,
    async (signal) => (asking ? api("loginMethods", { signal }) : null), asking ? 5_000 : undefined);
  const notSent = asking && delivery.data?.stepUpCodeFailed === true;

  useEffect(() => {
    if (!moved.current) return;
    if (sent) codeRef.current?.focus();
    else emailRef.current?.focus();
  }, [sent]);

  const applyStarted = (started: EmailStarted, masked: string, announcement: string): void => {
    const base = Date.now();
    moved.current = true;
    setSent({
      challengeId: started.challengeId,
      masked,
      expiresAtMs: base + started.expiresInSeconds * 1000,
      resendAtMs: base + started.resendAfterSeconds * 1000,
      expiresMax: started.expiresInSeconds,
      resendMax: started.resendAfterSeconds,
    });
    setCode("");
    setLocalError(null);
    setStatus(announcement);
  };

  const sendCode = async (): Promise<void> => {
    setLocalError(null);
    action.clear();
    if (!isStepUp) {
      const problem = validEmailInput(address);
      if (problem) {
        setLocalError(problem);
        emailRef.current?.focus();
        return;
      }
    }
    const trimmed = address.trim();
    const masked = isStepUp ? "your email address" : maskEmailLocal(trimmed);
    const body = isStepUp
      ? { purpose: "STEP_UP" as const, step: step! }
      : { purpose, email: trimmed };
    const started = await action.run(["email-start", purpose, isStepUp ? step : trimmed], (key) =>
      api("emailStart", { body, key }),
    );
    if (started) {
      applyStarted(started, masked, "");
    }
  };

  const resend = async (): Promise<void> => {
    if (!sent || resendLeft > 0 || action.busy) return;
    setLocalError(null);
    action.clear();
    const started = await action.run(["email-resend", sent.challengeId], (key) =>
      api("emailResend", { body: { challengeId: sent.challengeId }, key }),
    );
    if (started) {
      applyStarted(started, sent.masked, "A new code was requested. Any earlier code no longer works.");
      codeRef.current?.focus();
    }
  };

  const verify = async (): Promise<void> => {
    if (!sent || expired || action.busy) return;
    setLocalError(null);
    action.clear();
    if (!/^[0-9]{6}$/.test(code)) {
      setLocalError("Enter all six digits of your code.");
      codeRef.current?.focus();
      return;
    }
    const result = await action.run(["email-verify", sent.challengeId, code], (key) =>
      api("emailVerify", { body: { challengeId: sent.challengeId, code }, key }),
    );
    if (result) {
      setCode("");
      onResult(result);
    } else {
      codeRef.current?.focus();
    }
  };

  const changeAddress = (): void => {
    moved.current = true;
    action.clear();
    setLocalError(null);
    setCode("");
    setStatus("Returned to the email address step.");
    setSent(null);
  };

  const rateLimited = action.error instanceof ApiFailure && action.error.code === "RATE_LIMITED";

  return (
    <div className="email-flow">
      {heading && <h2>{heading}</h2>}
      {lead && <p className="muted">{lead}</p>}

      {!sent ? (
        <form
          key="address"
          onSubmit={(e) => {
            e.preventDefault();
            void sendCode();
          }}
          noValidate
        >
          {!isStepUp ? (
            <div className="field">
              <label htmlFor={emailId}>Email address</label>
              <input
                id={emailId}
                ref={emailRef}
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={254}
                readOnly={!!lockedEmail}
                value={address}
                placeholder="you@example.com"
                aria-invalid={!!localError || undefined}
                aria-describedby={hintId}
                onChange={(e) => {
                  setLocalError(null);
                  action.clear();
                  setAddress(e.target.value);
                }}
              />
              <span id={hintId} className="muted">
                {purpose === "SIGN_IN"
                  ? "We email a six-digit code. No password, no wallet needed, and no cost."
                  : lockedEmail
                    ? "Confirmed for this exact address. Cancel to use a different one."
                    : "We send a six-digit code to prove this address is yours."}
              </span>
            </div>
          ) : (
            <p className="muted">We will send a one-use six-digit code to your verified email address.</p>
          )}

          {localError && <Notice tone="error">{localError}</Notice>}
          <Failure error={action.error} what="Sending the code" />

          <div className="auth-actions">
            <Pill kind="pri" type="submit" disabled={action.busy}>
              {action.busy ? "Sending code…" : "Send code"}
            </Pill>
            {onCancel && (
              <button type="button" className="link auth-back" disabled={action.busy} onClick={onCancel}>
                {cancelLabel}
              </button>
            )}
          </div>
          {status && <p className="sr-only" role="status" aria-live="polite">{status}</p>}
        </form>
      ) : (
        <form
          key="code"
          onSubmit={(e) => {
            e.preventDefault();
            void verify();
          }}
          noValidate
        >
          <p className="email-sent" role="status" aria-live="polite">
            {isStepUp ? (
              <>We are sending a six-digit code to <strong className="email-masked">{sent.masked}</strong>. Enter it below to confirm.</>
            ) : (
              <>If this address can be used, we are sending a six-digit code to <strong className="email-masked">{sent.masked}</strong>.</>
            )}
          </p>

          <div className="field">
            <label htmlFor={codeId}>Six-digit code</label>
            <input
              id={codeId}
              ref={codeRef}
              className="otp-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              placeholder="000000"
              value={code}
              aria-invalid={!!localError || action.error instanceof ApiFailure || undefined}
              aria-describedby={hintId}
              onChange={(e) => {
                setLocalError(null);
                action.clear();
                setCode(cleanCode(e.target.value));
              }}
              onPaste={(e) => {
                const pasted = e.clipboardData.getData("text");
                if (!pasted) return;
                e.preventDefault();
                setLocalError(null);
                action.clear();
                setCode(cleanCode(pasted));
              }}
            />
            <span id={hintId} className="muted" aria-live="off">
              {expired ? "Ask for a new code below." : `Code expires in ${formatCountdown(expiresLeft)}.`}
            </span>
          </div>

          {notSent && <Notice tone="error">The code could not be sent. {delivery.data!.confirmWith.includes("PASSKEY") ? "Use your passkey, or try again." : "Try again."}</Notice>}
          {expired && <Notice tone="warn">This code has expired. Press <strong>Send a new code</strong> to get another.</Notice>}
          {localError && <Notice tone="error">{localError}</Notice>}
          {rateLimited
            ? <Notice tone="warn">Too many attempts. Wait a moment before trying again, or use another way to sign in.</Notice>
            : <Failure error={action.error} what="Checking the code" />}

          <div className="auth-actions">
            <Pill kind="pri" type="submit" disabled={action.busy || expired || code.length !== 6}>
              {action.busy ? "Checking…" : submitLabel}
            </Pill>
            <div className="email-links">
              <button
                type="button"
                className="link"
                disabled={action.busy || resendLeft > 0}
                onClick={() => void resend()}
              >
                {resendLeft > 0 ? `Send a new code in ${formatCountdown(resendLeft)}` : "Send a new code"}
              </button>
              {!isStepUp && !lockedEmail && (
                <button type="button" className="link" disabled={action.busy} onClick={changeAddress}>
                  Change email
                </button>
              )}
              {onCancel && (
                <button type="button" className="link auth-back" disabled={action.busy} onClick={onCancel}>
                  {cancelLabel}
                </button>
              )}
            </div>
          </div>
          {status && <p className="sr-only" role="status" aria-live="polite">{status}</p>}
        </form>
      )}
    </div>
  );
}
