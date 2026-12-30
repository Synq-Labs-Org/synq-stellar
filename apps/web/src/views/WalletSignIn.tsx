/**
 * Outside Stellar wallet proof for signing in, adding a login wallet, or confirming a security change. Checks the
 * challenge in this browser before asking the wallet to sign, refuses anything wrong, and clearly states that signing
 * moves no money.
 */
import { useEffect, useRef, useState } from "react";
import type { LinkChallengeDto, SignInResult, StepRequest } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../lib/api.ts";
import { useAction, useNow } from "../lib/hooks.ts";
import { TESTNET_PASSPHRASE } from "../lib/network.ts";
import { challengeErrorText, formatCountdown, verifyLoginChallenge, type WalletLoginPurpose } from "../lib/signIn.ts";
import { connectTestnet, loadWallet, WalletError, type WalletAdapter } from "../lib/walletAdapter.ts";
import { WalletProblem } from "../ui/Approve.tsx";
import { Failure, Notice, Pill } from "../ui/components.tsx";

export interface ConnectedWallet {
  wallet: WalletAdapter;
  address: string;
}

interface PendingProof {
  wallet: WalletAdapter;
  address: string;
  challenge: LinkChallengeDto;
  summary: string;
}

export function WalletSignIn({
  purpose,
  step,
  initialWallet,
  heading,
  lead,
  submitLabel = "Sign to continue",
  cancelLabel = "Back",
  onCancel,
  onResult,
}: {
  purpose: WalletLoginPurpose;
  step?: StepRequest;
  /** Already connected (for example right before step-up confirmation when linking a wallet). */
  initialWallet?: ConnectedWallet;
  heading?: string;
  lead?: string;
  submitLabel?: string;
  cancelLabel?: string;
  onCancel?: () => void;
  onResult: (result: SignInResult) => void;
}) {
  const [pending, setPending] = useState<PendingProof | null>(null);
  const [challengeError, setChallengeError] = useState<string | null>(null);
  const action = useAction();
  const now = useNow(1000);
  const signButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (pending) signButton.current?.focus();
  }, [pending]);

  const expiresLeft = pending ? Math.ceil((Date.parse(pending.challenge.expiresAt) - now) / 1000) : 0;
  const expired = !!pending && expiresLeft <= 0;

  const requestChallenge = async (wallet: WalletAdapter, address: string): Promise<void> => {
    const body = purpose === "STEP_UP"
      ? { purpose: "STEP_UP" as const, address, method: "SEP53_MESSAGE" as const, networkPassphrase: TESTNET_PASSPHRASE, step: step! }
      : { purpose, address, method: "SEP53_MESSAGE" as const, networkPassphrase: TESTNET_PASSPHRASE };
    const challenge = await api("walletLoginChallenge", { body });
    // Verify BEFORE asking the wallet to sign anything.
    const checked = verifyLoginChallenge(challenge, {
      origin: location.origin,
      address,
      networkPassphrase: TESTNET_PASSPHRASE,
      purpose,
      ...(step ? { step } : {}),
    });
    setPending({ wallet, address, challenge, summary: checked.summary });
  };

  const connect = (): void => {
    setChallengeError(null);
    void action.run(["wallet-connect", purpose, initialWallet?.address ?? ""], async () => {
      try {
        const wallet = initialWallet?.wallet ?? await loadWallet();
        const address = initialWallet?.address ?? await connectTestnet(wallet);
        await requestChallenge(wallet, address);
      } catch (error) {
        const bad = challengeErrorText(error);
        if (bad) {
          setPending(null);
          setChallengeError(bad);
          return;
        }
        throw error;
      }
    });
  };

  const sign = (): void => {
    if (!pending || expired) return;
    setChallengeError(null);
    void action.run(["wallet-verify", pending.challenge.challengeId], async (key) => {
      const { wallet, address, challenge } = pending;
      try {
        // Re-verify before handing to the wallet in case time passed.
        verifyLoginChallenge(challenge, {
          origin: location.origin,
          address,
          networkPassphrase: TESTNET_PASSPHRASE,
          purpose,
          ...(step ? { step } : {}),
        });
        const proof = challenge.method === "SEP10_TRANSACTION"
          ? { transaction: await wallet.signTransaction(challenge.payload, address) }
          : { signature: await wallet.signMessage(challenge.payload, address) };
        const result = await api("walletLoginVerify", {
          body: { challengeId: challenge.challengeId, networkPassphrase: TESTNET_PASSPHRASE, ...proof },
          key,
        });
        setPending(null);
        onResult(result);
      } catch (error) {
        const bad = challengeErrorText(error);
        if (bad) {
          setPending(null);
          setChallengeError(bad);
          return;
        }
        // Account or network changed midway: drop the stale challenge so the member starts cleanly.
        if (error instanceof WalletError && (error.reason === "ACCOUNT" || error.reason === "NETWORK")) {
          setPending(null);
        }
        throw error;
      }
    });
  };

  return (
    <div className="wallet-flow">
      {heading && <h2>{heading}</h2>}
      {lead && <p className="muted">{lead}</p>}

      <p className="no-money-note">
        <strong>Signing moves no money.</strong> You sign a one-use message on Stellar testnet. It approves no payment and gives no spending access.
      </p>

      {challengeError && (
        <Notice tone="error">
          <strong>Refused to sign:</strong> {challengeError} Nothing was sent to your wallet.
        </Notice>
      )}
      <WalletProblem error={action.error} />
      {action.error instanceof ApiFailure && <Failure error={action.error} what="Wallet sign-in" />}

      {!pending ? (
        <div className="auth-actions">
          <Pill kind="ink" disabled={action.busy} onClick={connect}>
            {action.busy
              ? "Waiting for your wallet…"
              : initialWallet
                ? "Load message to sign"
                : "Connect Varial (Freighter)"}
          </Pill>
          {onCancel && (
            <button type="button" className="link auth-back" disabled={action.busy} onClick={onCancel}>
              {cancelLabel}
            </button>
          )}
        </div>
      ) : (
        <div className="wallet-challenge">
          <p className="muted">Connected: <code className="address">{pending.address}</code></p>
          <p className="muted">
            {pending.challenge.method === "SEP10_TRANSACTION"
              ? "Checked challenge transaction (sequence 0, cannot be submitted):"
              : "Your wallet will show this message:"}
          </p>
          {/* It can be long enough to scroll, so the keyboard has to reach it. */}
          <pre className="summary" tabIndex={0} role="group" aria-label="Message to sign">{pending.summary}</pre>
          <p className={expired ? "bad" : "muted"} role="status" aria-live="polite">
            {expired ? "This message expired. Start again to get a new one." : `Expires in ${formatCountdown(expiresLeft)}.`}
          </p>
          <div className="auth-actions">
            <button
              ref={signButton}
              type="button"
              className="pill pill-pri"
              disabled={action.busy || expired}
              onClick={sign}
            >
              {action.busy ? "Waiting for your wallet…" : submitLabel}
            </button>
            <button
              type="button"
              className="link"
              disabled={action.busy}
              onClick={() => { setPending(null); action.clear(); setChallengeError(null); }}
            >
              {expired ? "Start again" : "Cancel"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
