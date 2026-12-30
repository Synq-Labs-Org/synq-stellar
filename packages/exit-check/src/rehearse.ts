/**
 * The rehearsal: for every holder of a group's asset vault, their shares are read and the call the app builds for "take
 * everything out" is simulated as they would be asked to sign it. Nothing is signed or sent, and this package holds no
 * key. An error or an answer it does not know is never "could leave" and never "could not leave": it is "not checked".
 */
import { randomBytes } from "node:crypto";
import { Account, Address, Asset, Contract, nativeToScVal, rpc, scValToNative, TransactionBuilder, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { assetCalls, chainReads, type AssetGroup } from "@sync-stellar/asset-groups";
import { assertExactAuth, readContract, toWire, unanswered, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { readRules, ruleOf, type PasskeyRef } from "@sync-stellar/identity";
import type { ExitReason, ExitState, ExitUnchecked, ExitWarning } from "@sync-stellar/schemas";
import { readOnlyNode } from "./node.ts";

/** All-zero account: a simulation source that nobody can sign for. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
/** Node calls one rehearsal of one group may make. Sixteen holders need about 150. */
export const CALL_LIMIT = 300;
export const BUDGET_MS = 90_000;
/** How often a holder whose two reads and simulation were answered at different ledgers is asked again. */
const ATTEMPTS = 4;
/** About two days of ledgers. */
const SOON_LEDGERS = 34_560;
/** What an account keeps back and cannot pay fees from, with room. */
const PAYER_KEEPS = 10_000_000n;

export interface RehearsalMember {
  readonly userId: string;
  readonly account: string | null;
  /** The passkeys recorded for the member: one of them must still have its rule on the account. */
  readonly passkeys: readonly PasskeyRef[];
}
export interface RehearsalInput {
  readonly client: ChainClient;
  readonly group: AssetGroup;
  readonly members: readonly RehearsalMember[];
  readonly webauthnVerifier: string;
  /** The account that pays for a sponsored exit, or null where none does. */
  readonly payer: string | null;
  /** Addresses members set for this group alone. Their exit is signed by that key and paid by `privatePayer`. */
  readonly privateAccounts?: readonly string[];
  /** The private relayer, or null where there is none. */
  readonly privatePayer?: string | null;
  /** The most that account pays for one exit call. */
  readonly maxFeeStroops: bigint;
  readonly callLimit?: number;
  readonly budgetMs?: number;
  /** True once the process is shutting down: nothing more is asked of the node. */
  readonly stopped?: () => boolean;
}
export interface HolderRehearsal {
  /** Null for a holder who is not a member now. */
  readonly userId: string | null;
  readonly account: string | null;
  readonly state: ExitState;
  readonly reasons: readonly ExitReason[];
  readonly why: ExitUnchecked | null;
  readonly amounts: { readonly usdc: bigint; readonly xlm: bigint } | null;
  readonly shares: bigint | null;
  readonly locked: bigint | null;
  readonly ledger: number | null;
  readonly warnings: readonly ExitWarning[];
}
export interface GroupRehearsal {
  readonly ledger: number | null;
  /** Set when not even the list of holders could be read: nobody was checked. */
  readonly failed: ExitUnchecked | null;
  readonly results: readonly HolderRehearsal[];
  readonly calls: number;
}

/** Why a check that threw says nothing. */
export function whyOf(error: unknown): ExitUnchecked {
  if (error instanceof Refusal) {
    return error.code === "EXIT_CHECK_LIMIT" ? error.detail.why as ExitUnchecked : "UNKNOWN_ANSWER";
  }
  return unanswered(error) ? "NODE_UNAVAILABLE" : "UNKNOWN_ANSWER";
}

const attempt = <T>(read: Promise<T>): Promise<{ value: T } | { why: ExitUnchecked }> =>
  read.then((value) => ({ value }), (error: unknown) => ({ why: whyOf(error) }));

type Paid =
  | { amounts: { usdc: bigint; xlm: bigint }; fee: bigint; ledger: number }
  | { reason: ExitReason; ledger: number }
  | { why: ExitUnchecked; ledger: number };

/** The exit as the app builds it, asked for without minimums, so that only what the vault itself refuses is refused. */
export function exitCall(group: AssetGroup, member: string, shares: bigint): assetCalls.Call {
  return assetCalls.redeemInKind(group, { member, shares, minUsdc: 0n, minXlm: 0n, forfeit: [], opId: randomBytes(32).toString("hex") });
}

async function simulateExit(client: ChainClient, group: AssetGroup, account: string, shares: bigint): Promise<Paid> {
  const call = exitCall(group, account, shares);
  const args = call.args.map((a) => a.val);
  const server = await client.rpc();
  const tx = new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: client.network.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.fn, args, auth: [] }))
    .setTimeout(30).build();
  // "record": the node says what would have to be signed, and nothing is.
  const result = await server.simulateTransaction(tx, undefined, "record");
  const ledger = result.latestLedger;
  if (rpc.Api.isSimulationError(result)) {
    const found = /Error\(Contract, #(\d+)\)/.exec(result.error)?.[1];
    if (found === "831") return { reason: "POOL_CANNOT_PAY", ledger };
    if (found === "830") return { reason: "WORTH_NOTHING", ledger };
    return { why: "UNKNOWN_ANSWER", ledger };
  }
  // The app has no step that restores an archived entry.
  if (rpc.Api.isSimulationRestore(result)) return { reason: "ENTRY_ARCHIVED", ledger };
  if (!result.result) return { why: "UNKNOWN_ANSWER", ledger };
  // The same check as before a member signs: their own authority over exactly this call, and nobody else's.
  assertExactAuth(result.result.auth ?? [], [{ address: account, invocation: toWire({ contract: call.contract, fn: call.fn, args }) }], NOBODY);
  const paid = scValToNative(result.result.retval) as unknown;
  if (!Array.isArray(paid) || paid.length !== 2 || paid.some((n) => typeof n !== "bigint" || n < 0n)) return { why: "UNKNOWN_ANSWER", ledger };
  const [usdc, xlm] = paid as [bigint, bigint];
  return { amounts: { usdc, xlm }, fee: BigInt(result.minResourceFee) + 100n, ledger };
}

/** A contract instance: whether it is there, and whether it is archived or about to be. */
async function lifetime(client: ChainClient, contract: string): Promise<"ARCHIVED" | "ENDS_SOON" | "OK"> {
  const server = await client.rpc();
  const found = await server.getLedgerEntries(new Contract(contract).getFootprint());
  const entry = found.entries[0];
  if (!entry) throw new Refusal("CONTRACT_NOT_FOUND", { address: contract });
  const until = entry.liveUntilLedgerSeq;
  if (until === undefined) return "OK";
  if (until < found.latestLedger) return "ARCHIVED";
  return until - found.latestLedger < SOON_LEDGERS ? "ENDS_SOON" : "OK";
}

async function accountExists(client: ChainClient, account: string): Promise<boolean> {
  const server = await client.rpc();
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(account)) }));
  return (await server.getLedgerEntries(key)).entries.length > 0;
}

/** What is the same for everyone in the group. */
interface Shared {
  readonly wrongCode: boolean;
  readonly codeUnread: ExitUnchecked | null;
  readonly vaultEndsSoon: boolean;
  readonly payer: { balance: bigint | null } | { why: ExitUnchecked };
  readonly privatePayer: { balance: bigint | null } | { why: ExitUnchecked };
}

async function rehearseHolder(client: ChainClient, input: RehearsalInput, shared: Shared, account: string, member: RehearsalMember | null): Promise<HolderRehearsal> {
  const { group } = input;
  const reasons: ExitReason[] = [];
  const whys: ExitUnchecked[] = [];
  const warnings: ExitWarning[] = [];
  let shares: bigint | null = null;
  let locked: bigint | null = null;
  let amounts: HolderRehearsal["amounts"] = null;
  let ledger: number | null = null;
  const done = (): HolderRehearsal => ({
    userId: member?.userId ?? null, account,
    state: shares === 0n ? "NOTHING_IN" : reasons.length ? "CANNOT_LEAVE" : whys.length ? "NOT_CHECKED" : "CAN_LEAVE",
    reasons: shares === 0n ? [] : reasons, why: shares !== 0n && !reasons.length ? whys[0] ?? null : null,
    amounts, shares, locked, ledger, warnings,
  });

  if (shared.wrongCode) {
    reasons.push("WRONG_CODE");
    return done();
  }
  if (shared.codeUnread) whys.push(shared.codeUnread);

  // Their shares, what of them waits in the queue, and what leaving with the rest would pay, all at one ledger.
  try {
    let paid: Paid | null = null;
    let settled = false;
    for (let i = 0; i < ATTEMPTS && !settled; i++) {
      const [s, l] = await Promise.all([
        readContract(client, group.addresses.vault, "shares", [chainReads.addressVal(account)]),
        readContract(client, group.addresses.vault, "locked", [chainReads.addressVal(account)]),
      ]);
      if (typeof s.value !== "bigint" || typeof l.value !== "bigint" || l.value < 0n || l.value > s.value) {
        throw new Refusal("READ_FAILED", { fn: "shares" });
      }
      if (s.ledger !== l.ledger) continue;
      const free = s.value - l.value;
      paid = free > 0n ? await simulateExit(client, group, account, free) : null;
      if (paid && paid.ledger !== s.ledger) continue;
      [shares, locked, ledger, settled] = [s.value, l.value, s.ledger, true];
    }
    if (!settled) whys.push("CHANGED_WHILE_READING");
    else if (shares === 0n) return done();
    if (locked !== null && locked > 0n) reasons.push("WITHDRAWAL_QUEUED");
    if (settled && paid) {
      if ("reason" in paid) reasons.push(paid.reason);
      else if ("why" in paid) whys.push(paid.why);
      else {
        amounts = paid.amounts;
        if (paid.fee > input.maxFeeStroops) reasons.push("FEE_OVER_CEILING");
        // The simulation leaves out checking the passkey, so a fee close to the ceiling is not known to fit.
        else if (paid.fee * 2n > input.maxFeeStroops) whys.push("FEE_NEAR_CEILING");
        const payer = input.privateAccounts?.includes(account) ? shared.privatePayer : shared.payer;
        if ("why" in payer) whys.push(payer.why);
        else if (payer.balance === null || payer.balance < paid.fee + PAYER_KEEPS) reasons.push("PAYER_UNAVAILABLE");
      }
    }
  } catch (error) {
    whys.push(whyOf(error));
  }

  // A private member's key account may have been closed. The node records an exit for it all the same, and the ledger
  // would not take the signature.
  if (input.privateAccounts?.includes(account)) {
    const open = await attempt(accountExists(client, account));
    if ("why" in open) whys.push(open.why);
    else if (!open.value) whys.push("UNKNOWN_ANSWER");
  }

  // A member signs with their account's passkey rule. A plain key account has none to lose.
  if (account.startsWith("C")) {
    const found = await attempt(lifetime(client, account));
    if ("why" in found) whys.push(found.why);
    else if (found.value === "ARCHIVED") whys.push("ACCOUNT_ARCHIVED");
    else if (found.value === "ENDS_SOON") warnings.push("ENTRY_ENDS_SOON");
    const rules = await attempt(readRules(client, account, 0, true));
    if ("why" in rules) whys.push(rules.why);
    else {
      const usable = member
        ? member.passkeys.some((p) => ruleOf(rules.value, input.webauthnVerifier, p) !== undefined)
        : rules.value.some((r) => r.ownerShaped && r.verifier === input.webauthnVerifier);
      if (!usable) reasons.push("NO_PASSKEY_RULE");
    }
  }
  if (shared.vaultEndsSoon && !warnings.length) warnings.push("ENTRY_ENDS_SOON");
  return done();
}

export async function rehearseGroup(input: RehearsalInput): Promise<GroupRehearsal> {
  const node = readOnlyNode(input.client, { calls: input.callLimit ?? CALL_LIMIT, deadline: Date.now() + (input.budgetMs ?? BUDGET_MS) });
  const client = node.client;
  const { group } = input;
  const members = new Map(input.members.filter((m) => m.account).map((m) => [m.account!, m]));
  const skipped = (account: string | null, userId: string | null, state: ExitState, why: ExitUnchecked | null, ledger: number | null): HolderRehearsal =>
    ({ userId, account, state, reasons: [], why, amounts: null, shares: state === "NOTHING_IN" ? 0n : null, locked: null, ledger, warnings: [] });

  let holders: string[];
  let ledger: number;
  try {
    const found = await readContract(client, group.addresses.vault, "holders");
    if (found.value !== null && !Array.isArray(found.value)) throw new Refusal("READ_FAILED", { fn: "holders" });
    holders = (found.value as string[] | null) ?? [];
    ledger = found.ledger;
  } catch (error) {
    const why = whyOf(error);
    return { ledger: null, failed: why, results: input.members.map((m) => skipped(m.account, m.userId, "NOT_CHECKED", why, null)), calls: node.calls() };
  }

  const code = await chainReads.verifyCode(client, group, ["vault"]).then(() => null, (error: unknown) => ({ error }));
  const wrongCode = code !== null && code.error instanceof Refusal && code.error.code === "CAPABILITY_UNAVAILABLE";
  const vault = holders.length ? await attempt(lifetime(client, group.addresses.vault)) : { value: "OK" as const };
  const native = Asset.native().contractId(client.network.passphrase);
  const balanceOf = async (payer: string | null): Promise<Shared["payer"]> => payer === null ? { balance: null }
    : attempt(readContract(client, native, "balance", [nativeToScVal(Address.fromString(payer))]).then((read) => {
      if (typeof read.value !== "bigint") throw new Refusal("READ_FAILED", { fn: "balance" });
      return read.value;
    })).then((found) => ("why" in found ? found : { balance: found.value }));
  const payer = await balanceOf(holders.length ? input.payer : null);
  const privatePayer = await balanceOf(holders.some((h) => input.privateAccounts?.includes(h)) ? input.privatePayer ?? null : null);
  const shared: Shared = {
    wrongCode, codeUnread: code !== null && !wrongCode ? whyOf(code.error) : null,
    vaultEndsSoon: "value" in vault && vault.value === "ENDS_SOON", payer, privatePayer,
  };

  const results: HolderRehearsal[] = [];
  let silent = 0;
  let stopped: ExitUnchecked | null = null;
  // One holder at a time: this shares a node with real withdrawals.
  for (const account of holders) {
    if (input.stopped?.()) stopped = "TIMED_OUT";
    const member = members.get(account) ?? null;
    if (stopped) {
      results.push(skipped(account, member?.userId ?? null, "NOT_CHECKED", stopped, null));
      continue;
    }
    const result = await rehearseHolder(client, input, shared, account, member);
    results.push(result);
    silent = result.why === "NODE_UNAVAILABLE" ? silent + 1 : 0;
    if (silent >= 2 || result.why === "CALL_LIMIT" || result.why === "TIMED_OUT") stopped = result.why;
  }
  const holding = new Set(holders);
  for (const m of input.members) {
    if (!m.account || !holding.has(m.account)) results.push(skipped(m.account, m.userId, "NOTHING_IN", null, ledger));
  }
  return { ledger, failed: null, results, calls: node.calls() };
}
