/**
 * Helpers for signing in with an email code or outside wallet, confirming changes, and checking wallet challenges in
 * this browser before a wallet ever sees them. Never stores an email address or code in storage or the URL.
 */
import { walletLoginEntries, walletLoginMessage, type LinkChallengeDto, type StepAction, type StepRequest, type WalletLoginText } from "@sync-stellar/schemas";
import { TESTNET_PASSPHRASE } from "./network.ts";
import { reader, strkey } from "./signing.ts";

/** The all-zero Stellar account used as the source of a SEP-10 challenge so it can never be submitted. */
export const NOBODY_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const MAX_CHALLENGE_FEE = 10_000n;
const MAX_CHALLENGE_SECONDS = 600;
const OP_MANAGE_DATA = 10;

export type WalletLoginPurpose = "SIGN_IN" | "LINK" | "STEP_UP";
export type ConfirmMethod = "PASSKEY" | "WALLET" | "EMAIL";

/** Shown by the server for a member created by email or wallet who has not picked a name yet. */
export const UNNAMED_DISPLAY_NAME = "New member";

export const isUnnamedMember = (user: { username: string | null; displayName: string }): boolean =>
  !user.username && user.displayName === UNNAMED_DISPLAY_NAME;

/** Plain-English validation mirroring the server's ASCII-only email rules. Returns null when usable. */
export function validEmailInput(text: string): string | null {
  const typed = text.trim();
  if (!typed) return "Enter your email address.";
  const at = typed.lastIndexOf("@");
  if (at < 1 || typed.length > 254) return "Enter a valid email address.";
  const name = typed.slice(0, at);
  const domain = typed.slice(at + 1).toLowerCase();
  const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
  const labels = domain.split(".");
  if (name.length > 64
    || !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(name)
    || /[\s/\\?#:@%[\]]/.test(domain)
    || domain.length > 253
    || labels.length < 2
    || !labels.every((l) => label.test(l))
    || /^\d+$/.test(labels.at(-1)!)) {
    return "That email address cannot be used here. Check it for typing mistakes.";
  }
  return null;
}

/** Shows just enough of an email address for its owner to recognise it. */
export function maskEmailLocal(address: string): string {
  const trimmed = address.trim();
  const at = trimmed.lastIndexOf("@");
  if (at < 1) return trimmed;
  return `${trimmed.slice(0, 1)}…${trimmed.slice(at).toLowerCase()}`;
}

export function formatCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export const STEP_LABELS: Record<StepAction, string> = {
  LINK_EMAIL: "add this email address to your sign-in methods",
  CHANGE_EMAIL: "change your sign-in email address",
  LINK_WALLET: "add this wallet to your sign-in methods",
  REMOVE_METHOD: "remove this sign-in method",
  FIRST_PASSKEY: "create your first passkey",
  PRIVATE_MEMBER: "set your private address in this group",
  BUSINESS_ROLES: "change roles in this business",
  BUSINESS_RECEIVING: "change this business's receiving address",
  CLOSE_ACCOUNT: "close your account",
};

/** Only a passkey, or a wallet when there is no passkey or account, may confirm business role and receiving changes. */
export function businessConfirmWith(methods: { confirmWith: readonly ConfirmMethod[] } | null): ("PASSKEY" | "WALLET")[] {
  if (!methods) return [];
  if (methods.confirmWith.includes("PASSKEY")) return ["PASSKEY"];
  if (methods.confirmWith.includes("WALLET")) return ["WALLET"];
  return [];
}

export const LOGIN_METHOD_LABELS: Record<"PASSKEY" | "EMAIL" | "WALLET", string> = {
  PASSKEY: "Passkey",
  EMAIL: "Email code",
  WALLET: "Outside wallet",
};

export const CONFIRM_METHOD_LABELS: Record<ConfirmMethod, string> = {
  PASSKEY: "Use a passkey",
  WALLET: "Sign with your wallet",
  EMAIL: "Send a code to your email",
};

const refuse = (reason: string): never => {
  throw new Error(`CHALLENGE_REFUSED: ${reason}`);
};

function checkExpiry(expiresAt: string, now: number): void {
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) refuse("The sign-in request has no valid expiry time.");
  if (ms <= now) refuse("The sign-in request already expired. Start again.");
  if (ms - now > MAX_CHALLENGE_SECONDS * 1000) refuse("The sign-in request stays valid for too long.");
}

interface Wanted { origin: string; address: string; purpose: WalletLoginPurpose; step?: StepRequest }

/**
 * Everything the browser knows for itself, with the few values only the server can choose: each of those must have its
 * one shape, so that none of them can carry words of its own.
 */
function wanted(challenge: LinkChallengeDto, expected: Wanted, read: { profile?: string | undefined; target?: string | undefined; nonce?: string | undefined; epoch?: string | undefined }): WalletLoginText {
  const { purpose, step } = expected;
  if ((purpose === "STEP_UP") !== (step !== undefined)) refuse("The change being confirmed is not known.");
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(challenge.challengeId) || !/^[A-Za-z0-9+/_-]{64}$/.test(read.nonce ?? "") || !/^[A-Za-z0-9-]{1,64}$/.test(read.epoch ?? "")
    || (purpose !== "SIGN_IN" && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(read.profile ?? "")) || (step && !/^[0-9a-f]{64}$/.test(read.target ?? ""))) {
    refuse("The request to sign cannot be read.");
  }
  return {
    purpose, origin: expected.origin, address: expected.address, networkPassphrase: TESTNET_PASSPHRASE, epoch: read.epoch!,
    userId: purpose === "SIGN_IN" ? null : read.profile!, step: step ? { action: step.action, target: read.target! } : null,
    challengeId: challenge.challengeId, nonce: read.nonce!, expiresAt: challenge.expiresAt,
  };
}
const DIFFERENT = "The request to sign is not the one this page asked for: another site, wallet, network or purpose, or added words.";

function checkSep53Message(challenge: LinkChallengeDto, expected: Wanted): string {
  const line = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(challenge.payload)?.[1];
  const text = walletLoginMessage(wanted(challenge, expected, { profile: line("Profile"), target: line("Target"), nonce: line("Nonce"), epoch: line("Network epoch") }));
  if (challenge.payload !== text) refuse(DIFFERENT);
  return text;
}

function checkSep10Transaction(challenge: LinkChallengeDto, expected: Wanted, now: number): string {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(challenge.payload), (c) => c.charCodeAt(0));
  } catch {
    return refuse("The wallet challenge transaction could not be read.");
  }
  const xdr = reader(bytes);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const u64 = () => (BigInt(xdr.u32()) << 32n) | BigInt(xdr.u32());
  const zero = (what: string) => { if (xdr.u32() !== 0) refuse(what); };
  const classic = (what: string) => { zero(what); return strkey(6 << 3, xdr.bytes(32)); };

  try {
    if (xdr.u32() !== 2) refuse("The challenge is not a valid transaction envelope.");
    const source = classic("The challenge uses an unsupported source account.");
    if (source !== NOBODY_ACCOUNT) refuse("The challenge transaction could be submitted to the network.");
    if (BigInt(xdr.u32()) > MAX_CHALLENGE_FEE) refuse("The challenge transaction fee is unexpectedly high.");
    if (u64() !== 0n) refuse("The challenge transaction does not have sequence number 0, so it could be submitted.");
    if (xdr.u32() !== 1) refuse("The challenge transaction has no time limit.");
    const minTime = u64();
    const maxTime = u64();
    if (maxTime !== BigInt(Math.floor(Date.parse(challenge.expiresAt) / 1000)) || maxTime < minTime) refuse("The challenge transaction time limit differs from the one shown.");
    if (maxTime <= BigInt(Math.floor(now / 1000))) refuse("The challenge transaction already expired.");
    zero("The challenge transaction carries a memo.");

    const count = xdr.u32();
    if (count < 1 || count > 20) refuse("The challenge transaction has an unexpected number of operations.");
    const entries: [string, string][] = [];
    for (let i = 0; i < count; i++) {
      if (xdr.u32() !== 1) refuse("A challenge operation is missing its wallet source.");
      if (classic("A challenge operation uses an unsupported account.") !== expected.address) refuse("A challenge operation is for a different wallet address.");
      if (xdr.u32() !== OP_MANAGE_DATA) refuse("The challenge transaction includes an operation that could change your account or move money.");
      const name = decoder.decode(xdr.padded(xdr.u32()));
      if (xdr.u32() !== 1) refuse("A challenge data entry has no value.");
      entries.push([name, decoder.decode(xdr.padded(xdr.u32()))]);
    }
    zero("The challenge transaction carries unexpected extra data.");
    zero("The challenge transaction is already signed.");
    if (!xdr.done()) refuse("The challenge transaction carries unexpected trailing data.");

    const value = (name: string) => entries.find(([n]) => n === name)?.[1];
    const text = wanted(challenge, expected, { profile: value("sync profile"), target: value("sync target"), nonce: entries[0]?.[1], epoch: value("sync epoch") });
    if (JSON.stringify(entries) !== JSON.stringify(walletLoginEntries(text))) refuse(DIFFERENT);
    return walletLoginMessage(text);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("CHALLENGE_REFUSED:")) throw error;
    return refuse("The wallet challenge transaction could not be verified.");
  }
}

/**
 * Checks a wallet login/link/step-up challenge BEFORE asking the wallet to sign. Throws a plain-English Error if
 * anything does not match this site, Stellar testnet, this wallet address, or this exact purpose.
 */
export function verifyLoginChallenge(
  challenge: LinkChallengeDto,
  expected: { origin: string; address: string; networkPassphrase: string; purpose: WalletLoginPurpose; step?: StepRequest; now?: number },
): { summary: string } {
  const now = expected.now ?? Date.now();
  if (expected.networkPassphrase !== TESTNET_PASSPHRASE || challenge.networkPassphrase !== TESTNET_PASSPHRASE) {
    refuse("The challenge is for a different Stellar network. Only Stellar testnet is supported.");
  }
  checkExpiry(challenge.expiresAt, now);
  if (challenge.method === "SEP53_MESSAGE") {
    return { summary: checkSep53Message(challenge, expected) };
  }
  if (challenge.method === "SEP10_TRANSACTION") {
    return { summary: checkSep10Transaction(challenge, expected, now) };
  }
  return refuse("This wallet challenge format is not supported.");
}

export const challengeErrorText = (error: unknown): string | null =>
  error instanceof Error && error.message.startsWith("CHALLENGE_REFUSED:")
    ? error.message.replace(/^CHALLENGE_REFUSED:\s*/, "")
    : null;
