/**
 * Security page: how the member signs in (masked email, login wallets, passkeys), adding/changing/removing methods
 * with a fresh proof bound to that exact change, active sessions, and signing out everywhere.
 */
import { useState } from "react";
import type { LoginMethods } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { shortAddress } from "../lib/payments.ts";
import { LOGIN_METHOD_LABELS, maskEmailLocal, validEmailInput } from "../lib/signIn.ts";
import { connectTestnet, loadWallet } from "../lib/walletAdapter.ts";
import { WalletProblem } from "../ui/Approve.tsx";
import { Columns, Failure, Field, Notice, PageHeading, Pill, Section } from "../ui/components.tsx";
import { Confirm } from "../ui/Confirm.tsx";
import { CloseAccount } from "./closing/CloseAccount.tsx";
import { ConfirmChange } from "./ConfirmChange.tsx";
import { EmailCode } from "./EmailCode.tsx";
import { WalletSignIn, type ConnectedWallet } from "./WalletSignIn.tsx";

type Flow =
  | { kind: "none" }
  | { kind: "email-target"; replace: boolean }
  | { kind: "email-confirm"; replace: boolean; email: string }
  | { kind: "email-verify"; replace: boolean; email: string }
  | { kind: "wallet-confirm"; wallet: ConnectedWallet }
  | { kind: "wallet-verify"; wallet: ConnectedWallet }
  | { kind: "remove-confirm"; id: string; label: string };

export function Security({ onSignOut }: { onSignOut: () => void }) {
  const methods = useResource("login-methods", (signal) => api("loginMethods", { signal }));
  const sessions = useResource("my-sessions", (signal) => api("mySessions", { signal }));

  const [flow, setFlow] = useState<Flow>({ kind: "none" });
  const [newEmail, setNewEmail] = useState("");
  const [emailProblem, setEmailProblem] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const walletAction = useAction();
  const removeAction = useAction();
  const sessionAction = useAction();
  const logoutAll = useAction();

  const data = methods.data;
  const totalMethods = data ? (data.email ? 1 : 0) + data.wallets.length + data.passkeys : 0;
  const isLast = totalMethods <= 1;

  const resetFlow = (): void => {
    setFlow({ kind: "none" });
    setNewEmail("");
    setEmailProblem(null);
    walletAction.clear();
  };

  const applyMethods = (next: LoginMethods, message: string): void => {
    methods.set(next);
    setSaid(message);
    resetFlow();
    sessions.reload();
  };

  const startWalletAdd = (): void => {
    setSaid("");
    walletAction.clear();
    void walletAction.run("security-connect-wallet", async () => {
      const wallet = await loadWallet();
      const address = await connectTestnet(wallet);
      setFlow({ kind: "wallet-confirm", wallet: { wallet, address } });
    });
  };

  const performRemove = (id: string, label: string): void => {
    void removeAction.run(["remove-method", id], async (key) => {
      const next = await api("removeLoginMethod", { params: { id }, body: {}, key });
      applyMethods(next, `Removed ${label}. Your other sessions were ended.`);
    });
  };

  const submitEmailTarget = (): void => {
    if (flow.kind !== "email-target") return;
    const problem = validEmailInput(newEmail);
    if (problem) {
      setEmailProblem(problem);
      return;
    }
    setEmailProblem(null);
    setFlow({ kind: "email-confirm", replace: flow.replace, email: newEmail.trim() });
  };

  return (
    <div className="security-page account-page">
      <PageHeading
        title="Security"
        lead="Manage how you sign in to Sync and see where your account is open."
        actions={<a className="link" href="#/account">Back to Account</a>}
      />

      {said && <Notice tone="info">{said}</Notice>}
      <Failure error={methods.error} what="Your sign-in methods" />
      <Failure error={removeAction.error} what="Removing that sign-in method" />
      <WalletProblem error={walletAction.error} />
      {walletAction.error instanceof ApiFailure && <Failure error={walletAction.error} what="Connecting your wallet" />}

      <section className="pool-block security-summary" aria-label="What email can and cannot do">
        <h2>What email can and cannot do</h2>
        <p>
          Your email signs you in to Sync, opens your profile and lets you chat.
          <strong> It cannot move money, approve payments, or replace a lost passkey.</strong>
        </p>
      </section>

      <Columns
        main={
          <>
            {flow.kind === "email-target" && (
              <section className="section proposed confirm-change" aria-label={flow.replace ? "Change email address" : "Add email address"}>
                <h2>{flow.replace ? "Change your email address" : "Add an email address"}</h2>
                <p className="muted">Enter the new address first. Next you will confirm this exact change, then enter a six-digit code sent to the new address.</p>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitEmailTarget();
                  }}
                  noValidate
                >
                  <Field label="New email address">
                    {(id) => (
                      <input
                        id={id}
                        type="email"
                        inputMode="email"
                        autoComplete="email"
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={254}
                        placeholder="you@example.com"
                        value={newEmail}
                        aria-invalid={!!emailProblem || undefined}
                        onChange={(e) => { setEmailProblem(null); setNewEmail(e.target.value); }}
                      />
                    )}
                  </Field>
                  {emailProblem && <Notice tone="error">{emailProblem}</Notice>}
                  <div className="actions">
                    <Pill kind="pri" type="submit">Continue</Pill>
                    <button type="button" className="link" onClick={resetFlow}>Cancel</button>
                  </div>
                </form>
              </section>
            )}

            {flow.kind === "email-confirm" && data && (
              <ConfirmChange
                step={{ action: flow.replace ? "CHANGE_EMAIL" : "LINK_EMAIL", target: flow.email }}
                confirmWith={data.confirmWith}
                title={flow.replace ? "Confirm changing your email" : "Confirm adding your email"}
                onConfirmed={() => setFlow({ kind: "email-verify", replace: flow.replace, email: flow.email })}
                onCancel={resetFlow}
              />
            )}

            {flow.kind === "email-verify" && (
              <section className="section card" aria-label="Verify new email address">
                <EmailCode
                  purpose={flow.replace ? "CHANGE" : "LINK"}
                  lockedEmail={flow.email}
                  heading={`Verify ${maskEmailLocal(flow.email)}`}
                  lead="Enter the six-digit code we send to your new address to finish."
                  submitLabel={flow.replace ? "Save new email" : "Add email"}
                  cancelLabel="Cancel"
                  onCancel={resetFlow}
                  onResult={(result) => {
                    if (result.result === "LINKED") {
                      applyMethods(result.methods, flow.replace ? "Email address changed." : "Email address added for sign-in.");
                    }
                  }}
                />
              </section>
            )}

            {flow.kind === "wallet-confirm" && data && (
              <ConfirmChange
                step={{ action: "LINK_WALLET", target: flow.wallet.address }}
                confirmWith={data.confirmWith}
                title={`Confirm adding wallet ${shortAddress(flow.wallet.address)}`}
                onConfirmed={() => setFlow({ kind: "wallet-verify", wallet: flow.wallet })}
                onCancel={resetFlow}
              />
            )}

            {flow.kind === "wallet-verify" && (
              <section className="section card" aria-label="Prove wallet control">
                <WalletSignIn
                  purpose="LINK"
                  initialWallet={flow.wallet}
                  heading={`Verify ${shortAddress(flow.wallet.address)}`}
                  lead="Sign a one-use message with this wallet to add it as a sign-in method."
                  submitLabel="Add wallet"
                  cancelLabel="Cancel"
                  onCancel={resetFlow}
                  onResult={(result) => {
                    if (result.result === "LINKED") {
                      applyMethods(result.methods, `Added ${shortAddress(flow.wallet.address)} as a sign-in method.`);
                    }
                  }}
                />
              </section>
            )}

            {flow.kind === "remove-confirm" && data && (
              <ConfirmChange
                step={{ action: "REMOVE_METHOD", target: flow.id }}
                confirmWith={data.confirmWith}
                title={`Confirm removing ${flow.label}`}
                onConfirmed={() => performRemove(flow.id, flow.label)}
                onCancel={resetFlow}
              />
            )}

            <Section title="How you sign in">
              {!data && methods.loading && <p className="muted" role="status">Reading your sign-in methods…</p>}
              {data && (
                <div className="method-list">
                  <div className="method-row">
                    <div className="grow">
                      <h3>Email</h3>
                      {data.email ? (
                        <>
                          <p><strong>{data.email.masked}</strong></p>
                          <p className="muted">Verified {dateTime(data.email.verifiedAt)}</p>
                        </>
                      ) : (
                        <p className="muted">None added. Add one to sign in on other devices.</p>
                      )}
                    </div>
                    <div className="method-actions">
                      {data.email ? (
                        <>
                          <button type="button" disabled={flow.kind !== "none"} onClick={() => { setSaid(""); setNewEmail(""); setFlow({ kind: "email-target", replace: true }); }}>
                            Change email
                          </button>
                          <span className="danger"><Confirm
                            label="Remove"
                            name="Remove email sign-in"
                            yes="Continue"
                            disabled={isLast || removeAction.busy || flow.kind !== "none"}
                            question={`Remove ${data.email.masked} from sign-in? Your other sessions will be ended.`}
                            onYes={() => setFlow({ kind: "remove-confirm", id: data.email!.id, label: data.email!.masked })}
                          /></span>
                        </>
                      ) : (
                        <button type="button" className="primary" disabled={flow.kind !== "none"} onClick={() => { setSaid(""); setNewEmail(""); setFlow({ kind: "email-target", replace: false }); }}>
                          Add email
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="method-row method-wallets">
                    <div className="method-head">
                      <h3>Outside wallets</h3>
                      <div className="method-actions">
                        <button type="button" disabled={walletAction.busy || flow.kind !== "none"} onClick={startWalletAdd}>
                          {walletAction.busy ? "Connecting…" : "Add wallet"}
                        </button>
                      </div>
                    </div>
                    <div className="grow">
                      {data.wallets.length === 0 ? (
                        <p className="muted">None added for sign-in.</p>
                      ) : (
                        <ul className="wallet-login-list">
                          {data.wallets.map((w) => (
                            <li key={w.id} className="wallet-login-item">
                              <span className="grow">
                                <code className="address">{w.address}</code>
                                <span className="muted">Verified {dateTime(w.verifiedAt)}</span>
                              </span>
                              <span className="danger"><Confirm
                                label="Remove"
                                name={`Remove login wallet ${shortAddress(w.address)}`}
                                yes="Continue"
                                disabled={isLast || removeAction.busy || flow.kind !== "none"}
                                question={`Remove ${shortAddress(w.address)} from sign-in? Your other sessions will be ended.`}
                                onYes={() => setFlow({ kind: "remove-confirm", id: w.id, label: shortAddress(w.address) })}
                              /></span>
                            </li>
                          ))}
                        </ul>
                      )}
                      <p className="muted">Signing in with a wallet never makes it a signer or payer automatically.</p>
                    </div>
                  </div>

                  <div className="method-row">
                    <div className="grow">
                      <h3>Passkeys</h3>
                      <p>
                        {data.passkeys === 0
                          ? "No passkey yet. Set up payments when you are ready to hold or move money."
                          : `${data.passkeys} ${data.passkeys === 1 ? "passkey" : "passkeys"} can sign in and approve payments.`}
                      </p>
                    </div>
                    <div className="method-actions">
                      <a className="button" href={data.passkeys === 0 ? "#/setup" : "#/account"}>
                        {data.passkeys === 0 ? "Set up payments" : "Manage passkeys"}
                      </a>
                    </div>
                  </div>

                  {isLast && (
                    <Notice tone="warn">
                      <strong>Your last way to sign in cannot be removed.</strong> Add another email, wallet, or passkey first so you do not get locked out.
                    </Notice>
                  )}
                </div>
              )}
            </Section>
          </>
        }
        side={
          <>
            <Section title="Where you are signed in">
              {!sessions.data && sessions.loading && <p className="muted" role="status">Reading your sessions…</p>}
              <Failure error={sessions.error} what="Your active sessions" />
              <Failure error={sessionAction.error} what="Ending the session" />
              {sessions.data && (
                <>
                  <ul className="session-list">
                    {sessions.data.sessions.map((s) => (
                      <li key={s.id} className="session-row">
                        <div className="grow">
                          <div className="session-title">
                            <strong>{LOGIN_METHOD_LABELS[s.method]}</strong>
                            {s.current && <span className="tag">This device</span>}
                          </div>
                          <p className="muted">{s.platform || "Unknown device"}</p>
                          <p className="muted">Signed in {dateTime(s.createdAt)}</p>
                          <p className="muted">Ends {dateTime(s.expiresAt)}</p>
                        </div>
                        {!s.current && (
                          <span className="danger"><Confirm
                            label="End session"
                            name={`End session from ${s.platform || "unknown device"}`}
                            yes="End session"
                            disabled={sessionAction.busy}
                            question="End this session? That device will need to sign in again."
                            onYes={() => void sessionAction.run(["end-session", s.id], async (key) => {
                              await api("endSession", { params: { id: s.id }, body: {}, key });
                              setSaid("Ended that session.");
                              sessions.reload();
                            })}
                          /></span>
                        )}
                      </li>
                    ))}
                  </ul>
                  <div className="session-actions session-all">
                    <span className="danger"><Confirm
                      label="Sign out everywhere"
                      name="Sign out everywhere"
                      yes="Sign out everywhere"
                      disabled={logoutAll.busy}
                      question="Sign out of every device, including this one? You will need to sign in again."
                      onYes={() => void logoutAll.run("logout-all", async (key) => {
                        await api("logoutEverywhere", { body: {}, key });
                        onSignOut();
                      })}
                    /></span>
                    <Failure error={logoutAll.error} what="Signing out everywhere" />
                    <p className="muted">Signing out ends app sessions only. It never changes your wallet or passkeys on the network.</p>
                  </div>
                </>
              )}
            </Section>
          </>
        }
      />
      <CloseAccount />
    </div>
  );
}
