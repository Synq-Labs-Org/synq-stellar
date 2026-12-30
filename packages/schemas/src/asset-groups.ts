/**
 * Groups that hold USDC, XLM, both, or euros (EURC): every request and answer, and the routes (docs/ASSET_VAULT.md). Amounts and shares
 * are strings of atoms (both assets have 7 decimals). `:id` is the chat group. Old USDC groups keep their own routes.
 *
 * Signing: every route that answers with `assetOperationSchema` is signed like any group operation and sent to
 * POST /v1/operations/:id/signature (`operationResultSchema`). Every POST needs an `idempotency-key`. A private member
 * signs differently: the `private/` routes below, only where private payments are switched on.
 */
import { z } from "zod";
import { atomsSchema, base64UrlSchema, hex32Schema, isPlainText, timestampSchema, transactionSchema, uuidSchema } from "./common.ts";
import { activationSchema, invocationSchema, preparedOperationSchema, signingAuthorizationSchema } from "./dto.ts";
import type { RouteDef } from "./routes.ts";

const contract = z.string().regex(/^C[A-Z2-7]{55}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
/** Where a member's address is meant: their usual account, or the key account a group knows them by. Never a vault. */
const member = address;
const positive = atomsSchema.refine((s) => s !== "0", "must be positive");

/**
 * EURC_ONLY is a euro group: on the ledger it is the contract's one-coin mode (the same code as USDC_ONLY), with the
 * EURC contract in the coin slot the contract calls `usdc`. Fields here named `usdc...` are that first slot: in a euro
 * group they hold euros, never dollars. Euros are never part of a two-coin group.
 */
export const ASSET_GROUP_MODES = ["USDC_ONLY", "XLM_ONLY", "MIXED", "EURC_ONLY"] as const;
export type AssetGroupMode = (typeof ASSET_GROUP_MODES)[number];
export const GROUP_ASSETS = ["USDC", "XLM", "EURC"] as const;
export type GroupAsset = (typeof GROUP_ASSETS)[number];
const mode = z.enum(ASSET_GROUP_MODES);
const asset = z.enum(GROUP_ASSETS);

/**
 * What a refusal from these routes means: `error.code` and `error.field`. A refusal from the contract itself carries the
 * contract's error name in `field` under REQUEST_INVALID (for example `InsufficientLiquidity`, `PricedCap`, `MinShares`).
 */
export const ASSET_REFUSALS = {
  off: { code: "CAPABILITY_UNAVAILABLE", field: "asset_groups" },
  oracleMissing: { code: "CAPABILITY_UNAVAILABLE", field: "oracle" },
  price: { code: "READ_UNAVAILABLE", field: "price" },
  wrongAsset: { code: "ASSET_MISMATCH", field: "asset" },
  pricedNotAllowed: { code: "TERMS_MISMATCH", field: "allowPriced" },
  notLinked: { code: "CAPABILITY_UNAVAILABLE", field: "links" },
  priceSources: { code: "CAPABILITY_UNAVAILABLE", field: "price_sources" },
  poolCode: { code: "CAPABILITY_UNAVAILABLE", field: "pool_code" },
  /** A coin's issuer now holds a power over it that this build did not review, such as taking it back. */
  coinPowers: { code: "CAPABILITY_UNAVAILABLE", field: "coin_powers" },
  /** A pool that is not, or is no longer, on the list this build reviewed. */
  poolUnreviewed: { code: "CAPABILITY_UNAVAILABLE", field: "pool_unreviewed" },
  codeChanged: { code: "CAPABILITY_UNAVAILABLE", field: "code" },
  earlierUnknown: { code: "IDEMPOTENCY_OUTCOME_UNKNOWN", field: "deposit" },
  /** Money is lent out, so both coins cannot be added together. */
  bothWhileLent: { code: "REQUEST_INVALID", field: "BOTH_WHILE_LENT" },
  bothUnread: { code: "READ_UNAVAILABLE", field: "BOTH_UNREADABLE" },
  otherVault: { code: "SCHEDULE_REFUSED", field: "group_has_vault" },
  /** A group made to hold these gets no vault of the earlier kind. */
  heldForCoins: { code: "SCHEDULE_REFUSED", field: "group_holds_coins" },
  alreadySetUp: { code: "SCHEDULE_REFUSED", field: "already_set_up" },
  makerOnly: { code: "SCHEDULE_REFUSED", field: "maker_only" },
  otherAgent: { code: "TERMS_MISMATCH", field: "agent" },
  leftOut: { code: "SCHEDULE_REFUSED", field: "left_out" },
  /** Fewer than 8 days to sign while a former member, whom these rules do not name, holds shares. */
  signTooShort: { code: "REQUEST_INVALID", field: "sign_time_holder" },
} as const;

/* ---- the group's contracts ---- */

export const createAssetGroupRequestSchema = z.strictObject({
  mode,
  /** MIXED only, and only if the deployment allows it. Fixed for the life of the vault. */
  allowPricedDeposit: z.boolean().optional(),
  /** The members the maker was shown as founders. Refused if the group's members are not exactly these. */
  founderIds: z.array(uuidSchema).min(1).max(16).optional(),
});
export const assetGroupSchema = z.object({
  groupId: uuidSchema,
  status: z.enum(["NOT_STARTED", "PENDING", "READY"]),
  /** False when the ASSET_GROUPS flag is off: no new group and no new deposit. Reads and every exit still work. */
  newDepositsEnabled: z.boolean(),
  mode: mode.nullable(),
  /** What the group's value is counted in: USDC for MIXED. */
  baseAsset: asset.nullable(),
  interfaceVersion: z.number().int().positive().nullable(),
  registryVersion: z.number().int().positive().nullable(),
  assets: z.array(z.object({ asset, contract })),
  founders: z.array(member),
  pricedDepositDeployed: z.boolean(),
  contracts: z.array(z.object({
    role: z.enum(["mandate", "authority", "vault"]), address: contract, wasmHash: hex32Schema, transaction: transactionSchema.nullable(),
  })),
});

/* ---- terms: who the members are and what the agent may do ---- */

const limits = z.strictObject({
  maxActionAtoms: atomsSchema, maxPeriodSpendAtoms: atomsSchema, agentBudgetAtoms: atomsSchema,
  minLiquidBps: z.number().int().min(0).max(10_000), expenseMaxOpAtoms: atomsSchema, expenseMaxPeriodAtoms: atomsSchema,
});
const cap = z.strictObject({ bps: z.number().int().min(0).max(10_000), amountAtoms: atomsSchema });
export const assetPriceTermsSchema = z.strictObject({
  /** Off unless true. Testnet only: see section 5 of the design. */
  pricedDeposit: z.boolean(),
  haircutBps: z.number().int().min(200).max(2000),
  maxDivergenceBps: z.number().int().min(0).max(200),
  /** USDC per XLM, scaled by 1e7. */
  minRate: positive, maxRate: positive,
  op: cap, member: cap, period: cap,
  lifeBps: z.number().int().min(0).max(2000),
  xlmMinBps: z.number().int().min(0).max(10_000), xlmMaxBps: z.number().int().min(0).max(10_000),
});
export const proposeAssetTermsRequestSchema = z.strictObject({
  /** The members of the new version. Leaving someone out removes them, and needs their signature while they hold shares. */
  memberIds: z.array(uuidSchema).min(1).max(16),
  /** A missing asset means the agent may do nothing with it. An asset the mode does not hold is refused. */
  limits: z.strictObject({ USDC: limits.optional(), XLM: limits.optional(), EURC: limits.optional() }),
  pools: z.array(z.strictObject({ pool: contract, asset, maxExposureBps: z.number().int().min(1).max(10_000) })).max(4),
  expensePayee: address.optional(),
  periodSeconds: z.number().int().min(86_400).max(31_536_000),
  /**
   * 1 to 30 days. At least 8 while somebody holds shares whom neither the rules in force nor these name: without that
   * signature the contract starts new rules only 7 days after they were proposed. The server refuses fewer then.
   */
  approvalDays: z.number().int().min(1).max(30),
  expiresDays: z.number().int().min(1).max(366),
  /**
   * When the agent stops, in days from now. Never longer than the rules; left out, as long as they last. After it
   * nothing is lent and nothing lent is brought back, while members can still leave.
   */
  agentExpiresDays: z.number().int().min(1).max(366).optional(),
  /** MIXED only. When left out: the recommended caps, priced deposits off. */
  price: assetPriceTermsSchema.optional(),
  /** Everybody signs these words, so nothing in them may hide or reorder what is read. */
  termsText: z.string().max(4000).refine(isPlainText, "control characters").optional(),
});

export const assetTermsSchema = z.object({
  hash: hex32Schema,
  paramsXdr: z.string().regex(/^(?:[0-9a-f]{2}){1,16384}$/).describe(
    "The exact bytes members sign: the XDR of the Params ScVal of the whole terms, in lowercase hex. `hash` is the SHA-256 of these bytes "
    + "(of the decoded bytes, not of the hex text), and it is the mandate hash the contract stores and members approve. Recompute it, and decode "
    + "the words you show from these bytes; the fields and sentences beside them are the server's reading of the same."),
  version: z.number().int().positive(),
  mode,
  members: z.array(z.object({ address: member, userId: uuidSchema.nullable(), approved: z.boolean() })),
  /** A euro group's limits are under EURC; its USDC and XLM entries are all zero. */
  limits: z.object({ USDC: limits, XLM: limits, EURC: limits.optional() }),
  pools: z.array(z.object({ pool: contract, asset, maxExposureBps: z.number().int(), wasmHash: hex32Schema })),
  expensePayee: address.nullable(),
  price: assetPriceTermsSchema.nullable(),
  periodSeconds: z.number().int(),
  agent: address,
  approvalDeadline: timestampSchema,
  expiresAt: timestampSchema,
  /** When the agent stops: never after `expiresAt`. */
  agentExpiresAt: timestampSchema,
  termsText: z.string().nullable(),
  /** Every term in plain words, generated from the same bytes that are hashed. Show this before signing. */
  summary: z.string(),
  /** What differs from the active version, in words. Null without one. */
  changes: z.string().nullable(),
});
/**
 * Where the vault reads prices and its priced deposit switch, as the chain has them: no signed terms name them. While
 * `matchesRegistry` is false nothing is paid in and no rules are proposed, approved or put into effect.
 */
export const assetVaultSourcesSchema = z.object({
  pricedDepositSwitch: z.boolean(),
  /** One for a two-asset group, none for a one-asset group. */
  priceSources: z.array(z.object({ reflector: contract, chainlink: contract, feedXlm: hex32Schema, feedUsdc: hex32Schema })),
  matchesRegistry: z.boolean(),
});
export const assetTermsViewSchema = z.object({
  /** Null when the vault cannot be read. */
  vault: assetVaultSourcesSchema.nullable(),
  active: assetTermsSchema.extend({ paused: z.boolean(), agentRevoked: z.boolean(), epoch: z.number().int(), activeSince: timestampSchema }).nullable(),
  proposal: assetTermsSchema.extend({
    /**
     * Holders of shares whom these rules leave out, who are asked to sign as well, and whether each has. Null when that
     * cannot be read.
     */
    outsideHolders: z.array(z.object({ address: member, approved: z.boolean() })).nullable().optional(),
  }).nullable(),
});

/* ---- money in ---- */

export const assetDepositRequestSchema = z.discriminatedUnion("kind", [
  /** `allowPriced` false: refused if the deposit would need a price when it runs. Nothing is ever converted. */
  z.strictObject({ kind: z.literal("ONE"), asset, amountAtoms: positive, minSharesAtoms: positive, allowPriced: z.boolean() }),
  /** Both assets in the group's own ratio (MIXED at the start: any ratio), without a price. */
  z.strictObject({ kind: z.literal("BOTH"), maxUsdcAtoms: atomsSchema, maxXlmAtoms: atomsSchema, minSharesAtoms: positive }),
]);
/** `?asset=&amountAtoms=` for one asset, or `?maxUsdcAtoms=&maxXlmAtoms=` for both. */
export const assetDepositPreviewQuerySchema = z.strictObject({
  asset: asset.optional(), amountAtoms: positive.optional(), maxUsdcAtoms: atomsSchema.optional(), maxXlmAtoms: atomsSchema.optional(),
});
export const assetDepositPreviewSchema = z.object({
  sharesAtoms: atomsSchema,
  takes: z.object({ usdcAtoms: atomsSchema, xlmAtoms: atomsSchema }),
  /** A priced deposit needs `allowPriced: true` and pays the price band's width. */
  priced: z.boolean(),
  /** USDC per XLM as fractions, for a priced deposit only. */
  band: z.object({ loNum: atomsSchema, loDen: atomsSchema, hiNum: atomsSchema, hiDen: atomsSchema }).nullable(),
  valueAtoms: atomsSchema.nullable(),
  heldAtoms: atomsSchema.nullable(),
});

/* ---- reads ---- */

const pair = z.object({ usdcAtoms: atomsSchema, xlmAtoms: atomsSchema });
/**
 * One price record the vault's band is made from, as it stood when this was read. Empty when no price takes part in the
 * value. `time` is when the source last wrote it; null when it has no record or cannot be read.
 */
const priceFeed = z.object({ source: z.enum(["REFLECTOR", "CHAINLINK"]), pair: z.enum(["XLM/USD", "USDC/USD"]), contract, time: timestampSchema.nullable() });

export const assetBalancesSchema = z.object({
  groupId: uuidSchema,
  ledger: z.number().int().positive(),
  mode,
  baseAsset: asset,
  totalShares: atomsSchema,
  lockedShares: atomsSchema,
  /** `held` = `cash` + `inPools`. `reservedExit` is part of `cash`, set aside for queued withdrawals. */
  assets: z.array(z.object({ asset, heldAtoms: atomsSchema, cashAtoms: atomsSchema, reservedExitAtoms: atomsSchema, inPoolsAtoms: atomsSchema })),
  positions: z.array(z.object({ pool: contract, asset })),
  /** A euro vault only: Circle has frozen the vault's EURC, so it cannot move. Left out when that was not read. */
  frozen: z.boolean().optional(),
  /** The caller's own shares and what leaving would pay at book value, liquidity aside. */
  me: z.object({ sharesAtoms: atomsSchema, lockedSharesAtoms: atomsSchema, claim: pair }),
  /** The group's value in the base asset. A MIXED group's needs a price; without one there is no number, never zero. */
  value: z.discriminatedUnion("status", [
    z.object({ status: z.literal("OK"), asset, lowAtoms: atomsSchema, highAtoms: atomsSchema, prices: z.array(priceFeed) }),
    z.object({ status: z.literal("UNAVAILABLE"), reason: z.string(), prices: z.array(priceFeed) }),
  ]),
});
export const assetHoldersSchema = z.object({
  holders: z.array(z.object({
    address: member, userId: uuidSchema.nullable(), sharesAtoms: atomsSchema,
    /** In the members of the active terms. */
    member: z.boolean(),
    /** Signed the active version. While any holder has not, expenses are held back. */
    approved: z.boolean(),
    /** For a former holder who has not signed: when another member may pay them out to their own address. */
    payableAt: timestampSchema.nullable(),
  })),
});

/**
 * What the group's lending pools can pay now. The pools, shares and cash come from the vault's own storage, so this
 * answers when a pool does not; each pool is read on its own. Every amount is of one ledger.
 */
export const assetPoolFactsSchema = z.object({
  groupId: uuidSchema,
  /** Null when the ledger would not hold still while this was read: then nothing about any pool is known. */
  ledger: z.number().int().positive().nullable(),
  time: timestampSchema.nullable(),
  totalShares: atomsSchema,
  me: z.object({ sharesAtoms: atomsSchema, lockedSharesAtoms: atomsSchema }),
  coins: z.array(z.object({ asset, cashAtoms: atomsSchema, reservedExitAtoms: atomsSchema })),
  pools: z.array(z.object({
    pool: contract, asset,
    /** Whether an exit with the shares asked about gets its part out of this pool. NOT_KNOWN is never a yes or a no. */
    state: z.enum(["CAN", "CANNOT", "NOT_KNOWN"]),
    /** The group's position, the coin the pool can let go of now, and what the asked shares have in the position. */
    positionAtoms: atomsSchema.nullable(), freeAtoms: atomsSchema.nullable(), partAtoms: atomsSchema.nullable(),
  })),
});

/** The lending pools this build reviewed, by coin of the group. A coin with none has an empty list. */
export const assetReviewedPoolsSchema = z.object({
  coins: z.array(z.object({
    asset,
    pools: z.array(z.object({
      pool: contract, name: z.string(), coin: contract, codeHash: z.string(),
      /** Whether new money goes in now. Null when that cannot be read. */
      takesDeposits: z.boolean().nullable(),
    })),
  })),
});

/* ---- money out ---- */

export const assetExitPreviewSchema = z.object({ sharesAtoms: atomsSchema, claim: pair });
const forfeitLeg = z.discriminatedUnion("leg", [
  /** All cash of the asset. */
  z.strictObject({ leg: z.literal("FREE"), asset }),
  /** The cash set aside for queued withdrawals. */
  z.strictObject({ leg: z.literal("RESERVED"), asset }),
  z.strictObject({ leg: z.literal("POOL"), pool: contract, asset }),
]);
/** Leave now, in both assets. Needs no price, terms, fee or balance. */
export const assetExitRequestSchema = z.strictObject({
  sharesAtoms: positive, minUsdcAtoms: atomsSchema, minXlmAtoms: atomsSchema,
  /** What the member gives up by name. Nothing is given up unless listed. */
  forfeit: z.array(forfeitLeg).max(8),
});
/** Queue a withdrawal; it is paid when the cash is there. */
export const assetWithdrawalRequestSchema = z.strictObject({
  sharesAtoms: positive, minUsdcAtoms: atomsSchema, minXlmAtoms: atomsSchema,
  deadlineSeconds: z.number().int().min(600).max(30 * 24 * 3600),
});
export const assetUnwindRequestSchema = z.strictObject({ pool: contract, asset });
export const assetPayOutRequestSchema = z.strictObject({ holder: member });

/** PREPARED: waiting for the signature to take effect on chain. DROPPED: it never did. */
export const ASSET_WITHDRAWAL_STATES = ["PREPARED", "OPEN", "PAID", "CANCELLED", "DROPPED", "CLOSED"] as const;
export const ASSET_WITHDRAWAL_REASONS = [
  "READY_TO_PAY", "MEMBER_UNWIND_NEEDED", "WAITING_FOR_LIQUIDITY", "BELOW_MINIMUM", "NOTHING_TO_PAY", "EXPIRED", "TRANSACTION_UNRESOLVED", "UNREADABLE",
] as const;
export const assetWithdrawalSchema = z.object({
  requestId: hex32Schema,
  member,
  mine: z.boolean(),
  state: z.enum(ASSET_WITHDRAWAL_STATES),
  reason: z.enum(ASSET_WITHDRAWAL_REASONS).nullable(),
  sharesAtoms: atomsSchema,
  minUsdcAtoms: atomsSchema,
  minXlmAtoms: atomsSchema,
  deadline: timestampSchema,
  /**
   * What each asset of this withdrawal is doing. PAID: `atoms` went to the member. WAITING: still in the vault; `atoms`
   * is what it would pay now at book value, not a promise. UNKNOWN: a transaction has no final answer, so it may or may
   * not have been paid. NONE: nothing of this asset is part of it. `atoms` is null when it cannot be read.
   */
  amounts: z.array(z.object({ asset, status: z.enum(["PAID", "WAITING", "UNKNOWN", "NONE"]), atoms: atomsSchema.nullable() })),
  /** Cash of each asset already set aside for it. */
  setAside: pair.nullable(),
  txHash: hex32Schema.nullable(),
  updatedAt: timestampSchema,
});
export const assetWithdrawalListSchema = z.object({ withdrawals: z.array(assetWithdrawalSchema) });

/* ---- operations ---- */

/** The kinds the old group operations share mean the same here, so the same signing code serves both. */
export const ASSET_OPERATION_KINDS = [
  "MANDATE_PROPOSE", "MANDATE_APPROVAL", "PAUSE", "AGENT_REVOKE", "DEPOSIT", "REDEEM_IN_KIND", "REDEEM_REQUEST", "REDEEM_CANCEL",
  "ASSET_UNWIND", "ASSET_PAY_OUT", "REGISTER_INTENT",
] as const;
/**
 * What the member signs, with everything needed to check it before signing. `signingPayload` is the passkey challenge
 * and `authorization` holds the unsigned entry and one passkey rule ID per call in it. `consent` restates, as plain
 * fields, what the entry's arguments say; the browser compares them with the entry and with the group's recorded
 * contracts from GET .../asset-vault. A field that does not apply to this operation is null.
 */
export const assetOperationSchema = preparedOperationSchema.extend({
  kind: z.enum(ASSET_OPERATION_KINDS),
  rpId: z.string().min(1).max(253),
  credentialId: base64UrlSchema,
  allowCredentials: z.array(z.object({ type: z.literal("public-key"), id: base64UrlSchema })).min(1).max(16),
  authorization: signingAuthorizationSchema,
  /** The terms a proposal or an approval is about, with their signed bytes. Null for every other operation. */
  terms: assetTermsSchema.nullable(),
  consent: z.object({
    /** The last ledger at which the signature can be used. */
    signatureExpirationLedger: z.number().int().positive(),
    /** The deadline in the call: after it the contract refuses (a queued withdrawal stops being payable). */
    deadline: timestampSchema.nullable(),
    /** The call's operation ID: the vault accepts it once. For a queued withdrawal it is the request ID. */
    operationId: hex32Schema.nullable(),
    /** Exactly what is transferred from the member (a deposit). */
    amounts: z.object({ usdcAtoms: atomsSchema, xlmAtoms: atomsSchema }).nullable(),
    /** The most the call may take of each asset (a deposit of both). */
    maxAmounts: z.object({ usdcAtoms: atomsSchema, xlmAtoms: atomsSchema }).nullable(),
    sharesAtoms: atomsSchema.nullable(),
    minSharesAtoms: atomsSchema.nullable(),
    /** The least the member accepts of each asset (leaving). */
    minAmounts: z.object({ usdcAtoms: atomsSchema, xlmAtoms: atomsSchema }).nullable(),
    /** The hash of the terms the call is bound to. */
    rulesHash: hex32Schema.nullable(),
    allowPriced: z.boolean().nullable(),
  }),
});

/* ---- a private member: an address of their own in one group, and the way they sign ---- */

/** What the one-time key signs (as SEP-53 signs a message) to show that the person asking holds it. */
export const privateMemberMessage = (x: { networkId: string; groupId: string; userId: string; address: string }): string =>
  [
    "Sync: use this address as me in one group.", `Network: ${x.networkId}`, `Group: ${x.groupId}`, `Member: ${x.userId}`, `Address: ${x.address}`,
  ].join("\n");
const keyAccount = z.string().regex(/^G[A-Z2-7]{55}$/);
export const privateMemberRequestSchema = z.strictObject({ address: keyAccount, signature: z.string().regex(/^[0-9a-f]{128}$/) });
export const privateMemberSchema = z.object({
  groupId: uuidSchema, address: keyAccount,
  /** The rules in force do not name this address: until new ones are active its owner is no member on chain. */
  newRulesNeeded: z.boolean(),
});

const requestId = hex32Schema;
/** The same requests a passkey member makes, named by what they do. */
export const privateCallRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("deposit"), input: assetDepositRequestSchema }),
  z.strictObject({ action: z.literal("exit"), input: assetExitRequestSchema }),
  z.strictObject({ action: z.literal("withdraw"), input: assetWithdrawalRequestSchema }),
  z.strictObject({ action: z.literal("unwind"), requestId, input: assetUnwindRequestSchema }),
  z.strictObject({ action: z.literal("cancel"), requestId }),
  z.strictObject({ action: z.literal("propose"), input: proposeAssetTermsRequestSchema }),
  z.strictObject({ action: z.literal("approve"), hash: hex32Schema }),
  z.strictObject({ action: z.literal("discard"), hash: hex32Schema }),
  z.strictObject({ action: z.literal("payOut"), holder: member }),
  z.strictObject({ action: z.literal("pause") }),
  z.strictObject({ action: z.literal("revokeAgent") }),
]);
const authEntry = z.string().min(1).max(16384).regex(/^[A-Za-z0-9+/]+={0,2}$/);
/**
 * The call a private member signs: no passkey request. `entry` is the unsigned authorization entry. A client signs it only
 * if it is exactly the call it asked for.
 */
export const privateCallSchema = z.object({
  operationId: uuidSchema,
  kind: z.enum(ASSET_OPERATION_KINDS),
  groupId: uuidSchema,
  networkId: hex32Schema,
  address: keyAccount,
  /** The account that will be the transaction's source and pay its fee. */
  relayer: keyAccount,
  invocation: invocationSchema,
  summary: z.string(),
  entry: authEntry,
  latestLedger: z.number().int().positive(),
  expiresAt: timestampSchema,
  terms: assetTermsSchema.nullable(),
  consent: assetOperationSchema.shape.consent.omit({ signatureExpirationLedger: true }),
});
export const privateRelayCallRequestSchema = z.strictObject({ operationId: uuidSchema, entry: authEntry });
/**
 * PENDING: ask again with the same body; nothing is sent twice. FAILED: it did nothing. UNKNOWN: it can no longer be
 * applied and whether it was is not readable; look at the group before preparing another.
 */
export const privateRelayedSchema = z.object({
  operationId: uuidSchema, groupId: uuidSchema, state: z.enum(["PENDING", "CONFIRMED", "FAILED", "UNKNOWN"]), txHash: hex32Schema,
});

/** Groups the caller has left and still holds shares in, so that the screens can lead them to the way out. */
export const assetHeldSchema = z.object({
  groups: z.array(z.object({
    groupId: uuidSchema, name: z.string(),
    /** False when the ledger could not be read just now: listed so that it is not lost from sight. */
    checked: z.boolean(),
  })),
});

/** The caller's own money taken from a coin group or put into one, as the ledger recorded it. */
export const walletGroupMovesQuerySchema = z.strictObject({ before: uuidSchema.optional(), limit: z.coerce.number().int().min(1).max(100).optional() });
export const walletGroupMovesSchema = z.object({
  moves: z.array(z.object({
    id: uuidSchema,
    /** IN: paid to the caller's account. OUT: put into the group. */
    direction: z.enum(["IN", "OUT"]), groupId: uuidSchema, groupName: z.string(),
    /** Null where the ledger's events could not be read: the move is listed and its figure is not known. */
    amounts: z.array(z.object({ assetId: z.string().min(1).max(300), atoms: z.string().regex(/^[1-9][0-9]{0,38}$/) })).min(1).max(2).nullable(),
    txHash: hex32Schema, at: timestampSchema,
  })),
  /** What to ask `before` for the older ones, or null when there are none. */
  next: uuidSchema.nullable(),
});

/* ---- routes ---- */

const base = "/v1/groups/:id/asset-vault";
const id = z.string().min(1).max(64);
const inGroup = { auth: "session", group: true, notFound: "GROUP_NOT_FOUND", params: z.strictObject({ id }) } as const;
const ofRequest = { ...inGroup, params: z.strictObject({ id, requestId: z.string().min(1).max(64) }) } as const;
const ofTerms = { ...inGroup, params: z.strictObject({ id, hash: z.string().min(1).max(64) }) } as const;
const empty = z.strictObject({});

export const assetGroupRoutes = {
  assetHeld: { auth: "session", method: "GET", path: "/v1/asset-groups/held", summary: "Groups the caller has left and still holds shares in", response: assetHeldSchema },
  walletGroupMoves: { bounded: true, auth: "session", method: "GET", path: "/v1/wallet/group-moves", summary: "The caller's own money taken from and put into coin groups, newest first", query: walletGroupMovesQuerySchema, response: walletGroupMovesSchema },
  assetGroup: { ...inGroup, method: "GET", path: base, summary: "The group's asset vault: mode, contracts and code", response: assetGroupSchema },
  createAssetGroup: { ...inGroup, method: "POST", path: base, summary: "Create the group's asset vault, or continue creating it; sponsored", body: createAssetGroupRequestSchema, response: assetGroupSchema },
  assetTerms: { ...inGroup, method: "GET", path: `${base}/terms`, summary: "Active and proposed terms, read from the mandate contract", response: assetTermsViewSchema },
  proposeAssetTerms: { ...inGroup, method: "POST", path: `${base}/terms`, summary: "Prepare a proposal of new terms", body: proposeAssetTermsRequestSchema, response: assetOperationSchema },
  approveAssetTerms: { ...ofTerms, method: "POST", path: `${base}/terms/:hash/approval`, summary: "Prepare the caller's approval of the proposed terms", body: empty, response: assetOperationSchema },
  activateAssetTerms: { ...ofTerms, method: "POST", path: `${base}/terms/:hash/activation`, summary: "Activate approved terms, sponsored, after the link and code checks", body: empty, response: activationSchema },

  assetBalances: { ...inGroup, method: "GET", path: `${base}/balances`, summary: "Balances, positions, the caller's claim and the group's value", response: assetBalancesSchema },
  assetHolders: { ...inGroup, method: "GET", path: `${base}/holders`, summary: "Everyone with shares, members or not", response: assetHoldersSchema },
  assetDepositPreview: { ...inGroup, method: "GET", path: `${base}/deposit-preview`, summary: "What a deposit would mint now", query: assetDepositPreviewQuerySchema, response: assetDepositPreviewSchema },
  assetDeposit: { ...inGroup, method: "POST", path: `${base}/deposits`, summary: "Prepare a deposit of one asset or both", body: assetDepositRequestSchema, response: assetOperationSchema },

  assetReviewedPools: { ...inGroup, method: "GET", path: `${base}/reviewed-pools`, summary: "Reviewed lending pools for each coin of the group", response: assetReviewedPoolsSchema },
  assetSplitDraft: { ...inGroup, method: "GET", path: `${base}/split-draft`, summary: "The rules in force changed to spread each lent coin over two pools, for proposing; refused when there is nothing to split", response: proposeAssetTermsRequestSchema },
  assetPoolFacts: { ...inGroup, method: "GET", path: `${base}/pool-facts`, summary: "What each lending pool of the group can pay now, each read on its own", query: z.strictObject({ sharesAtoms: positive.optional() }), response: assetPoolFactsSchema },
  assetExitPreview: { ...inGroup, method: "GET", path: `${base}/exit-preview`, summary: "What leaving with these shares pays at book value", query: z.strictObject({ sharesAtoms: positive }), response: assetExitPreviewSchema },
  assetExit: { ...inGroup, method: "POST", path: `${base}/exits`, summary: "Prepare leaving now with both assets", body: assetExitRequestSchema, response: assetOperationSchema },
  assetWithdrawals: { ...inGroup, method: "GET", path: `${base}/withdrawals`, summary: "Queued withdrawals of the group", response: assetWithdrawalListSchema },
  assetWithdraw: { ...inGroup, method: "POST", path: `${base}/withdrawals`, summary: "Prepare a queued withdrawal", body: assetWithdrawalRequestSchema, response: assetOperationSchema },
  assetUnwind: { ...ofRequest, method: "POST", path: `${base}/withdrawals/:requestId/unwind`, summary: "Prepare taking what the caller's request lacks out of one pool", body: assetUnwindRequestSchema, response: assetOperationSchema },
  assetCancel: { ...ofRequest, method: "POST", path: `${base}/withdrawals/:requestId/cancel`, summary: "Prepare cancelling the caller's queued withdrawal", body: empty, response: assetOperationSchema },
  assetPayOut: { ...inGroup, method: "POST", path: `${base}/former-holders/payout`, summary: "Prepare paying a former holder out to their own address", body: assetPayOutRequestSchema, response: assetOperationSchema },

  setPrivateMember: { ...inGroup, method: "POST", path: `${base}/private/address`, summary: "Set the address this group knows the caller by, proved by its key and confirmed by their passkey", body: privateMemberRequestSchema, response: privateMemberSchema },
  preparePrivateCall: { ...inGroup, method: "POST", path: `${base}/private/calls`, summary: "Prepare a call a private member signs with their one-time key", body: privateCallRequestSchema, response: privateCallSchema },
  relayPrivateCall: { ...inGroup, method: "POST", path: `${base}/private/relay`, summary: "Send a private member's signed call through the private relayer, once", body: privateRelayCallRequestSchema, response: privateRelayedSchema, replay: "rerun" },

  assetPause: { ...inGroup, method: "POST", path: `${base}/pause`, summary: "Prepare pausing the agent and new risk", body: empty, response: assetOperationSchema },
  assetDiscardTerms: { ...ofTerms, method: "POST", path: `${base}/terms/:hash/discard`, summary: "Prepare throwing away the first rules proposed: the proposal named, and only while no rules are in force", body: empty, response: assetOperationSchema },
  assetRevokeAgent: { ...inGroup, method: "POST", path: `${base}/revoke-agent`, summary: "Prepare revoking the agent", body: empty, response: assetOperationSchema },
} as const satisfies Record<string, RouteDef>;

/** The routes a member uses to leave or to take authority away, and the reads on the way: counted apart from the rest. */
export const ASSET_EXIT_ROUTES = [
  "assetHeld", "assetGroup", "assetTerms", "assetBalances", "assetHolders", "assetPoolFacts", "assetExitPreview", "assetExit", "assetWithdrawals", "assetWithdraw",
  "assetUnwind", "assetCancel", "assetPayOut", "assetPause", "assetRevokeAgent", "preparePrivateCall", "relayPrivateCall",
] as const satisfies readonly (keyof typeof assetGroupRoutes)[];

export type AssetHeld = z.infer<typeof assetHeldSchema>;
export type WalletGroupMoves = z.infer<typeof walletGroupMovesSchema>;
export type WalletGroupMove = WalletGroupMoves["moves"][number];
export type CreateAssetGroupRequest = z.infer<typeof createAssetGroupRequestSchema>;
export type AssetGroupDto = z.infer<typeof assetGroupSchema>;
export type ProposeAssetTermsRequest = z.infer<typeof proposeAssetTermsRequestSchema>;
export type AssetTermsDto = z.infer<typeof assetTermsSchema>;
export type AssetTermsView = z.infer<typeof assetTermsViewSchema>;
export type AssetDepositRequest = z.infer<typeof assetDepositRequestSchema>;
export type AssetDepositPreviewQuery = z.infer<typeof assetDepositPreviewQuerySchema>;
export type AssetDepositPreview = z.infer<typeof assetDepositPreviewSchema>;
export type AssetBalances = z.infer<typeof assetBalancesSchema>;
export type AssetHolders = z.infer<typeof assetHoldersSchema>;
export type AssetReviewedPools = z.infer<typeof assetReviewedPoolsSchema>;
export type AssetPoolFacts = z.infer<typeof assetPoolFactsSchema>;
export type AssetExitPreview = z.infer<typeof assetExitPreviewSchema>;
export type AssetExitRequest = z.infer<typeof assetExitRequestSchema>;
export type AssetWithdrawalRequest = z.infer<typeof assetWithdrawalRequestSchema>;
export type AssetUnwindRequest = z.infer<typeof assetUnwindRequestSchema>;
export type AssetPayOutRequest = z.infer<typeof assetPayOutRequestSchema>;
export type AssetWithdrawalDto = z.infer<typeof assetWithdrawalSchema>;
export type AssetWithdrawalList = z.infer<typeof assetWithdrawalListSchema>;
export type AssetOperation = z.infer<typeof assetOperationSchema>;
export type AssetOperationKind = (typeof ASSET_OPERATION_KINDS)[number];
export type PrivateMemberRequest = z.infer<typeof privateMemberRequestSchema>;
export type PrivateCallRequest = z.infer<typeof privateCallRequestSchema>;
export type PrivateCall = z.infer<typeof privateCallSchema>;
export type PrivateRelayCallRequest = z.infer<typeof privateRelayCallRequestSchema>;
export type PrivateRelayed = z.infer<typeof privateRelayedSchema>;
