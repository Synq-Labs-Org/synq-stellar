/**
 * A member's passkeys as the chain has them: add a second one, or replace one in two steps. Each change is prepared by
 * the server, shown here, checked against what was asked (lib/passkeys.ts) and signed by one passkey that stays. There
 * is no way here to remove a passkey except as the second step of a replacement, when another one is already on chain.
 * A new passkey is stored only once a working one approves it, and one made earlier is used here before it is added.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { passkeyAdditionText, type AccountOperation, type PasskeyState, type VerifyRequest } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useNow, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { fingerprint, intendedOperation, shortId, type PasskeyIntent } from "../lib/passkeys.ts";
import { approveTerms, register, signPrepared, toBase64Url } from "../lib/signing.ts";
import type { SessionResponse } from "../types.ts";
import { Columns, Facts, Failure, Notice, PageHeading, Pill, Section, TransactionLine, TxLink } from "../ui/components.tsx";
import { SafetyActions } from "./safety/SafetyActions.tsx";
import { Icon } from "../ui/icons.tsx";

interface Review { operation: AccountOperation; intent: PasskeyIntent }
/** The two passkeys of a replacement and the one that signs it, which stays. */
interface Replacement { old: PasskeyState; added: PasskeyState; signer: PasskeyState }

/** A passkey just made on a device, not stored until a working one approves it. */
interface Made {
  challengeId: string;
  credential: Extract<VerifyRequest["credential"], { type: "REGISTRATION" }>;
  signer: PasskeyState;
  replaced: PasskeyState | null;
  expiresAt: string;
}

const ORDINAL = ["First", "Second", "Third"];
/** A passkey keeps its number for good: the list is in the order they were made and none is ever deleted. */
const numbered = (at: number): string => (ORDINAL[at] ? `${ORDINAL[at]} passkey` : `Passkey ${at + 1}`);
const UNRECOGNISED = "Only add a passkey you made yourself. If you do not recognise this one, do not add it.";

/**
 * With three passkeys on chain a replacement is between its steps. Which one is going is read from the last change sent:
 * the addition names the new one, a removal that did not go through names the old one.
 */
function inProgress(onChain: PasskeyState[], change: { kind: string; passkeyId: string | null; signerCredentialId: string } | null): Replacement | null {
  if (onChain.length !== 3 || !change) return null;
  const signer = onChain.find((p) => p.credentialId === change.signerCredentialId);
  const named = onChain.find((p) => p.credentialId === change.passkeyId);
  if (!signer || !named || signer === named) return null;
  const third = onChain.find((p) => p !== signer && p !== named)!;
  return change.kind === "ADD_PASSKEY" ? { old: third, added: named, signer } : { old: named, added: third, signer };
}

function Step({ done, children }: { done: boolean; children: ReactNode }) {
  return <li data-done={done}><span className="step-mark" aria-hidden="true">{done && <Icon name="check" />}</span><span>{children}: <strong>{done ? "done" : "not done"}</strong></span></li>;
}

export function Passkeys({ session, onSignOut, profile }: { session: SessionResponse; onSignOut: () => void; profile?: ReactNode }) {
  const [watching, setWatching] = useState(false);
  const list = useResource("passkeys", (signal) => api("passkeys", { signal }), watching ? 4000 : undefined);
  const action = useAction();
  const logout = useAction();
  const now = useNow();
  const [review, setReview] = useState<Review | null>(null);
  /** The passkey chosen to be replaced, before step 1 is on chain. */
  const [replacing, setReplacing] = useState<string | null>(null);
  /** A signature was sent and no answer came back. */
  const [lost, setLost] = useState<{ operationId: string; until: number } | null>(null);
  const [prints, setPrints] = useState<Record<string, string>>({});
  const [made, setMade] = useState<Made | null>(null);
  /** Passkeys made and approved in this page: they need no further proof that they are here. */
  const madeHere = useRef(new Set<string>());

  const data = list.data;
  const passkeys = data?.passkeys ?? [];
  const onChain = passkeys.filter((p) => p.ruleId !== null);
  const waiting = passkeys.filter((p) => p.ruleId === null && !p.removed);
  const gone = passkeys.filter((p) => p.removed);
  const change = data?.change ?? null;
  const open = !!change && !change.settledFromChain && (change.transaction.finality === "PENDING" || change.transaction.finality === "UNKNOWN");
  const unanswered = !!lost && change?.operationId !== lost.operationId && now < lost.until;
  const blocked = action.busy || open || unanswered;
  const creating = !!data && !data.smartAccount;

  useEffect(() => setWatching(open || unanswered || creating), [open, unanswered, creating]);
  const keys = passkeys.map((p) => p.publicKey).join();
  useEffect(() => {
    let live = true;
    void Promise.all(passkeys.map(async (p) => [p.credentialId, await fingerprint(p)] as const))
      .then((all) => { if (live) setPrints(Object.fromEntries(all)); });
    return () => { live = false; };
  }, [keys]);

  const name = (p: PasskeyState) => `passkey ${shortId(p.credentialId)}`;
  const account = data?.smartAccount ?? null;
  const half = inProgress(onChain, change);
  const chosen = onChain.length === 2 ? onChain.find((p) => p.credentialId === replacing) ?? null : null;
  const keeper = chosen ? onChain.find((p) => p !== chosen)! : null;

  /**
   * Asks the server for the addition: of a second passkey, or step 1 of replacing `replaced`. Nothing is signed until it
   * has been read on screen.
   */
  async function prepare(signer: PasskeyState, target: PasskeyState, replaced: PasskeyState | null, key: string) {
    const operation = replaced
      ? (await api("rotatePasskey", {
        key, body: { signerCredentialId: signer.credentialId, oldCredentialId: replaced.credentialId, replacementCredentialId: target.credentialId },
      })).operation
      : await api("addRecovery", { key, body: { signerCredentialId: signer.credentialId, addCredentialId: target.credentialId } });
    if (operation) setReview({ operation, intent: { action: "ADD", account: account!, signer, target } });
    else list.reload();
  }

  const add = (signer: PasskeyState, target: PasskeyState, replaced: PasskeyState | null = null) =>
    void action.run(["add", target.credentialId, replaced?.credentialId], async (key) => {
      // One that was not made just now has to be used first, to show it is on a device or key the member holds.
      if (!madeHere.current.has(target.credentialId)) {
        await approveTerms(toBase64Url(crypto.getRandomValues(new Uint8Array(32))), [target.credentialId]);
        madeHere.current.add(target.credentialId);
      }
      await prepare(signer, target, replaced, key);
    });

  const remove = (r: Replacement) =>
    void action.run(["remove", r.old.credentialId], async (key) => {
      const operation = (await api("rotatePasskey", {
        key, body: { signerCredentialId: r.signer.credentialId, oldCredentialId: r.old.credentialId, replacementCredentialId: r.added.credentialId },
      })).operation;
      if (operation) setReview({ operation, intent: { action: "REMOVE", account: account!, signer: r.signer, target: r.old } });
      else list.reload();
    });

  /** Makes a new passkey on a device. */
  const create = (signer: PasskeyState, replaced: PasskeyState | null) =>
    void action.run(["create", replaced?.credentialId], async () => {
      const role = replaced?.role ?? "RECOVERY";
      const challenge = await api("passkeyChallenge", { body: { role } });
      const request = await register(challenge);
      if (request.credential.type !== "REGISTRATION") return;
      setReview(null);
      setMade({ challengeId: request.challengeId, credential: request.credential, signer, replaced, expiresAt: challenge.expiresAt });
    });

  /** A working passkey approves exactly the one just made, and only then is it stored. */
  const approve = ({ challengeId, credential, signer, replaced }: Made) =>
    void action.run(["approve", credential.credentialId], async () => {
      const text = new TextEncoder().encode(passkeyAdditionText(challengeId, credential));
      const approval = await approveTerms(toBase64Url(await crypto.subtle.digest("SHA-256", text)), passkeys.filter((p) => p.active).map((p) => p.credentialId));
      // The server takes the registration once, whatever it answers.
      setMade(null);
      const stored = await api("passkeyVerify", { body: { challengeId, credential, approval } });
      madeHere.current.add(stored.credentialId);
      const target = (await api("passkeys")).passkeys.find((p) => p.credentialId === stored.credentialId);
      list.reload();
      if (target) await prepare(signer, target, replaced, crypto.randomUUID());
    });

  const sign = ({ operation, intent }: Review) =>
    void action.run(["sign", operation.operationId], async (key) => {
      const signature = await signPrepared(intendedOperation(operation, intent));
      try {
        await api("submitAccountSignature", { params: { id: operation.operationId }, body: signature, key });
      } catch (error) {
        if (!(error instanceof ApiFailure && error.refused)) setLost({ operationId: operation.operationId, until: Date.parse(operation.expiresAt) });
        setReview(null);
        list.reload();
        throw error;
      }
      setReview(null);
      setReplacing(null);
      list.reload();
    });

  /** One passkey. `look`: the first working one is the solid block, one not on the account yet is dashed. */
  const block = (p: PasskeyState, title: string, look: "lead" | "works" | "waiting" | "off", body: ReactNode, actions?: ReactNode) => (
    <article key={p.credentialId} className={`passkey pass pass-${look}`} aria-label={title}>
      <div className="pass-head">
        <h2>{title}</h2>
        <Icon name={look === "off" ? "cross" : "key"} size={26} />
      </div>
      <div className="pass-body">
        {body}
        <p className="muted">ID <code>{shortId(p.credentialId)}</code>{prints[p.credentialId] && <>, key fingerprint <code>{prints[p.credentialId]}</code></>}</p>
      </div>
      {actions && <div className="actions">{actions}</div>}
    </article>
  );

  const stale = action.error instanceof ApiFailure && action.error.field?.startsWith("PASSKEY_CHANGE_");
  const busy = action.error instanceof ApiFailure && action.error.field === "PASSKEY_SERVER_BUSY";

  return (
    <div className="passkeys account-page">
      <PageHeading title="Your account" lead="Only your passkeys can sign for this account. Sync cannot, and holds no private key." />
      <Failure error={list.error} what="Your passkeys" />
      {busy
        ? <Notice tone="warn">The server is busy with other passkey changes. Nothing was sent. Try again in a moment.</Notice>
        : stale
          ? <Notice tone="warn">Another passkey change was sent first, or is not settled yet. Nothing was sent. Check what is below, then try again.</Notice>
          : <Failure error={action.error} what="The passkey change" />}
      <Columns main={<>
        {!data && !list.error && <p className="pad muted" role="status">Reading your passkeys.</p>}
        {data && (
          <>
          {(open || unanswered) && (
            <Notice tone="warn">
              <p><strong>It is not known yet whether your last passkey change went through.</strong> It is being looked up. Nothing is sent again, and no other change can be made until it is known. {change?.cannotSettle ? "Its record cannot be read back, so it cannot be settled from your account either: passkey changes stay blocked." : "If the network stops reporting on it, your account's rules decide once its time window has passed."}</p>
              {open && <TransactionLine transaction={change.transaction} title={change.kind === "ADD_PASSKEY" ? "Adding a passkey" : "Removing a passkey"} />}
            </Notice>
          )}
          {change?.transaction.finality === "FAILED" && (
            <Notice tone="error">
              <p>Your last passkey change did not go through. You can try again.</p>
              <TransactionLine transaction={change.transaction} title={change.kind === "ADD_PASSKEY" ? "Adding a passkey" : "Removing a passkey"} />
            </Notice>
          )}
          {change?.settledFromChain && (
            <Notice tone="warn">
              <p>The network no longer says what happened to your last passkey change. Its time window has passed, and your account's rules show it was {change.settledFromChain === "APPLIED" ? "made" : "not made"}.</p>
              {/* Settled from the account's rules: the link alone, since a transaction line would still say it is being resolved. */}
              {change.transaction.txHash && <p>{change.kind === "ADD_PASSKEY" ? "Adding a passkey" : "Removing a passkey"}: <TxLink hash={change.transaction.txHash} /></p>}
            </Notice>
          )}
          {!account && (
            <div className="notice">
              <p><strong>No wallet yet.</strong> Create your account first. A second passkey is added to the account.</p>
              <a className="button" href="#/setup">Set up payments</a>
            </div>
          )}

          <div className="pass-tiles">
          {onChain.map((p, i) => block(p, numbered(passkeys.indexOf(p)), i === 0 ? "lead" : "works", (
            <>
              <p>Working on your account.</p>
              {p.current && <p><strong>Current:</strong> the app asks for this one when you pay or sign.</p>}
              {onChain.length === 1 && <p className="muted">To replace it, add a second passkey first. A replacement has to be signed by another passkey.</p>}
            </>
          ), onChain.length === 2 && (
            <button type="button" disabled={blocked} onClick={() => { setReview(null); action.clear(); setReplacing(p.credentialId); }}>Replace</button>
          )))}

          {account && onChain.length === 1 && (
            <article className="passkey pass pass-waiting passkey-missing" aria-label="No second passkey">
              <div className="pass-head">
                <h2>No second passkey</h2>
                <Icon name="key" size={26} />
              </div>
              <div className="pass-body">
                <p>If you lose your only passkey and your device did not sync it, you lose access. Nobody can restore it.</p>
                <p className="muted">Make it on another device or security key: one that already holds your passkey will not make a second.</p>
              </div>
              <div className="actions">
                <Pill kind="pri" icon="plus" disabled={blocked} onClick={() => create(onChain[0]!, null)}>Add a second passkey</Pill>
              </div>
            </article>
          )}

          {waiting.map((p) => block(p, p.addable || !account ? "Passkey not added yet" : "Passkey not on your account", p.addable || !account ? "waiting" : "off", (
            !account ? <p>Not on an account.</p>
              : p.addable ? (
                <>
                  <p>Not on your account. It signs nothing and cannot sign in until it is added.</p>
                  <p><strong>{UNRECOGNISED}</strong> You will be asked to use it first, to show you have it.</p>
                </>
              ) : <p>It is not known whether this passkey may be added: it may have been removed, or no passkey now on your account approved it. It is not offered for adding.</p>
          ), onChain.length === 1 && p.addable && (
            <Pill kind="pri" icon="key" disabled={blocked} onClick={() => add(onChain[0]!, p)}>Finish adding it</Pill>
          )))}
          </div>

          {(chosen || onChain.length === 3) && (
            <Section title="Replacing a passkey" card>
              <div className="pad">
                {half && <p>Replacing {name(half.old)} with {name(half.added)}. Signed by {name(half.signer)}.</p>}
                {chosen && <p>Replacing {name(chosen)}. {`Both steps are signed by ${name(keeper!)}, which stays.`}</p>}
                <ol className="steps">
                  <Step done={onChain.length === 3}>1. Add the new passkey</Step>
                  <Step done={false}>2. Remove the old one</Step>
                </ol>
                <p className="muted">Until step 2 is confirmed, the old one still works. You can close this page and come back. Removing a passkey signs your other devices out once the change is confirmed on the network.</p>
                {chosen && (
                  <div className="actions">
                    <button type="button" className="primary" disabled={blocked} onClick={() => create(keeper!, chosen)}>Make the new passkey</button>
                    {waiting.filter((p) => p.addable).map((p) => <button type="button" key={p.credentialId} disabled={blocked} onClick={() => add(keeper!, p, chosen)}>Use {name(p)}</button>)}
                    <button type="button" disabled={action.busy} onClick={() => { setReplacing(null); setReview(null); setMade(null); }}>Cancel</button>
                  </div>
                )}
                {chosen && waiting.some((p) => p.addable) && <p className="muted">{UNRECOGNISED}</p>}
                {half && <Pill icon="key" disabled={blocked} onClick={() => remove(half)}>Sign step 2</Pill>}
                {onChain.length === 3 && !half && !open && (
                  <>
                    <p>The record of which one you were replacing is not available. Choose the one to remove. The other two stay.</p>
                    <div className="actions">
                      {onChain.map((old, i) => (
                        <button type="button" className="red" key={old.credentialId} disabled={blocked}
                          onClick={() => remove({ old, signer: onChain[(i + 1) % 3]!, added: onChain[(i + 2) % 3]! })}>
                          Remove {name(old)}, signed by {name(onChain[(i + 1) % 3]!)}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </Section>
          )}

          {made && (
            <Section title="Approve the new passkey" card>
              <div className="pad">
                <p>Passkey <code>{shortId(made.credential.credentialId)}</code> was made. Now use a passkey that already works on your account to approve it. Until then it is not stored.</p>
                <p><strong>{UNRECOGNISED}</strong></p>
                {Date.parse(made.expiresAt) <= now && <p>This request expired. Nothing was stored. Make the passkey again.</p>}
                <div className="actions">
                  <button type="button" className="primary" disabled={blocked || Date.parse(made.expiresAt) <= now} onClick={() => approve(made)}>Approve with an existing passkey</button>
                  <button type="button" disabled={action.busy} onClick={() => setMade(null)}>Not now</button>
                </div>
              </div>
            </Section>
          )}

          {review && (
            <Section title="Check before you sign" card>
              <div className="pad">
                <p>{review.operation.summary}</p>
                <Facts items={[
                  ["Change", review.intent.action === "ADD" ? "Add a passkey" : "Remove a passkey"],
                  [review.intent.action === "ADD" ? "Passkey added" : "Passkey removed", `${shortId(review.intent.target.credentialId)} (${prints[review.intent.target.credentialId] ?? "reading"})`],
                  ["Signed by", shortId(review.intent.signer.credentialId)],
                  ["Network", "Stellar testnet"],
                  ["Sign before", dateTime(review.operation.expiresAt)],
                ]} />
                {Date.parse(review.operation.expiresAt) <= now && <p>This request expired. Nothing was sent. Start the step again.</p>}
                <div className="actions">
                  <button type="button" className="primary" disabled={blocked || Date.parse(review.operation.expiresAt) <= now} onClick={() => sign(review)}>Sign with {name(review.intent.signer)}</button>
                  <button type="button" disabled={action.busy} onClick={() => setReview(null)}>Not now</button>
                </div>
              </div>
            </Section>
          )}

          {gone.length > 0 && <div className="pass-tiles">{gone.map((p) => block(p, "Removed passkey", "off", <p>Removed from your account. It can no longer sign or sign in.</p>))}</div>}
          </>
        )}
      </>} side={<>
        {profile}
        <Section title="Your account">
          <Facts items={[
            ["Name", <bdi key="n">{session.user.displayName}</bdi>],
            ["Address", account ? <code key="a">{account}</code> : data ? "No account on Stellar testnet yet" : "Not known"],
            ["Fees", "Paid by this server's fee sponsor"],
          ]} />
          {account && <button type="button" onClick={() => void navigator.clipboard?.writeText(account)}>Copy address</button>}
        </Section>
        <Section title="This session">
          <div className="session-actions">
            <a className="button" href="#/security">Security and sign-in</a>
            <SafetyActions />
            <a className="button" href="#/services">Services on this server</a>
            <button type="button" disabled={logout.busy} onClick={() => void logout.run("logout", async (key) => {
              await api("authLogout", { body: {}, key });
              onSignOut();
            })}>Sign out</button>
          </div>
          <Failure error={logout.error} what="Signing out" />
        </Section>
      </>} />
    </div>
  );
}
