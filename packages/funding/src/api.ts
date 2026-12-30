/**
 * The HTTP layer's FundingPort (apps/api/src/ports.ts). Everything about the actor comes from the database by the
 * session's user id; the request chooses only route, amount and, above a server-set floor, minimum shares.
 */
import { createHash } from "node:crypto";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { parseAtoms, Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import { ARC, STELLAR, type EvmCall } from "@sync-stellar/plugin-cctp";
import type {
  CreateDepositIntentRequest, DepositIntent as DepositIntentDto, FundingBurn, FundingSourceRequest, FundingStatus, Invocation,
} from "@sync-stellar/schemas";
import { intentFromJson, type DepositIntent } from "./intent.ts";
import type { Deposit } from "./machine.ts";
import type { Funding } from "./service.ts";
import { registerIntentArgs } from "./stellar.ts";

/** Confirmed vault state read just now. */
export interface VaultQuote { readonly ledger: number; readonly totalShares: bigint; readonly nav: bigint; readonly debt: bigint }

export interface FundingPortDeps {
  readonly pool: Pool;
  readonly funding: Funding;
  /** The group's vault and asset, only while the chain shows the pinned code. */
  readonly contracts: (groupId: string) => Promise<{ vault: string; asset: string }>;
  readonly quote: (vault: string) => Promise<VaultQuote>;
  /**
   * The address of a per-intent receiver (derived from deployer and salt, so it is known before the intent id) and its
   * deployment there once the intent exists. The same key gives the same address. markReady verifies the result on chain.
   */
  readonly receiver?: (key: string) => { address: string; deploy(intent: DepositIntent): Promise<void> };
  readonly ttlSeconds?: number;
  /** How far below the quoted shares the vault may still credit. A low floor would let dust consume an intent. */
  readonly slippageBps?: bigint;
  readonly now?: () => number;
}

/** What a member signs for an intent: the shape of the API's OperationRequest. */
export interface FundingOperation {
  readonly kind: "DEPOSIT" | "REGISTER_INTENT" | "CANCEL_INTENT";
  readonly groupId: string;
  readonly invocation: Invocation;
  readonly summary: string;
  readonly subject: string;
}

/** The vault's smallest mint, in share atoms. */
const MIN_SHARES = 10_000n;
const HEX32 = /^[0-9a-f]{64}$/;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const map = (fields: [string, xdr.ScVal][]) => xdr.ScVal.scvMap(fields.map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
const wire = (call: EvmCall) => ({ chainId: call.chainId, to: call.to, data: call.data, value: call.value.toString() });

export function createFundingPort(deps: FundingPortDeps) {
  const { pool, funding } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const slippage = deps.slippageBps ?? 50n;

  function view(intent: DepositIntent, expected: bigint): DepositIntentDto {
    return {
      intentId: intent.id, groupId: intent.groupId, route: intent.route,
      // A native deposit goes straight to the vault.
      receiver: intent.receiver ?? intent.vault, muxId: intent.muxId?.toString() ?? null,
      expectedAtoms: intent.amount.toString(), minSharesAtoms: intent.minShares.toString(), feeAtoms: intent.route === "CCTP" ? intent.maxFee.toString() : null,
      mandateHash: intent.mandateHash, expiresAt: new Date(intent.expiresAt * 1000).toISOString(),
      member: intent.member, expectedSharesAtoms: expected.toString(),
    };
  }

  /** Not found unless the actor made the intent and is still a member of its group. */
  async function owned(userId: string, intentId: string): Promise<Deposit> {
    if (!HEX32.test(intentId)) throw new Refusal("RESOURCE_NOT_FOUND");
    const { rowCount } = await pool.query(
      `SELECT 1 FROM deposit_intents d JOIN memberships m ON m.group_id = d.group_id AND m.user_id = d.user_id AND m.status = 'ACTIVE'
        WHERE d.id = $1 AND d.user_id = $2`, [intentId, userId]);
    if (!rowCount) throw new Refusal("RESOURCE_NOT_FOUND");
    return funding.store.get(intentId);
  }

  async function quoted(vault: string, amount: bigint): Promise<{ quote: VaultQuote; expected: bigint }> {
    const quote = await deps.quote(vault);
    if (quote.totalShares > 0n && quote.nav <= 0n) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "vault.nav" });
    return { quote, expected: quote.totalShares === 0n ? amount : (amount * quote.totalShares) / quote.nav };
  }

  return {
    async createDepositIntent(userId: string, groupId: string, input: CreateDepositIntentRequest, key: string): Promise<DepositIntentDto> {
      const { rows } = await pool.query<{ smart_account: string | null; network_id: string; hash: string | null }>(
        `SELECT u.smart_account, u.network_id, a.hash
           FROM memberships m JOIN users u ON u.id = m.user_id
           LEFT JOIN mandates a ON a.group_id = m.group_id AND a.state = 'ACTIVE'
          WHERE m.user_id = $1 AND m.group_id = $2 AND m.status = 'ACTIVE' ORDER BY a.version DESC LIMIT 1`,
        [userId, groupId]);
      const actor = rows[0];
      if (!actor) throw new Refusal("GROUP_NOT_FOUND");
      if (!actor.smart_account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      const { vault, asset } = await deps.contracts(groupId);
      if (!actor.hash) throw new Refusal("MANDATE_NOT_OPEN");
      const cctp = input.route === "CCTP";
      if (input.sourceDomain !== undefined && (!cctp || input.sourceDomain !== ARC.domain)) throw new Refusal("REQUEST_INVALID", { field: "sourceDomain" });
      if (cctp && asset !== STELLAR.usdc) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "funding.cctp" });
      const amount = parseAtoms(input.amountAtoms);
      if (amount === 0n) throw new Refusal("ZERO_AMOUNT");
      if (cctp && amount % 10n !== 0n) throw new Refusal("REQUEST_INVALID", { field: "amountAtoms" });
      const clientKey = sha256(`${userId}:${groupId}:${key}`);
      const { expected } = await quoted(vault, amount);

      // The same request key finds the intent it made before, so a repeat only finishes what is missing.
      const earlier = await pool.query<{ body: { intent: Parameters<typeof intentFromJson>[0] } }>(
        "SELECT body FROM deposit_intents WHERE user_id = $1 AND group_id = $2 AND body->'intent'->>'clientKey' = $3", [userId, groupId, clientKey]);
      if (input.route !== "NATIVE" && !deps.receiver) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "funding.receiver" });
      const receiver = input.route === "NATIVE" ? null : deps.receiver!(clientKey);
      let intent: DepositIntent;
      if (earlier.rows[0]) {
        intent = intentFromJson(earlier.rows[0].body.intent);
        if (intent.route !== input.route || intent.amount !== amount) throw new Refusal("IDEMPOTENCY_CONFLICT");
      } else {
        if (expected < MIN_SHARES) throw new Refusal("AMOUNT_OUT_OF_RANGE", { field: "amountAtoms" });
        const slipped = (expected * (10_000n - slippage)) / 10_000n;
        const floor = slipped > MIN_SHARES ? slipped : MIN_SHARES;
        const requested = input.minSharesAtoms === undefined ? floor : parseAtoms(input.minSharesAtoms);
        if (requested < floor) throw new Refusal("REQUEST_INVALID", { field: "minSharesAtoms" });
        intent = (await funding.createDeposit({
          route: input.route, networkId: actor.network_id, groupId, userId, member: actor.smart_account, vault,
          receiver: receiver?.address ?? null, asset, amount, mandateHash: actor.hash, minShares: requested,
          expiresAt: now() + (deps.ttlSeconds ?? 24 * 3600),
          // Funds that cannot be credited go back to the member's own account.
          recovery: actor.smart_account, maxFee: 0n, clientKey,
        })).intent;
      }
      await receiver?.deploy(intent);
      return view(intent, expected);
    },

    async operationRequest(userId: string, intentId: string): Promise<FundingOperation> {
      const d = await owned(userId, intentId);
      const i = d.intent;
      if (d.credit) throw new Refusal("REQUEST_INVALID", { field: "ALREADY_CREDITED" });
      if (now() >= i.expiresAt) throw new Refusal("OPERATION_EXPIRED");
      const { vault } = await deps.contracts(i.groupId);
      if (vault !== i.vault) throw new Refusal("NOT_DEPLOYED");
      const base = { groupId: i.groupId, subject: i.id };
      const arg = (name: string, type: Invocation["args"][number]["type"], value: string) => ({ name, type, value });
      if (i.route !== "NATIVE") {
        await funding.verifyReceiver(i);
        return {
          ...base, kind: "REGISTER_INTENT",
          invocation: { contract: i.vault, function: "register_intent", subInvocations: [], args: [arg("intent", "scval", registerIntentArgs(i)[0]!.toXdr("base64"))] },
          summary: [`Register deposit intent ${i.id} on vault ${i.vault}`, `Member: ${i.member}`, `Receiver: ${i.receiver}`, `Funds that cannot be credited go to ${i.recovery}`, `At most ${i.amount} atoms, at least ${i.minShares} shares`, `Mandate ${i.mandateHash}`, `Expires ${new Date(i.expiresAt * 1000).toISOString()}`].join("\n"),
        };
      }
      const { quote } = await quoted(i.vault, i.amount);
      const deadline = String(i.expiresAt);
      const quoteArg = map([
        ["ledger", nativeToScVal(quote.ledger, { type: "u32" })],
        ["liabilities", nativeToScVal(quote.debt, { type: "i128" })],
        ["total_shares", nativeToScVal(quote.totalShares, { type: "i128" })],
      ]);
      return {
        ...base, kind: "DEPOSIT",
        invocation: {
          contract: i.vault, function: "deposit",
          args: [
            arg("member", "address", i.member), arg("amount", "i128", i.amount.toString()), arg("min_shares", "i128", i.minShares.toString()),
            // The vault uses a key once, so one intent can deposit once.
            arg("key", "bytes32", i.id), arg("mandate_hash", "bytes32", i.mandateHash), arg("deadline", "u64", deadline), arg("quote", "scval", quoteArg.toXdr("base64")),
          ],
          subInvocations: [{ contract: i.asset, function: "transfer", args: [arg("from", "address", i.member), arg("to", "address", i.vault), arg("amount", "i128", i.amount.toString())] }],
        },
        summary: [`Deposit ${i.amount} atoms from ${i.member} into vault ${i.vault}`, `Asset: ${i.asset}`, `At least ${i.minShares} shares, or nothing happens`, `Mandate ${i.mandateHash}`].join("\n"),
      };
    },

    /** After this the deposit can no longer be credited and the receiver pays its fixed recovery address. */
    async cancelRequest(userId: string, intentId: string): Promise<FundingOperation> {
      const d = await owned(userId, intentId);
      const i = d.intent;
      if (i.route === "NATIVE") throw new Refusal("REQUEST_INVALID", { field: "route" });
      if (d.credit) throw new Refusal("REQUEST_INVALID", { field: "ALREADY_CREDITED" });
      const { vault } = await deps.contracts(i.groupId);
      if (vault !== i.vault) throw new Refusal("NOT_DEPLOYED");
      return {
        kind: "CANCEL_INTENT", groupId: i.groupId, subject: i.id,
        invocation: {
          contract: i.vault, function: "cancel_intent", subInvocations: [],
          args: [{ name: "member", type: "address", value: i.member }, { name: "id", type: "bytes32", value: i.id }],
        },
        summary: `Cancel deposit intent ${i.id} on vault ${i.vault}\nAnything at receiver ${i.receiver} is then returned to ${i.recovery}`,
      };
    },

    /** The burn is handed out once; the intent must already be registered on chain. */
    async burnCalls(userId: string, intentId: string): Promise<FundingBurn> {
      if ((await owned(userId, intentId)).intent.route !== "CCTP") throw new Refusal("REQUEST_INVALID", { field: "route" });
      try {
        await funding.markReady(intentId);
        const approve = await funding.approveCall(intentId);
        const burn = await funding.issueBurn(intentId);
        return { approve: wire(approve), burn: wire(burn) };
      } catch (error) {
        // A provider blocker the member must be told about, not an internal failure.
        if (error instanceof Refusal && error.code === "CCTP_ROUTE_DISABLED") {
          throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "funding.cctp" });
        }
        throw error;
      }
    },

    async recordSource(userId: string, intentId: string, input: FundingSourceRequest): Promise<void> {
      if ((await owned(userId, intentId)).intent.route !== "CCTP") throw new Refusal("REQUEST_INVALID", { field: "route" });
      await funding.recordSourceTx(intentId, input.txHash);
    },

    /** Null when missing or owned by someone else. */
    async status(userId: string, intentId: string): Promise<FundingStatus | null> {
      if (!HEX32.test(intentId)) return null;
      const { rows } = await pool.query<{ updated_at: Date }>("SELECT updated_at FROM deposit_intents WHERE id = $1 AND user_id = $2", [intentId, userId]);
      if (!rows[0]) return null;
      const d = await funding.store.get(intentId);
      const base = {
        intentId, groupId: d.intent.groupId, route: d.intent.route, flags: [...d.flags],
        sourceTxHash: d.progress.sourceTx ?? d.progress.referenceTx ?? d.progress.depositTx ?? null,
        destinationTxHash: d.progress.destinationTx ?? null, updatedAt: rows[0].updated_at.toISOString(),
        ...((await funding.needsAttention(d)) ? { recoveryNeedsAttention: true } : {}),
      };
      if (d.state !== "CREDITED") {
        // Best effort: an unreadable vault says nothing either way.
        const expected = await quoted(d.intent.vault, d.intent.amount).then((q) => q.expected, () => undefined);
        return { ...base, funded: false, state: d.state,
          // Only the member who made the intent reaches this: the query above is by their id.
          ...(expected === undefined ? {} : { belowMinimum: expected < d.intent.minShares, intent: view(d.intent, expected) }) };
      }
      const credit = d.credit!;
      return { ...base, funded: true, state: "CREDITED", creditedAtoms: credit.atoms.toString(), creditedShares: credit.shares.toString(),
        creditTxHash: credit.txHash, creditLedger: credit.ledger };
    },
  };
}
