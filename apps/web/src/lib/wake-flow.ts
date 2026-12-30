/**
 * The steps of waking old data, apart from how they look. What is shown is what is signed, so it is the most that can be
 * taken: a new figure that is higher is shown and asked about again. After anything uncertain nothing is paid again until
 * the server, which reads the ledger, says that the earlier try cannot land.
 */
import type { WakePayment, WakeQuote, WakeWallet } from "@sync-stellar/schemas";
import { api as server, ApiFailure } from "./api.ts";
import { passkeyError, signDigest } from "./signing.ts";
import { checkWakePayment, readWakeRestore } from "./wake.ts";
import { connectTestnet, loadWallet, WalletError, WALLET_PROBLEM } from "./walletAdapter.ts";
import { explain } from "./messages.ts";

export type Offer =
  | { from: "account"; asset: "XLM" | "USDC"; atoms: string; payment: WakePayment; account: string }
  | { from: "wallet"; asset: "XLM"; atoms: string; built: WakeWallet; source: string };

export type WakeState =
  | { at: "loading" }
  /** `rose`: it costs more than what was shown before, so it is asked again. */
  | { at: "ready"; offer: Offer; rose?: boolean; problem?: string }
  /** Not enough to pay with: how much XLM is missing from the account, in stroops. */
  | { at: "short"; missing: string }
  | { at: "waiting"; offer: Offer }
  | { at: "uncertain" }
  | { at: "done" }
  | { at: "awake" }
  | { at: "failed"; why: string };

export interface WakeDeps {
  readonly api: typeof server;
  readonly sign: typeof signDigest;
  readonly wallet: typeof loadWallet;
}
/** What is true of a try the network did not take. A passkey payment moves only with the restore; a wallet's restore that
 * fails on the ledger still pays the network. */
export const REFUSED_ACCOUNT = "The network did not take it, and the data is still asleep. You were not charged for waking it.";
export const REFUSED_WALLET = "The network did not take it, and the data is still asleep. Your linked wallet may still have paid the network fee.";

const DEPS: WakeDeps = { api: server, sign: signDigest, wallet: loadWallet };

const failed = (error: unknown): WakeState => ({ at: "failed", why: error instanceof ApiFailure ? explain(error.code) : "Nothing was sent." });
const code = (error: unknown): string | null => (error instanceof ApiFailure ? error.code : null);

/** What can be paid now, or why nothing can. `after` is what was shown before. */
export async function offerWake(operationId: string, deps: WakeDeps = DEPS, after?: Offer): Promise<WakeState> {
  const params = { id: operationId };
  try {
    const quote: WakeQuote = await deps.api("wakeQuote", { params });
    if (!quote.needed) return { at: "awake" };
    if (quote.pending) return { at: "uncertain" };
    const short = { at: "short" as const, missing: String(BigInt(quote.accountStroops) - BigInt(quote.accountStroopsHeld)) };
    let offer: Offer | null = null;
    if (quote.passkey) {
      try {
        const account = (await deps.api("account")).smartAccount!;
        const payment = await deps.api("wakePayment", { params, body: {} });
        offer = { from: "account", asset: payment.payAsset, atoms: payment.payAtoms, payment, account };
      } catch (error) {
        if (code(error) !== "NOT_ENOUGH_FUNDS" && code(error) !== "MEMBER_ACCOUNT_MISSING") throw error;
      }
    }
    if (!offer && quote.wallet) {
      const built = await deps.api("wakeWallet", { params, body: {} });
      const fee = readWakeRestore(built.transaction, { source: quote.wallet, keys: quote.keys });
      offer = { from: "wallet", asset: "XLM", atoms: String(fee), built, source: quote.wallet };
    }
    if (!offer) return short;
    const rose = after !== undefined && after.asset === offer.asset && BigInt(offer.atoms) > BigInt(after.atoms);
    return { at: "ready", offer, ...(rose ? { rose } : {}) };
  } catch (error) {
    if (code(error) === "WAKE_PENDING") return { at: "uncertain" };
    if (code(error) === "NOTHING_TO_WAKE") return { at: "awake" };
    return failed(error);
  }
}

const expired = (offer: Offer): boolean => offer.from === "account" && !(Date.parse(offer.payment.expiresAt) > Date.now() + 5_000);

/** Signs and sends exactly what was shown. */
export async function payWake(operationId: string, offer: Offer, deps: WakeDeps = DEPS, onSent: () => void = () => {}): Promise<WakeState> {
  if (expired(offer)) {
    const next = await offerWake(operationId, deps, offer);
    // The same or less goes on at the next press, which signs what is then on screen.
    return next;
  }
  let sent = false;
  try {
    let result: { status: "AWAKE" | "PENDING" | "FAILED" };
    if (offer.from === "account") {
      const request = await checkWakePayment(offer.payment, offer.account);
      const signature = await deps.sign(request.challenge as Uint8Array<ArrayBuffer>, offer.payment.rpId!, offer.payment.credentialId);
      sent = true;
      onSent();
      result = await deps.api("submitWakePayment", { params: { id: offer.payment.operationId }, body: signature });
    } else {
      const wallet = await deps.wallet();
      if (await connectTestnet(wallet) !== offer.source) throw new WalletError("ACCOUNT");
      const signed = await wallet.signTransaction(offer.built.transaction, offer.source);
      sent = true;
      onSent();
      result = await deps.api("submitWakeWallet", { params: { id: operationId }, body: { transaction: signed } });
    }
    if (result.status === "AWAKE") return { at: "done" };
    if (result.status === "PENDING") return { at: "uncertain" };
    return { at: "failed", why: offer.from === "account" ? REFUSED_ACCOUNT : REFUSED_WALLET };
  } catch (error) {
    if (!sent) {
      if (error instanceof WalletError) return { at: "ready", offer, problem: WALLET_PROBLEM[error.reason] };
      const passkey = passkeyError(error);
      return { at: "ready", offer, problem: passkey ?? "Nothing was sent." };
    }
    // Only a refusal says that nothing went. A lost answer says nothing.
    if (!(error instanceof ApiFailure && error.refused)) return { at: "uncertain" };
    if (error.code === "WAKE_PENDING") return { at: "uncertain" };
    // It came to cost more than was signed for: nothing was sent, and the new figure is asked about.
    if (error.code === "FEE_CEILING_EXCEEDED") {
      const next = await offerWake(operationId, deps, offer);
      return next.at === "ready" ? { ...next, rose: true } : next;
    }
    return failed(error);
  }
}
