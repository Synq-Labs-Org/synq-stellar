/**
 * The only gate before a passkey is asked to sign anything of a group that holds USDC, XLM or both. The authorization
 * entry is decoded here and compared, field by field, with what is on screen, with what the member typed and with the
 * code hashes fixed in this build. The server's summary is not trusted. Any difference refuses.
 */
import { releasedAssetGroups } from "@sync-stellar/schemas";
import { contractFacts, NoAnswer } from "./chain-read.ts";
import { TESTNET_PASSPHRASE } from "./network.ts";
import { authDigest, decodeEntry, toBase64Url, type Call, type Entry, type Value } from "./signing.ts";
import { TOKENS } from "./pins.ts";
import { COINS, coinAmount, slotOf, type Coin, type Pair } from "./asset-groups.ts";

/** The vault, mandate and authority code this build accepts, from TESTNET_ASSET_GROUPS. While empty every action refuses. */
export interface AssetPins { vaultCode: string; mandateCode: string; authorityCode: string }
const released = releasedAssetGroups();
let pins: AssetPins | null = released && { vaultCode: released.vault, mandateCode: released.mandate, authorityCode: released.authority };
export const assetPins = (): AssetPins | null => pins;
export function setAssetPins(next: AssetPins | null): void {
  pins = next;
}

/** The group as the screen shows it. */
export interface GroupContracts {
  vault: string; mandate: string; vaultCode: string; mandateCode: string;
  /** The contract that holds the agent's powers. Only the rules name it. */
  authority: string;
  authorityCode?: string;
  /** A euro group: its vault's first coin must be the reviewed EURC, not USDC. */
  euro?: boolean;
}

/** A coin given up on leaving, named by the member: all free cash, the cash kept for queued exits, or one pool. */
export type Leg = { kind: "Free" | "Reserved"; coin: Coin } | { kind: "Pool"; pool: string; coin: Coin };

/** What the member chose, as written on screen. Amounts are atoms; times are Unix seconds. */
export type Action =
  | { fn: "deposit"; coin: Coin; amount: bigint; minShares: bigint; mandateHash: string; deadline: number; opId: string; allowPriced: boolean }
  | { fn: "deposit_ratio"; most: Pair; take: Pair; minShares: bigint; mandateHash: string; deadline: number; opId: string }
  | { fn: "redeem_in_kind"; shares: bigint; min: Pair; forfeit: readonly Leg[]; opId: string }
  | { fn: "request_redeem"; shares: bigint; min: Pair; deadline: number; opId: string }
  | { fn: "cancel_redeem"; requestId: string }
  | { fn: "unwind_for_exit"; requestId: string; pool: string; coin: Coin }
  | { fn: "approve"; hash: string }
  | { fn: "pause" }
  | { fn: "revoke_agent" }
  | { fn: "pay_out_former"; holder: string };

/** How long a deposit's own deadline may lie ahead, and how long a queued exit may stay open. */
export const MAX_DEPOSIT_SECS = 3600;
export const MAX_REDEEM_SECS = 30 * 86_400;
/** An approval stays usable no longer than this. */
const MAX_LIFE_MS = 10 * 60_000;

const address = (v: string): Value => ({ t: "address", v });
const i128 = (v: bigint): Value => ({ t: "i128", v: String(v) });
const u32 = (v: number): Value => ({ t: "u32", v: String(v) });
const u64 = (v: number): Value => ({ t: "u64", v: String(v) });
const bytes = (v: string): Value => ({ t: "bytes", v });
const symbol = (v: string): Value => ({ t: "symbol", v });
const leg = (l: Leg): Value => ({ t: "vec", v: l.kind === "Pool" ? [symbol("Pool"), address(l.pool), u32(slotOf(l.coin))] : [symbol(l.kind), u32(slotOf(l.coin))] });

interface Named { contract: string; args: [string, Value][]; sub: { label: string; call: Call }[] }

/** The one call tree this action may sign. */
export function expectedCall(action: Action, group: GroupContracts, member: string): Named {
  const transfer = (coin: Coin, amount: bigint): { label: string; call: Call } => ({
    label: coinAmount(amount, coin),
    call: { contract: TOKENS[coin], fn: "transfer", args: [address(member), address(group.vault), i128(amount)], sub: [] },
  });
  const me: [string, Value] = ["member", address(member)];
  const payer: [string, Value] = ["payer", address(member)];
  const on = (contract: string, args: [string, Value][], sub: Named["sub"] = []): Named => ({ contract, args, sub });
  switch (action.fn) {
    case "deposit":
      return on(group.vault, [payer, me, ["coin", u32(slotOf(action.coin))], ["amount", i128(action.amount)], ["lowest shares", i128(action.minShares)],
        ["group rules", bytes(action.mandateHash)], ["deadline", u64(action.deadline)], ["operation reference", bytes(action.opId)],
        ["use of a price", { t: "bool", v: String(action.allowPriced) }]], [transfer(action.coin, action.amount)]);
    case "deposit_ratio":
      return on(group.vault, [payer, me, ["most USDC", i128(action.most[0])], ["most XLM", i128(action.most[1])], ["lowest shares", i128(action.minShares)],
        ["group rules", bytes(action.mandateHash)], ["deadline", u64(action.deadline)], ["operation reference", bytes(action.opId)]],
      COINS.flatMap((c, i) => (action.take[i]! > 0n ? [transfer(c, action.take[i]!)] : [])));
    case "redeem_in_kind":
      return on(group.vault, [me, ["shares", i128(action.shares)], ["lowest USDC", i128(action.min[0])], ["lowest XLM", i128(action.min[1])],
        ["what you give up", { t: "vec", v: action.forfeit.map(leg) }], ["operation reference", bytes(action.opId)]]);
    case "request_redeem":
      return on(group.vault, [me, ["shares", i128(action.shares)], ["lowest USDC", i128(action.min[0])], ["lowest XLM", i128(action.min[1])],
        ["deadline", u64(action.deadline)], ["operation reference", bytes(action.opId)]]);
    case "cancel_redeem":
      return on(group.vault, [["who cancels", address(member)], me, ["request", bytes(action.requestId)]]);
    case "unwind_for_exit":
      return on(group.vault, [me, ["request", bytes(action.requestId)], ["pool", address(action.pool)], ["coin", u32(slotOf(action.coin))]]);
    case "pay_out_former":
      return on(group.vault, [me, ["former member", address(action.holder)]]);
    case "approve":
      return on(group.mandate, [me, ["group rules", bytes(action.hash)]]);
    case "pause": case "revoke_agent":
      return on(group.mandate, [me]);
  }
}

/** Rules that hold whatever the server sends: what was chosen on screen must itself be allowed. */
export function actionProblems(action: Action, now: number): string[] {
  const found: string[] = [];
  const seconds = Math.floor(now / 1000);
  const hex32 = (v: string): boolean => /^[0-9a-f]{64}$/.test(v);
  if ("deadline" in action) {
    const most = action.fn === "request_redeem" ? MAX_REDEEM_SECS : MAX_DEPOSIT_SECS;
    if (!(action.deadline > seconds)) found.push("The deadline has passed.");
    else if (action.deadline - seconds > most) found.push("The deadline is further away than this app allows.");
  }
  if ("opId" in action && !hex32(action.opId)) found.push("The operation reference cannot be read.");
  if (action.fn === "deposit" && (action.amount <= 0n || action.minShares <= 0n)) found.push("The amount or the lowest number of shares is nothing.");
  if (action.fn === "deposit_ratio") {
    if (action.minShares <= 0n || (action.take[0] <= 0n && action.take[1] <= 0n)) found.push("The amount or the lowest number of shares is nothing.");
    if (action.take.some((t, i) => t < 0n || t > action.most[i]!)) found.push("More would be taken than the most you offered.");
  }
  if ((action.fn === "redeem_in_kind" || action.fn === "request_redeem") && (action.shares <= 0n || action.min[0] < 0n || action.min[1] < 0n)) found.push("Choose how many shares to take out.");
  return found;
}

export class Refused extends Error {
  readonly problems: string[];
  readonly retryable: boolean;
  constructor(problems: string[], retryable = false) {
    super(`GROUP_MISMATCH: ${problems.join(" ")}`);
    this.problems = problems;
    this.retryable = retryable;
  }
}

const isContract = (v: string): boolean => /^C[A-Z2-7]{55}$/.test(v);

/** Only actions that put money in or grant authority ask the node; exits and stops never do. */
export const actionNeedsNode = (fn: Action["fn"]): boolean => fn === "deposit" || fn === "deposit_ratio" || fn === "approve";

/** Reads vault, mandate and authority directly from the node and requires the reviewed hashes and mutual links. */
export async function verifyAssetContractsOnChain(group: GroupContracts): Promise<void> {
  const fixed = assetPins();
  if (!fixed) throw new Refused(["This app does not yet know which group contracts are genuine, so it signs nothing. These actions stay off until the contracts are reviewed."]);
  const { vault, mandate, authority } = group;
  if (!isContract(vault) || !isContract(mandate) || !isContract(authority) || new Set([vault, mandate, authority]).size !== 3) {
    throw new Refused(["This group's contracts are not all known yet."]);
  }
  let facts: Awaited<ReturnType<typeof contractFacts>>;
  try {
    facts = await contractFacts([vault, mandate, authority]);
  } catch (error) {
    if (error instanceof NoAnswer) throw new Refused([error.message], true);
    throw new Refused([new NoAnswer().message], true);
  }
  const v = facts.get(vault)!;
  const m = facts.get(mandate)!;
  const a = facts.get(authority)!;
  if (v.code !== fixed.vaultCode || m.code !== fixed.mandateCode || a.code !== fixed.authorityCode) {
    throw new Refused(["This group's contracts are not the reviewed ones this app knows."]);
  }
  const first = TOKENS[group.euro ? "EURC" : "USDC"];
  const wired = v.links.get("mandate") === mandate && v.links.get("authority") === authority
    && v.links.get("usdc") === first && v.links.get("xlm") === TOKENS.XLM
    && m.links.get("vault") === vault && m.links.get("authority") === authority
    && m.links.get("usdc") === first && m.links.get("xlm") === TOKENS.XLM
    && a.links.get("mandate") === mandate && a.links.get("vault") === vault;
  if (!wired) throw new Refused(["This group's contracts do not name each other as expected."]);
}

export interface Payload {
  networkPassphrase: string;
  expiresAt: string;
  expiresLedger: number;
  unsignedEntry: string;
  contextRuleIds: readonly number[];
  rpId: string;
  credentialId: string;
  challenge: string;
}

export interface Checked {
  digest: Uint8Array<ArrayBuffer>;
  rpId: string;
  credentialId: string;
  /** The raw parts of what is signed, for the closed details. */
  exact: [string, string][];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const written = (v: Value): string => (v.t === "vec" ? `[${v.v.map(written).join(", ")}]` : v.t === "map" ? "map" : v.t === "void" ? "none" : v.v);

/** Every difference between the decoded call and the one this screen stands for, in plain words. */
export function callProblems(root: Call, fn: string, want: Named): string[] {
  const found: string[] = [];
  if (root.contract !== want.contract) found.push("The contract called is not this group's.");
  if (root.fn !== fn) found.push("The action to be signed is not the one you chose.");
  if (root.args.length !== want.args.length) found.push("The number of values to be signed differs.");
  else want.args.forEach(([name, value], i) => { if (!same(root.args[i], value)) found.push(`The ${name} differs from what is shown.`); });
  if (root.sub.length !== want.sub.length || want.sub.some((s, i) => !same(root.sub[i], s.call))) {
    found.push(want.sub.length ? `The money that would move is not exactly ${want.sub.map((s) => s.label).join(" and ")} from you to the group.` : "It would also move money, which this action does not.");
  }
  return found;
}

export async function checkAction(payload: Payload, action: Action, group: GroupContracts, member: string, now: number, host = globalThis.location?.hostname): Promise<Checked> {
  const refuse = (problem: string): never => { throw new Refused([problem]); };
  const early = actionProblems(action, now);
  if (early.length) throw new Refused(early);
  const fixed = assetPins() ?? refuse("This app does not yet know which group contracts are genuine, so it signs nothing. These actions stay off until the contracts are reviewed.");
  if (group.vaultCode !== fixed.vaultCode || group.mandateCode !== fixed.mandateCode || (group.authorityCode !== undefined && group.authorityCode !== fixed.authorityCode)) {
    refuse("This group's contracts are not the reviewed ones this app knows.");
  }
  if (payload.networkPassphrase !== TESTNET_PASSPHRASE) refuse("The request is not for Stellar testnet.");
  const expires = Date.parse(payload.expiresAt);
  if (!(expires > now)) refuse("This request has expired.");
  if (expires - now > MAX_LIFE_MS) refuse("The approval would stay usable for too long.");

  let entry: Entry;
  try { entry = decodeEntry(payload.unsignedEntry); } catch { return refuse("What the server sent cannot be read, so nothing is signed."); }
  if (entry.address !== member) refuse("The approval is for another account than yours.");
  if (entry.expiryLedger !== payload.expiresLedger) refuse("The approval would stay usable until another ledger than stated.");
  const want = expectedCall(action, group, member);
  const problems = callProblems(entry.root, action.fn, want);
  if (problems.length) throw new Refused(problems);

  const ids = payload.contextRuleIds;
  if (ids.length !== entry.contexts || ids.some((id) => !Number.isInteger(id) || id < 0)) refuse("The passkey rules differ from the calls.");
  const rpId = payload.rpId;
  if (!rpId || !host || (host !== rpId && !host.endsWith(`.${rpId}`))) refuse("The passkey request is for another site.");
  const digest = await authDigest(entry, ids);
  if (toBase64Url(digest) !== payload.challenge) refuse("The passkey challenge does not belong to this request.");
  if (actionNeedsNode(action.fn)) await verifyAssetContractsOnChain(group);

  return {
    digest, rpId, credentialId: payload.credentialId,
    exact: [
      ["Your account", member],
      ["Contract", want.contract],
      ["Function", action.fn],
      ...want.args.map(([name], i) => [name, written(entry.root.args[i]!)] as [string, string]),
      ...entry.root.sub.map((c) => ["Transfer", `${written(c.args[2]!)} atoms of ${c.contract} from ${written(c.args[0]!)} to ${written(c.args[1]!)}`] as [string, string]),
      ["Contract code", want.contract === group.vault ? group.vaultCode : group.mandateCode],
      ["Usable until ledger", String(payload.expiresLedger)],
    ],
  };
}
