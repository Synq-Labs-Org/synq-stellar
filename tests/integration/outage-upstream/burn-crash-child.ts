/**
 * TESTNET and Arc testnet. The funding service in a process of its own, so that the test can SIGKILL it. It takes one
 * registered deposit from burn to credit. At the checkpoint named in `killAt` it says so and stands still until killed.
 */
import { readFileSync, writeSync } from "node:fs";
import type * as Viem from "../../../packages/funding/node_modules/viem/_types/index.js";
import type * as ViemAccounts from "../../../packages/funding/node_modules/viem/_types/accounts/index.js";
import { createChainClient, createPipeline, keypairEnvelopeSigner, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { createArcSource, createFunding, createStellarPort, type Checkpoint } from "../../../packages/funding/src/index.ts";
import { rpc } from "../../../packages/identity/test/sdk.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { ARC, checkRoute, createEvmReader, createIrisClient, type EvmCall, type Hex } from "../../../plugins/cctp/src/index.ts";
import { direct, group, keptDatabase, key, readState, ROOT, SEND, sleep } from "./lib.ts";

const [intentId, killAt, rpcUrl, database, verifiedFile] = process.argv.slice(2) as [string, string, string, string, string];
if (!SEND) throw new Error("sending is off (SYNC_UPSTREAM_SEND)");
const say = (line: string) => writeSync(1, `${line}\n`);

const g = group("cctp");
const { pool } = await keptDatabase(database);
const source = key("source-cctp");
const client = createChainClient({ rpcUrl, server: new rpc.Server(rpcUrl, { allowHttp: true, timeout: 20_000 }) as unknown as RpcPort });
const evm = createEvmReader();
const funding = createFunding(pool, {
  stellar: createStellarPort({
    client, pipeline: createPipeline({ client, store: createExecutionStore(pool), envelopeSigner: keypairEnvelopeSigner(source) }),
    source: source.publicKey(), maxFeeStroops: 30_000_000n, db: pool,
  }),
  source: createArcSource(), attestations: createIrisClient(), route: () => checkRoute(evm, direct),
  receiverWasmHash: g.release.receiver, now: () => Math.floor(Date.now() / 1000),
}, {
  checkpoint: (point: Checkpoint) => {
    if (point !== killAt) return;
    say(`AT ${point}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
});

/** Signs only the burn that was worked out separately and written down beforehand. */
async function sign(call: EvmCall): Promise<Hex> {
  const viem = (await import(new URL("packages/funding/node_modules/viem/_esm/index.js", ROOT).href)) as typeof Viem;
  const accounts = (await import(new URL("packages/funding/node_modules/viem/_esm/accounts/index.js", ROOT).href)) as typeof ViemAccounts;
  const secret = readFileSync(process.env.SYNC_ARC_KEY_FILE!, "utf8").trim() as Hex;
  const account = accounts.privateKeyToAccount(secret.startsWith("0x") ? secret : `0x${secret}`);
  const verified = readState<{ sender: string; burn: { to: string; data: string } } | null>(verifiedFile, null);
  if (!verified || account.address !== verified.sender || call.to !== verified.burn.to || call.data !== verified.burn.data) throw new Error("not the verified burn");
  const arc = viem.createPublicClient({ transport: viem.http(ARC.rpcUrl) });
  const fees = await arc.estimateFeesPerGas();
  const maxFeePerGas = fees.maxFeePerGas > 25_000_000_000n ? fees.maxFeePerGas : 25_000_000_000n;
  const raw = await account.signTransaction({
    chainId: ARC.chainId, type: "eip1559", to: call.to, data: call.data, value: 0n, maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas < maxFeePerGas ? fees.maxPriorityFeePerGas : maxFeePerGas,
    gas: (await arc.estimateGas({ account, to: call.to, data: call.data }) * 12n) / 10n,
    nonce: await arc.getTransactionCount({ address: account.address, blockTag: "pending" }),
  });
  say(`SIGNED ${viem.keccak256(raw)}`);
  return raw;
}

const get = () => funding.store.get(intentId);
/** A step that cannot reach the network is tried again, as a worker does. Only the burn is not looped. */
async function until(done: () => Promise<boolean>, step: () => Promise<unknown>): Promise<void> {
  for (let i = 0; !(await done()); i++) {
    if (i === 300) throw new Error(`gave up in state ${(await get()).state}`);
    await step().catch((error: Error) => say(`RETRY ${error.message.slice(0, 120)}`));
    await sleep(2_000);
  }
}
await funding.submitBurn(intentId, sign);
await until(async () => (await get()).progress.sourceMessage !== undefined, () => funding.confirmSource(intentId));
await until(async () => (await get()).progress.attestation !== undefined, () => funding.pollAttestation(intentId));
await until(async () => (await get()).state !== "ATTESTED" && (await get()).state !== "DEST_SUBMITTED", () => funding.relayMint(intentId));
await until(async () => (await get()).credit !== null, () => funding.finalize(intentId));
say(`DONE ${(await get()).state}`);
await pool.end();
