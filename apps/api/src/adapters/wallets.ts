/** The member's wallets. The account shown may be up to half a minute old; nothing here moves money. Reads work without the flag; only linking a new outside wallet needs it. */
import { createAccountBindings, createWalletLinks, type AccountPins, type LinkedWallet } from "@sync-stellar/identity";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import type { LinkedWalletDto } from "@sync-stellar/schemas";
import type { WalletPort } from "../ports.ts";

export function walletPort({ pool, client, pins, origin, external }: { pool: Pool; client: ChainClient; pins: AccountPins; origin: string; external: boolean }): WalletPort {
  const bindings = createAccountBindings({ pool, client, ...pins });
  const links = createWalletLinks({ pool, client, origins: [origin] });
  const dto = (w: LinkedWallet): LinkedWalletDto => ({ ...w, capabilities: w.capabilities as "FUNDING_SOURCE"[], verifiedAt: w.verifiedAt.toISOString() });
  const enabled = () => {
    if (!external) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "wallets.external" });
  };
  return {
    async view(userId) {
      const linked = (await links.list(userId)).map(dto);
      const address = (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account;
      let account = null;
      if (address) {
        // An account that could not be read is shown as such, never as verified.
        const found = await bindings.show(userId).catch(() => null);
        account = found
          ? { address, status: found.status, reason: found.reason, checkedAt: found.checkedAt.toISOString() }
          : { address, status: "UNCHECKED" as const, reason: null, checkedAt: new Date().toISOString() };
      }
      return { networkId: client.network.networkId, account, linked };
    },
    async challenge(userId, sessionHash, input) {
      enabled();
      const made = await links.challenge(userId, sessionHash, origin, input);
      return { ...made, expiresAt: made.expiresAt.toISOString() };
    },
    async verify(userId, sessionHash, input) {
      enabled();
      return dto(await links.verify(userId, sessionHash, origin, input));
    },
    remove: (userId, walletId) => links.remove(userId, walletId),
    capabilities: async () => [{ capability: "wallets.external", status: external ? "ENABLED" : "DISABLED" }],
  };
}
