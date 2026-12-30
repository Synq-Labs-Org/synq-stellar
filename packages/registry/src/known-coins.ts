/**
 * Reviewed directory of real-market coins. Changes are code reviews, never database edits.
 * Whole issuer addresses identify issued assets; tickers never act as identity.
 * Every statement carries its source address and date.
 */
// The testnet asset ids are written out here, not imported: assets.ts brings the chain package, signing and all, into
// whoever reads this file, and the collector must not carry that. A test holds them equal to assets.ts.
const TESTNET_PREFIX = "stellar:cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472:1:";
const TESTNET_XLM_ID = `${TESTNET_PREFIX}XLM:CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC:7`;
const TESTNET_USDC_ID = `${TESTNET_PREFIX}USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5:CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA:7`;

export type CoinCircle = "USABLE" | "KNOWN";
export type CoinChain = "STELLAR" | "BITCOIN" | "ETHEREUM";

export interface ReviewedStatement {
  readonly text: string;
  readonly source: string;
  readonly date: string;
}

export interface ReviewedIssuerFlags {
  readonly authRequired: boolean;
  readonly authRevocable: boolean;
  readonly authImmutable: boolean;
  readonly authClawbackEnabled: boolean;
  readonly canMintMore: boolean;
}

/** A date the owner wrote after comparing an address with two official pages by eye. Nobody else sets it. */
export type OwnerConfirmation = null | `${number}-${number}-${number}`;

export interface PinnedFeedAddress {
  readonly provider: "REFLECTOR" | "REDSTONE" | "CHAINLINK";
  readonly role: string;
  /** A main network contract id, or a Chainlink feed id (64 hex characters). */
  readonly address: string;
  readonly coins: readonly string[];
  readonly confirmedByOwner: OwnerConfirmation;
}

export interface KnownCoin {
  readonly id: string;
  readonly network: "MAIN";
  readonly chain: CoinChain;
  readonly code: string;
  readonly name: string;
  readonly circle: CoinCircle;
  /** Whole classic issuer G-address for issued Stellar assets; null for native coins. */
  readonly issuer: string | null;
  /** Stellar Asset Contract on mainnet; null for coins on other networks. */
  readonly contract: string | null;
  /** Home domain named by the issuer account, whose stellar.toml lists this issuer back. Null where there is no issuer. */
  readonly homeDomain: string | null;
  /** Testnet asset id from assets.ts when Sync groups can hold the test copy of this coin. */
  readonly testnetAssetId: string | null;
  /** Exact lowercase names/codes people type; never used for partial or fuzzy matching. */
  readonly names: readonly string[];
  readonly stablecoin: boolean;
  readonly otherNetwork: boolean;
  readonly flags: ReviewedIssuerFlags | null;
  readonly summary: ReviewedStatement;
  readonly backing: ReviewedStatement;
  readonly worstKnown: ReviewedStatement | null;
  /** The same in a few words, for the front of its card. */
  readonly worstShort: string | null;
  readonly incidents: readonly ReviewedStatement[];
  readonly reviewedOn: string;
  readonly reviewBy: string;
  /** The owner's confirmation of the issuer address. */
  readonly confirmedByOwner: OwnerConfirmation;
}

const USDC_MAINNET_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const USDC_MAINNET_CONTRACT = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const XLM_MAINNET_CONTRACT = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";

export const KNOWN_COINS: readonly KnownCoin[] = Object.freeze([
  Object.freeze({
    id: "stellar:native",
    network: "MAIN" as const,
    chain: "STELLAR" as const,
    code: "XLM",
    name: "Lumens",
    circle: "USABLE" as const,
    issuer: null,
    contract: XLM_MAINNET_CONTRACT,
    homeDomain: null,
    testnetAssetId: TESTNET_XLM_ID,
    names: Object.freeze(["xlm", "lumen", "lumens", "stellar"]),
    stablecoin: false,
    otherNetwork: false,
    flags: null,
    summary: Object.freeze({
      text: "The native coin of the Stellar network, used to pay transaction fees and minimum account balances.",
      source: "https://developers.stellar.org/docs/learn/fundamentals/lumens",
      date: "2026-12-26",
    }),
    backing: Object.freeze({
      text: "Not backed by any reserve or issuer. Its price moves freely on open markets.",
      source: "https://developers.stellar.org/docs/learn/fundamentals/lumens",
      date: "2026-12-26",
    }),
    worstKnown: null,
    worstShort: null,
    incidents: Object.freeze([]),
    reviewedOn: "2026-12-26",
    reviewBy: "2027-03-26",
    confirmedByOwner: null,
  }),
  Object.freeze({
    id: `stellar:USDC:${USDC_MAINNET_ISSUER}`,
    network: "MAIN" as const,
    chain: "STELLAR" as const,
    code: "USDC",
    name: "USD Coin",
    circle: "USABLE" as const,
    issuer: USDC_MAINNET_ISSUER,
    contract: USDC_MAINNET_CONTRACT,
    homeDomain: "circle.com",
    testnetAssetId: TESTNET_USDC_ID,
    names: Object.freeze(["usdc", "usd coin"]),
    stablecoin: true,
    otherNetwork: false,
    flags: Object.freeze({
      authRequired: false,
      authRevocable: true,
      authImmutable: false,
      authClawbackEnabled: false,
      canMintMore: true,
    }),
    summary: Object.freeze({
      text: "A US dollar stablecoin issued on Stellar by Circle Internet Financial, LLC.",
      source: "https://circle.com/.well-known/stellar.toml",
      date: "2026-12-26",
    }),
    backing: Object.freeze({
      text: "Circle states USDC is backed by cash and cash-equivalent assets, mostly short-dated US government debt, with weekly reports and a monthly assurance. Sync does not verify those reserves.",
      source: "https://www.circle.com/transparency",
      date: "2026-12-26",
    }),
    worstKnown: Object.freeze({
      text: "During the Silicon Valley Bank failure in March 2023, USDC traded as low as about 0.86 USD.",
      source: "https://www.federalreserve.gov/econres/notes/feds-notes/in-the-shadow-of-bank-run-lessons-from-the-silicon-valley-bank-failure-and-its-impact-on-stablecoins-20251217.html",
      date: "2025-12-17",
    }),
    worstShort: "Lowest known: about 0.86, in March 2023.",
    incidents: Object.freeze([
      Object.freeze({
        text: "March 2023: Circle said 3.3 billion USD of USDC reserves could not be withdrawn from Silicon Valley Bank; USDC traded as low as about 0.86 USD.",
        source: "https://www.federalreserve.gov/econres/notes/feds-notes/in-the-shadow-of-bank-run-lessons-from-the-silicon-valley-bank-failure-and-its-impact-on-stablecoins-20251217.html",
        date: "2025-12-17",
      }),
    ]),
    reviewedOn: "2026-12-26",
    reviewBy: "2027-03-26",
    confirmedByOwner: null,
  }),
  Object.freeze({
    id: "bitcoin:native",
    network: "MAIN" as const,
    chain: "BITCOIN" as const,
    code: "BTC",
    name: "Bitcoin",
    circle: "KNOWN" as const,
    issuer: null,
    contract: null,
    homeDomain: null,
    testnetAssetId: null,
    names: Object.freeze(["btc", "bitcoin"]),
    stablecoin: false,
    otherNetwork: true,
    flags: null,
    summary: Object.freeze({
      text: "Bitcoin lives on its own network. Sync cannot hold, send or receive it.",
      source: "https://bitcoin.org/en/",
      date: "2026-12-26",
    }),
    backing: Object.freeze({
      text: "Not backed by any reserve or issuer. Its price moves freely on open markets.",
      source: "https://bitcoin.org/en/",
      date: "2026-12-26",
    }),
    worstKnown: null,
    worstShort: null,
    incidents: Object.freeze([]),
    reviewedOn: "2026-12-26",
    reviewBy: "2027-03-26",
    confirmedByOwner: null,
  }),
  Object.freeze({
    id: "ethereum:native",
    network: "MAIN" as const,
    chain: "ETHEREUM" as const,
    code: "ETH",
    name: "Ether",
    circle: "KNOWN" as const,
    issuer: null,
    contract: null,
    homeDomain: null,
    testnetAssetId: null,
    names: Object.freeze(["eth", "ether", "ethereum"]),
    stablecoin: false,
    otherNetwork: true,
    flags: null,
    summary: Object.freeze({
      text: "Ether lives on the Ethereum network. Sync cannot hold, send or receive it.",
      source: "https://ethereum.org/en/",
      date: "2026-12-26",
    }),
    backing: Object.freeze({
      text: "Not backed by any reserve or issuer. Its price moves freely on open markets.",
      source: "https://ethereum.org/en/",
      date: "2026-12-26",
    }),
    worstKnown: null,
    worstShort: null,
    incidents: Object.freeze([]),
    reviewedOn: "2026-12-26",
    reviewBy: "2027-03-26",
    confirmedByOwner: null,
  }),
]);

const XLM_ID = "stellar:native";
const USDC_ID = `stellar:USDC:${USDC_MAINNET_ISSUER}`;

const feed = (provider: PinnedFeedAddress["provider"], role: string, address: string, coins: readonly string[]): PinnedFeedAddress =>
  Object.freeze({ provider, role, address, coins: Object.freeze([...coins]), confirmedByOwner: null });

/**
 * Every main network address a price is read through, for the owner to compare. The collector's own pins
 * (packages/market-reader/src/pins.ts) must be exactly these; a test holds the two lists together.
 */
export const PINNED_FEED_ADDRESSES: readonly PinnedFeedAddress[] = Object.freeze([
  feed("REFLECTOR", "price contract", "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN", [XLM_ID, USDC_ID, "bitcoin:native", "ethereum:native"]),
  feed("REDSTONE", "price contract for Stellar assets", "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF", [XLM_ID, USDC_ID]),
  feed("REDSTONE", "BTC/USD price contract", "CBLEPHLNPTCW3DY2NF5BYCZVECIP2K6YWBA3JDTU3HMQV6AKXB5GKTXA", ["bitcoin:native"]),
  feed("REDSTONE", "ETH/USD price contract", "CBC3S2VH7CM3DLGC62QXM4UD4YKCQULRLENAEEO7ZZ6U4OMZIQ5B777O", ["ethereum:native"]),
  feed("REDSTONE", "adapter behind BTC and ETH", "CA526Y2NQWGWVVQ7RFFPGAZMU66PSYJ3UC2MTVAV4ZU7OM5BOPHDXUSG", ["bitcoin:native", "ethereum:native"]),
  feed("CHAINLINK", "proxy", "CDQBHEUGLDHMSUHG4IH33RJBUTMNCZOT4JIAQR4WZFRDZW6DR6S32ZLZ", [XLM_ID, USDC_ID]),
  feed("CHAINLINK", "cache behind the proxy", "CAAFKBE6AMTERARISMMT4TCC4UGNO35XCKQNC5XVLL5WY5GRWXH6AMIO", [XLM_ID, USDC_ID]),
  feed("CHAINLINK", "XLM/USD feed id", "017be2f55a000332000000000000000000000000000000000000000000000000", [XLM_ID]),
  feed("CHAINLINK", "USDC/USD feed id", "01a80ff216000332000000000000000000000000000000000000000000000000", [USDC_ID]),
]);

export type CoinLookupResult =
  | { readonly status: "FOUND"; readonly coin: KnownCoin; readonly matchedBy: "ADDRESS" | "NAME"; readonly copyWarning: boolean }
  | { readonly status: "AMBIGUOUS"; readonly coins: readonly KnownCoin[] }
  | { readonly status: "UNKNOWN" };

/** Only printable ASCII (space and 0x21..0x7e). Rejects hidden, control, bidi, and look-alike Unicode letters. */
const PLAIN_ASCII = /^[\x20-\x7E]+$/;
const FULL_CLASSIC_ASSET = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/;
const FULL_CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const FULL_G_ADDRESS = /^G[A-Z2-7]{55}$/;

export function knownCoinById(id: string): KnownCoin | null {
  return KNOWN_COINS.find((c) => c.id === id) ?? null;
}

/**
 * Matches user input against the reviewed directory.
 * - `CODE:G...` or `C...` must match the WHOLE code and issuer/contract address. Never prefix or suffix.
 * - A bare code/name must be plain ASCII and match an exact reviewed entry. No near matches, no Cyrillic lookalikes,
 *   no hidden characters.
 * - A bare code/name for an issued Stellar asset sets `copyWarning: true` because another issuer may share the ticker.
 */
export function findKnownCoin(raw: string, directory: readonly KnownCoin[] = KNOWN_COINS): CoinLookupResult {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 80) return { status: "UNKNOWN" };
  if (!PLAIN_ASCII.test(raw)) return { status: "UNKNOWN" };
  const input = raw.trim();
  if (input.length === 0) return { status: "UNKNOWN" };

  const classic = FULL_CLASSIC_ASSET.exec(input);
  if (classic) {
    const [, code, issuer] = classic;
    const found = directory.find((c) => c.chain === "STELLAR" && c.code === code && c.issuer === issuer);
    return found ? { status: "FOUND", coin: found, matchedBy: "ADDRESS", copyWarning: false } : { status: "UNKNOWN" };
  }
  if (FULL_CONTRACT_ID.test(input)) {
    const found = directory.find((c) => c.contract === input);
    return found ? { status: "FOUND", coin: found, matchedBy: "ADDRESS", copyWarning: false } : { status: "UNKNOWN" };
  }
  if (FULL_G_ADDRESS.test(input)) {
    const found = directory.find((c) => c.issuer === input);
    return found ? { status: "FOUND", coin: found, matchedBy: "ADDRESS", copyWarning: false } : { status: "UNKNOWN" };
  }

  const folded = input.toLowerCase();
  const matches = directory.filter((c) => c.code.toLowerCase() === folded || c.names.includes(folded));
  if (matches.length === 0) return { status: "UNKNOWN" };
  if (matches.length > 1) return { status: "AMBIGUOUS", coins: matches };
  const coin = matches[0]!;
  return { status: "FOUND", coin, matchedBy: "NAME", copyWarning: coin.issuer !== null };
}

export interface TomlCurrencyPair {
  readonly code: string;
  readonly issuer: string;
}

/**
 * Extracts only `code` and `issuer` pairs from `[[CURRENCIES]]` blocks of a `stellar.toml` file.
 * Every other field, description, link, and instruction is ignored and discarded.
 */
export function parseStellarTomlCurrencies(text: string): readonly TomlCurrencyPair[] {
  const out: TomlCurrencyPair[] = [];
  let inCurrency = false;
  let code: string | null = null;
  let issuer: string | null = null;
  const flush = () => {
    if (inCurrency && code && issuer && /^[A-Za-z0-9]{1,12}$/.test(code) && FULL_G_ADDRESS.test(issuer)) {
      out.push({ code, issuer });
    }
    code = null;
    issuer = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      flush();
      inCurrency = line === "[[CURRENCIES]]";
      continue;
    }
    if (!inCurrency) continue;
    const match = /^(code|issuer)\s*=\s*"([^"\r\n]{1,64})"/.exec(line);
    if (!match) continue;
    if (match[1] === "code") code = match[2]!;
    else if (match[1] === "issuer") issuer = match[2]!;
  }
  flush();
  return out;
}

/** Compares a coin's reviewed identity against a parsed stellar.toml currency list. */
export function verifyTomlListing(coin: KnownCoin, tomlText: string): boolean {
  if (!coin.issuer) return false;
  return parseStellarTomlCurrencies(tomlText).some((c) => c.code === coin.code && c.issuer === coin.issuer);
}

/** True when `today` (YYYY-MM-DD) is past the coin's `reviewBy` date. */
export function isCoinReviewStale(coin: KnownCoin, today: string): boolean {
  return today > coin.reviewBy;
}
