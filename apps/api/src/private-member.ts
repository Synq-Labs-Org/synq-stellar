/**
 * A member known to one group by a key account of their own. Sync and the group know who it is; nothing put on the ledger
 * says. They sign no passkey request: the server builds the call, their one-time key signs its authorization entry, and
 * the private relayer pays and sends it. Sync's own fee account never touches such a call.
 */
import { ledgerMs } from "@sync-stellar/chain-stellar";
import { createHash, randomUUID } from "node:crypto";
import { Keypair, xdr, type Transaction } from "@stellar/stellar-sdk";
import {
  accountsOf, assetCalls, chainReads, findGroup, memberGroup, operationIdFor, type AssetGroups, type Prepared,
} from "@sync-stellar/asset-groups";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { sep53Hash, spendStepUp, stepTarget } from "@sync-stellar/identity";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import { assembleRouteTransaction, checkSigned, recordRoute, type Signable } from "@sync-stellar/private-route";
import {
  privateMemberMessage, type PrivateCall, type PrivateCallRequest, type PrivateMemberRequest, type PrivateRelayCallRequest, type PrivateRelayed,
} from "@sync-stellar/schemas";

export type RelayState = "PENDING" | "CONFIRMED" | "SPENT" | "FAILED" | "EXPIRED" | "UNKNOWN";
export interface Relayed { readonly state: RelayState; readonly txHash: string }
/**
 * The private relayer, as much of it as this needs. One `effect` is sent once: `send` records the hash before it sends,
 * and a later `send` or `lookup` of the same effect answers with what became of it. `lookup` is null where the
 * effect was never recorded. `exit` calls take money out or take authority away: the day's budget keeps room for them.
 */
export interface MemberRelayer {
  readonly address: string;
  lookup(effect: string): Promise<Relayed | null>;
  send(request: {
    effect: string;
    exit: boolean;
    build(at: { sequence: bigint; minTime: number; maxTime: number }): Promise<Transaction>;
    /** Counts it against the person; the returned function takes that back. */
    admit(): () => void;
  }): Promise<Relayed>;
}

export interface PrivateMemberPort {
  set(userId: string, sessionHash: string, groupId: string, input: PrivateMemberRequest): Promise<{ groupId: string; address: string; newRulesNeeded: boolean }>;
  prepare(userId: string, groupId: string, key: string, input: PrivateCallRequest): Promise<PrivateCall>;
  relay(userId: string, groupId: string, input: PrivateRelayCallRequest): Promise<PrivateRelayed>;
}
const off = async (): Promise<never> => { throw new Refusal("ROUTE_NOT_FOUND"); };
/** Switched off, which is the default: every route is not found. */
export const offPrivateMember: PrivateMemberPort = { set: off, prepare: off, relay: off };

/** A day's calls per person, in memory. The way out has a count of its own, so that nothing else can use it up. */
export const MEMBER_LIMITS = { other: 40, exit: 100 };
/** A prepared call is good for this long, as long as a signature of it can be. */
const PREPARED_SECONDS = 600;
/** Executions that are over. Anything else of the member's may still reach the ledger. */
const OVER = ["CONFIRMED", "RECONCILED", "REJECTED", "FAILED"];

export interface PrivateMemberDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly service: AssetGroups;
  /** Accounts that are nobody's one-time address: fee payers and the agent. */
  readonly reserved: readonly string[];
  /**
   * PRIVATE_PREVIEW=1. Off, nothing new is set up or put in and everything is not found, except the way out of someone
   * who is a private member already: their money never waits for a switch.
   */
  readonly enabled: boolean;
  /** The ASSET_GROUPS flag: off stops new deposits, and nothing else. */
  readonly depositsOn: boolean;
  /** Null until the private relayer is there: then nothing is set, prepared or sent. */
  readonly relayer: () => MemberRelayer | null;
  readonly exitKinds: ReadonlySet<string>;
  readonly named: (error: unknown) => unknown;
  readonly limits?: typeof MEMBER_LIMITS;
}

interface StoredCall {
  contract: string; fn: string;
  args: { name: string; type: assetCalls.Arg["type"]; val: string }[];
  transfers: { token: string; from: string; to: string; amount: string }[];
}
interface Row {
  id: string; kind: string; address: string; call: StoredCall; discards: string | null; expires_at: Date;
  state: "PREPARED" | "PENDING" | "CONFIRMED" | "FAILED" | "UNKNOWN"; tx_hash: string | null;
}

/** The requests that take money out or take authority away. */
const WAY_OUT: ReadonlySet<PrivateCallRequest["action"]> = new Set(["exit", "withdraw", "unwind", "cancel", "payOut", "pause", "revokeAgent"]);
const effectOf = (operationId: string) => createHash("sha256").update(`Sync private member call ${operationId}`).digest("hex");
const settled = (state: RelayState): Exclude<Row["state"], "PREPARED"> =>
  state === "SPENT" ? "CONFIRMED" : state === "EXPIRED" ? "FAILED" : state;
const signable = (row: Row): Signable => ({
  contract: row.call.contract, fn: row.call.fn, signer: row.address,
  args: row.call.args.map((a) => ({ name: a.name, type: a.type, val: xdr.ScVal.fromXdr(a.val, "base64") })),
  transfers: row.call.transfers.map((t) => ({ ...t, amount: BigInt(t.amount) })),
});

async function addressOf(db: Queryable, userId: string, groupId: string): Promise<string | null> {
  const { rows } = await db.query<{ member_address: string | null }>("SELECT member_address FROM memberships WHERE group_id = $1 AND user_id = $2", [groupId, userId]);
  return rows[0]?.member_address ?? null;
}

export function createPrivateMember(deps: PrivateMemberDeps) {
  const { pool, client, service } = deps;
  const limits = deps.limits ?? MEMBER_LIMITS;
  let day = "";
  const used = new Map<string, number>();
  const take = (exit: boolean, userId: string) => (): (() => void) => {
    const today = new Date().toISOString().slice(0, 10);
    if (day !== today) {
      day = today;
      used.clear();
    }
    const key = `${exit ? "exit" : "other"}:${userId}`;
    const count = used.get(key) ?? 0;
    if (count >= limits[exit ? "exit" : "other"]) throw new Refusal("QUOTA_EXCEEDED");
    used.set(key, count + 1);
    return () => { used.set(key, (used.get(key) ?? 1) - 1); };
  };

  const relayer = (): MemberRelayer => {
    const found = deps.relayer();
    if (!found) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "private_relayer" });
    return found;
  };
  const invalid = (field: string) => new Refusal("REQUEST_INVALID", { field });
  const reading = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw deps.named(error);
    }
  };

  /**
   * Whether the address the group knows this member by may be left behind: nothing of theirs is held under it, no open
   * proposal names it, and it is not one the first rules must still list. Rules in force may name it only while another
   * member of the chat is in them too, because only a member of the rules in force can propose the ones that replace them.
   *
   * Until those are active, the new address is not a member on chain: through Sync its owner cannot pause, stop the
   * agent, propose, deposit, pay out a former holder or remove anybody from the chat. They can approve rules that name
   * the new address. The old account stays in the old rules, so it could still pause or propose by calling the contract
   * directly; no route here signs for it again. It holds nothing and nothing of it is open.
   */
  async function requireUnused(db: Queryable, userId: string, groupId: string, current: string): Promise<void> {
    const group = await findGroup(pool, groupId);
    if (!group) return;
    if (!group.ready) {
      if (group.founders.includes(current)) throw invalid("FounderAddressFixed");
      return;
    }
    const [shares, locked, active, proposal, now] = await reading(async () => {
      await chainReads.verifyCode(client, group, ["mandate", "vault"]);
      return Promise.all([
        chainReads.readShares(client, group.addresses.vault, current), chainReads.readShares(client, group.addresses.vault, current, "locked"),
        chainReads.readActive(client, group.addresses.mandate), chainReads.readProposal(client, group.addresses.mandate), chainReads.closeTime(client),
      ]);
    });
    if (shares > 0n || locked > 0n) throw invalid("HoldsShares");
    if (active?.params.members.includes(current)) {
      const others = await accountsOf(db, groupId);
      if (!others.some((m) => m.userId !== userId && m.account && active.params.members.includes(m.account))) throw invalid("InActiveRules");
    }
    if (proposal && proposal.hash !== active?.hash && now < proposal.params.approvalDeadline && proposal.params.members.includes(current)) {
      throw invalid("InOpenProposal");
    }
    if (!active && group.founders.includes(current)) throw invalid("FounderAddressFixed");
  }

  /** There are rules in force and they do not name the address: the group has to sign new ones before it is a member on chain. */
  async function newRulesNeeded(groupId: string, address: string): Promise<boolean> {
    const group = await findGroup(pool, groupId);
    if (!group?.ready) return false;
    const active = await reading(() => chainReads.readActive(client, group.addresses.mandate));
    return !!active && !active.params.members.includes(address);
  }

  /** Anything of the member's in this group that could still reach the ledger under the address they have now. */
  async function requireNothingOpen(db: Queryable, userId: string, groupId: string): Promise<void> {
    const open = await db.query(
      `SELECT 1 FROM operations o LEFT JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
        WHERE o.user_id = $1 AND o.group_id = $2
          AND CASE WHEN e.id IS NULL THEN (o.approval->>'expiresAt')::timestamptz > clock_timestamp() ELSE e.state <> ALL($3) END
       UNION ALL SELECT 1 FROM private_operations p WHERE p.user_id = $1 AND p.group_id = $2
          AND (p.state = 'PENDING' OR (p.state = 'PREPARED' AND p.expires_at > clock_timestamp()))`, [userId, groupId, OVER]);
    if (open.rowCount) throw new Refusal("PAYMENT_PENDING", { field: "OpenOperation" });
  }

  const notFound = () => new Refusal("ROUTE_NOT_FOUND");

  async function set(userId: string, sessionHash: string, groupId: string, input: PrivateMemberRequest) {
    if (!deps.enabled) throw notFound();
    const relay = relayer();
    await memberGroup(pool, userId, groupId);
    const { address } = input;
    const message = privateMemberMessage({ networkId: client.network.networkId, groupId, userId, address });
    let proven = false;
    try {
      proven = Keypair.fromPublicKey(address).verify(sep53Hash(message), Buffer.from(input.signature, "hex"));
    } catch {
      // Not a key at all.
    }
    if (!proven) throw new Refusal("SIGNATURE_INVALID");
    if (address === relay.address || deps.reserved.includes(address)) throw invalid("address");

    const needed = await withTransaction(pool, async (db) => {
      // A new vault, a prepared call and this take turns on the group's row.
      await db.query("SELECT 1 FROM groups WHERE id = $1 FOR UPDATE", [groupId]);
      const { rows } = await db.query<{ current: string | null; chosen: string | null }>(
        `SELECT COALESCE(m.member_address, u.smart_account) AS current, m.member_address AS chosen FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE' FOR UPDATE OF m`, [groupId, userId]);
      const mine = rows[0];
      if (!mine) throw new Refusal("GROUP_NOT_FOUND");
      if (mine.chosen === address) return newRulesNeeded(groupId, address);
      // A stolen session is not enough to take a member's seat in a group.
      await spendStepUp(db, userId, sessionHash, "PRIVATE_MEMBER", stepTarget("PRIVATE_MEMBER", `${groupId}:${address}`));
      const older = await db.query(
        "SELECT 1 FROM group_contracts WHERE group_id = $1 UNION ALL SELECT 1 FROM groups WHERE id = $1 AND vault IS NOT NULL", [groupId]);
      if (older.rowCount) throw new Refusal("SCHEDULE_REFUSED", { field: "group_has_vault" });
      const group = await findGroup(db, groupId);
      if (group && group.mode !== "XLM_ONLY") throw invalid("PrivateMemberXlmOnly");
      const known = await db.query("SELECT 1 FROM wallet_bindings WHERE address = $1", [address]);
      if (known.rowCount) throw invalid("AddressTaken");
      await requireNothingOpen(db, userId, groupId);
      if (mine.current) await requireUnused(db, userId, groupId, mine.current);
      const needed = await newRulesNeeded(groupId, address);
      await db.query("UPDATE memberships SET member_address = $3, member_address_at = clock_timestamp() WHERE group_id = $1 AND user_id = $2", [groupId, userId, address])
        .catch((error: unknown) => {
          if ((error as { code?: unknown }).code === "23505") throw invalid("AddressTaken");
          throw error;
        });
      return needed;
    });
    return { groupId, address, newRulesNeeded: needed };
  }

  function build(userId: string, groupId: string, operationId: string, input: PrivateCallRequest): Promise<Prepared> {
    switch (input.action) {
      case "deposit": return service.deposit(userId, groupId, operationId, input.input);
      case "exit": return service.exit(userId, groupId, operationId, input.input);
      case "withdraw": return service.withdraw(userId, groupId, operationId, input.input);
      case "unwind": return service.unwind(userId, groupId, input.requestId, input.input);
      case "cancel": return service.cancel(userId, groupId, input.requestId);
      case "propose": return service.propose(userId, groupId, input.input);
      case "approve": return service.approve(userId, groupId, input.hash);
      case "discard": return service.discard(userId, groupId, input.hash);
      case "payOut": return service.payOut(userId, groupId, input.holder);
      case "pause": return service.safety(userId, groupId, "PAUSE");
      case "revokeAgent": return service.safety(userId, groupId, "AGENT_REVOKE");
    }
  }

  /** Records what became of a sent call. */
  async function record(row: Row, found: Relayed): Promise<Row> {
    const state = settled(found.state);
    await pool.query("UPDATE private_operations SET state = $2, tx_hash = $3, settled_at = clock_timestamp() WHERE id = $1 AND state IN ('PREPARED','PENDING')", [row.id, state, found.txHash]);
    return { ...row, state, tx_hash: found.txHash };
  }

  async function refresh(row: Row): Promise<Row> {
    if (row.state !== "PREPARED" && row.state !== "PENDING") return row;
    const found = await relayer().lookup(effectOf(row.id));
    if (found) return record(row, found);
    // It was sent, and the relayer no longer says it may stand.
    return row.state === "PENDING" ? record(row, { state: "UNKNOWN", txHash: row.tx_hash! }) : row;
  }

  /** An earlier deposit with no answer is looked up first. Until it has one, no other is prepared or sent. */
  async function settleDeposits(userId: string, groupId: string, except: string | null): Promise<void> {
    const { rows } = await pool.query<Row>(
      "SELECT * FROM private_operations WHERE user_id = $1 AND group_id = $2 AND kind = 'DEPOSIT' AND state = 'PENDING' AND id::text IS DISTINCT FROM $3",
      [userId, groupId, except]);
    for (const row of rows) {
      if ((await refresh(row)).state === "PENDING") throw new Refusal("IDEMPOTENCY_OUTCOME_UNKNOWN", { field: "deposit" });
    }
  }

  async function prepare(userId: string, groupId: string, key: string, input: PrivateCallRequest): Promise<PrivateCall> {
    const address = await addressOf(pool, userId, groupId);
    if (!deps.enabled && (!address || !WAY_OUT.has(input.action))) throw notFound();
    const relay = relayer();
    if (!address) {
      // Membership decides first: an outsider learns nothing.
      await memberGroup(pool, userId, groupId);
      throw invalid("NotPrivateMember");
    }
    if (input.action === "deposit") await settleDeposits(userId, groupId, null);
    const prepared = await reading(() => build(userId, groupId, operationIdFor(userId, groupId, `private:${key}`), input));
    const { call } = prepared;
    const own = chainReads.addressVal(address).toXdr("base64");
    if (!call.args.some((a) => a.val.toXdr("base64") === own)) throw new Refusal("PAYMENT_CHANGED");
    const stored: StoredCall = {
      contract: call.contract, fn: call.fn,
      args: call.args.map((a) => ({ name: a.name, type: a.type, val: a.val.toXdr("base64") })),
      transfers: call.transfers.map((t) => ({ ...t, amount: t.amount.toString() })),
    };
    const recorded = await reading(() => recordRoute(client, { ...call, signer: address }, relay.address));
    const operationId = randomUUID();
    const expiresAt = new Date(Date.now() + PREPARED_SECONDS * 1000);
    await withTransaction(pool, async (db) => {
      await db.query("SELECT 1 FROM groups WHERE id = $1 FOR SHARE", [groupId]);
      if (await addressOf(db, userId, groupId) !== address) throw new Refusal("PAYMENT_CHANGED");
      await db.query(
        `INSERT INTO private_operations (id, user_id, group_id, kind, address, call, discards, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [operationId, userId, groupId, call.kind, address, JSON.stringify(stored), prepared.discards ?? null, expiresAt]);
    });
    await prepared.after?.(operationId);
    return {
      operationId, kind: call.kind, groupId, networkId: client.network.networkId, address, relayer: relay.address,
      invocation: assetCalls.invocationOf(call), summary: prepared.summary, entry: recorded.entries[0]!.toXdr("base64"),
      latestLedger: recorded.latestLedger, expiresAt: expiresAt.toISOString(), terms: prepared.terms ?? null, consent: { ...prepared.consent },
    };
  }

  async function relay(userId: string, groupId: string, input: PrivateRelayCallRequest): Promise<PrivateRelayed> {
    const found = (await pool.query<Row>("SELECT * FROM private_operations WHERE id = $1 AND user_id = $2 AND group_id = $3",
      [input.operationId, userId, groupId])).rows[0];
    if (!deps.enabled && (!found || !deps.exitKinds.has(found.kind))) throw notFound();
    const port = relayer();
    if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
    const answer = (r: Row): PrivateRelayed => ({ operationId: r.id, groupId, state: r.state as PrivateRelayed["state"], txHash: r.tx_hash! });
    const row = await refresh(found);
    if (row.state !== "PREPARED") return answer(row);
    if (row.expires_at.getTime() <= Date.now()) throw new Refusal("PAYMENT_EXPIRED");
    if (await addressOf(pool, userId, groupId) !== row.address) throw new Refusal("PAYMENT_CHANGED");
    // What a passkey member's call is asked again before it is sent.
    if (row.kind === "MANDATE_PROPOSE") await reading(() => service.mayPropose(userId, groupId));
    if (row.discards) await reading(() => service.mayDiscard(userId, groupId, row.discards!));
    if (row.kind === "DEPOSIT") {
      if (!deps.depositsOn) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "asset_groups" });
      await settleDeposits(userId, groupId, row.id);
    }

    const prepared = signable(row);
    let entry: xdr.SorobanAuthorizationEntry;
    try {
      entry = xdr.SorobanAuthorizationEntry.fromXdr(input.entry, "base64");
    } catch {
      throw invalid("entry");
    }
    const { sequence: latestLedger } = await (await client.rpc()).getLatestLedger();
    try {
      checkSigned([entry], prepared, { relayer: port.address, latestLedger, passphrase: client.network.passphrase, ledgerMs: await ledgerMs(client) });
    } catch {
      throw new Refusal("SIGNATURE_INVALID");
    }
    const exit = deps.exitKinds.has(row.kind);
    const sent = await port.send({
      effect: effectOf(row.id), exit, admit: take(exit, userId),
      build: (at) => reading(() => assembleRouteTransaction(client, prepared, [entry], { relayer: port.address, ...at })),
    });
    return answer(await record(row, sent));
  }

  return {
    set, prepare, relay,
    /** Settles what was sent and never asked about again. */
    async tick(): Promise<string[]> {
      if (!deps.relayer()) return [];
      const problems: string[] = [];
      const { rows } = await pool.query<Row>("SELECT * FROM private_operations WHERE state = 'PENDING' LIMIT 100");
      for (const row of rows) await refresh(row).catch(() => problems.push("private member call: UNAVAILABLE"));
      return problems;
    },
  };
}
export type PrivateMembers = ReturnType<typeof createPrivateMember>;
