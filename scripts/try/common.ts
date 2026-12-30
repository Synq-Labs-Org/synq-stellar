/** What the two "try it" scripts share: testnet only, and keys read from .secrets and never printed. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createChainClient } from "../../packages/chain-stellar/src/index.ts";
import { Keypair, rpc } from "../../packages/identity/test/sdk.ts";

export const ROOT = new URL("../../", import.meta.url);
export const WORK = new URL(".secrets/try/", ROOT);
export const PASSPHRASE = "Test SDF Network ; September 2015";
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const client = createChainClient({ rpcUrl: RPC_URL });

export function refuseOtherNetworks(env: NodeJS.ProcessEnv): void {
  if (env.STELLAR_NETWORK_PASSPHRASE && env.STELLAR_NETWORK_PASSPHRASE !== PASSPHRASE) throw new Error("testnet only: STELLAR_NETWORK_PASSPHRASE names another network");
  if (env.STELLAR_RPC_URL && env.STELLAR_RPC_URL !== RPC_URL) throw new Error("testnet only: unset STELLAR_RPC_URL");
}

/** Refuses to go on unless both the settings and the server answering say testnet. */
export async function testnetOnly(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  refuseOtherNetworks(env);
  const found = (await ((await client.rpc()) as rpc.Server).getNetwork()).passphrase;
  if (found !== PASSPHRASE) throw new Error(`the RPC server is not testnet: ${found}`);
}

/** .secrets/live/<name>.secret, or the copy an earlier full run left in .secrets/fullrun/live. */
export function key(name: string): Keypair {
  const file = [`.secrets/live/${name}.secret`, `.secrets/fullrun/live/${name}.secret`].map((path) => new URL(path, ROOT)).find((url) => existsSync(url));
  if (!file) throw new Error(`no key file .secrets/live/${name}.secret`);
  try {
    return Keypair.fromSecret(readFileSync(file, "utf8").trim());
  } catch {
    // The SDK's message could echo the input, so it is dropped.
    throw new Error(`the key file for ${name} does not hold a secret key`);
  }
}

/** As `key`, but makes the key and has the testnet faucet fund it the first time. */
export async function ownAccount(name: string): Promise<Keypair> {
  const file = new URL(`.secrets/live/${name}.secret`, ROOT);
  if (!existsSync(file)) writeFileSync(file, `${Keypair.random().secret()}\n`, { mode: 0o600, flag: "wx" });
  const pair = key(name);
  const server = (await client.rpc()) as rpc.Server;
  if (await server.getAccount(pair.publicKey()).then(() => true, () => false)) return pair;
  const response = await fetch(`https://friendbot.stellar.org/?addr=${pair.publicKey()}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`the testnet faucet did not fund the ${name} account (${response.status}); try again`);
  return pair;
}

export const work = (): URL => {
  mkdirSync(WORK, { recursive: true, mode: 0o700 });
  return WORK;
};
