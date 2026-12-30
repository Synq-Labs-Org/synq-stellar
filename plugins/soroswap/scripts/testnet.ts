/** Testnet helpers for the Soroswap venue proof. Every key is disposable and lives outside the repository tree. */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Address, Asset, BASE_FEE, Horizon, Keypair, nativeToScVal, Operation, rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { createChainClient, readContract } from "../../../packages/chain-stellar/src/index.ts";
import { CHAINLINK, MAX_DIVERGENCE_BPS, REFLECTOR, type Route } from "../src/index.ts";

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const client = createChainClient({ rpcUrl: RPC_URL });
export const server = new rpc.Server(RPC_URL);
export const horizon = new Horizon.Server(HORIZON_URL);
export const PASSPHRASE = client.network.passphrase;
export const USDC_ASSET = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

export const SECRETS = process.env.SOROSWAP_SECRETS ?? fileURLToPath(new URL("../../../.secrets/soroswap", import.meta.url));
export const EVIDENCE = fileURLToPath(new URL("../../../evidence/P11/soroswap/", import.meta.url));

export interface Deployment {
  readonly devRoute: Route;
  readonly venueOfficial: { readonly id: string };
  readonly venueOfficialSkew: { readonly id: string };
  readonly venueDev: { readonly id: string };
}
export const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2);
export const record = (name: string, value: unknown) => writeFileSync(`${EVIDENCE}${name}`, `${json(value)}\n`);

/** `owner` stands in for the vault; `fee` pays fees so the owner's balance deltas are exact; `lp` owns our own pool. */
export function key(name: "owner" | "fee" | "lp"): Keypair {
  const path = `${SECRETS}/${name}.key`;
  if (!existsSync(path)) {
    mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
    writeFileSync(path, Keypair.random().secret(), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return Keypair.fromSecret(readFileSync(path, "utf8").trim());
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

export async function ensureAccount(kp: Keypair, trustUsdc: boolean): Promise<void> {
  let account = await horizon.loadAccount(kp.publicKey()).catch(() => null);
  if (!account) {
    const response = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
    if (!response.ok) throw new Error(`friendbot ${response.status}`);
    account = await horizon.loadAccount(kp.publicKey());
  }
  if (trustUsdc && !account.balances.some((b) => "asset_code" in b && b.asset_code === "USDC")) {
    const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: PASSPHRASE })
      .addOperation(Operation.changeTrust({ asset: USDC_ASSET })).setTimeout(60).build();
    tx.sign(kp);
    await horizon.submitTransaction(tx);
  }
}

/** Buys exactly `usdc` with XLM on the classic pool (docs/preflight/cctp.md section 6). */
export async function buyUsdc(kp: Keypair, usdc: string): Promise<string> {
  const tx = new TransactionBuilder(await horizon.loadAccount(kp.publicKey()), { fee: "10000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: String(Math.ceil(Number(usdc) * 0.6)), destination: kp.publicKey(), destAsset: USDC_ASSET, destAmount: usdc, path: [],
    })).setTimeout(60).build();
  tx.sign(kp);
  return (await horizon.submitTransaction(tx)).hash;
}

/** One Soroban operation signed by its source; used for setup only. */
export async function send(kp: Keypair, operation: xdr.Operation): Promise<{ hash: string; ledger: number; value: xdr.ScVal | undefined }> {
  const tx = new TransactionBuilder(await server.getAccount(kp.publicKey()), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(operation).setTimeout(120).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);
  const hash = Buffer.from(prepared.hash()).toString("hex");
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`send rejected ${hash}`);
  for (let i = 0; i < 60; i++) {
    const found = await server.getTransaction(hash);
    if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash, ledger: found.ledger, value: found.returnValue };
    if (found.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`transaction failed ${hash}`);
    await sleep(1000);
  }
  // Uncertain: stop here and reconcile this hash by hand; never resubmit.
  throw new Error(`transaction unknown ${hash}`);
}

export const addressVal = (a: string) => Address.fromString(a).toScVal();
export const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
export const u64 = (v: bigint | number) => nativeToScVal(v, { type: "u64" });
export const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));

export async function balance(token: string, holder: string): Promise<bigint> {
  return (await readContract(client, token, "balance", [addressVal(holder)])).value as bigint;
}

export async function deploy(kp: Keypair, wasmHash: string, constructorArgs: xdr.ScVal[] = []): Promise<{ id: string; tx: string }> {
  const made = await send(kp, Operation.createCustomContract({
    address: Address.fromString(kp.publicKey()), wasmHash: Buffer.from(wasmHash, "hex"), salt: randomBytes(32), constructorArgs,
  }));
  return { id: Address.fromScVal(made.value!).toString(), tx: made.hash };
}

/** The venue's `Config`, as a map with sorted symbol keys. */
export function venueConfig(route: Route, maxSlippageBps: number): xdr.ScVal {
  const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
  const symbol = (v: string) => xdr.ScVal.scvSymbol(v);
  const fields: Record<string, xdr.ScVal> = {
    router: addressVal(route.router.address), router_hash: bytes(route.router.wasmHash),
    factory: addressVal(route.factory.address), factory_hash: bytes(route.factory.wasmHash),
    pair: addressVal(route.pair.address), pair_hash: bytes(route.pair.wasmHash),
    reflector: addressVal(REFLECTOR.address), reflector_hash: bytes(REFLECTOR.wasmHash),
    reflector_base: symbol(REFLECTOR.base), reflector_receipt: symbol(REFLECTOR.receipt), reflector_max_age: u64(REFLECTOR.maxAgeSecs),
    chainlink: addressVal(CHAINLINK.address), chainlink_hash: bytes(CHAINLINK.wasmHash),
    chainlink_base: bytes(CHAINLINK.base), chainlink_receipt: bytes(CHAINLINK.receipt), chainlink_max_age: u64(CHAINLINK.maxAgeSecs),
    max_divergence_bps: u32(MAX_DIVERGENCE_BPS), max_slippage_bps: u32(maxSlippageBps),
  };
  return xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: symbol(k), val: fields[k]! })));
}
export { Keypair, scValToNative, xdr };
