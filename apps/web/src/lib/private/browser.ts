/** The private wallet wired to this browser. Loaded only when the feature is used, so the rest of the app never waits for it. */
import { api } from "../api.ts";
import { login, signDigest } from "../signing.ts";
import { connectTestnet, loadWallet } from "../walletAdapter.ts";
import { testnetChain } from "./chain.ts";
import { createPrivateClient, type PrivateClient } from "./client.ts";
import { pinnedFile } from "./engine-load.ts";
import { startEngine } from "./engine.ts";
import { fail } from "./errors.ts";
import { ARTIFACTS, ARTIFACTS_PATH } from "./pins.ts";
import { withPasskeySignIn } from "./session.ts";
import { indexedStore } from "./store.ts";

/** Signs this member in with one of their own passkeys, so that no other account can be picked by mistake. */
async function passkeySignIn(userId: string): Promise<void> {
  const own = (await api("account")).passkeys.filter((p) => p.active);
  if (!own.length) return fail("CONFIRMATION_REQUIRED");
  const challenge = await api("authChallenge", { body: { purpose: "LOGIN" } });
  const allowCredentials = own.map((p) => ({ type: "public-key", id: p.credentialId }));
  const signed = await login({ ...challenge, publicKey: { ...challenge.publicKey, allowCredentials } });
  const session = await api("authVerify", { body: signed });
  if (session.user.id !== userId) location.reload();
}

export function browserClient(userId: string): PrivateClient {
  let client: PrivateClient | null = null;
  const prover = startEngine((part) => client?.progress(part));
  client = createPrivateClient({
    userId, api: withPasskeySignIn(api, () => passkeySignIn(userId)), chain: testnetChain(), prover, store: indexedStore(), host: location.hostname, origin: location.origin,
    verifyingKey: () => pinnedFile(ARTIFACTS_PATH, ARTIFACTS.verifyingKey),
    signer: {
      passkey: (digest, rpId, credentialId) => signDigest(digest, rpId, credentialId),
      async confirm(step) {
        const challenge = await api("stepUpChallenge", { body: { step } });
        const signed = await login(challenge);
        if (signed.credential.type !== "ASSERTION") return fail("SIGN_CANCELLED");
        await api("stepUpVerify", { body: { challengeId: signed.challengeId, credential: signed.credential } });
      },
      async wallet(message) {
        const wallet = await loadWallet();
        const address = await connectTestnet(wallet);
        return { address, signature: await wallet.signMessage(message(address), address) };
      },
    },
  });
  return client;
}
