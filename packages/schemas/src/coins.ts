/**
 * The reviewed coins: the one list a coin must be on before Sync holds it, takes it, sends it or writes it into rules.
 * Adding a coin is one reviewed entry here and its tests. Testnet only. Pure data: the server and the browser read the
 * same list, and a coin is known by its contract or its issuer, never by its name.
 *
 * Issuers as Circle publishes them:
 * https://developers.circle.com/stablecoins/usdc-contract-addresses
 * https://developers.circle.com/stablecoins/eurc-contract-addresses
 */
export const COIN_CODES = ["USDC", "XLM", "EURC"] as const;
export type CoinCode = (typeof COIN_CODES)[number];

export interface ReviewedCoin {
  readonly code: CoinCode;
  readonly name: string;
  readonly network: "TESTNET";
  /** The classic account that issues it; null for the network's own coin. */
  readonly issuer: string | null;
  /** The network's own asset contract for that code and issuer. */
  readonly contract: string;
  readonly decimals: 7;
  /** Empty where a coin has no money sign. A coin never takes another coin's. */
  readonly sign: "$" | "€" | "";
  readonly issuerName: "Circle" | null;
  /*
   * The most the issuer may be able to do, which members are told. An account whose flags on the ledger allow more is
   * refused. Allowing less than this is fine: the test EURC issuer has not switched freezing on, and still could.
   */
  readonly issuerCanFreeze: boolean;
  readonly issuerCanTakeBack: boolean;
  /** The symbol the price sources list it under. */
  readonly priceFeed: CoinCode;
  /** Whether it may be in a group of two coins. That group's price logic reads its first coin as a dollar. */
  readonly inMixed: boolean;
}

export const REVIEWED_COINS: Readonly<Record<CoinCode, ReviewedCoin>> = Object.freeze({
  USDC: Object.freeze({
    code: "USDC", name: "USD Coin", network: "TESTNET", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    contract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA", decimals: 7, sign: "$", issuerName: "Circle",
    issuerCanFreeze: true, issuerCanTakeBack: false, priceFeed: "USDC", inMixed: true,
  }),
  XLM: Object.freeze({
    code: "XLM", name: "Lumens", network: "TESTNET", issuer: null, contract: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    decimals: 7, sign: "", issuerName: null, issuerCanFreeze: false, issuerCanTakeBack: false, priceFeed: "XLM", inMixed: true,
  }),
  EURC: Object.freeze({
    code: "EURC", name: "Euro Coin", network: "TESTNET", issuer: "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO",
    contract: "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ", decimals: 7, sign: "€", issuerName: "Circle",
    issuerCanFreeze: true, issuerCanTakeBack: false, priceFeed: "EURC", inMixed: false,
  }),
});

const known = (code: string): code is CoinCode => Object.hasOwn(REVIEWED_COINS, code);
export const reviewedCoin = (code: string): ReviewedCoin | null => (known(code) ? REVIEWED_COINS[code] : null);
export const reviewedCoinByContract = (contract: string): ReviewedCoin | null =>
  Object.values(REVIEWED_COINS).find((c) => c.contract === contract) ?? null;

/** The flags of an issuer account, as the ledger numbers them. */
export const ISSUER_FLAGS = { required: 1, revocable: 2, immutable: 4, clawback: 8 } as const;

/**
 * What the flags on the ledger allow beyond the coin's entry, or null. A coin that asks for the issuer's permission
 * before anyone may hold it is never accepted: no entry says it does.
 */
export function worseFlags(coin: ReviewedCoin, flags: number): "required" | "freeze" | "takeBack" | null {
  if (flags & ISSUER_FLAGS.required) return "required";
  if (flags & ISSUER_FLAGS.revocable && !coin.issuerCanFreeze) return "freeze";
  if (flags & ISSUER_FLAGS.clawback && !coin.issuerCanTakeBack) return "takeBack";
  return null;
}
