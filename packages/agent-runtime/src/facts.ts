/**
 * Everything a run may know, read once and validated. Strict objects mean nothing outside these fields can enter a
 * run, and integers wider than 2^53 are accepted as bigint or canonical decimal strings so a record replays from JSON.
 */
import { RateQuoteSchema } from "@sync-stellar/intelligence";
import { ORACLE_CODES } from "@sync-stellar/kernel";
import { z } from "zod";

const INTEGER = /^(0|-?[1-9][0-9]{0,38})$/;
const revive = (value: unknown): unknown => (typeof value === "string" && INTEGER.test(value) ? BigInt(value) : value);
const big = z.preprocess(revive, z.bigint().min(0n).max((1n << 127n) - 1n));
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const count = z.number().int().min(0).max(0xffffffff);

const mandate = z.strictObject({
  hash: hex32, epoch: count, paused: z.boolean(), agentRevoked: z.boolean(),
  /** The kernel trusts these only if they hash to `params.termsHash`. */
  terms: z.strictObject({
    schema: z.literal(1), objective: z.string().max(4_000), horizonDays: count, maxExitDays: count,
    assets: z.array(z.string().max(100)).max(64), protocols: z.array(z.string().max(100)).max(64),
    sourceMessageIds: z.array(z.string().max(100)).max(1_000),
  }).exactOptional(),
  params: z.strictObject({
    version: count, groupId: hex32, networkId: hex32, vault: address, authority: address, asset: address,
    members: z.array(address).max(64),
    pools: z.array(z.strictObject({ pool: address, wasmHash: hex32, maxExposureBps: count })).max(16),
    debt: z.strictObject({ asset: address, maxDebt: big, minHealthBps: count }).nullable(),
    minLiquidBps: count, maxAction: big, maxPeriodSpend: big, periodSecs: big, agentBudget: big, agent: address,
    agentExpiresAt: big, oracleMaxAge: big, oracleMaxDevBps: count, approvalDeadline: big, expiresAt: big,
    termsHash: hex32,
  }),
});

const lease = z.strictObject({
  id: big, parent: big.nullable(), depth: count, holder: address, mandateHash: hex32, epoch: count, actions: count,
  pools: z.array(address).max(16), maxAction: big, budget: big, reserved: big, spent: big, expiresAt: big,
  revoked: z.boolean(),
});

const vault = z.strictObject({
  networkId: hex32, vault: address, idle: big,
  positions: z.array(z.strictObject({ pool: address, value: big })).max(64),
  debt: big, healthBps: count.nullable(), pendingExitClaims: big, periodSpent: big,
  usedNonces: z.array(hex32).max(1_000),
  outstanding: z.array(z.strictObject({ nonce: hex32, leaseId: big, pool: address, amount: big })).max(64),
});

const snapshot = z.strictObject({
  hash: hex32, networkId: hex32, ledgerFrom: count, ledgerTo: count, expiresAt: big,
  oracle: z.strictObject({ code: z.enum(ORACLE_CODES), maxAge: big, maxDevBps: count, oldestFeedTime: big.nullable() }),
  pools: z.array(z.strictObject({ pool: address, wasmHash: hex32, kind: z.enum(["POOL", "VENUE"]).exactOptional(),
    open: z.boolean().exactOptional(),
    term: z.strictObject({ maturity: big, exitableValue: big, observedAt: big }).exactOptional(),
  })).max(64),
});

const RATE_INTEGERS = ["rateWad", "incentiveAprWad", "returnToMaturityWad", "basisSecs", "maturity", "periodSecs"];
function reviveQuote(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, RATE_INTEGERS.includes(k) ? revive(v) : k === "compounding" ? reviveQuote(v) : v]));
}

const market = z.strictObject({
  snapshot,
  rates: z.array(z.strictObject({ pool: address, quote: z.preprocess(reviveQuote, RateQuoteSchema) })).max(32),
});

/** Written by group members. Data only: nothing in it is ever read as configuration. */
const message = z.strictObject({ seq: z.string().max(20), actor: z.string().max(100), text: z.string().max(4_000) });

export const FactsSchema = z.strictObject({
  mandate, vault, lease: z.array(lease).max(3), market, messages: z.array(message).max(100),
});
export type FactsInput = z.input<typeof FactsSchema>;
export type Facts = z.infer<typeof FactsSchema>;
