/**
 * What the payment service is configured with. Everything that moves money is off unless its flag says `1`, and nothing
 * is wired at all without a relayer account of its own.
 */
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { frugal, keypairEnvelopeSigner, type ChainClient, type EnvelopeSigner } from "@sync-stellar/chain-stellar";
import { DEFAULT_LEDGER_MS, Refusal } from "@sync-stellar/domain";
import { TESTNET_SMART_ACCOUNT } from "@sync-stellar/identity";
import { configured } from "@sync-stellar/ledger";
import { CHAINLINK_TESTNET, readChainlinkPrice } from "@sync-stellar/oracle-chainlink";
import { readReflectorPrice, REFLECTOR_TESTNET, type PriceResult } from "@sync-stellar/oracle-reflector";
import { verifyDeployment, type Budgets, type FeeConfig, type PriceObservation, type PriceSource, type RouterDeployment } from "@sync-stellar/payments";
import { TESTNET_PAYMENTS } from "@sync-stellar/schemas";

export interface PaymentsOptions {
  readonly deployment: RouterDeployment;
  /** Fee source of payments and account activations only. */
  readonly relayer: EnvelopeSigner;
  /** Accounts that pay for other things. The relayer must be none of them. */
  readonly reservedSources: readonly string[];
  readonly flags: { readonly engine: boolean; readonly relayed: boolean; readonly activation: boolean; readonly deposits: boolean; readonly requests: boolean };
  readonly budgets?: Budgets;
  readonly fees?: FeeConfig;
  /** For tests. */
  readonly prices?: PriceSource;
}

const route = (bidStroops: bigint, charged: string) => ({ bidStroops, measurement: `testnet, charged about ${charged} stroops` });

export const FEES: FeeConfig = {
  version: "testnet-1",
  routes: {
    ROUTER_PAY: route(150_000n, "85,000"), ROUTER_CREATE_AND_PAY: route(1_100_000n, "714,000"),
    ROUTER_DEPOSIT: route(1_100_000n, "735,000"), ROUTER_FUNDED_DEPOSIT: route(1_200_000n, "747,000"),
  },
  marginBps: 2000n,
  // A quote rests on a simulation of the payment itself; the figures above are only the least it can be.
  simulated: true,
  xlm: { floorAtoms: 100_000n, capAtoms: 40_000_000n },
  usdc: { floorAtoms: 10_000n, capAtoms: 10_000_000n },
  // The Chainlink testnet feeds write on a move or once a day.
  // The engine reads the close time from the network; this figure stands only where nothing else does.
  maxPriceAgeSeconds: 90_000, maxClockSkewSeconds: 60, maxDivergenceBps: 300n, quoteTtlSeconds: 180, ledgerSeconds: DEFAULT_LEDGER_MS / 1000,
};

export const LIMITS: Budgets = {
  perPerson: { maxStroops: 100_000_000n, maxOperations: 30 },
  perRoute: { maxStroops: 2_000_000_000n, maxOperations: 500 },
  perDay: { maxStroops: 3_000_000_000n, maxOperations: 1000 },
};

/** USDC atoms per XLM from two providers, each as its XLM price over its USDC price. A failed read gives nothing. */
export function testnetPrices(client: ChainClient): PriceSource {
  const rate = (xlm: PriceResult, usdc: PriceResult): PriceObservation[] => xlm.status !== "OK" || usdc.status !== "OK" ? [] : [{
    usdcAtomsPerXlm: (BigInt(xlm.atoms) * 10n ** BigInt(usdc.decimals) * 10_000_000n) / (BigInt(usdc.atoms) * 10n ** BigInt(xlm.decimals)),
    observedAt: Math.min(xlm.feedTime, usdc.feedTime), source: xlm.source,
  }];
  return {
    async observe() {
      // The four reads ask the same contracts the same questions; while in flight each is asked once.
      const server = frugal(await client.rpc()) as unknown as Parameters<typeof readChainlinkPrice>[0];
      const reflector = (symbol: string) => readReflectorPrice(server, REFLECTOR_TESTNET.externalMarkets, { other: symbol });
      const [a, b, c, d] = await Promise.all([
        reflector("XLM"), reflector("USDC"), readChainlinkPrice(server, CHAINLINK_TESTNET.xlmUsd), readChainlinkPrice(server, CHAINLINK_TESTNET.usdcUsd),
      ]);
      return [...rate(a, b), ...rate(c, d)];
    },
  };
}

/**
 * Null without a relayer key of its own, which is the default: every payment route is then unavailable. The router,
 * factory and fee recipient are not configurable: they are the release ones in `TESTNET_PAYMENTS`.
 */
export function paymentsFromEnv(env: NodeJS.ProcessEnv, reservedSources: readonly string[]): PaymentsOptions | null {
  const secret = env.RELAYER_SECRET_KEY;
  if (!secret) return null;
  delete env.RELAYER_SECRET_KEY;
  // The library's own message can echo the input.
  if (!StrKey.isValidEd25519SecretSeed(secret)) throw new Refusal("ENV_INVALID", { invalid: "RELAYER_SECRET_KEY" });
  const relayer = keypairEnvelopeSigner(Keypair.fromSecret(secret));
  if (reservedSources.includes(relayer.publicKey)) throw new Refusal("ENV_INVALID", { invalid: "RELAYER_SECRET_KEY" });
  const on = (name: string) => env[name] === "1";
  return {
    relayer, reservedSources, deployment: TESTNET_PAYMENTS,
    flags: {
      engine: on("PAYMENTS_ENABLED"), relayed: on("PAYMENTS_RELAYED"), activation: on("PAYMENTS_ACTIVATION"),
      deposits: on("PAYMENTS_DEPOSITS"), requests: on("PAYMENT_REQUESTS"),
    },
    budgets: configured("PAYMENT_LIMITS", LIMITS),
  };
}

/**
 * The options, if the chain holds what they name; null if it holds something else, so that payments do not start. A node
 * that cannot be read proves nothing either way: the service then checks again before anything can be signed.
 */
export async function verifiedPayments(client: ChainClient, options: PaymentsOptions | null, log: (line: string) => void): Promise<PaymentsOptions | null> {
  if (!options) return null;
  try {
    await verifyDeployment(client, options.deployment, TESTNET_SMART_ACCOUNT);
  } catch (error) {
    if (error instanceof Refusal && ["ENV_INVALID", "CONTRACT_NOT_FOUND"].includes(error.code)) {
      log(`payments are off: the chain does not match the configured contracts (${error.detail.invalid ?? error.code})`);
      return null;
    }
    log("the payment contracts could not be read yet; they are checked again before anything is signed");
  }
  return options;
}
