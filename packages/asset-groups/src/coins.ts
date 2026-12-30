/**
 * The coins a group takes are the reviewed ones (packages/schemas/src/coins.ts), and their issuers may not have gained a
 * power the review did not record. Asked before a vault is made, rules are proposed, signed or started, and money is
 * paid in. Never on the way out.
 */
import { Keypair, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { ASSET_REFUSALS, REVIEWED_COINS, worseFlags } from "@sync-stellar/schemas";
import { assetsOf, tokenOf, type AssetGroupMode } from "./types.ts";

/** An issuer account's flags, read from the ledger. No account, or no answer, refuses. */
async function issuerFlags(client: ChainClient, issuer: string): Promise<number> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(issuer).xdrPublicKey() }));
  const found = (await (await client.rpc()).getLedgerEntries(key)).entries[0]?.val;
  if (found?.type !== "account") throw new Refusal("READ_UNAVAILABLE", { field: "coin" });
  return found.account.flags;
}

export async function verifyCoins(client: ChainClient, group: { mode: AssetGroupMode; usdc: string; xlm: string }): Promise<void> {
  for (const asset of assetsOf(group.mode)) {
    const coin = REVIEWED_COINS[asset];
    if (tokenOf(group, asset) !== coin.contract) throw new Refusal("ASSET_MISMATCH", { field: "asset" });
    if (coin.issuer !== null && worseFlags(coin, await issuerFlags(client, coin.issuer))) {
      throw new Refusal(ASSET_REFUSALS.coinPowers.code, { field: ASSET_REFUSALS.coinPowers.field });
    }
  }
}
