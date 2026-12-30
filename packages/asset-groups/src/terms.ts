/** Builds the terms a member proposes, and shows stored terms in words and as fields. */
import { createHash } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import {
  compareAddresses, createAssetMandateParams, decodeAssetParams, describeAssetDiff, describeAssetParams, diffAssetParams, encodeAssetParams,
  type AssetLimitTerms, type AssetMandateParams, type AssetPriceTerms, type DecodedAssetParams,
} from "@sync-stellar/mandate";
import type { AssetTermsDto, ProposeAssetTermsRequest } from "@sync-stellar/schemas";
import { assetOfIndex, assetsOf, ASSET_INDEX, type AssetGroup, type GroupAsset } from "./types.ts";

const UNIT = 10_000_000n;
/** The recommended terms of docs/ASSET_VAULT.md 5.3, with the priced deposit off. */
export const DEFAULT_PRICE = {
  pricedDeposit: false, haircutBps: 200, maxDivergenceBps: 200, minRate: "500000", maxRate: "50000000",
  op: { bps: 200, amountAtoms: String(500n * UNIT) }, member: { bps: 300, amountAtoms: String(750n * UNIT) },
  period: { bps: 500, amountAtoms: String(1000n * UNIT) }, lifeBps: 1500, xlmMinBps: 0, xlmMaxBps: 10_000,
} as const;
export const NO_TERMS_TEXT = "No further written terms.";

const ZERO: AssetLimitTerms = { maxAction: 0n, maxPeriodSpend: 0n, agentBudget: 0n, minLiquidBps: 0, expenseMaxOp: 0n, expenseMaxPeriod: 0n };

export interface ProposalContext {
  readonly group: AssetGroup;
  readonly version: number;
  readonly networkId: string;
  readonly agent: string;
  /** Account addresses of `request.memberIds`. */
  readonly members: readonly string[];
  /** The code each lending pool was observed to run. */
  readonly pools: ReadonlyMap<string, string>;
  readonly now: bigint;
}

export function buildParams(request: ProposeAssetTermsRequest, ctx: ProposalContext): { params: AssetMandateParams; termsHash: string; text: string } {
  const { group } = ctx;
  const allowed = assetsOf(group.mode);
  const limitsOf = (asset: GroupAsset): AssetLimitTerms => {
    const l = request.limits[asset];
    if (!l) return ZERO;
    if (!allowed.includes(asset)) throw new Refusal("ASSET_MISMATCH", { field: "asset" });
    return {
      maxAction: BigInt(l.maxActionAtoms), maxPeriodSpend: BigInt(l.maxPeriodSpendAtoms), agentBudget: BigInt(l.agentBudgetAtoms),
      minLiquidBps: l.minLiquidBps, expenseMaxOp: BigInt(l.expenseMaxOpAtoms), expenseMaxPeriod: BigInt(l.expenseMaxPeriodAtoms),
    };
  };
  if (request.price && group.mode !== "MIXED") throw new Refusal("REQUEST_INVALID", { field: "price" });
  const price = group.mode === "MIXED" ? request.price ?? DEFAULT_PRICE : null;
  if (price?.pricedDeposit && !group.pricedAllowed) throw new Refusal("TERMS_MISMATCH", { field: "allowPriced" });
  const priceTerms: AssetPriceTerms[] = price ? [{
    reflectorMaxAge: 600n, xlmMaxAge: 14_400n, usdcMaxAge: 90_000n, maxDivergenceBps: price.maxDivergenceBps, haircutBps: price.haircutBps,
    minRate: BigInt(price.minRate), maxRate: BigInt(price.maxRate), pricedDeposit: price.pricedDeposit,
    op: { bps: price.op.bps, amount: BigInt(price.op.amountAtoms) }, member: { bps: price.member.bps, amount: BigInt(price.member.amountAtoms) },
    period: { bps: price.period.bps, amount: BigInt(price.period.amountAtoms) }, lifeBps: price.lifeBps, xlmMinBps: price.xlmMinBps, xlmMaxBps: price.xlmMaxBps,
  }] : [];
  const pools = request.pools.map((p) => {
    if (!allowed.includes(p.asset)) throw new Refusal("ASSET_MISMATCH", { field: "asset" });
    const wasmHash = ctx.pools.get(p.pool);
    if (!wasmHash) throw new Refusal("REQUEST_INVALID", { field: "pool" });
    return { pool: p.pool, asset: ASSET_INDEX[p.asset], wasmHash, maxExposureBps: p.maxExposureBps };
  }).sort((a, b) => compareAddresses(a.pool, b.pool) || a.asset - b.asset);
  // Only a client that knows the mandate's address can check this before the contract does.
  if (request.expensePayee === group.addresses.mandate || pools.some((p) => p.pool === group.addresses.mandate)) {
    throw new Refusal("REQUEST_INVALID", { field: request.expensePayee === group.addresses.mandate ? "expensePayee" : "pool" });
  }
  // The vault's first slot holds the euro in a euro group, and the dollar otherwise. All three are read, so that limits
  // for a coin the group does not hold are refused.
  const [usdcLimits, xlmLimits, eurcLimits] = [limitsOf("USDC"), limitsOf("XLM"), limitsOf("EURC")];
  const members = [...new Set(ctx.members)].sort(compareAddresses);
  if (members.length !== request.memberIds.length) throw new Refusal("MEMBER_DUPLICATE");
  const text = request.termsText ?? NO_TERMS_TEXT;
  const termsHash = createHash("sha256").update(text).digest("hex");
  const agentDays = request.agentExpiresDays ?? request.expiresDays;
  if (agentDays > request.expiresDays) throw new Refusal("REQUEST_INVALID", { field: "agentExpiresDays" });
  const day = 86_400n;
  const expiresAt = ctx.now + BigInt(request.expiresDays) * day;
  const params = createAssetMandateParams({
    version: ctx.version, groupId: group.chainGroupId, networkId: ctx.networkId, vault: group.addresses.vault,
    authority: group.addresses.authority, mode: group.mode, usdc: group.usdc, xlm: group.xlm, members,
    assets: [group.mode === "EURC_ONLY" ? eurcLimits : usdcLimits, xlmLimits], pools, price: priceTerms, expensePayee: request.expensePayee ? [request.expensePayee] : [],
    periodSecs: BigInt(request.periodSeconds), agent: ctx.agent, agentExpiresAt: ctx.now + BigInt(agentDays) * day,
    approvalDeadline: ctx.now + BigInt(request.approvalDays) * day, expiresAt, termsHash,
  });
  return { params, termsHash, text };
}

/** The XDR to store and sign, decoded again so that nothing is described that was not encoded. */
export function sealParams(params: AssetMandateParams): DecodedAssetParams {
  return decodeAssetParams(encodeAssetParams(params).xdrHex);
}

const limitsDto = (l: AssetLimitTerms) => ({
  maxActionAtoms: String(l.maxAction), maxPeriodSpendAtoms: String(l.maxPeriodSpend), agentBudgetAtoms: String(l.agentBudget),
  minLiquidBps: l.minLiquidBps, expenseMaxOpAtoms: String(l.expenseMaxOp), expenseMaxPeriodAtoms: String(l.expenseMaxPeriod),
});
const capDto = (c: { bps: number; amount: bigint }) => ({ bps: c.bps, amountAtoms: String(c.amount) });
/** A time the chain holds may be past the last date there is: it is then described as that last date. */
const iso = (secs: bigint) => new Date(Math.min(Number(secs), 253_402_300_799) * 1000).toISOString();

export function termsDto(terms: DecodedAssetParams, extra: {
  active: DecodedAssetParams | null; approved: ReadonlySet<string>; users: ReadonlyMap<string, string>; text: string | null; now: bigint;
}): AssetTermsDto {
  const p = terms.params;
  const price = p.price[0];
  return {
    hash: terms.hash, paramsXdr: terms.xdrHex, version: p.version, mode: p.mode,
    members: p.members.map((address) => ({ address, userId: extra.users.get(address) ?? null, approved: extra.approved.has(address) })),
    limits: p.mode === "EURC_ONLY"
      ? { USDC: limitsDto(ZERO), XLM: limitsDto(p.assets[1]), EURC: limitsDto(p.assets[0]) }
      : { USDC: limitsDto(p.assets[0]), XLM: limitsDto(p.assets[1]) },
    pools: p.pools.map((r) => ({ pool: r.pool, asset: assetOfIndex(p.mode, r.asset), maxExposureBps: r.maxExposureBps, wasmHash: r.wasmHash })),
    expensePayee: p.expensePayee[0] ?? null,
    price: price ? {
      pricedDeposit: price.pricedDeposit, haircutBps: price.haircutBps, maxDivergenceBps: price.maxDivergenceBps,
      minRate: String(price.minRate), maxRate: String(price.maxRate), op: capDto(price.op), member: capDto(price.member), period: capDto(price.period),
      lifeBps: price.lifeBps, xlmMinBps: price.xlmMinBps, xlmMaxBps: price.xlmMaxBps,
    } : null,
    periodSeconds: Number(p.periodSecs), agent: p.agent, approvalDeadline: iso(p.approvalDeadline), expiresAt: iso(p.expiresAt),
    agentExpiresAt: iso(p.agentExpiresAt), termsText: extra.text,
    summary: describeAssetParams(terms, { now: extra.now }),
    changes: extra.active && extra.active.hash !== terms.hash ? describeAssetDiff(diffAssetParams(extra.active, terms)) : null,
  };
}
