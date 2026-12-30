/** Blend's testnet faucet, for the test dollar. TESTNET only: its issuer and its address are written in. */
import type { ChainClient } from "../../packages/chain-stellar/src/client.ts";
import { TransactionBuilder, type Keypair, type rpc, type Transaction } from "../../packages/identity/test/sdk.ts";

const FAUCET = "https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com/getAssets";
const ISSUER = "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56";

/** `failed` is added to the message when the faucet does not answer. */
export async function blendFaucet(client: ChainClient, account: Keypair, failed: string): Promise<void> {
  const server = (await client.rpc()) as rpc.Server;
  const { passphrase } = client.network;
  const answer = await fetch(`${FAUCET}?userId=${account.publicKey()}`, { signal: AbortSignal.timeout(30_000) });
  if (!answer.ok) throw new Error(`the Blend faucet answered ${answer.status}; ${failed}`);
  const offered = TransactionBuilder.fromXdr((await answer.text()).replace(/^"|"$/g, ""), passphrase) as Transaction;
  // It is the issuer's transaction and already signed by it. Ours may only open trustlines and receive.
  const harmless = offered.source === ISSUER && offered.operations.every((op) =>
    (op.type === "changeTrust" && op.source === account.publicKey())
    || (op.type === "payment" && (op.source ?? ISSUER) === ISSUER && op.destination === account.publicKey()));
  if (!harmless) throw new Error("the faucet's transaction does more than give test tokens; not signed");
  offered.sign(account);
  console.log(`  faucet: ${Buffer.from(offered.hash()).toString("hex")}`);
  const sent = await server.sendTransaction(offered);
  if (sent.status !== "PENDING") throw new Error(`faucet transaction not accepted: ${sent.status}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`faucet transaction ${done.status}; rerun`);
}
