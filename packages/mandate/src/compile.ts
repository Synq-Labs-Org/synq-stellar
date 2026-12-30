import { z } from "zod";
import { Refusal } from "@sync-stellar/domain";
import { compareAddresses } from "./address.ts";
import { detectConflicts, type Conflict } from "./conflicts.ts";
import type { ConfirmedPreferences } from "./extract.ts";
import { encodeParams, type MandateParams } from "./params.ts";
import { addressSchema, contractSchema, DEBT_FIELDS, FIELD_NAMES, parsePreferences, type FieldName, type FieldValue } from "./preferences.ts";
import { approvalSummary } from "./summary.ts";
import { termsHash, type MandateTerms } from "./terms.ts";

export const MAX_MEMBERS = 16;

export interface MandateMember { readonly userId: string; readonly address: string }

/** A pool as observed on chain by the registry, never as a member or model named it. */
export interface PoolIdentity { readonly protocol: string; readonly pool: string; readonly wasmHash: string; readonly asset: string }

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const unix = z.bigint().min(1n).max((1n << 64n) - 1n);

const contextSchema = z.strictObject({
  version: z.number().int().min(1).max(0xffffffff),
  groupId: hex32,
  networkId: hex32,
  vault: contractSchema,
  authority: contractSchema,
  asset: contractSchema,
  agent: addressSchema,
  agentExpiresAt: unix,
  approvalDeadline: unix,
  expiresAt: unix,
  /** Ledger close time of a recent ledger. */
  now: unix,
});
export type CompileContext = z.infer<typeof contextSchema>;

export interface CompileInput {
  readonly members: readonly MandateMember[];
  readonly confirmed: readonly ConfirmedPreferences[];
  readonly pools: readonly PoolIdentity[];
  readonly context: CompileContext;
}

export type CompilerConflict = Conflict
  | { readonly type: "ASSET_NOT_ALLOWED"; readonly field: "assets"; readonly members: readonly string[] }
  | { readonly type: "PROTOCOL_NOT_OBSERVED"; readonly field: "protocols"; readonly protocol: string; readonly members: readonly string[] };

export type CompileResult =
  | { readonly ok: false; readonly conflicts: readonly CompilerConflict[] }
  | { readonly ok: true; readonly params: MandateParams; readonly terms: MandateTerms; readonly xdrHex: string;
      readonly hash: string; readonly summary: string };

const poolSchema = z.strictObject({ protocol: z.string(), pool: contractSchema, wasmHash: hex32, asset: contractSchema });

export function compileMandate(input: CompileInput): CompileResult {
  const context = contextSchema.safeParse(input.context);
  if (!context.success) throw new Refusal("CONTEXT_INVALID", { field: String(context.error.issues[0]?.path[0] ?? "") });
  const c = context.data;
  if (c.approvalDeadline <= c.now || c.agentExpiresAt <= c.now || c.expiresAt <= c.now) throw new Refusal("DEADLINE_NOT_IN_FUTURE");

  const { members } = input;
  if (members.length < 1 || members.length > MAX_MEMBERS) throw new Refusal("MEMBER_COUNT_INVALID");
  if (members.some((m) => !addressSchema.safeParse(m.address).success)) throw new Refusal("MEMBER_ADDRESS_INVALID");
  if (new Set(members.map((m) => m.userId)).size !== members.length || new Set(members.map((m) => m.address)).size !== members.length) {
    throw new Refusal("MEMBER_DUPLICATE");
  }
  if (members.some((m) => m.address === c.agent)) throw new Refusal("AGENT_IS_MEMBER");

  const confirmed = input.confirmed.map((entry) => ({ ...entry, preferences: parsePreferences(entry.preferences) }));
  const userIds = members.map((m) => m.userId);
  const conflicts: CompilerConflict[] = detectConflicts(userIds, confirmed);
  if (conflicts.length) return { ok: false, conflicts };

  // Unanimous from here on, so any member's values are everyone's.
  const agreed = confirmed[0]!.preferences;
  const value = <N extends FieldName>(name: N): FieldValue<N> => {
    const entry = agreed[name];
    if (entry.status !== "set") throw new Refusal("PREFERENCE_UNRESOLVED", { field: name });
    return entry.value as FieldValue<N>;
  };
  const everyone = [...userIds].sort();

  const observed = input.pools.map((p) => poolSchema.parse(p));
  if (new Set(observed.map((p) => p.pool)).size !== observed.length) throw new Refusal("POOL_DUPLICATE");
  if (!value("assets").includes(c.asset)) conflicts.push({ type: "ASSET_NOT_ALLOWED", field: "assets", members: everyone });
  const protocols = [...value("protocols")].sort();
  const usable = observed.filter((p) => p.asset === c.asset && protocols.includes(p.protocol));
  for (const protocol of protocols) {
    if (!usable.some((p) => p.protocol === protocol)) conflicts.push({ type: "PROTOCOL_NOT_OBSERVED", field: "protocols", protocol, members: everyone });
  }
  if (conflicts.length) return { ok: false, conflicts };

  const borrowing = value("borrowingAllowed");
  const citedFields = FIELD_NAMES.filter((n) => borrowing || !(DEBT_FIELDS as readonly FieldName[]).includes(n));
  const terms: MandateTerms = {
    schema: 1,
    objective: value("objective"),
    horizonDays: value("horizonDays"),
    maxExitDays: value("maxExitDays"),
    assets: [...value("assets")].sort(),
    protocols,
    sourceMessageIds: [...new Set(confirmed.flatMap((p) => citedFields.flatMap((n) => p.preferences[n].sourceMessageIds)))].sort(),
  };

  const params: MandateParams = {
    version: c.version,
    groupId: c.groupId,
    networkId: c.networkId,
    vault: c.vault,
    authority: c.authority,
    asset: c.asset,
    members: members.map((m) => m.address).sort(compareAddresses),
    pools: usable.sort((a, b) => compareAddresses(a.pool, b.pool))
      .map((p) => ({ pool: p.pool, wasmHash: p.wasmHash, maxExposureBps: value("maxPoolExposureBps") })),
    debt: borrowing
      ? { asset: value("debtAsset"), maxDebt: BigInt(value("debtCapAtoms")), minHealthBps: value("minHealthBps") }
      : null,
    minLiquidBps: value("minLiquidBps"),
    maxAction: BigInt(value("maxActionAtoms")),
    maxPeriodSpend: BigInt(value("maxTurnoverAtoms")),
    periodSecs: BigInt(value("turnoverPeriodSeconds")),
    agentBudget: BigInt(value("maxCostAtoms")),
    agent: c.agent,
    agentExpiresAt: c.agentExpiresAt,
    oracleMaxAge: BigInt(value("oracleMaxAgeSeconds")),
    oracleMaxDevBps: value("oracleMaxDeviationBps"),
    approvalDeadline: c.approvalDeadline,
    expiresAt: c.expiresAt,
    termsHash: termsHash(terms),
  };
  return { ok: true, params, terms, ...encodeParams(params), summary: approvalSummary(params) };
}
