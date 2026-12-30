/**
 * Private payments are off unless PRIVATE_PREVIEW=1. Switched on, the server first reads the pool from the ledger and
 * stays off if it is not exactly the one the settings name. The relayer runs whenever its key is set: with the switch off
 * it sends only the way out of those who are private members of a group already.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { keypairEnvelopeSigner, type ChainClient, type EnvelopeSigner } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { RelyingParty } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { accountOperations, TEST_DOLLAR } from "@sync-stellar/private-route";
import { checkPool, poolReader } from "./chain.ts";
import { noteCache } from "./notes.ts";
import type { PayInDeps } from "./payin.ts";
import type { OneTimeAddresses, SwapTrader } from "./port.ts";
import { workerProver } from "./prover.ts";
import { BUDGET, createSender, type Sender } from "./sender.ts";
import { createPrivate } from "./service.ts";
import { createTrader, nullifierHashes } from "./trader.ts";

/** The relayer, and the pool it belongs to. */
export interface RelayerSettings {
  readonly pool: string;
  readonly relayer: EnvelopeSigner;
  /** Null with the switch off. */
  readonly service: ServiceSettings | null;
}

export interface ServiceSettings {
  readonly wasmHash: string;
  readonly verifyingKeyHash: string;
  /** The prover's built files: the folder with manifest.json. */
  readonly artifacts: string;
  readonly traderCode: string | null;
}

/** Reads the settings and takes the two secrets out of the environment, whether or not the feature is on. */
export function privateFromEnv(env: NodeJS.ProcessEnv, others: readonly string[]): RelayerSettings | null {
  const secret = env.PRIVATE_RELAYER_SECRET_KEY;
  const traderCode = env.PRIVATE_TRADER_CODE?.trim() || null;
  delete env.PRIVATE_RELAYER_SECRET_KEY;
  delete env.PRIVATE_TRADER_CODE;
  const on = env.PRIVATE_PREVIEW === "1";
  if (!on && !secret) return null;
  const bad = (invalid: string) => new Refusal("ENV_INVALID", { invalid });
  const needed = (name: string, ok: (value: string) => boolean): string => {
    const value = env[name]?.trim() ?? "";
    if (!ok(value)) throw bad(name);
    return value;
  };
  const hash = (value: string) => /^[0-9a-f]{64}$/.test(value);
  let relayer: EnvelopeSigner;
  try {
    relayer = keypairEnvelopeSigner(Keypair.fromSecret(secret ?? ""));
  } catch {
    // The library's message can echo the input.
    throw bad("PRIVATE_RELAYER_SECRET_KEY");
  }
  if (others.includes(relayer.publicKey)) throw bad("PRIVATE_RELAYER_SECRET_KEY");
  return {
    pool: needed("PRIVATE_POOL_ID", (v) => StrKey.isValidContract(v)), relayer,
    service: on ? {
      wasmHash: needed("PRIVATE_POOL_WASM_HASH", hash),
      verifyingKeyHash: needed("PRIVATE_POOL_VK_HASH", hash),
      artifacts: resolve(needed("PRIVATE_ARTIFACTS_DIR", (v) => v !== "")), traderCode,
    } : null,
  };
}

/** The relayer. It does not depend on the pool being readable or the switch being on: a member's way out goes through it. */
export const startRelayer = (settings: RelayerSettings, deps: { pool: Pool; client: ChainClient }): Sender => createSender({
  pool: deps.pool, client: deps.client, reader: poolReader(deps.client, settings.pool), signer: settings.relayer, budget: BUDGET, poll: { attempts: 20, intervalMs: 1000 },
});

/** Null, with a line in the log, when the pool is not what was expected: nothing private is served then. */
export async function startPrivate(settings: ServiceSettings & { readonly pool: string }, deps: {
  pool: Pool; client: ChainClient; sender: Sender; relyingParty: RelyingParty; payIn: PayInDeps | null; log: (line: string) => void;
}) {
  const { pool, client, sender, log } = deps;
  try {
    const reader = poolReader(client, settings.pool);
    const verifyingKey = readFileSync(join(settings.artifacts, "transact.vk.json"));
    const facts = await checkPool(reader, client.network.passphrase, {
      pool: settings.pool, wasmHash: settings.wasmHash, verifyingKeyHash: settings.verifyingKeyHash, verifyingKey,
    });

    // Nothing is loaded until the first hash or proof.
    const { prover, close } = workerProver(settings.artifacts);
    let trader: SwapTrader | null = null;
    if (settings.traderCode) {
      try {
        trader = await createTrader({
          prover, verifyingKey, code: settings.traderCode, passphrase: client.network.passphrase, facts, reader, cache: noteCache(reader, { maxAgeMs: 0 }),
        });
      } catch {
        log("private: the test trader could not be started, so test swaps are off");
      }
    }
    const addresses: OneTimeAddresses = {
      operations: ({ publicKey, relayer, dollar }) => accountOperations("open", { account: publicKey, trustlines: dollar ? [TEST_DOLLAR] : [] }, relayer),
    };

    const service = createPrivate({
      pool, client, reader, facts, sender, relyingParty: deps.relyingParty, payIn: deps.payIn, trader, hashes: nullifierHashes(prover), addresses,
    });
    return { ...service, close };
  } catch (error) {
    log(`private: off, ${error instanceof Refusal ? `${error.code} ${String(error.detail.invalid ?? "")}` : "the pool could not be checked"}`);
    return null;
  }
}
export type StartedPrivate = NonNullable<Awaited<ReturnType<typeof startPrivate>>>;
