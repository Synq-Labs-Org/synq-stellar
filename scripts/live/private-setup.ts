/**
 * TESTNET only, run by hand. What the server needs to switch private payments on, for a pool already deployed: a relayer
 * account of its own, the test trader's recovery code, and test money in the pool for the trader.
 *
 *   node scripts/live/private-setup.ts <state folder under .secrets> <prover artifacts folder> --pool <contract> [--xlm 100] [--dollars 10]
 *   SYNC_SEND_TESTNET=1 node scripts/live/private-setup.ts <the same> --send
 *
 * Without --send it only reads: that the pool runs the wasm and holds the key in the artifacts folder. With it, the keys
 * go to the state folder, with the server's settings in server.env there; no secret is printed. A transaction's hash is
 * saved before it is sent, and a rerun looks it up instead of sending again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkPool, poolReader, TEST_DOLLAR } from "../../apps/api/src/private/chain.ts";
import { createChainClient } from "../../packages/chain-stellar/src/client.ts";
import { readContract } from "../../packages/chain-stellar/src/reads.ts";
import { Address, Keypair, Operation, rpc, TransactionBuilder, type Transaction } from "../../packages/identity/test/sdk.ts";
import { loadArtifacts } from "../../packages/private-wallet/src/node.ts";
import { buildPayIn, newRecoveryCode, payInArgs, WalletSecrets, type Wallet } from "../../packages/private-wallet/src/index.ts";
import { blendFaucet } from "./blend-faucet.ts";
import { createJournal, type JournalState } from "./journal.ts";

const RPC = "https://soroban-testnet.stellar.org";
const ONE = 10_000_000n;
const args = process.argv.slice(2);
/** A whole number after `name`, taken out of the arguments. */
const amountOf = (name: string, unless: number): number => {
  const i = args.indexOf(name);
  const value = i < 0 ? unless : Number(args.splice(i, 2)[1]);
  if (!Number.isInteger(value) || value <= 0 || value > 1000) throw new Error(`${name} takes a whole number from 1 to 1000`);
  return value;
};
/** At the test price of 10 XLM a dollar, the two defaults are worth the same. The pool holds 1,000 XLM in all. */
const xlm = amountOf("--xlm", 100), usd = amountOf("--dollars", 10);
const TRADER_HOLDS = [{ asset: 1, amount: BigInt(xlm) * ONE }, { asset: 2, amount: BigInt(usd) * ONE }];
const at = args.indexOf("--pool");
const [, pool] = at < 0 ? [] : args.splice(at, 2);
const send = args.includes("--send");
if (send && process.env.SYNC_SEND_TESTNET !== "1") throw new Error("--send also needs SYNC_SEND_TESTNET=1");
const [folder, artifacts] = args.filter((a) => a !== "--send");
if (!folder || !artifacts || !pool) throw new Error("name the state folder, the prover artifacts folder and --pool <contract>");
const dir = resolve(folder);
if (!`${dir}/`.includes("/.secrets/")) throw new Error("the state folder must be inside a .secrets folder");

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const wasmHash = sha(readFileSync(join(artifacts, "private_pool.wasm")));
const { prover, verifyingKey } = await loadArtifacts(artifacts);
const client = createChainClient({ rpcUrl: RPC });
// Refuses any endpoint that is not testnet before anything else happens.
const server = (await client.rpc()) as rpc.Server;
const passphrase = client.network.passphrase;
const facts = await checkPool(poolReader(client, pool), passphrase, { pool, wasmHash, verifyingKeyHash: sha(verifyingKey), verifyingKey });

const NAMES = [
  "PRIVATE_PREVIEW", "PRIVATE_POOL_ID", "PRIVATE_POOL_WASM_HASH", "PRIVATE_POOL_VK_HASH", "PRIVATE_ARTIFACTS_DIR",
  "PRIVATE_RELAYER_SECRET_KEY", "PRIVATE_TRADER_CODE",
];
if (!send) {
  console.log(`dry run: the pool runs wasm ${wasmHash} and holds the artifacts' key. Nothing was created or sent.`);
  console.log(`--send would make the relayer and the trader in ${dir} and pay ${xlm} XLM and ${usd} test dollars into the pool for the trader.`);
  console.log(`The server needs: ${NAMES.join(", ")}, and SIGNED_BYTES_KEYS as for any sending.`);
  process.exit(0);
}

interface Keys { relayer: string; funder: string; trader: string }
mkdirSync(dir, { recursive: true, mode: 0o700 });
const keysFile = join(dir, "keys.json");
if (!existsSync(keysFile)) {
  const made: Keys = { relayer: Keypair.random().secret(), funder: Keypair.random().secret(), trader: newRecoveryCode() };
  writeFileSync(keysFile, JSON.stringify(made, null, 1), { mode: 0o600, flag: "wx", flush: true });
}
const keys = JSON.parse(readFileSync(keysFile, "utf8")) as Keys;
const relayer = Keypair.fromSecret(keys.relayer);
const funder = Keypair.fromSecret(keys.funder);

const journalFile = join(dir, "journal.json");
const state: JournalState = existsSync(journalFile) ? JSON.parse(readFileSync(journalFile, "utf8")) : { pending: {}, txs: {} };
const { journal } = createJournal({ client, state, save: () => writeFileSync(journalFile, JSON.stringify(state, null, 2), { mode: 0o600, flush: true }) });

for (const address of [relayer.publicKey(), funder.publicKey()]) {
  if (await server.getAccount(address).then(() => true, () => false)) continue;
  const funded = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!funded.ok) throw new Error(`friendbot answered ${funded.status}`);
}

const dollars = async () => {
  try {
    return (await readContract(client, TEST_DOLLAR, "balance", [Address.fromString(funder.publicKey()).toScVal()])).value as bigint;
  } catch {
    return 0n;
  }
};
const save = (code: string | null) => {
  const values = ["1", facts.pool, facts.wasmHash, facts.verifyingKeyHash, resolve(artifacts), relayer.secret(), code && `"${code}"`];
  writeFileSync(join(dir, "server.env"), NAMES.map((name, i) => (values[i] ? `${name}=${values[i]}\n` : "")).join(""), { mode: 0o600, flush: true });
};
// Written before the trader has money, so that a failed faucet leaves private payments on and only swaps off.
if (!existsSync(join(dir, "server.env"))) save(null);
const trader: Wallet = { prover, target: { passphrase, pool: facts.pool, verifyingKey }, secrets: WalletSecrets.fromCode(keys.trader) };
for (const { asset, amount } of TRADER_HOLDS) {
  const label = `trader-pay-in-${asset}`;
  if (asset === 2 && !state.txs[label] && !state.pending[label] && await dollars() < amount) {
    await blendFaucet(client, funder, "rerun later");
  }
  const result = await journal(label, async () => {
    const note = await buildPayIn(trader, { asset, amount });
    const built = new TransactionBuilder(await server.getAccount(funder.publicKey()), { fee: "100000", networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: facts.pool, function: "pay_in", args: payInArgs(funder.publicKey(), note) }))
      .setTimeout(240).build();
    const tx = await server.prepareTransaction(built) as Transaction;
    tx.sign(funder);
    return tx;
  });
  if (result.status !== "SUCCESS") throw new Error(`${label} ${result.status} ${result.hash} ${result.contractErrors.join()}`);
  console.log(`${label} ${result.hash}`);
}

save(keys.trader);
console.log(`relayer ${relayer.publicKey()}`);
console.log(`The server needs: ${NAMES.join(", ")}. Their values are in ${join(dir, "server.env")}.`);
console.log("It also needs SIGNED_BYTES_KEYS, as for any sending.");
