/**
 * Fresh proof before changing how a member signs in or creating their first passkey. Uses only what `confirmWith` allows
 * (passkey, linked login wallet, or current email code), bound to exactly one change for five minutes.
 */
import { useState, type ReactNode } from "react";
import type { StepRequest } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction } from "../lib/hooks.ts";
import { CONFIRM_METHOD_LABELS, STEP_LABELS, type ConfirmMethod } from "../lib/signIn.ts";
import { login } from "../lib/signing.ts";
import { Failure, Notice, Pill } from "../ui/components.tsx";
import { EmailCode } from "./EmailCode.tsx";
import { WalletSignIn } from "./WalletSignIn.tsx";

export function ConfirmChange({
  step,
  confirmWith,
  title = "Confirm it is you",
  detail,
  onConfirmed,
  onCancel,
}: {
  step: StepRequest;
  confirmWith: readonly ConfirmMethod[];
  title?: string;
  detail?: ReactNode;
  onConfirmed: () => void;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = useState<ConfirmMethod | null>(confirmWith[0] ?? null);
  const action = useAction();

  const confirmWithPasskey = (): void => {
    void action.run(["step-up-passkey", step], async (key) => {
      const challenge = await api("stepUpChallenge", { body: { step }, key });
      const signed = await login(challenge);
      if (signed.credential.type !== "ASSERTION") return;
      await api("stepUpVerify", {
        body: { challengeId: signed.challengeId, credential: signed.credential },
      });
      onConfirmed();
    });
  };

  const businessStep = step.action === "BUSINESS_ROLES" || step.action === "BUSINESS_RECEIVING";
  if (!chosen || confirmWith.length === 0) {
    return (
      <Notice tone="warn">
        <p>
          <strong>{businessStep ? "Add a passkey in Security first." : "No way to confirm is available right now."}</strong>{" "}
          {businessStep
            ? <>Changing business roles or the receiving address needs a passkey (or a login wallet when you have no passkey). Go to <a className="link" href="#/security">Security</a> to add one.</>
            : "Add or restore a sign-in method first."}
        </p>
        <button type="button" className="link" onClick={onCancel}>Cancel</button>
      </Notice>
    );
  }

  return (
    <section className="section proposed confirm-change" aria-label={title}>
      <div className="confirm-head">
        <h2>{title}</h2>
        <p className="muted">
          This confirms once that you want to <strong>{STEP_LABELS[step.action]}</strong>. The proof expires after five minutes.
        </p>
        {detail && <div className="confirm-detail">{detail}</div>}
      </div>

      {confirmWith.length > 1 && (
        <div className="method-choice" role="group" aria-label="How to confirm">
          {confirmWith.map((m) => (
            <button
              key={m}
              type="button"
              className={chosen === m ? "method-tab active" : "method-tab"}
              aria-pressed={chosen === m}
              onClick={() => { action.clear(); setChosen(m); }}
            >
              {CONFIRM_METHOD_LABELS[m]}
            </button>
          ))}
        </div>
      )}

      {chosen === "PASSKEY" && (
        <div className="confirm-step">
          <Failure error={action.error} what="Confirming with passkey" />
          <div className="actions">
            <Pill kind="pri" icon="key" disabled={action.busy} onClick={confirmWithPasskey}>
              {action.busy ? "Waiting for your passkey…" : "Confirm with passkey"}
            </Pill>
            <button type="button" className="link" disabled={action.busy} onClick={onCancel}>Cancel</button>
          </div>
        </div>
      )}

      {chosen === "WALLET" && (
        <WalletSignIn
          purpose="STEP_UP"
          step={step}
          submitLabel="Confirm with wallet"
          cancelLabel="Cancel"
          onCancel={onCancel}
          onResult={(result) => {
            if (result.result === "CONFIRMED") onConfirmed();
          }}
        />
      )}

      {chosen === "EMAIL" && (
        <EmailCode
          purpose="STEP_UP"
          step={step}
          submitLabel="Confirm"
          cancelLabel="Cancel"
          onCancel={onCancel}
          onResult={(result) => {
            if (result.result === "CONFIRMED") onConfirmed();
          }}
        />
      )}
    </section>
  );
}
