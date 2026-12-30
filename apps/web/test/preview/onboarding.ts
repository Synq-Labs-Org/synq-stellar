/**
 * EXAMPLE DATA for previewing the welcome, email code, profile, payment setup and security screens (`?onb=`).
 * Never part of the app build; no server, no chain, no real email.
 */
import { walletLoginMessage } from "@sync-stellar/schemas";
import { TESTNET_PASSPHRASE } from "../../src/lib/network.ts";
import { setWalletLoader } from "../../src/lib/walletAdapter.ts";
import { json, refusal } from "../helpers.ts";

const onb = new URLSearchParams(location.search).get("onb");
const WALLET = `G${"B".repeat(55)}`;
const UUID = (n: number): string => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const later = (minutes = 5): string => new Date(Date.now() + minutes * 60_000).toISOString();
const earlier = (minutes = 30): string => new Date(Date.now() - minutes * 60_000).toISOString();

// welcome and code; legacy (no email or wallet switched on); invite; wallet (a made-up wallet that signs nothing);
// profile; choose (a member from before usernames).
const isAuthScreen = ["welcome", "code", "legacy", "invite", "wallet"].includes(onb ?? "");
const isChooseScreen = onb === "choose";
const isProfileScreen = onb === "profile";
const isSetupScreen = onb === "setup";
const isSecurityScreen = onb === "security";

export const onboardingReplies: [RegExp, () => Response][] = onb ? [
  [/\/v1\/auth\/options$/, () => json({ email: onb !== "legacy", wallet: onb !== "legacy" })],
  [/\/v1\/auth\/email\/verify$/, () => refusal("CODE_INVALID", 400)],
  [/\/v1\/auth\/email\/resend$/, () => json({ challengeId: UUID(5), expiresInSeconds: 300, resendAfterSeconds: 60 })],
  [/\/v1\/invite-links\//, () => json({ person: { userId: UUID(2), username: "ravi", displayName: "Ravi Example", photo: null, relation: "NONE", requestId: null, chatId: null } })],
  [/\/v1\/auth\/wallet\/challenge$/, () => {
    const challengeId = UUID(6);
    const expiresAt = later(5);
    return json({ challengeId, method: "SEP53_MESSAGE", networkPassphrase: TESTNET_PASSPHRASE, expiresAt, payload: walletLoginMessage({
      purpose: "SIGN_IN", origin: location.origin, address: WALLET, networkPassphrase: TESTNET_PASSPHRASE, epoch: "example-epoch", userId: null, step: null,
      challengeId, nonce: "n".repeat(64), expiresAt,
    }) });
  }],
  [/\/v1\/auth\/email\/start$/, () => json({ challengeId: UUID(5), expiresInSeconds: 300, resendAfterSeconds: 60 })],
  [/\/v1\/usernames\//, () => json({ status: "AVAILABLE" })],
  [/\/v1\/auth\/session$/, () =>
    isAuthScreen
      ? json({ error: { code: "UNAUTHENTICATED", requestId: "preview" } }, 401)
      : json({
        user: {
          id: UUID(1),
          displayName: isProfileScreen ? "New member" : "Ada Example",
          username: isProfileScreen || isChooseScreen ? null : "ada",
        },
        expiresAt: later(60 * 24),
      })],
  [/\/v1\/me$/, () => json({
    userId: UUID(1),
    username: isProfileScreen || isChooseScreen ? null : "ada",
    displayName: isProfileScreen ? "New member" : "Ada Example",
    photo: null,
  })],
  [/\/v1\/account$/, () => json({ smartAccount: null, passkeys: [], deployment: null })],
  [/\/v1\/me\/activation$/, () => json({
    status: "GRANTED",
    grant: { source: "TESTNET_BUDGET", maxFeeStroops: "2500000", expiresAt: later(60) },
    payWithFirstPayment: true,
  })],
  [/\/v1\/me\/login-methods$/, () => json(
    isSetupScreen
      ? {
        email: { id: UUID(10), masked: "a…@example.com", verifiedAt: earlier(120) },
        wallets: [],
        passkeys: 0,
        confirmWith: ["EMAIL"],
      }
      : {
        email: { id: UUID(10), masked: "a…@example.com", verifiedAt: earlier(120) },
        wallets: [{ id: UUID(11), address: WALLET, verifiedAt: earlier(60) }],
        passkeys: 2,
        confirmWith: ["PASSKEY", "WALLET"],
      },
  )],
  [/\/v1\/me\/sessions$/, () => json({
    sessions: [
      { id: UUID(20), method: "PASSKEY", platform: "Chrome on macOS", createdAt: earlier(15), expiresAt: later(60 * 24), current: true },
      { id: UUID(21), method: "EMAIL", platform: "Safari on iPhone", createdAt: earlier(180), expiresAt: later(60 * 20), current: false },
    ],
  })],
] : [];

if (onb === "wallet") {
  setWalletLoader(async () => ({
    name: "Example wallet",
    connect: async () => ({ address: WALLET, networkPassphrase: TESTNET_PASSPHRASE }),
    signMessage: async () => "example",
    signTransaction: async () => "example",
    signAuthEntry: async () => "example",
  }));
}

export const onboardingRoute = (): string | null =>
  onb === "invite" ? `#/invite/${"i".repeat(43)}` : isChooseScreen ? "#/" : isSetupScreen ? "#/setup" : isSecurityScreen ? "#/security" : null;
