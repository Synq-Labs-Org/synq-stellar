/**
 * LOCAL_UNIT, fixture chains. Who may be paid is asked again when the wallet's signature comes back: a member who is no
 * longer a contact by then is not sent the money.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sep53Hash } from "../../packages/identity/src/index.ts";
import { Keypair, TransactionBuilder, type Transaction } from "../../packages/identity/test/sdk.ts";
import { alice, bob, closeWorld, code, db, ledger, nextAmount, node, ok, PASSPHRASE, post, setupWorld } from "./rollback-world.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let walletId: string;
const wallet = Keypair.random();
beforeAll(async () => {
  await setupWorld();
  node.accounts.set(wallet.publicKey(), { balance: 1_000_000_000n, sequence: 1000n });
  ledger.wallets.add(wallet.publicKey());
  const challenge = await ok("POST", bob, "/v1/wallets/connect/challenge", { address: wallet.publicKey(), method: "SEP53_MESSAGE", networkPassphrase: PASSPHRASE });
  walletId = (await ok("POST", bob, "/v1/wallets/connect/verify", {
    challengeId: challenge.challengeId, signature: Buffer.from(wallet.sign(sep53Hash(challenge.payload))).toString("base64"), networkPassphrase: PASSPHRASE,
  })).id;
});
afterAll(closeWorld);

async function built() {
  const made = await ok("POST", bob, "/v1/wallet-sends", { walletId, payee: { type: "PERSON", personId: alice.id }, asset: "XLM", amountAtoms: nextAmount() });
  const tx = TransactionBuilder.fromXdr(made.unsignedXdr, PASSPHRASE) as Transaction;
  tx.sign(wallet);
  return { id: made.id as string, signedXdr: tx.toXdr() };
}
const sign = (send: { id: string; signedXdr: string }) => post(bob, `/v1/wallet-sends/${send.id}/signature`, { signedXdr: send.signedXdr });

describe("a wallet payment to a contact removed before the signature came back", () => {
  it("is not sent", async () => {
    const send = await built();
    await db.pool.query("DELETE FROM contacts WHERE a = least($1::uuid,$2::uuid) AND b = greatest($1::uuid,$2::uuid)", [alice.id, bob.id]);
    const sent = node.sent.length;
    expect(code(await sign(send))).toBe("RESOURCE_NOT_FOUND");
    expect(node.sent.length).toBe(sent);
  });
});
