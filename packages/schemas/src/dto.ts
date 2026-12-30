import { z } from "zod";
import {
  addressSchema, atomsSchema, base64UrlSchema, evidenceLevelSchema, isPlainLine, isPlainText, hex32Schema, ledgerSchema, qualitySchema, timestampSchema,
  lastMessageSchema, transactionSchema, transactionStateSchema, uuidSchema, type Transaction,
} from "./common.ts";
import { positiveMoneySchema } from "./money.ts";
import { inviteTokenSchema, usernameInputSchema } from "./people.ts";

export const emptySchema = z.strictObject({});

// Identity
const displayName = z.string().trim().min(1).max(60).refine(isPlainLine, "control characters");
export const challengeRequestSchema = z.discriminatedUnion("purpose", [
  z.strictObject({
    purpose: z.literal("REGISTER"), displayName,
    /** Held for this ceremony. Absent only for clients from before usernames. */
    username: usernameInputSchema.optional(),
    /** An invite link's token: after sign-up a contact request goes to its owner. */
    invite: inviteTokenSchema.optional(),
  }),
  z.strictObject({ purpose: z.literal("LOGIN") }),
]);
export const challengeResponseSchema = z.object({
  challengeId: uuidSchema,
  /** WebAuthn PublicKeyCredential creation or request options, JSON form. */
  publicKey: z.record(z.string(), z.unknown()),
  expiresAt: timestampSchema,
});
export const verifyRequestSchema = z.strictObject({
  challengeId: uuidSchema,
  credential: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("REGISTRATION"), credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, attestationObject: base64UrlSchema }),
    z.strictObject({ type: z.literal("ASSERTION"), credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, authenticatorData: base64UrlSchema, signature: base64UrlSchema }),
  ]),
});
/** `username` is null for a member from before usernames. */
export const userSchema = z.object({ id: uuidSchema, displayName: z.string(), username: z.string().nullable().default(null) });
export const sessionResponseSchema = z.object({ user: userSchema, expiresAt: timestampSchema });
export const okSchema = z.object({ ok: z.literal(true) });

/** What still ties a member to a group. Nothing of it moves because of this answer. */
export const STILL_OPEN = ["SHARES", "WITHDRAWAL", "DEPOSIT", "PAYMENT", "SIGNATURE"] as const;
export const REMOVAL_REFUSED = ["ONLY_MAKER", "NOT_IN_RULES", "NAMED_IN_RULES", "HOLDS_SOMETHING"] as const;
/** FIRST: the group has no rules in force yet and cannot start them without this member. */
export const NAMED_IN = ["IN_FORCE", "FIRST"] as const;
export const leaveCheckResponseSchema = z.object({ open: z.array(z.enum(STILL_OPEN)), rulesNameYou: z.enum(NAMED_IN).nullable() });
export type LeaveCheckResponse = z.infer<typeof leaveCheckResponseSchema>;
export const leaveGroupResponseSchema = z.object({ left: z.boolean(), ...leaveCheckResponseSchema.shape });
export type LeaveGroupResponse = z.infer<typeof leaveGroupResponseSchema>;
export const removeMemberResponseSchema = z.object({ removed: z.boolean(), why: z.array(z.enum(REMOVAL_REFUSED)) });
export type RemoveMemberResponse = z.infer<typeof removeMemberResponseSchema>;

// Groups
/** What a group's maker intends it to hold. It gives the group its colour and decides nothing about money. */
export const intendedHoldsSchema = z.enum(["USDC_ONLY", "XLM_ONLY", "MIXED", "EURC_ONLY"]);
/** `holds` is always sent. Optional only so that an answer without it still reads. */
export const groupSchema = z.object({ id: uuidSchema, chainGroupId: hex32Schema, name: z.string(), createdBy: uuidSchema, holds: intendedHoldsSchema.nullable().optional() });
export const memberSchema = z.object({ userId: uuidSchema, displayName: z.string(), role: z.enum(["CREATOR", "MEMBER"]), smartAccount: z.string().nullable(), username: z.string().optional(),
  /** The group knows them by a private address. Sent only when it does, and only to the group's members. */
  private: z.boolean().optional() });
export const createGroupRequestSchema = z.strictObject({ name: z.string().trim().min(1).max(80).refine(isPlainLine, "control characters"), holds: intendedHoldsSchema.optional() });
export const setGroupHoldsRequestSchema = z.strictObject({ holds: intendedHoldsSchema });
/** `lastMessage` is always sent. Optional only so that an answer without it still reads. */
export const listedGroupSchema = groupSchema.extend({
  lastMessage: lastMessageSchema.nullable().optional(),
  /** This group knows the caller by a private address. Sent only when it does; says nothing of anybody else. */
  private: z.boolean().optional(),
});
export const groupListSchema = z.object({ groups: z.array(listedGroupSchema) });
export const groupDetailSchema = z.object({ group: groupSchema, members: z.array(memberSchema) });
export const createInviteRequestSchema = z.strictObject({ ttlSeconds: z.number().int().min(60).max(7 * 24 * 3600).optional() });
export const inviteSchema = z.object({ inviteId: uuidSchema, token: z.string(), expiresAt: timestampSchema });
export const acceptInviteRequestSchema = z.strictObject({ expectedGroupId: uuidSchema.optional() });
export const acceptInviteResponseSchema = z.object({ groupId: uuidSchema });
export const postMessageRequestSchema = z.strictObject({ text: z.string().min(1).max(4000).refine(isPlainText, "control characters") });

// Preferences. Each field is validated against its unit and range by the server's mandate package.
const sources = z.array(z.string().min(1).max(128)).max(64);
export const preferenceFieldSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("set"), value: z.json(), unit: z.string().max(32), sourceMessageIds: sources }),
  z.strictObject({ status: z.literal("unresolved"), reason: z.string().max(200), unit: z.string().max(32), sourceMessageIds: sources }),
]);
export const PREFERENCE_FIELDS = [
  "objective", "horizonDays", "minLiquidBps", "assets", "protocols", "maxPoolExposureBps", "maxActionAtoms", "maxTurnoverAtoms",
  "turnoverPeriodSeconds", "maxCostAtoms", "borrowingAllowed", "debtAsset", "debtCapAtoms", "minHealthBps", "oracleMaxAgeSeconds",
  "oracleMaxDeviationBps", "maxExitDays",
] as const;
export const preferenceRecordSchema = z.object({
  revision: z.number().int().positive(),
  status: z.enum(["CANDIDATE", "CONFIRMED"]),
  confirmedAt: timestampSchema.nullable(),
  extractor: z.object({ kind: z.enum(["model", "rule-based"]), name: z.string() }),
  preferences: z.record(z.string(), preferenceFieldSchema),
});
export const preferencesResponseSchema = z.object({ preference: preferenceRecordSchema.nullable() });
/** Every string an edit carries, keys and nested values included, is held to what a message may hold. */
const plainStrings = (value: unknown): boolean =>
  typeof value === "string" ? isPlainText(value)
  : typeof value !== "object" || value === null ? true
  : Object.entries(value).every(([key, inner]) => isPlainText(key) && plainStrings(inner));
export const confirmPreferencesRequestSchema = z.strictObject({
  revision: z.number().int().positive(),
  edits: z.partialRecord(z.enum(PREFERENCE_FIELDS), preferenceFieldSchema).refine(plainStrings, "control characters").optional(),
});

// Mandates
export const conflictSchema = z.object({
  type: z.enum(["MISSING_CONFIRMATION", "DUPLICATE_CONFIRMATION", "NOT_A_MEMBER", "UNRESOLVED_FIELD", "INCOMPATIBLE_VALUES",
    "INCONSISTENT_LIMITS", "ASSET_NOT_ALLOWED", "PROTOCOL_NOT_OBSERVED"]),
  members: z.array(z.string()),
  field: z.string().optional(),
  fields: z.array(z.string()).optional(),
  protocol: z.string().optional(),
  reason: z.string().optional(),
  values: z.array(z.object({ userId: z.string(), value: z.json() })).optional(),
});
export const mandateParamsSchema = z.object({
  version: z.number().int(), groupId: hex32Schema, networkId: hex32Schema, vault: addressSchema, authority: addressSchema, asset: addressSchema,
  members: z.array(addressSchema),
  pools: z.array(z.object({ pool: addressSchema, wasmHash: hex32Schema, maxExposureBps: z.number().int() })),
  debt: z.object({ asset: addressSchema, maxDebt: atomsSchema, minHealthBps: z.number().int() }).nullable(),
  minLiquidBps: z.number().int(), maxAction: atomsSchema, maxPeriodSpend: atomsSchema, periodSecs: atomsSchema, agentBudget: atomsSchema,
  agent: addressSchema, agentExpiresAt: atomsSchema, oracleMaxAge: atomsSchema, oracleMaxDevBps: z.number().int(),
  approvalDeadline: atomsSchema, expiresAt: atomsSchema, termsHash: hex32Schema,
});
export const MANDATE_STATES = ["DRAFT", "PROPOSED", "AWAITING_APPROVAL", "APPROVED", "ACTIVE", "REJECTED", "EXPIRED", "SUPERSEDED", "PAUSED"] as const;
export const mandateSchema = z.object({
  /** The mandate hash. */
  id: hex32Schema,
  groupId: uuidSchema,
  version: z.number().int().positive(),
  state: z.enum(MANDATE_STATES),
  summary: z.string(),
  params: mandateParamsSchema,
  terms: z.object({
    schema: z.literal(1), objective: z.string(), horizonDays: z.number(), maxExitDays: z.number(),
    assets: z.array(z.string()), protocols: z.array(z.string()), sourceMessageIds: z.array(z.string()),
  }),
  createdAt: timestampSchema,
});
export const mandateListSchema = z.object({ mandates: z.array(mandateSchema) });
export const compileMandateRequestSchema = z.strictObject({
  approvalWindowSeconds: z.number().int().min(300).max(7 * 24 * 3600),
  durationSeconds: z.number().int().min(3600).max(365 * 24 * 3600),
});
export const compileMandateResponseSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("CONFLICTS"), conflicts: z.array(conflictSchema) }),
  z.object({ outcome: z.literal("CANDIDATE"), mandate: mandateSchema }),
]);

// Operations the server prepares and a member signs
/**
 * What a client needs to recompute `signingPayload` itself, so that the server is not the only party vouching for what
 * is signed: decode `unsignedEntry`, compare it with what is shown, and hash it with the network and rule ids.
 */
export const signingAuthorizationSchema = z.object({
  /** SorobanAuthorizationEntry XDR, base64, with a void signature. */
  unsignedEntry: z.string().min(1).max(16384).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  networkPassphrase: z.string().min(1).max(128),
  /** One context rule id per node of the invocation tree, as hashed into the payload. */
  contextRuleIds: z.array(z.number().int().min(0).max(0xffffffff)).min(1).max(16),
});
const requestOptions = {
  rpId: z.string().min(1).max(253),
  allowCredentials: z.array(z.object({ type: z.literal("public-key"), id: base64UrlSchema })).min(1).max(16),
};
export const invocationArgSchema = z.object({ name: z.string(), type: z.enum(["address", "bytes32", "u32", "u64", "i128", "bool", "scval"]), value: z.string().max(8192) });
const invocationNode = { contract: addressSchema, function: z.string(), args: z.array(invocationArgSchema) };
export const invocationSchema = z.object({ ...invocationNode, subInvocations: z.array(z.object(invocationNode)) });
export const OPERATION_KINDS = ["MANDATE_APPROVAL", "PAUSE", "AGENT_REVOKE", "REDEEM_REQUEST", "MANDATE_PROPOSE", "DEPOSIT", "REGISTER_INTENT", "CANCEL_INTENT", "REPAY", "REDEEM_CANCEL", "REDEEM_UNWIND", "REDEEM_IN_KIND"] as const;
export const preparedOperationSchema = z.object({
  operationId: uuidSchema,
  kind: z.enum(OPERATION_KINDS),
  groupId: uuidSchema,
  networkId: hex32Schema,
  invocation: invocationSchema,
  /** Generated by code from the same values as `invocation`. */
  summary: z.string(),
  /** The WebAuthn challenge to sign. */
  signingPayload: base64UrlSchema,
  expiresAt: timestampSchema,
  /** The passkey the payload is bound to: no other can sign it. */
  credentialId: base64UrlSchema.optional(),
  // The server always sends these. A client must refuse to sign without them.
  rpId: requestOptions.rpId.optional(),
  allowCredentials: requestOptions.allowCredentials.optional(),
  authorization: signingAuthorizationSchema.optional(),
});
/** A completed passkey signature is the only signed input the API accepts. No XDR, contract or function is taken. */
export const submitSignatureRequestSchema = z.strictObject({
  credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, authenticatorData: base64UrlSchema, signature: base64UrlSchema,
});
/** What an EARLIER_APPROVAL_APPLIED or EARLIER_APPROVAL_UNCHECKED refusal named: the member has seen that answer. */
export const acknowledgeEarlierRequestSchema = z.strictObject({ earlier: z.string().regex(/^[a-z_]{1,32}\.x?[0-9a-f]{40}$/) });
export const operationResultSchema = z.object({
  operationId: uuidSchema, groupId: uuidSchema, executionId: uuidSchema, transaction: transactionSchema,
});

// The actor's smart account and passkeys
export const PASSKEY_ROLES = ["OWNER", "RECOVERY"] as const;
export const passkeySchema = z.object({
  credentialId: base64UrlSchema, role: z.enum(PASSKEY_ROLES), kind: z.enum(["PLATFORM", "EMULATOR"]),
  /** True when it can sign in and sign: the first passkey, or one with a confirmed on-chain rule. */
  active: z.boolean(),
});
export const accountDeploymentSchema = z.object({
  executionId: uuidSchema, transaction: transactionSchema,
  /** Set only after the confirmed contract was read back with the pinned code. */
  smartAccount: addressSchema.nullable(),
});
export const accountSchema = z.object({
  smartAccount: addressSchema.nullable(),
  passkeys: z.array(passkeySchema),
  deployment: accountDeploymentSchema.nullable(),
});
/** A passkey as the chain has it. */
export const passkeyStateSchema = passkeySchema.extend({
  /** The 65-byte public key, part of what its on-chain rule holds. */
  publicKey: base64UrlSchema,
  /** The id of its on-chain rule. Null while it has none, and then it signs nothing. */
  ruleId: z.number().int().min(0).max(0xffffffff).nullable(),
  /** A confirmed change took its rule away. */
  removed: z.boolean(),
  /** The one this session would be asked to sign with. */
  current: z.boolean(),
  /**
   * Has no rule, and may be given one: a working passkey approved it and it was never removed. With no rule, not removed
   * and not addable, it is not known whether it was removed or never added.
   */
  addable: z.boolean(),
});
/** The last passkey change that was sent, or an unresolved one if any is: how a closed page resumes. */
export const passkeyChangeSchema = z.object({
  operationId: uuidSchema, executionId: uuidSchema, kind: z.enum(["ADD_PASSKEY", "REMOVE_PASSKEY"]),
  /** The passkey added or removed. Null for a change recorded before this was kept. */
  passkeyId: base64UrlSchema.nullable(),
  signerCredentialId: base64UrlSchema,
  transaction: transactionSchema,
  /**
   * Set when the network no longer says what happened to the transaction, its time window has passed, and the outcome was
   * read from the account's rules instead.
   */
  settledFromChain: z.enum(["APPLIED", "NOT_APPLIED"]).nullable(),
  /** Unknown, and its record cannot be read back, so the account's rules cannot settle it: changes stay blocked. */
  cannotSettle: z.boolean(),
});
export const passkeyListSchema = z.object({
  smartAccount: addressSchema.nullable(),
  passkeys: z.array(passkeyStateSchema),
  change: passkeyChangeSchema.nullable(),
});
export const passkeyChallengeRequestSchema = z.strictObject({ role: z.enum(PASSKEY_ROLES) });
export const passkeyVerifyRequestSchema = z.strictObject({
  challengeId: uuidSchema,
  credential: z.strictObject({ type: z.literal("REGISTRATION"), credentialId: base64UrlSchema, clientDataJSON: base64UrlSchema, attestationObject: base64UrlSchema }),
  /**
   * A working passkey of the member approving exactly this registration: its challenge is the SHA-256 of
   * `passkeyAdditionText`. Required while the account has a working passkey, which a session alone cannot produce.
   */
  approval: submitSignatureRequestSchema.optional(),
});
/** What the approving passkey signs, computed by the browser from the passkey it just made and again by the server. */
export const passkeyAdditionText = (challengeId: string, c: { credentialId: string; clientDataJSON: string; attestationObject: string }): string =>
  ["sync-stellar:add-passkey", challengeId, c.credentialId, c.clientDataJSON, c.attestationObject].join("\n");
export const addRecoveryRequestSchema = z.strictObject({ signerCredentialId: base64UrlSchema, addCredentialId: base64UrlSchema });
export const rotationRequestSchema = z.strictObject({
  signerCredentialId: base64UrlSchema, oldCredentialId: base64UrlSchema, replacementCredentialId: base64UrlSchema,
});
export const accountOperationSchema = z.object({
  operationId: uuidSchema,
  kind: z.enum(["ADD_PASSKEY", "REMOVE_PASSKEY"]),
  networkId: hex32Schema,
  contract: addressSchema,
  function: z.enum(["add_context_rule", "remove_context_rule"]),
  /** Generated by code from the same values as the signed entry. */
  summary: z.string(),
  credentialId: base64UrlSchema,
  signingPayload: base64UrlSchema,
  /** PublicKeyCredentialRequestOptions, JSON form. */
  publicKey: z.record(z.string(), z.unknown()),
  expiresAt: timestampSchema,
  ...requestOptions,
  authorization: signingAuthorizationSchema,
});
/** Null when the chain shows the rotation is complete. */
export const rotationStepSchema = z.object({ operation: accountOperationSchema.nullable() });
export const accountOperationResultSchema = z.object({ operationId: uuidSchema, executionId: uuidSchema, transaction: transactionSchema });

// Funding
export const FUNDING_ROUTES = ["NATIVE", "REFERENCED", "CCTP"] as const;
export const createDepositIntentRequestSchema = z.strictObject({
  route: z.enum(FUNDING_ROUTES),
  amountAtoms: atomsSchema,
  /** Optional: the server sets a floor from a fresh quote and refuses a lower figure. */
  minSharesAtoms: atomsSchema.optional(),
  sourceDomain: z.number().int().min(0).max(0xffffffff).optional(),
});
export const depositIntentSchema = z.object({
  intentId: hex32Schema, groupId: uuidSchema, route: z.enum(FUNDING_ROUTES), receiver: z.string(), muxId: z.string().nullable(),
  expectedAtoms: atomsSchema, minSharesAtoms: atomsSchema, feeAtoms: atomsSchema.nullable(), mandateHash: hex32Schema, expiresAt: timestampSchema,
  /** The member's smart account, which is credited. */
  member: addressSchema,
  /** Shares the amount would mint at the quote read for this answer; `minSharesAtoms` is the floor the vault enforces. */
  expectedSharesAtoms: atomsSchema,
});
export const FUNDING_PENDING_STATES = [
  "CREATED", "READY", "SOURCE_SUBMITTED", "SOURCE_CONFIRMED", "ATTESTING", "ATTESTED", "DEST_SUBMITTED", "DEST_CONFIRMED",
] as const;
export const FUNDING_FLAGS = ["QUARANTINED", "FAILED_PRE_BURN", "EXPIRED_POST_BURN", "UNKNOWN"] as const;
const fundingBase = {
  intentId: hex32Schema, groupId: uuidSchema, route: z.enum(FUNDING_ROUTES), flags: z.array(z.enum(FUNDING_FLAGS)),
  sourceTxHash: z.string().nullable(), destinationTxHash: z.string().nullable(), updatedAt: timestampSchema,
  /** Money waits at the deposit receiver and is no longer sent back automatically. */
  recoveryNeedsAttention: z.boolean().optional(),
};
/** `funded` is true only after a confirmed share credit. */
export const fundingStatusSchema = z.discriminatedUnion("funded", [
  z.object({ ...fundingBase, /** True when a fresh quote would mint fewer shares than the intent's minimum. */
    belowMinimum: z.boolean().optional(),
    /** The stored terms, so that the member who made the intent can sign it from any browser. Absent while the vault cannot be read. */
    intent: depositIntentSchema.optional(), funded: z.literal(false), state: z.enum(FUNDING_PENDING_STATES) }),
  z.object({
    ...fundingBase, funded: z.literal(true), state: z.literal("CREDITED"),
    creditedAtoms: atomsSchema, creditedShares: atomsSchema, creditTxHash: hex32Schema, creditLedger: ledgerSchema,
  }),
]);

/** Calls on the source chain, for the member's own EVM wallet. The burn is handed out once. */
const evmCallSchema = z.object({ chainId: z.number().int(), to: z.string(), data: z.string(), value: z.string() });
export const fundingBurnSchema = z.object({ approve: evmCallSchema, burn: evmCallSchema });
export const fundingSourceRequestSchema = z.strictObject({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) });

// The group's own contracts
export const groupDeploymentSchema = z.object({
  /** READY only after all three were read back from the chain with the pinned code. */
  status: z.enum(["NOT_STARTED", "PENDING", "READY"]),
  mandate: addressSchema.nullable(), authority: addressSchema.nullable(), vault: addressSchema.nullable(), asset: addressSchema.nullable(),
  founders: z.array(addressSchema),
  contracts: z.array(z.object({ role: z.enum(["mandate", "authority", "vault"]), address: addressSchema, transaction: transactionSchema.nullable() })),
});
export const activationSchema = z.object({ executionId: uuidSchema, transaction: transactionSchema });

// Agent runs. The record quotes members' messages: it is served to members of the group only.
export const agentRunSchema = z.object({
  runId: uuidSchema, groupId: uuidSchema, createdAt: timestampSchema,
  planner: z.string(),
  verdict: z.enum(["ALLOW", "DENY", "HOLD", "REFUSED"]),
  reasons: z.array(z.string()),
  summary: z.string(),
  executionId: uuidSchema.nullable(),
  record: z.unknown(),
  /** The class of the data the run read; null when it was not recorded. */
  evidence: evidenceLevelSchema.nullable(),
});
export const agentRunListSchema = z.object({ runs: z.array(agentRunSchema) });

// Strategy reads
export const strategiesSchema = z.object({
  evidence: evidenceLevelSchema,
  /** Null here and below: not known. A partial sum is never given. */
  idleAtoms: atomsSchema.nullable(),
  /** The vault's own net asset value: idle plus holdings less debt. */
  totalAtoms: atomsSchema.nullable(),
  /** Owed by the vault, already taken off the total. */
  debtAtoms: atomsSchema.nullable(),
  debts: z.array(z.object({ contract: addressSchema, amountAtoms: atomsSchema, otherAsset: z.boolean() })),
  /** The vault cannot value itself, so normal deposits and withdrawals are refused. */
  withdrawalsBlocked: z.boolean(),
  holdings: z.array(z.object({
    id: z.string(), name: z.string(), contract: addressSchema, kind: z.enum(["FIXED", "VARIABLE", "SPOT", "UNKNOWN"]), valueAtoms: atomsSchema.nullable(),
    priceProblem: z.string().optional(), rateBps: z.number().nonnegative().nullable(), maturity: z.number().int().nullable(), fees: z.null(),
    exitNowAtoms: atomsSchema.nullable(), exitNote: z.string(), receipt: z.object({ symbol: z.string(), decimals: z.number().int() }).nullable(),
    developerLiquidity: z.boolean(),
  })),
  shared: z.array(z.object({ name: z.string(), valueAtoms: atomsSchema, through: z.array(z.string()) })),
  unknownExposureAtoms: atomsSchema.nullable(),
});
export const proposalSchema = z.object({
  runId: z.string(), createdAt: timestampSchema, evidence: evidenceLevelSchema.nullable(), state: transactionStateSchema,
  reasons: z.array(z.string()),
  moves: z.array(z.object({
    action: z.enum(["SUPPLY", "WITHDRAW", "SUPPLY_COLLATERAL", "WITHDRAW_COLLATERAL", "BORROW", "REPAY", "ENTER", "EXIT"]),
    pool: addressSchema, strategy: z.string(), amountAtoms: atomsSchema, developerLiquidity: z.boolean(),
  })),
});
export const proposalResponseSchema = z.object({ proposal: proposalSchema.nullable() });

// Market and vault reads
/** `developerLiquidity`: read from a pool or venue we deployed ourselves. */
const observationBase = { source: z.string(), pair: z.string(), evidence: evidenceLevelSchema, developerLiquidity: z.boolean() };
const rateBase = { id: z.string(), pool: addressSchema, evidence: evidenceLevelSchema, developerLiquidity: z.boolean() };
export const marketRateSchema = z.discriminatedUnion("quality", [
  /** `rateWad`: 1e18 is 100%. A year's rate, except for FIXED_MATURITY, where it is the whole return to maturity. */
  z.object({ ...rateBase, quality: z.literal("OK"), type: z.enum(["APR", "APY", "FIXED_MATURITY"]), rateWad: atomsSchema, ledger: ledgerSchema, observedAt: timestampSchema }),
  z.object({ ...rateBase, quality: z.enum(["MISSING", "STALE", "INVALID", "DIVERGENT"]), reason: z.string() }),
]);
export const marketObservationSchema = z.discriminatedUnion("quality", [
  z.object({ ...observationBase, quality: z.literal("OK"), priceAtoms: atomsSchema, decimals: z.number().int(), ledger: ledgerSchema, observedAt: timestampSchema,
    /** When the source wrote the price, which can be long before `observedAt`, when we read it. Absent if the source gives no time. */
    writtenAt: timestampSchema.optional() }),
  z.object({ ...observationBase, quality: z.enum(["MISSING", "STALE", "INVALID", "DIVERGENT"]), reason: z.string() }),
]);
export const marketSchema = z.object({
  /** `ageSeconds`: since the oldest figure was written by its source, or read, where the source gives no time. */
  groupId: uuidSchema, snapshotId: hex32Schema.nullable(), quality: qualitySchema, ageSeconds: z.number().int().nonnegative().nullable(),
  observations: z.array(marketObservationSchema),
  rates: z.array(marketRateSchema),
});
export const vaultViewSchema = z.object({
  groupId: uuidSchema,
  quality: qualitySchema,
  evidence: evidenceLevelSchema,
  /** Values read from confirmed ledger state. Null when nothing has been read; never zero as a stand-in. */
  confirmed: z.object({
    ledger: ledgerSchema, observedAt: timestampSchema,
    navAtoms: atomsSchema.nullable(), liquidAtoms: atomsSchema, reservedExitAtoms: atomsSchema,
    totalShares: atomsSchema, myShares: atomsSchema, myLockedShares: atomsSchema,
  }).nullable(),
  /** Kept apart from the confirmed values. */
  pending: z.array(transactionSchema),
});
/**
 * Each active member's shares, as the vault's `shares` answers for their account; a member with no account holds none.
 * `totalShares` is null when the vault cannot value itself, or when it changed while the members were being read.
 */
export const vaultSharesSchema = z.object({
  groupId: uuidSchema,
  evidence: evidenceLevelSchema,
  totalShares: atomsSchema.nullable(),
  members: z.array(z.object({ userId: uuidSchema, shares: atomsSchema })),
});
export const redeemRequestSchema = z.strictObject({
  shares: atomsSchema, minOutAtoms: atomsSchema, deadlineSeconds: z.number().int().min(60).max(30 * 24 * 3600),
});

/** A withdrawal as the redemption worker last read it from the vault. `estimatedAtoms` is not a promise; `payoutAtoms` is what was paid. */
export const REDEMPTION_STATES = ["OPEN", "PAID", "CANCELLED", "CLOSED"] as const;
export const REDEMPTION_REASONS = [
  "READY_TO_PAY", "READY_TO_UNWIND", "EXPIRED", "MEMBER_SIGNATURE_NEEDED", "POOL_ILLIQUID", "CASH_HELD_FOR_OTHER_EXITS", "BELOW_MIN_OUT",
  "NOTHING_TO_PAY", "VAULT_UNPRICED", "TRANSACTION_UNRESOLVED", "LAST_ATTEMPT_FAILED",
  "READY_TO_SELL", "SALE_SIGNATURE_NEEDED", "SALE_UNAVAILABLE", "SALE_UNKNOWN",
] as const;
export const redemptionSchema = z.object({
  requestId: z.string(), memberId: uuidSchema.nullable(), mine: z.boolean(), state: z.enum(REDEMPTION_STATES), reason: z.enum(REDEMPTION_REASONS).nullable(),
  estimatedAtoms: atomsSchema.nullable(), setAsideAtoms: atomsSchema.nullable(), payoutAtoms: atomsSchema.nullable(), txHash: hex32Schema.nullable(),
  deadline: timestampSchema, updatedAt: timestampSchema,
  /** The lending pool or venue the member's permission would be for. */
  unwindFrom: addressSchema.nullable(),
});
export const redemptionListSchema = z.object({ redemptions: z.array(redemptionSchema) });

/**
 * Leaving in kind: what a trial run says all of the caller's free shares would get now. A token that is not `movable` cannot
 * be sent to the member: the exit goes through only if they give it up. `refused` is why nothing can be signed.
 */
export const inKindSchema = z.object({
  vault: addressSchema, account: addressSchema, freeShares: atomsSchema, lockedShares: atomsSchema,
  baseAtoms: atomsSchema.nullable(),
  tokens: z.array(z.object({ receipt: addressSchema, symbol: z.string(), decimals: z.number().int().min(0).max(38), amountAtoms: atomsSchema.nullable(), movable: z.boolean() })),
  refused: z.enum(["NO_SHARES", "DEBT", "REFUSED"]).nullable(),
});
/** The least the member accepts of everything. `receipts` and `forfeit` together name every token the vault holds. */
export const redeemInKindRequestSchema = z.strictObject({
  shares: atomsSchema, minBaseAtoms: atomsSchema,
  receipts: z.array(z.strictObject({ receipt: addressSchema, minAtoms: atomsSchema })).max(16),
  forfeit: z.array(addressSchema).max(16),
});

/** Payloads of the money cards in chat. Each reports something already read from a chain. */
export const fundingCardSchema = z.object({ intentId: hex32Schema, memberId: uuidSchema, state: z.enum(["SOURCE_CONFIRMED", "DEST_CONFIRMED", "RETURNED"]), amountAtoms: atomsSchema.nullable(), txHash: hex32Schema.optional() });
export const sharesCardSchema = z.object({ intentId: hex32Schema, memberId: uuidSchema, amountAtoms: atomsSchema, shares: atomsSchema, txHash: hex32Schema });
export const redeemCardSchema = z.object({
  requestId: z.string(), memberId: uuidSchema.nullable(), state: z.enum(["REQUESTED", "SET_ASIDE", "PAID", "CANCELLED", "CLOSED"]),
  amountAtoms: atomsSchema.nullish(), txHash: hex32Schema.nullish(),
});

/** `fromWallet`: pay from the member's own account rather than the vault's cash. */
export const repayRequestSchema = z.strictObject({ pool: addressSchema, amountAtoms: atomsSchema, fromWallet: z.boolean() });

export const executionSchema = z.object({
  executionId: uuidSchema, groupId: uuidSchema, kind: z.string(), transaction: transactionSchema,
  denialCode: z.string().nullable(), effect: z.record(z.string(), z.unknown()).nullable(), updatedAt: timestampSchema,
});

// Events
/**
 * Payload of a TX_STATE group event. `transaction` is the hash. `txHash` repeats it and `finality` is derived from
 * `state`, so the payload also reads as a `transactionSchema` value and only a confirmed one can look confirmed.
 */
export const txStatePayloadSchema = z.object({
  executionId: uuidSchema,
  transaction: hex32Schema.nullable(),
  state: transactionStateSchema,
  ledger: ledgerSchema.nullable(),
  finality: z.enum(["PENDING", "CONFIRMED", "FAILED", "UNKNOWN"]),
  txHash: hex32Schema.nullable(),
  /** What the transaction was, or null when the server does not know. */
  action: z.string().nullable().optional(),
  /** True only when the ledger proved that it expired without taking effect. */
  expired: z.boolean().optional(),
  /** The member whose signed operation this is, from the server's own record. Absent when nobody's, or not known. */
  memberId: uuidSchema.optional(),
  /**
   * What the ledger's own events say moved, on a confirmed one only. Each of the three is dropped, not the event, where
   * it does not read.
   */
  amounts: z.array(positiveMoneySchema).min(1).max(2).optional().catch(undefined),
  moved: z.enum(["deposit", "take", "free", "pay_former", "lend", "unlend", "expense"]).optional().catch(undefined),
  /** True only when the money was the signer's own account's. */
  ownMoney: z.literal(true).optional().catch(undefined),
}).refine((p) => p.txHash === p.transaction && transactionSchema.safeParse(p).success, "inconsistent transaction state");

export function txStatePayload(executionId: string, transaction: Transaction): TxStatePayload {
  return txStatePayloadSchema.parse({
    executionId, transaction: transaction.txHash, txHash: transaction.txHash, state: transaction.state, finality: transaction.finality,
    ledger: transaction.finality === "CONFIRMED" ? transaction.ledger : null,
  });
}

// System
export const capabilitiesSchema = z.object({
  capabilities: z.array(z.object({
    capability: z.string(), status: z.enum(["ENABLED", "DISABLED", "BLOCKED_PROVIDER", "NOT_RUN"]),
    /** For what a background service does: whether that service finished a pass lately, and when it last did. */
    working: z.boolean().optional(),
    lastWorkedAt: timestampSchema.nullable().optional(),
  })),
});
export const componentStatusSchema = z.enum(["UP", "DOWN", "NOT_CONFIGURED"]);
const serviceStatusSchema = z.enum(["RUNNING", "NOT_RUNNING", "UNKNOWN"]);
export const healthSchema = z.object({
  status: z.enum(["OK", "DEGRADED"]),
  checks: z.object({ database: componentStatusSchema, temporal: componentStatusSchema, rpc: componentStatusSchema }),
  /** The background services. They do not change `status`, which is about what the server itself depends on. */
  services: z.object({
    withdrawals: serviceStatusSchema, groupWithdrawals: serviceStatusSchema, otherChainPayments: serviceStatusSchema,
    invoices: serviceStatusSchema, tasks: serviceStatusSchema, agent: serviceStatusSchema, groupAgent: serviceStatusSchema,
  }).optional(),
  /** Whether the account that pays members' network fees has enough. A level only, never an amount or an address. */
  feeAccount: z.enum(["OK", "LOW", "STOPPED", "UNKNOWN", "NOT_CONFIGURED"]).optional(),
  /**
   * The watch that tells groups when something needs them, and its notices about Sync itself. Absent where it cannot
   * be read. No notices is not a claim that all is well.
   */
  watch: z.object({
    state: z.enum(["OFF", "ON", "STALE"]),
    notices: z.array(z.object({ kind: z.string(), since: timestampSchema, words: z.string() })),
  }).optional(),
});

export type SigningAuthorization = z.infer<typeof signingAuthorizationSchema>;
export type TxStatePayload = z.infer<typeof txStatePayloadSchema>;
export type Account = z.infer<typeof accountSchema>;
export type AccountDeployment = z.infer<typeof accountDeploymentSchema>;
export type Passkey = z.infer<typeof passkeySchema>;
export type PasskeyState = z.infer<typeof passkeyStateSchema>;
export type PasskeyChange = z.infer<typeof passkeyChangeSchema>;
export type PasskeyList = z.infer<typeof passkeyListSchema>;
export type PasskeyRole = (typeof PASSKEY_ROLES)[number];
export type PasskeyVerifyRequest = z.infer<typeof passkeyVerifyRequestSchema>;
export type AddRecoveryRequest = z.infer<typeof addRecoveryRequestSchema>;
export type RotationRequest = z.infer<typeof rotationRequestSchema>;
export type AccountOperation = z.infer<typeof accountOperationSchema>;
export type RotationStep = z.infer<typeof rotationStepSchema>;
export type AccountOperationResult = z.infer<typeof accountOperationResultSchema>;
export type ChallengeRequest = z.infer<typeof challengeRequestSchema>;
export type ChallengeResponse = z.infer<typeof challengeResponseSchema>;
export type VerifyRequest = z.infer<typeof verifyRequestSchema>;
export type User = z.infer<typeof userSchema>;
export type PreferencesResponse = z.infer<typeof preferencesResponseSchema>;
export type PreferenceRecord = z.infer<typeof preferenceRecordSchema>;
export type ConfirmPreferencesRequest = z.infer<typeof confirmPreferencesRequestSchema>;
export type Mandate = z.infer<typeof mandateSchema>;
export type MandateParamsDto = z.infer<typeof mandateParamsSchema>;
export type CompileMandateRequest = z.infer<typeof compileMandateRequestSchema>;
export type CompileMandateResponse = z.infer<typeof compileMandateResponseSchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type FundingBurn = z.infer<typeof fundingBurnSchema>;
export type FundingSourceRequest = z.infer<typeof fundingSourceRequestSchema>;
export type GroupDeployment = z.infer<typeof groupDeploymentSchema>;
export type Activation = z.infer<typeof activationSchema>;
export type AgentRun = z.infer<typeof agentRunSchema>;
export type PreparedOperation = z.infer<typeof preparedOperationSchema>;
export type OperationKind = (typeof OPERATION_KINDS)[number];
export type SubmitSignatureRequest = z.infer<typeof submitSignatureRequestSchema>;
export type OperationResult = z.infer<typeof operationResultSchema>;
export type CreateDepositIntentRequest = z.infer<typeof createDepositIntentRequestSchema>;
export type DepositIntent = z.infer<typeof depositIntentSchema>;
export type FundingStatus = z.infer<typeof fundingStatusSchema>;
export type Market = z.infer<typeof marketSchema>;
export type Strategies = z.infer<typeof strategiesSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type VaultView = z.infer<typeof vaultViewSchema>;
export type VaultShares = z.infer<typeof vaultSharesSchema>;
export type RepayRequest = z.infer<typeof repayRequestSchema>;
export type RedeemRequest = z.infer<typeof redeemRequestSchema>;
export type Redemption = z.infer<typeof redemptionSchema>;
export type InKind = z.infer<typeof inKindSchema>;
export type RedeemInKindRequest = z.infer<typeof redeemInKindRequestSchema>;
export type Execution = z.infer<typeof executionSchema>;
export type Capabilities = z.infer<typeof capabilitiesSchema>;
export type Health = z.infer<typeof healthSchema>;
