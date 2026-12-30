/** Outside-wallet sign-in, linking and step-up port over packages/identity. Off unless enabled. */
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { createWalletLogin, type EmailKeys } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import type { LoginMethods } from "@sync-stellar/schemas";
import type { SignInOutcome, WalletSignInPort } from "../ports.ts";
import { view } from "./methods.ts";

export function walletSignInPort(config: {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly origin: string;
  readonly enabled: boolean;
  readonly keys: EmailKeys | null;
  readonly sessionTtlSeconds?: number;
  readonly registrationsPerIpPerDay?: number;
  readonly now?: () => number;
  readonly viewMethods?: (userId: string) => Promise<LoginMethods>;
}): WalletSignInPort {
  const service = createWalletLogin({
    pool: config.pool,
    client: config.client,
    origins: [config.origin],
    keys: config.keys,
    ...(config.sessionTtlSeconds !== undefined ? { sessionTtlSeconds: config.sessionTtlSeconds } : {}),
    ...(config.registrationsPerIpPerDay !== undefined ? { registrationsPerIpPerDay: config.registrationsPerIpPerDay } : {}),
    ...(config.now ? { now: config.now } : {}),
  });
  const viewMethods = config.viewMethods ?? ((userId: string) => view(config.pool, config.keys, userId));
  const requireEnabled = () => {
    if (!config.enabled) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "sign_in.wallet" });
  };

  return {
    enabled: config.enabled,
    async challenge(browser, holder, input) {
      requireEnabled();
      const made = await service.challenge(browser, holder, input);
      return { ...made, expiresAt: made.expiresAt.toISOString() };
    },
    async verify(browser, holder, input): Promise<SignInOutcome> {
      requireEnabled();
      const outcome = await service.verify(browser, holder, input);
      if (outcome.result === "LINKED") {
        return { result: "LINKED", methods: await viewMethods(holder!.userId) };
      }
      return outcome;
    },
  };
}
