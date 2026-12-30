/** The fresh passkey proof a business's receiving address needs: at the member's own account, for this business, used once. */
import { businessReceivingStepTarget, type ChallengeResponse } from "../../packages/schemas/src/index.ts";

interface Assertion { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string }

export async function confirmReceiving(
  call: (method: "GET" | "POST", path: string, body?: object) => Promise<unknown>,
  sign: (challenge: string) => Assertion | Promise<Assertion>,
  businessId: string,
): Promise<void> {
  const { smartAccount } = await call("GET", "/v1/account") as { smartAccount: string | null };
  if (!smartAccount) throw new Error("the owner has no account to receive at yet");
  const { challengeId, publicKey } = await call("POST", "/v1/auth/step-up/challenge", {
    step: { action: "BUSINESS_RECEIVING", target: businessReceivingStepTarget(businessId, "CONTRACT_C", smartAccount) },
  }) as ChallengeResponse;
  const { credentialId, clientDataJSON, authenticatorData, signature } = await sign(publicKey.challenge as string);
  await call("POST", "/v1/auth/step-up/verify", { challengeId, credential: { type: "ASSERTION", credentialId, clientDataJSON, authenticatorData, signature } });
}
