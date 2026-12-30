/**
 * The restore that sometimes has to come before a call, for the leave-without-Sync scripts. Most archived entries are
 * restored by the call itself and nothing here is used; see packages/chain-stellar/src/restore.ts.
 */
import { restoreBatches, restoreTransaction, type ChainClient } from "../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../packages/domain/src/index.ts";
import { rpc, type Keypair, type xdr } from "../../packages/identity/test/sdk.ts";

export async function wake(client: ChainClient, payer: Keypair, keys: xdr.LedgerKey[], maxFee: bigint,
  log: (line: string) => void = () => {}, intervalMs = 1000): Promise<void> {
  const server = await client.rpc();
  for (const batch of await restoreBatches(server, keys)) {
    const [account, latest] = [await server.getAccount(payer.publicKey()), await server.getLatestLedger()];
    const now = Number(latest.closeTime);
    const tx = await restoreTransaction(server, {
      source: payer.publicKey(), sequence: account.sequenceNumber(), passphrase: TESTNET_PASSPHRASE, keys: batch, maxFee,
      timebounds: { minTime: now - 300, maxTime: now + 120 },
    });
    tx.sign(payer);
    const hash = Buffer.from(tx.hash()).toString("hex");
    log(`restoring ${batch.length} archived entries first, ${hash}`);
    await server.sendTransaction(tx).catch(() => null);
    let status = "NOT_FOUND";
    for (let i = 0; i < 40 && status === "NOT_FOUND"; i++) {
      status = await server.getTransaction(hash).then((found) => found.status as string).catch(() => "NOT_FOUND");
      if (status === "NOT_FOUND") await new Promise((done) => setTimeout(done, intervalMs));
    }
    // Restoring twice does no harm, so running again is safe: it asks the ledger what is still archived.
    if (status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`the restore ${hash} has not succeeded (${status}); nothing of your call was sent. Run this again`);
  }
}
