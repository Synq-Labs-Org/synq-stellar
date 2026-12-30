/** Made-up answers of the sign-in routes, and a wallet that only records, for the screens before and around a session. */
import { walletLoginMessage, type WalletLoginChallengeRequest } from "@sync-stellar/schemas";
import { fn } from "storybook/test";
import type { ConnectedWallet } from "../src/views/WalletSignIn.tsx";
import { ADA, ahead, json, ok, uuid, ago } from "./example.ts";
import type { Asked, Reply } from "./world.ts";

export const session = { user: { id: ADA, displayName: "Ada Example", username: "ada" }, expiresAt: ahead(600) };
export const passkeyChallenge = (over: object = {}) => ({
  challengeId: uuid("1"), publicKey: { challenge: "AAAA", rpId: "localhost", user: { id: "AAAA", name: "ada", displayName: "Ada Example" }, allowCredentials: [], ...over }, expiresAt: ahead(5),
});
export const options = (email = true, wallet = true): Reply => ok(/\/v1\/auth\/options$/, { email, wallet });
export const emailStarted = { challengeId: uuid("2"), expiresInSeconds: 600, resendAfterSeconds: 30 };

const ADDRESS = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
/** A wallet that is already connected. It exists only here: it signs nothing real. */
export const fakeWallet = (): ConnectedWallet => ({
  address: ADDRESS,
  wallet: {
    signMessage: fn(async () => "c2lnbmF0dXJl").mockName("wallet.signMessage"),
    signTransaction: fn(async (xdr: string) => xdr).mockName("wallet.signTransaction"),
  } as unknown as ConnectedWallet["wallet"],
});

/** The challenge as the server writes it, so that the screen's own check of every character runs. */
export const walletChallenge = (change: (text: string) => string = (t) => t): Reply => [/\/v1\/auth\/wallet\/challenge$/, (asked: Asked) => {
  const body = asked.body as WalletLoginChallengeRequest;
  const expiresAt = new Date(Date.now() + 240_000).toISOString();
  const payload = walletLoginMessage({
    purpose: body.purpose, origin: location.origin, address: body.address, networkPassphrase: body.networkPassphrase, epoch: "1",
    userId: body.purpose === "SIGN_IN" ? null : ADA, step: body.purpose === "STEP_UP" ? { action: body.step.action, target: "a".repeat(64) } : null,
    challengeId: uuid("3"), nonce: "n".repeat(64), expiresAt,
  });
  return json({ challengeId: uuid("3"), method: "SEP53_MESSAGE", payload: change(payload), networkPassphrase: body.networkPassphrase, expiresAt });
}];

export const LINKED_WALLET = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
/** How a member signs in, as the server lists it. */
export const loginMethods = (over: object = {}) => ({
  email: { id: uuid("4"), masked: "a•••@example.com", verifiedAt: ago(9000) },
  wallets: [{ id: uuid("5"), address: LINKED_WALLET, verifiedAt: ago(4000) }], passkeys: 2, confirmWith: ["PASSKEY"], ...over,
});
