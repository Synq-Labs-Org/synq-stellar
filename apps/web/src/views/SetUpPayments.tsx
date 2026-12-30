/**
 * Making a wallet: one button makes the passkey and then the account on the ledger. The screen is worked out from what the
 * server holds, so leaving, reloading or losing the network picks up where it was. A creation whose end is not known is
 * asked about again, which the server answers from the transaction it already made; no second one is built. Who pays and
 * the most it can cost are the server's quote, never invented.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ActivationQuote, ChallengeResponse, VerifyRequest } from "@sync-stellar/schemas";
import { passkeyAdditionText } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { intendedOperation } from "../lib/passkeys.ts";
import { money } from "../lib/payments.ts";
import { approveTerms, passkeyError, register, signPrepared, toBase64Url } from "../lib/signing.ts";
import { Failure, Pill } from "../ui/components.tsx";
import { Icon } from "../ui/icons.tsx";
import { Orb } from "../ui/Orb.tsx";
import { WalletSignIn } from "./WalletSignIn.tsx";
import "../styles/entry.css";
import "../styles/setup.css";

const PAYER = {
  TESTNET_BUDGET: "The test budget",
  GROUP_SPONSOR: "Your group",
  INVITER: "The person who invited you",
} as const;

/** Where set-up leads back to: the page that sent the member here, or their wallet. */
const BACK = "sync.setup.back";
export const rememberWhere = (hash: string): void => {
  try { sessionStorage.setItem(BACK, hash); } catch { /* the wallet is a fine place to land */ }
};
const whereBack = (): string | null => {
  try { return sessionStorage.getItem(BACK); } catch { return null; }
};
const leave = (fallback: string): void => {
  const back = whereBack();
  try { sessionStorage.removeItem(BACK); } catch { /* nothing to forget */ }
  location.hash = back && back.startsWith("#/") && !back.startsWith("#/setup") ? back : fallback;
};

/** Set before a creation is asked for and cleared once its end is known, so that a reload asks about it instead of starting over. */
const flag = (userId: string) => `sync.wallet-creating.${userId}`;
const creatingFlag = {
  get: (userId: string): boolean => { try { return localStorage.getItem(flag(userId)) === "1"; } catch { return false; } },
  set: (userId: string, on: boolean): void => {
    try { if (on) localStorage.setItem(flag(userId), "1"); else localStorage.removeItem(flag(userId)); } catch { /* memory only */ }
  },
};

/** The server said nobody can pay for this now, by its code or the reason beside it. The first payment can carry the cost, when the quote says so. */
const nobodyPays = (error: unknown): boolean => error instanceof ApiFailure && error.refused
  && (["SPONSOR_LOW", "QUOTA_EXCEEDED", "FEE_CEILING_EXCEEDED", "CAPABILITY_UNAVAILABLE", "ACTIVATION_NOT_GRANTED"].includes(error.code)
    || [error.code, error.field ?? ""].some((r) => r.startsWith("SPONSOR_")) || error.field === "ADDRESS_ALREADY_SHOWN");

const cancelled = (error: unknown): boolean =>
  error instanceof Error && !(error instanceof ApiFailure) && (["NotAllowedError", "AbortError"].includes(error.name) || error.message === "PASSKEY_CANCELLED");

export function Frame({ step, fill, orb = true, corner, children }: { step: string; fill?: number; orb?: boolean; corner?: ReactNode; children: ReactNode }) {
  return (
    <div className="wo" data-step={step}>
      <div className="wo-brand"><span className="wordmark">Sync</span> <span className="badge">Testnet</span></div>
      {corner && <div className="wo-corner">{corner}</div>}
      {orb && (
        <div className="wo-orb" aria-hidden="true">
          <span className="wo-glow" />
          <Orb look="silver" size={340} spin live />
          <span className="wo-light"><span className="wo-rise" style={{ transform: `translateY(${(1 - (fill ?? 0)) * 100}%)` }} /></span>
        </div>
      )}
      <div className="wo-col" key={step}>{children}</div>
    </div>
  );
}

/** A heading that takes the keyboard when its screen arrives. */
function Title({ children, focus = true }: { children: ReactNode; focus?: boolean }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (focus) ref.current?.focus(); }, []);
  return <h1 ref={ref} tabIndex={-1}>{children}</h1>;
}

const Steps = ({ done }: { done: 1 | 2 }) => (
  <div className="wo-steps" aria-hidden="true"><i className="done" /><i className={done === 2 ? "done" : ""} /></div>
);

/** After signing up. It moves on by itself, unless motion is reduced or the keyboard or a focus is in use. */
function Welcome({ name, onDone }: { name: string; onDone: () => void }) {
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = setTimeout(() => done.current(), 3000);
    const stay = () => clearTimeout(timer);
    addEventListener("keydown", stay);
    addEventListener("focusin", stay);
    return () => { stay(); removeEventListener("keydown", stay); removeEventListener("focusin", stay); };
  }, []);
  return (
    <Frame step="welcome">
      <h1><bdi>Welcome, {name}</bdi></h1>
      <p className="wo-sub">You're in.</p>
      <Pill kind="pri" onClick={onDone}>Continue</Pill>
    </Frame>
  );
}

function HowItWorks({ quote, failed }: { quote: ActivationQuote | null; failed: boolean }) {
  const [open, setOpen] = useState(false);
  const grant = quote?.grant;
  const unknown = failed ? "Not known" : !quote ? "Reading…" : null;
  return (
    <div className="wo-how">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>How it works <Icon name="chevron" size={12} /></button>
      {open && (
        <dl>
          <div><dt>Who pays</dt><dd>{unknown ?? (grant ? PAYER[grant.source] : "You, with your first payment")}</dd></div>
          <div><dt>Fee, at most</dt><dd>{unknown ?? (grant ? money({ asset: "XLM", atoms: grant.maxFeeStroops }) : "Shown before you approve a payment")}</dd></div>
          <div><dt>Network</dt><dd>Stellar testnet</dd></div>
        </dl>
      )}
    </div>
  );
}

/** One field: six digits carry straight on to the passkey. */
function CodeConfirm({ to, onConfirmed }: { to: string | null; onConfirmed: () => void }) {
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const send = useAction();
  const verify = useAction();
  const input = useRef<HTMLInputElement>(null);
  const asked = useRef(false);

  const start = () => void send.run(["step-up-code", challengeId], async (key) => {
    const started = await api("emailStart", { body: { purpose: "STEP_UP", step: { action: "FIRST_PASSKEY", target: "" } }, key });
    setChallengeId(started.challengeId);
    setCode("");
  });
  // Asked for once, when the member pressed Create wallet and this appeared.
  useEffect(() => { if (!asked.current) { asked.current = true; start(); } }, []);
  useEffect(() => { if (challengeId) input.current?.focus(); }, [challengeId]);

  const type = (raw: string) => {
    const next = raw.replace(/\D/g, "").slice(0, 6);
    setCode(next);
    verify.clear();
    if (next.length !== 6 || !challengeId) return;
    void verify.run(["step-up-verify", challengeId, next], async (key) => {
      await api("emailVerify", { body: { challengeId, code: next }, key });
      onConfirmed();
    });
  };

  return (
    <div className="wo-code">
      <label htmlFor="wo-code">{challengeId ? <>Confirm it's you. Code sent to {to ?? "your email"}</> : "Confirm it's you."}</label>
      <input id="wo-code" ref={input} inputMode="numeric" autoComplete="one-time-code" placeholder="••••••" maxLength={6} value={code}
        disabled={!challengeId || verify.busy} aria-invalid={!!verify.error || undefined} onChange={(e) => type(e.target.value)} />
      <Failure error={send.error} what="Sending the code" />
      <Failure error={verify.error} what="Checking the code" />
      <button type="button" className="link" disabled={send.busy} onClick={start}>{send.busy ? "Sending…" : "Send a new code"}</button>
    </div>
  );
}

type Backup = { stage: "offer" } | { stage: "approve"; challengeId: string; credential: Extract<VerifyRequest["credential"], { type: "REGISTRATION" }> }
  | { stage: "finish"; credentialId: string } | { stage: "done" } | { stage: "checking" };

/** A second passkey, by the same calls and checks as on the account page. Anything that goes wrong is finished there. */
function Ready({ account, offerBackup, onOpen }: { account: string; offerBackup: boolean; onOpen: () => void }) {
  const [backup, setBackup] = useState<Backup>({ stage: "offer" });
  const action = useAction();

  const make = () => void action.run(["backup-create"], async (key) => {
    const challenge: ChallengeResponse = await api("passkeyChallenge", { body: { role: "RECOVERY" }, key });
    const made = await register(challenge);
    if (made.credential.type !== "REGISTRATION") return;
    setBackup({ stage: "approve", challengeId: made.challengeId, credential: made.credential });
  });
  const approve = (made: Extract<Backup, { stage: "approve" }>) => void action.run(["backup-approve", made.challengeId], async () => {
    const working = (await api("passkeys")).passkeys.filter((p) => p.active).map((p) => p.credentialId);
    const text = new TextEncoder().encode(passkeyAdditionText(made.challengeId, made.credential));
    const approval = await approveTerms(toBase64Url(await crypto.subtle.digest("SHA-256", text)), working);
    // The server takes the registration once, whatever it answers.
    setBackup({ stage: "offer" });
    const stored = await api("passkeyVerify", { body: { challengeId: made.challengeId, credential: made.credential, approval } });
    setBackup({ stage: "finish", credentialId: stored.credentialId });
  });
  const finish = (credentialId: string) => void action.run(["backup-finish", credentialId], async (key) => {
    const { passkeys } = await api("passkeys");
    const target = passkeys.find((p) => p.credentialId === credentialId);
    const signer = passkeys.find((p) => p.ruleId !== null && p.credentialId !== credentialId);
    if (!target || !signer) throw new ApiFailure("RESOURCE_NOT_FOUND", 404);
    const operation = await api("addRecovery", { key, body: { signerCredentialId: signer.credentialId, addCredentialId: credentialId } });
    const signature = await signPrepared(intendedOperation(operation, { action: "ADD", account, signer, target }));
    try {
      // A request of its own, so it takes a key of its own.
      await api("submitAccountSignature", { params: { id: operation.operationId }, body: signature });
      setBackup({ stage: "done" });
    } catch (error) {
      if (!(error instanceof ApiFailure && error.refused)) setBackup({ stage: "checking" });
      throw error;
    }
  });

  const problem = action.error !== null && (cancelled(action.error)
    ? <p className="wo-said" role="status">No passkey made. Try again.</p>
    : passkeyError(action.error) ? <p className="wo-said" role="status">{passkeyError(action.error)}</p>
      : <Failure error={action.error} what="The backup passkey" />);

  return (
    <Frame step="ready" fill={1}>
      <Title>Your wallet is ready</Title>
      {backup.stage === "done" ? <p className="wo-sub" role="status">Backup passkey added. It shows as working once the network confirms it.</p>
        : backup.stage === "checking" ? <p className="wo-sub" role="status">It is not known yet whether the backup was added. Nothing is sent again.</p>
          : !offerBackup && backup.stage === "offer" ? <p className="wo-sub">Only your passkey opens it.</p>
            : <p className="wo-sub">A backup can sign in and pay if this device is lost.</p>}
      {problem}
      {backup.stage === "offer" && offerBackup && <>
        <Pill kind="pri" disabled={action.busy} onClick={make}><Icon name="plus" />{action.busy ? "Save it on your other device…" : "Add a backup passkey"}</Pill>
        <button type="button" className="link" disabled={action.busy} onClick={onOpen}>Later</button>
      </>}
      {backup.stage === "approve" && <Pill kind="pri" disabled={action.busy} onClick={() => approve(backup)}>Confirm with this device</Pill>}
      {backup.stage === "finish" && <Pill kind="pri" disabled={action.busy} onClick={() => finish(backup.credentialId)}>Approve the backup</Pill>}
      {(backup.stage === "approve" || backup.stage === "finish") && <button type="button" className="link" disabled={action.busy} onClick={onOpen}>Later</button>}
      {(backup.stage === "done" || (backup.stage === "offer" && !offerBackup)) && <Pill kind="pri" onClick={onOpen}>Open wallet</Pill>}
      {backup.stage === "checking" && <><a className="link" href="#/account">Check on it</a><button type="button" className="link" onClick={onOpen}>Open wallet</button></>}
    </Frame>
  );
}

export function SetUpPayments({ userId = "", name = "", welcome = false }: { userId?: string; name?: string; welcome?: boolean }) {
  const [watching, setWatching] = useState(false);
  const methods = useResource("login-methods", (signal) => api("loginMethods", { signal }));
  const account = useResource("account", (signal) => api("account", { signal }), watching ? 4000 : undefined);
  const quote = useResource("activation", (signal) => api("activationQuote", { signal }));

  const [greeting, setGreeting] = useState(welcome);
  const [confirming, setConfirming] = useState(false);
  const [doing, setDoing] = useState<null | "making" | "creating">(null);
  const [unknown, setUnknown] = useState(() => creatingFlag.get(userId));
  const [said, setSaid] = useState("");
  const [unpaid, setUnpaid] = useState(false);
  const making = useAction();
  const creating = useAction();
  const running = useRef(false);

  const deployment = account.data?.deployment ?? null;
  const smartAccount = account.data?.smartAccount ?? null;
  const pending = !smartAccount && !!deployment && ["PENDING", "UNKNOWN"].includes(deployment.transaction.finality);
  useEffect(() => setWatching(pending), [pending]);
  const settled = !!smartAccount || quote.data?.status === "ACTIVE";
  useEffect(() => { if (settled) { creatingFlag.set(userId, false); setUnknown(false); } }, [settled, userId]);

  const open = () => leave("#/wallet");
  const later = () => leave("#/");

  if (greeting) return <Welcome name={name} onDone={() => { setGreeting(false); history.replaceState(null, "", "#/setup"); }} />;

  /** The account on the ledger: under the grant when there is one, else by the sponsor. Asking twice makes one. */
  async function create(): Promise<void> {
    setDoing("creating");
    setSaid("");
    creatingFlag.set(userId, true);
    creating.clear();
    let firstPaymentCan = quote.data?.payWithFirstPayment ?? false;
    const failure = await creating.run(["create-wallet"], async (key): Promise<unknown> => {
      try {
        // Read again here: which of the two ways is taken is the server's word at the moment of asking.
        const now = await api("activationQuote");
        firstPaymentCan = now.payWithFirstPayment;
        const granted = now.status === "GRANTED";
        const answer = granted ? await api("activateAccount", { body: {}, key }) : await api("deployAccount", { body: {}, key });
        const failed = "status" in answer ? answer.status === "FAILED" : answer.transaction.finality === "FAILED";
        const open = "status" in answer ? answer.status === "PENDING" || answer.status === "UNKNOWN" : !answer.smartAccount && !failed;
        if (!open) creatingFlag.set(userId, false);
        setUnknown(open);
        if (failed) setSaid("The wallet couldn't be created. Try again.");
        return null;
      } catch (error) {
        return error;
      }
    });
    if (failure) {
      if (failure instanceof ApiFailure && failure.refused) {
        creatingFlag.set(userId, false);
        setUnknown(false);
        if (nobodyPays(failure) && firstPaymentCan) setUnpaid(true);
        else setSaid(nobodyPays(failure) ? "A wallet can't be created right now. Try later." : "The wallet couldn't be created. Try again.");
      } else {
        // No answer: what became of it is asked about, not assumed.
        setUnknown(true);
      }
    }
    // Read before the screen is chosen again, so that a finished wallet is not offered twice.
    account.reload();
    quote.reload();
    setDoing(null);
  }

  /** One press: the passkey if there is none yet, then the account. */
  async function go(confirmed = false): Promise<void> {
    if (running.current) return;
    running.current = true;
    try {
      setSaid("");
      const passkeys = methods.data?.passkeys ?? 0;
      if (passkeys === 0) {
        if (!confirmed && !methods.data?.firstPasskeyReady) { setConfirming(true); return; }
        setConfirming(false);
        setDoing("making");
        const made = await making.run(["first-passkey"], async (key): Promise<"made" | unknown> => {
          try {
            const challenge = await api("passkeyChallenge", { body: { role: "OWNER" }, key });
            const registered = await register(challenge);
            if (registered.credential.type !== "REGISTRATION") return new Error("PASSKEY_CANCELLED");
            await api("passkeyVerify", { body: { challengeId: registered.challengeId, credential: registered.credential } });
            return "made";
          } catch (error) {
            return error;
          }
        });
        if (made !== "made") {
          setDoing(null);
          if (made instanceof ApiFailure && made.code === "CONFIRMATION_REQUIRED") setConfirming(true);
          else if (cancelled(made)) setSaid("No passkey made. Try again.");
          else if (made instanceof ApiFailure) setSaid(made.refused ? "No passkey was saved. Try again." : "Couldn't reach Sync. Try again.");
          else setSaid(passkeyError(made) ?? "No passkey made. Try again.");
          // A lost answer may still have saved it, and then the next press goes straight on.
          methods.reload();
          account.reload();
          return;
        }
        methods.reload();
      }
      await create();
    } finally {
      running.current = false;
    }
  }

  const failed = methods.error ?? account.error;
  if (failed || !methods.data || !account.data) {
    return (
      <Frame step="create" corner={<button type="button" className="link" onClick={later}>Later</button>}>
        <Title focus={false}>Create your wallet</Title>
        {failed ? <>
          <Failure error={failed} what="Your account" />
          <Pill kind="pri" onClick={() => { methods.reload(); account.reload(); quote.reload(); }}>Try again</Pill>
        </> : <p className="wo-sub" role="status">Reading…</p>}
      </Frame>
    );
  }

  if (smartAccount) return <Ready account={smartAccount} offerBackup={account.data.passkeys.length === 1} onOpen={open} />;

  if (doing === "making") {
    return <Frame step="making" fill={0.34}><Title>Making your passkey</Title><Steps done={1} /></Frame>;
  }
  if (doing === "creating" || pending || unknown) {
    const checking = doing === null;
    return (
      <Frame step="creating" fill={0.82} corner={checking ? <button type="button" className="link" onClick={later}>Later</button> : undefined}>
        <Title>Creating your wallet</Title>
        <p className="wo-sub" role="status">If you leave, it picks up from here.</p>
        <Steps done={2} />
        {checking && <Pill kind="pri" disabled={creating.busy || account.loading} onClick={() => {
          // One already sent is looked up by its hash when the account is read; otherwise the server is asked, which builds nothing twice.
          if (pending) { account.reload(); quote.reload(); } else void create();
        }}>Check on it</Pill>}
      </Frame>
    );
  }

  if (unpaid) {
    return (
      <Frame step="ready" fill={0.5}>
        <Title>Ready</Title>
        <p className="wo-sub">Your first payment finishes the set-up.</p>
        <Pill kind="pri" onClick={open}>Open wallet</Pill>
      </Frame>
    );
  }

  const byWallet = methods.data.confirmWith[0] === "WALLET";
  return (
    <Frame step="create" corner={<button type="button" className="link" onClick={later}>Later</button>}>
      <Title>Create your wallet</Title>
      <p className="wo-sub">Opens with Touch ID, Face ID or your device lock.</p>
      <p className="wo-warn"><Icon name="key" size={18} /><span>Only your passkey opens it. Email can't restore it.</span></p>
      <p className="wo-said" role="status">{said}</p>
      {!confirming ? <Pill kind="pri" onClick={() => void go()}><Icon name="key" />Create wallet</Pill>
        : byWallet ? (
          <WalletSignIn purpose="STEP_UP" step={{ action: "FIRST_PASSKEY", target: "" }} submitLabel="Confirm with wallet" cancelLabel="Cancel"
            onCancel={() => setConfirming(false)} onResult={(result) => { if (result.result === "CONFIRMED") void go(true); }} />
        ) : methods.data.confirmWith.includes("EMAIL") ? <CodeConfirm to={methods.data.email?.masked ?? null} onConfirmed={() => void go(true)} />
          : <p className="wo-said" role="status">No way to confirm it's you is available. Sign out and sign in again.</p>}
      <a className="link" href="#/wallet/wallets">I already have a wallet</a>
      <HowItWorks quote={quote.data} failed={!!quote.error} />
    </Frame>
  );
}

/** One line and one button, on the home screen, for a member with no wallet. Never invents balances. */
export function NoWalletBanner() {
  const account = useResource("home-account", (signal) => api("account", { signal }));
  if (!account.data || account.data.smartAccount) return null;
  return (
    <aside className="no-wallet-banner" aria-label="Wallet status">
      <Orb look="silver" size={34} />
      <strong className="grow">No wallet yet.</strong>
      <Pill href="#/setup" kind="pri">Create wallet</Pill>
    </aside>
  );
}
