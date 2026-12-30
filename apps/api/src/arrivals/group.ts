/**
 * USDC from another chain straight into a one-coin group. The server makes a deposit receiver for this one transfer and
 * prepares the member's `register_intent`: the passkey signs which receiver, how much, the least shares, the rules and
 * until when. The money is then burned towards the receiver like any arrival. If the group cannot take it, the receiver
 * pays it to the member's own account, by a call anyone can make. Nothing here signs for a member.
 */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { assetCalls, chainReads, findGroup, memberGroup, type Prepared } from "@sync-stellar/asset-groups";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { normalizeArrivalRequest, type ArrivalDatabaseStore } from "@sync-stellar/funding";
import type { SigningChoice } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { arrivalRouteStatus, chainOf, DEPOSIT_RECEIVER_CODE_HASH, STELLAR } from "@sync-stellar/plugin-cctp";
import type { GroupArrival, GroupArrivalRequest } from "@sync-stellar/schemas";
import type { AssetGroupsPort } from "../asset-groups.ts";
import type { ContractRequest } from "../contract-deployer.ts";

export interface GroupDepositReceivers {
  addressOf(salt: Buffer): string;
  deploy(request: ContractRequest, attempt: number): Promise<{ exists: boolean }>;
}

export interface GroupArrivalsDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly store: ArrivalDatabaseStore;
  readonly groups: AssetGroupsPort;
  readonly receivers: GroupDepositReceivers;
  readonly ownAccount: (userId: string) => Promise<string | null>;
  /** Refused unless the server's setting names the chain, its code is still the pinned one and a worker follows burns. */
  readonly routeOpen: (sourceDomain: number) => Promise<void>;
}

/** How long the member's approval stands, and no longer than the group's rules do. */
const STANDS_SECONDS = 24 * 3600;
/** On top of the chain's standard finality: approving and burning there, then minting and settling here. */
const HANDLING_SECONDS = 15 * 60;
/** The vault's own least. */
const MIN_SHARES = 10_000n;

const digest = (label: string, userId: string, key: string) => createHash("sha256").update(`sync-stellar/${label}/${userId}/${key}`).digest();
const scAddress = (a: string) => Address.fromString(a).toScVal();
const bytes = (hex: string | Buffer) => xdr.ScVal.scvBytes(typeof hex === "string" ? Buffer.from(hex, "hex") : hex);

/** As the vault computes it: SHA-256 over the XDR of the member, the receiver and the nonce. */
export function chainIntentId(member: string, receiver: string, nonce: Buffer): string {
  return createHash("sha256").update(scAddress(member).toXdr()).update(scAddress(receiver).toXdr()).update(nonce).digest("hex");
}

export interface IntentTerms {
  readonly vault: string; readonly member: string; readonly receiver: string; readonly intentId: string; readonly nonce: string;
  readonly maxAtoms: bigint; readonly minAtoms: bigint; readonly minShares: bigint; readonly mandateHash: string; readonly expiresAt: number;
}

/** The one call the member signs. The struct's fields go in the order the contract reads a map: by name. */
export function registerIntentCall(t: IntentTerms): assetCalls.Call {
  const field = (name: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val });
  const intent = xdr.ScVal.scvMap([
    field("expires_at", nativeToScVal(BigInt(t.expiresAt), { type: "u64" })), field("id", bytes(t.intentId)),
    field("mandate_hash", bytes(t.mandateHash)), field("max_amount", nativeToScVal(t.maxAtoms, { type: "i128" })),
    field("member", scAddress(t.member)), field("min_shares", nativeToScVal(t.minShares, { type: "i128" })),
    field("receiver", scAddress(t.receiver)),
  ]);
  return {
    kind: "REGISTER_INTENT", contract: t.vault, fn: "register_intent", transfers: [],
    args: [
      { name: "intent", type: "scval", val: intent }, { name: "nonce", type: "bytes32", val: bytes(t.nonce) },
      { name: "min_amount", type: "i128", val: nativeToScVal(t.minAtoms, { type: "i128" }) },
    ],
  };
}

export function createGroupArrivals(deps: GroupArrivalsDeps) {
  const { pool, client, store, receivers } = deps;

  return async function intoGroup(userId: string, groupId: string, input: GroupArrivalRequest, key: string, choice?: SigningChoice): Promise<GroupArrival> {
    const { account } = await memberGroup(pool, userId, groupId);
    // Only a member who stands in the group with their own passkey account: that is where the money goes if it cannot go in.
    if (!account || (await deps.ownAccount(userId)) !== account) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "account" });
    const group = await findGroup(pool, groupId);
    if (!group?.ready) throw new Refusal("NOT_DEPLOYED");
    if (group.mode !== "USDC_ONLY") throw new Refusal("REQUEST_INVALID", { field: "mode" });
    const vault = group.addresses.vault;

    const salt = digest("chain-deposit", userId, key);
    const nonce = digest("chain-deposit-nonce", userId, key);
    const receiver = receivers.addressOf(salt);
    const intentId = chainIntentId(account, receiver, nonce);

    let arrival = await store.ownedByKey(userId, key);
    if (!arrival) {
      if (arrivalRouteStatus(input.sourceDomain).status === "BLOCKED_PROVIDER") throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "sourceDomain" });
      const chain = chainOf(input.sourceDomain);
      if (input.sourceToken.toLowerCase() !== chain.usdc.toLowerCase()) throw new Refusal("REQUEST_INVALID", { field: "sourceToken" });
      await deps.routeOpen(input.sourceDomain);
      const amount = BigInt(input.amountAtoms);
      const minShares = BigInt(input.minSharesAtoms);
      if (amount % 10n !== 0n) throw new Refusal("REQUEST_INVALID", { field: "amountPrecision" });
      await chainReads.verifyLinks(client, group);
      const active = await chainReads.readActive(client, group.addresses.mandate);
      const now = Number(await chainReads.closeTime(client));
      if (!active || active.paused || now >= Number(active.params.expiresAt)) throw new Refusal("MANDATE_NOT_OPEN");
      if (!active.params.members.includes(account)) throw new Refusal("NOT_A_VOTER");
      const expiresAt = Math.min(now + STANDS_SECONDS, Number(active.params.expiresAt));
      if (expiresAt < now + chain.standardSeconds + HANDLING_SECONDS) throw new Refusal("MANDATE_NOT_OPEN", { field: "expiresSoon" });
      const quoted = await chainReads.previewDeposit(client, vault, 0, amount);
      if (minShares < MIN_SHARES || quoted.shares < minShares) throw new Refusal("REQUEST_INVALID", { field: "MinShares" });
      const intent = normalizeArrivalRequest({
        kind: "GROUP", sourceDomain: input.sourceDomain, claimId: intentId, amountAtoms: amount, maxFeeAtoms: 0n, recovery: account,
        destination: { type: "RECEIVER", address: receiver, recipient: vault, expiresAt },
      });
      arrival = await store.insert(intent, userId, key, null);
      await pool.query(
        `INSERT INTO bridge_group_deposits (arrival_id, group_id, user_id, vault, member, mandate_hash, min_shares, nonce)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (arrival_id) DO NOTHING`,
        [intent.id, groupId, userId, vault, account, active.hash, String(minShares), nonce.toString("hex")]);
    }

    const terms = arrival.intent;
    const { rows } = await pool.query<{ group_id: string; mandate_hash: string; min_shares: string }>(
      "SELECT group_id, mandate_hash, min_shares FROM bridge_group_deposits WHERE arrival_id = $1", [terms.id]);
    const held = rows[0];
    const d = terms.destination;
    if (!held || held.group_id !== groupId || d.type !== "RECEIVER" || terms.claimId !== intentId || terms.amountAtoms !== BigInt(input.amountAtoms)) {
      throw new Refusal("IDEMPOTENCY_CONFLICT");
    }
    const failed = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`contract:${receiver}:%`]);
    const made = await receivers.deploy({
      sessionId: userId, accountId: userId, groupId, wasmHash: DEPOSIT_RECEIVER_CODE_HASH, salt,
      constructorArgs: [scAddress(vault), scAddress(STELLAR.usdc), bytes(intentId), scAddress(account), scAddress(account)],
    }, failed.rows[0]!.n + 1);
    if (!made.exists) throw new Refusal("RECEIVER_NOT_READY", { field: "deploy" });

    const answer = { id: terms.id, groupId, receiver, expiresAt: d.expiresAt };
    // Registered already: there is nothing left to sign, and the burn may be asked for.
    const registered = (await readContract(client, vault, "intent", [bytes(intentId)])).value;
    if (registered) return { ...answer, operation: null };
    const prepared: Prepared = {
      call: registerIntentCall({
        vault, member: account, receiver, intentId, nonce: nonce.toString("hex"), maxAtoms: terms.amountAtoms, minAtoms: terms.minReceivedAtoms,
        minShares: BigInt(held.min_shares), mandateHash: held.mandate_hash, expiresAt: d.expiresAt,
      }),
      summary: `Let ${terms.amountAtoms} USDC atoms arriving at ${receiver} join this group for at least ${held.min_shares} shares`,
      consent: {
        deadline: new Date(d.expiresAt * 1000).toISOString(), operationId: null, amounts: { usdcAtoms: String(terms.amountAtoms), xlmAtoms: "0" },
        maxAmounts: null, sharesAtoms: null, minSharesAtoms: held.min_shares, minAmounts: null, rulesHash: held.mandate_hash, allowPriced: null,
      },
    };
    return { ...answer, operation: await deps.groups.operation(userId, groupId, prepared, choice) };
  };
}
