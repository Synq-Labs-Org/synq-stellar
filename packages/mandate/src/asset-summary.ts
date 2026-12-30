/**
 * Plain-language description of the new asset-mandate terms for the approval screen. It is built only from the
 * decoded object returned by `decodeAssetParams`, and re-encodes that object first to prove the description, the
 * hash and the signed bytes are the same terms. Every field is described, including fields that are off or empty.
 */
import { formatAtoms, Refusal, USDC_STELLAR_DECIMALS } from "@sync-stellar/domain";
import { REVIEWED_COINS } from "@sync-stellar/schemas/coins";
import {
  allowsAsset, decodeAssetParams, encodeAssetParams, type AssetIndex, type AssetMode, type AssetMandateParams, type AssetPriceTerms,
  type DecodedAssetParams,
} from "./asset-params.ts";

/** The first coin slot (the contract's `usdc`) holds euros in a euro group. */
const assetName = (mode: AssetMode, asset: AssetIndex): string => (asset === 1 ? "XLM" : mode === "EURC_ONLY" ? "EURC" : "USDC");
const pct = (bps: number | bigint): string => {
  const value = typeof bps === "bigint" ? bps : BigInt(bps);
  return `${formatAtoms(value, 2)}% (${value} bps)`;
};
const atoms = (value: bigint, name: string): string =>
  `${formatAtoms(value, USDC_STELLAR_DECIMALS)} ${name} (${value} atoms at ${USDC_STELLAR_DECIMALS} decimals)`;
const plainAtoms = (value: bigint): string => `${formatAtoms(value, USDC_STELLAR_DECIMALS)} (${value} atoms)`;
const rate = (value: bigint): string => `${formatAtoms(value, 7)} USDC per XLM (${value} at 1e7)`;
function time(seconds: bigint): string {
  const date = new Date(Number(seconds) * 1000);
  return Number.isNaN(date.getTime()) ? `Unix time ${seconds}` : `${date.toISOString()} (Unix ${seconds})`;
}
function duration(seconds: bigint): string {
  if (seconds % 86_400n === 0n) return `${seconds / 86_400n} day(s)`;
  if (seconds % 3_600n === 0n) return `${seconds / 3_600n} hour(s)`;
  return `${seconds} seconds`;
}

/**
 * What members are shown for the price risk of a priced deposit (docs/ASSET_VAULT.md section 5.3), in bps of each
 * existing member's part. `usedPpm` is what the vault has already used over its life; an approval screen shows 0.
 */
export function lossBounds(terms: AssetMandateParams, now: bigint, usedPpm = 0n): { periodBps: bigint; lifeBps: bigint } {
  const price = terms.price[0];
  if (!price || !price.pricedDeposit) return { periodBps: 0n, lifeBps: 0n };
  const periods = terms.expiresAt > now ? (terms.expiresAt - now + terms.periodSecs - 1n) / terms.periodSecs : 0n;
  const left = BigInt(price.lifeBps) * 100n - usedPpm;
  const life = left > 0n ? (left + 99n) / 100n : 0n;
  const period = BigInt(price.period.bps) < life ? BigInt(price.period.bps) : life;
  const lifeLimited = BigInt(price.period.bps) * periods < life ? BigInt(price.period.bps) * periods : life;
  return { periodBps: period, lifeBps: lifeLimited };
}

function priceLines(price: AssetPriceTerms, terms: AssetMandateParams, now: bigint): string[] {
  const lines = [
    `Priced one-asset deposit: ${price.pricedDeposit ? "ON (members opted in; also needs the deployment flag and the member's signed allow_priced)" : "OFF (default; no one-asset deposit is priced)"}`,
    "  Price sources: Reflector and Chainlink together, never one alone; code hashes pinned in the vault config.",
    `  Maximum price age: Reflector ${price.reflectorMaxAge}s (limit 600s), Chainlink XLM ${price.xlmMaxAge}s (limit 14400s), Chainlink USDC ${price.usdcMaxAge}s (limit 90000s)`,
    `  Maximum disagreement between the two sources: ${pct(price.maxDivergenceBps)}`,
    `  Haircut around the price band: ${pct(price.haircutBps)}; entrants are valued at the low edge and holdings at the high edge`,
    `  Accepted price range: ${rate(price.minRate)} to ${rate(price.maxRate)}`,
    `  Priced deposit caps (each cap has a share of holdings and an absolute amount, both must hold):`,
    `    Per operation: ${pct(price.op.bps)} of holdings, at most ${plainAtoms(price.op.amount)}`,
    `    Per member in the period: ${pct(price.member.bps)}, at most ${plainAtoms(price.member.amount)}`,
    `    Per period (${duration(terms.periodSecs)}): ${pct(price.period.bps)}, at most ${plainAtoms(price.period.amount)}`,
    `    Over the whole life of the vault (never reset by a new version): ${pct(price.lifeBps)}`,
    `  XLM share of holdings after a priced deposit: at least ${pct(price.xlmMinBps)}, at most ${pct(price.xlmMaxBps)} (refused only when the deposit moves it further out)`,
  ];
  if (price.pricedDeposit) {
    const bound = lossBounds(terms, now);
    lines.push(
      `  If a price is wrong, people adding one asset can take from those already in at most ${pct(bound.periodBps)} of each member's part in any ${duration(terms.periodSecs)}, and at most ${pct(bound.lifeBps)} from now until these terms end.`,
      "  No amount of USDC is shown for these bounds; any amount shown for a MIXED group is at this price.",
    );
  }
  return lines;
}

function assetLines(terms: AssetMandateParams, asset: AssetIndex, lines: string[]): void {
  const name = assetName(terms.mode, asset);
  if (!allowsAsset(terms.mode, asset)) {
    lines.push(`${name}: not accepted in this mode; all terms for it are zero and no pool may hold it`);
    return;
  }
  const t = terms.assets[asset];
  const pools = terms.pools.filter((p) => p.asset === asset);
  lines.push(
    `${name} terms:`,
    `  Largest single action: ${atoms(t.maxAction, name)}`,
    `  Agent lifetime budget: ${atoms(t.agentBudget, name)}`,
    `  Agent spend limit: ${atoms(t.maxPeriodSpend, name)} per ${duration(terms.periodSecs)} (${terms.periodSecs} seconds)`,
    `  Cash kept liquid after agent actions: at least ${pct(t.minLiquidBps)} of holdings plus the queued exits' part`,
    `  Expense limit per operation: ${atoms(t.expenseMaxOp, name)}`,
    `  Expense limit per period: ${atoms(t.expenseMaxPeriod, name)}`,
    pools.length === 0
      ? `  Allowed pools (each keyed by pool and ${name}): none`
      : `  Allowed pools (${pools.length}, each keyed by pool and ${name}):`,
    ...pools.map((p) => `    - pool ${p.pool} (code ${p.wasmHash}), at most ${pct(p.maxExposureBps)} of ${name} holdings`),
    ...(name === "EURC" && pools.length === 0 ? ["  Nothing is lent: these rules name no lending pool, so the euros stay as cash in the vault."] : []),
  );
}

/**
 * Describes every term of a decoded mandate. Refuses unless the decoded object re-encodes to the exact bytes and
 * hash it carries, so the screen can only show the object that is hashed.
 */
export function describeAssetParams(decoded: DecodedAssetParams, options: { readonly now?: bigint } = {}): string {
  const encoded = encodeAssetParams(decoded.params);
  if (encoded.xdrHex !== decoded.xdrHex || encoded.hash !== decoded.hash) {
    throw new Refusal("ASSET_PARAMS_NOT_CANONICAL", { reason: "decoded object does not match its bytes" });
  }
  const p = decoded.params;
  const now = options.now ?? p.approvalDeadline;
  const lines: string[] = [
    `Asset mandate terms (schema ${p.schema}), version ${p.version}`,
    `Terms hash (sha256 of the terms' XDR bytes): ${decoded.hash}`,
    `Group ID: ${p.groupId}`,
    `Network ID: ${p.networkId}`,
    `Vault: ${p.vault}`,
    `Authority contract: ${p.authority}`,
    `Mode: ${p.mode}`,
    p.mode === "EURC_ONLY"
      ? `  Accepts euros only: the EURC coin. Accounting unit is EURC atoms (7 decimals); no price is ever read. A euro is never counted as a dollar. ${REVIEWED_COINS.EURC.issuerName} can freeze this coin.`
      : p.mode === "USDC_ONLY"
      ? "  Accepts USDC only; accounting unit is USDC atoms (7 decimals); no price is ever read."
      : p.mode === "XLM_ONLY"
        ? "  Accepts native XLM through its SAC only; accounting unit is XLM stroops (7 decimals); no price is ever read."
        : "  Accepts USDC and XLM; accounting unit is USDC atoms (7 decimals); reads a price only for a priced one-asset deposit while it is ON below.",
    p.mode === "EURC_ONLY"
      ? `EURC token contract (the contract's own field for it is named usdc): ${p.usdc}`
      : `USDC token contract: ${p.usdc}`,
    `XLM token contract: ${p.xlm}`,
    `Members (${p.members.length}), each must approve; any other holder must also approve or wait out the 7-day outside-holder wait:`,
    ...p.members.map((m) => `  - ${m}`),
    `Agent: ${p.agent}`,
    `Agent authority ends: ${time(p.agentExpiresAt)}`,
    `Approval deadline: ${time(p.approvalDeadline)}`,
    `Mandate ends (expires): ${time(p.expiresAt)}`,
    `Period length for spend and expense windows: ${p.periodSecs} seconds (${duration(p.periodSecs)}); at least 86400 seconds`,
    p.expensePayee.length === 0
      ? "Expense payee: none — the agent has no expense action; no group money can be paid as an expense"
      : `Expense payee: ${p.expensePayee[0]} — fixed by these terms; the agent can never choose another recipient for an expense`,
  ];
  assetLines(p, 0, lines);
  assetLines(p, 1, lines);
  if (p.price.length === 0) {
    lines.push(
      "Price terms: none (a one-asset mode never reads a price)",
      "Priced one-asset deposit: OFF (default; not available in this mode; no price is read)",
    );
  } else {
    lines.push("Price terms (MIXED):", ...priceLines(p.price[0]!, p, now));
  }
  lines.push(
    "No member's personal wallet is a source of group spending; the agent can only supply, withdraw or pay the fixed expense payee within these terms.",
    `Off-chain terms reference hash supplied with these terms: ${p.termsHash}`,
  );
  return lines.join("\n");
}

/** Convenience: decode the canonical bytes, then describe that same decoded object. */
export function describeAssetParamsXdr(xdrHex: string, options: { readonly now?: bigint } = {}): string {
  return describeAssetParams(decodeAssetParams(xdrHex), options);
}
