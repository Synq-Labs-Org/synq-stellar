/**
 * The rules a member signs, checked before the passkey is asked. For a proposal the whole terms are in the call; for an
 * approval the call holds only their hash, so the server sends the bytes and they must hash to it. Either way they are
 * read by lib/asset-groups-params.ts, compared with what is on screen and with the group, and the words shown are made
 * from them.
 */
import { coinAt, slotOf, type Coin } from "./asset-groups.ts";
import type { AssetGroupMode, AssetOperation, AssetTermsDto } from "@sync-stellar/schemas";
import { fromBase64Url, verifyPrepared } from "./signing.ts";
import { TESTNET_NETWORK_ID } from "./network.ts";
import { agentPublicKey, NO_AGENT_PIN_MESSAGE, TOKENS } from "./pins.ts";
import { assetPins, Refused, verifyAssetContractsOnChain, type GroupContracts } from "./asset-groups-check.ts";
import { decodeParams, fromHex, type AgentLimits, type AssetParams } from "./asset-groups-params.ts";

/** What the screen says the new rules are. */
export interface ShownTerms {
  mode: AssetGroupMode;
  /** The version in force, or 0 before any: a proposal must be a later one. */
  after: number;
  members: readonly string[];
  limits: AssetTermsDto["limits"] | null;
  pools: readonly { pool: string; asset: Coin; maxExposureBps: number }[];
  payee: string | null;
  periodSeconds: number;
  approvalDays: number;
  expiresDays: number;
  /** When the agent stops. Left out: with the rules. */
  agentExpiresDays?: number;
  /** Null: the caps the server recommends, with priced deposits off. */
  price: AssetTermsDto["price"];
  /** The written terms sent with the proposal, if any. Only their hash is signed. */
  termsText?: string;
  /** Set where `termsText` was not typed but carried on: the hash of the words in the rules in force. */
  wordsInForce?: string;
}

export interface ReviewedPool { pool: string; codeHash: string; coins: readonly string[]; name?: string; warnings?: readonly string[] }
/** What a signer is told about a pool, whatever its state. The server's review says the same (packages/asset-groups). */
const BY_HAND = "Prices in this pool are set by hand.";
const ONE_KEY = "One key can change this pool's settings.";
/** The lending pools this build has reviewed, as the server holds them (packages/asset-groups); a test compares the two. */
const BUILD_POOLS: readonly ReviewedPool[] = [{
  pool: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
  name: "Blend lending pool",
  warnings: [BY_HAND, ONE_KEY],
  codeHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
  coins: [TOKENS.USDC, TOKENS.XLM],
}, {
  pool: "CB3447A446DY3USGWPIDXTNQHF5EX24XDQA2EN6TAZP62JTPBTNOA52Q",
  name: "Second Blend lending pool",
  warnings: [BY_HAND],
  codeHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
  coins: [TOKENS.XLM],
}, {
  pool: "CDGXURJ3RCHLYM2RSZGKQQQ52Y2BRXDZZCWLYJEUDVC2S3BE323RNMEK",
  name: "Sync's own test pool",
  warnings: ["Sync runs this pool itself. It is on the test network and holds only test money.", "Prices come from a public test feed.", ONE_KEY],
  codeHash: "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
  coins: [TOKENS.USDC, "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ"],
}];
let pools = BUILD_POOLS;
export const reviewedPools = (): readonly ReviewedPool[] => pools;
/** For tests, which lend to pools that do not exist. */
export function setReviewedPools(list: readonly ReviewedPool[] | null): void { pools = list ?? BUILD_POOLS; }

/** Why these rules may not be signed or started for the sake of a pool. Rules that leave a pool out raise nothing for it. */
export function poolProblems(p: AssetParams): string[] {
  return p.pools.flatMap((r) => {
    const found = pools.find((x) => x.pool === r.pool && x.coins.includes(r.asset === 0 ? p.usdc : p.xlm));
    if (!found) return ["A lending pool in these rules is not one Sync has reviewed. Remove it from the rules to go on."];
    return r.wasmHash === found.codeHash ? [] : ["A lending pool in these rules does not run the code Sync reviewed."];
  });
}

/** Whether rules name this group's own contracts and coins: a euro group's first coin is EURC, any other's USDC. */
export const namesOwnContracts = (p: AssetParams, contracts: { vault: string; authority: string }, mode: string | null): boolean =>
  p.vault === contracts.vault && p.authority === contracts.authority
  && p.usdc === TOKENS[mode === "EURC_ONLY" ? "EURC" : "USDC"] && p.xlm === TOKENS.XLM;

const UNREADABLE = "The rules cannot be read, so nothing is signed.";
export function readTerms(bytes: () => Uint8Array): AssetParams {
  try { return decodeParams(bytes()); } catch { throw new Refused([UNREADABLE]); }
}
export async function sha256Hex(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const same = (a: unknown, b: unknown): boolean => {
  const text = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? `${x}n`
    : x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1))) : x));
  return text(a) === text(b);
};
const agentLimits = (l: AssetTermsDto["limits"]["USDC"] | undefined): AgentLimits => ({
  maxAction: BigInt(l?.maxActionAtoms ?? 0), maxPeriodSpend: BigInt(l?.maxPeriodSpendAtoms ?? 0), agentBudget: BigInt(l?.agentBudgetAtoms ?? 0),
  minLiquidBps: l?.minLiquidBps ?? 0, expenseMaxOp: BigInt(l?.expenseMaxOpAtoms ?? 0), expenseMaxPeriod: BigInt(l?.expenseMaxPeriodAtoms ?? 0),
});
/** Times are chosen by the server from the days asked for; this much apart is the same. */
const SLACK = 900n;

/** Everything but the times: the terms against the group and against what is listed on screen. */
function bodyProblems(p: AssetParams, shown: Omit<ShownTerms, "approvalDays" | "expiresDays" | "agentExpiresDays" | "termsText" | "wordsInForce">, group: GroupContracts, must: (ok: boolean, problem: string) => void): void {
  const pinnedAgent = agentPublicKey();
  must(pinnedAgent !== null, NO_AGENT_PIN_MESSAGE);
  if (pinnedAgent !== null) must(p.agent === pinnedAgent, "The rules name another agent than this app trusts.");
  must(p.networkId === TESTNET_NETWORK_ID, "The rules are not for Stellar testnet.");
  must(p.vault === group.vault, "The rules are for another group's vault.");
  must(p.authority === group.authority, "The rules name another contract to hold the agent's powers.");
  // The group's first coin: the reviewed EURC contract in a euro group, USDC otherwise.
  const first = coinAt(shown.mode, 0);
  must(p.usdc === TOKENS[first] && p.xlm === TOKENS.XLM, first === "EURC" ? "The rules name another coin than the reviewed EURC." : "The rules name other coins than USDC and XLM.");
  must(p.mode === shown.mode, "The rules change what the group holds.");
  must(same([...p.members].sort(), [...shown.members].sort()), "The members in the rules are not exactly those shown.");
  must(same(p.assets, [agentLimits(shown.limits?.[first]), agentLimits(shown.limits?.XLM)]), "What the agent may do differs from what is shown.");
  must(same(p.pools.map((r) => `${r.pool} ${r.asset} ${r.maxExposureBps}`).sort(),
    shown.pools.map((r) => `${r.pool} ${slotOf(r.asset)} ${r.maxExposureBps}`).sort()), "The lending pools differ from those shown.");
  must(!p.pools.some((r) => r.pool === group.mandate) && !p.expensePayee.includes(group.mandate), "The rules name the group's own rules contract as a pool or payee.");
  for (const problem of poolProblems(p)) must(false, problem);
  must(same(p.expensePayee, shown.payee ? [shown.payee] : []), "Who expenses may be paid to differs from what is shown.");
  must(p.periodSecs === BigInt(shown.periodSeconds), "The spending period differs from what is shown.");
  // How old a price may be is fixed by the server and shown nowhere as a choice, so only its own figures pass.
  const ages = p.price[0];
  if (ages) must(ages.reflectorMaxAge === 600n && ages.xlmMaxAge === 14_400n && ages.usdcMaxAge === 90_000n, "The price limits differ from those shown.");
  const got = p.price[0];
  if (shown.mode !== "MIXED") must(!got, "A one-coin group's rules may name no price.");
  else if (!got) must(false, "The rules have no price limits.");
  else if (!shown.price) must(!got.pricedDeposit, "The rules would turn on adding one coin at a price.");
  else {
    const s = shown.price;
    must(got.pricedDeposit === s.pricedDeposit, s.pricedDeposit ? "The rules would not turn on adding one coin at a price." : "The rules would turn on adding one coin at a price.");
    const cap = (c: { bps: number; amountAtoms: string }) => ({ bps: c.bps, amount: BigInt(c.amountAtoms) });
    must(same(
      [got.haircutBps, got.maxDivergenceBps, got.minRate, got.maxRate, got.op, got.member, got.period, got.lifeBps, got.xlmMinBps, got.xlmMaxBps],
      [s.haircutBps, s.maxDivergenceBps, BigInt(s.minRate), BigInt(s.maxRate), cap(s.op), cap(s.member), cap(s.period), s.lifeBps, s.xlmMinBps, s.xlmMaxBps],
    ), "The price limits differ from those shown.");
  }
}

export function termsProblems(p: AssetParams, shown: ShownTerms, group: GroupContracts, now: number): string[] {
  const found: string[] = [];
  const must = (ok: boolean, problem: string): void => { if (!ok) found.push(problem); };
  bodyProblems(p, shown, group, must);
  must(p.version > shown.after, "The rules are not a new version.");
  const seconds = BigInt(Math.floor(now / 1000));
  const near = (v: bigint, days: number): boolean => {
    const off = v - seconds - BigInt(days) * 86_400n;
    return off <= SLACK && off >= -SLACK;
  };
  must(near(p.approvalDeadline, shown.approvalDays), "The time to sign differs from what is shown.");
  must(near(p.expiresAt, shown.expiresDays), "How long the rules last differs from what is shown.");
  must(near(p.agentExpiresAt, shown.agentExpiresDays ?? shown.expiresDays) && p.agentExpiresAt <= p.expiresAt, "How long the agent keeps its powers differs from what is shown.");
  return found;
}

const unix = (time: string): bigint => BigInt(Math.floor(Date.parse(time) / 1000) || 0);

/** What the server signs in place of written terms when a proposal has none: `NO_TERMS_TEXT` in packages/asset-groups. */
export const NO_TERMS_TEXT = "No further written terms.";

export type Written = { kind: "NONE" | "MISSING" | "CHANGED" } | { kind: "TEXT"; text: string };

/** The written terms a version refers to by hash, read from the text the server sent. Only text that matches the hash is ever returned. */
export async function readWritten(text: string | null, termsHash: string): Promise<Written> {
  const hashOf = (words: string) => sha256Hex(new TextEncoder().encode(words));
  if ((await hashOf(NO_TERMS_TEXT)) === termsHash) return { kind: text === null || text === NO_TERMS_TEXT ? "NONE" : "CHANGED" };
  if (text === null) return { kind: "MISSING" };
  return (await hashOf(text)) === termsHash ? { kind: "TEXT", text } : { kind: "CHANGED" };
}

/**
 * A proposed version as the server describes it, against the bytes to be signed. Returns the terms read from the bytes.
 * `encoded` is lowercase hex, `hash` the hash the call is about.
 */
export async function checkApproval(
  encoded: string | null, hash: string, told: AssetTermsDto, mode: AssetGroupMode, group: GroupContracts, now: number,
): Promise<AssetParams> {
  if (!encoded) throw new Refused(["The server did not send these rules in the form that is signed, so nothing can be signed."]);
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = fromHex(encoded); } catch { throw new Refused([UNREADABLE]); }
  const p = readTerms(() => bytes);
  const found: string[] = [];
  const must = (ok: boolean, problem: string): void => { if (!ok) found.push(problem); };
  must((await sha256Hex(bytes)) === hash && told.hash === hash, "These are not the rules whose reference you are signing.");
  bodyProblems(p, {
    mode, after: 0, members: told.members.map((m) => m.address), limits: told.limits, pools: told.pools, payee: told.expensePayee,
    periodSeconds: told.periodSeconds, price: told.price,
  }, group, must);
  must(told.mode === mode, "The rules change what the group holds.");
  must(same(p.pools.map((r) => `${r.pool} ${r.asset} ${r.wasmHash}`).sort(), told.pools.map((r) => `${r.pool} ${slotOf(r.asset)} ${r.wasmHash}`).sort()),
    "The code of a lending pool differs from what is shown.");
  must(p.version === told.version, "The version differs from what is shown.");
  must(p.agent === told.agent, "The agent differs from the one shown.");
  must(p.approvalDeadline === unix(told.approvalDeadline), "The time to sign differs from what is shown.");
  must(p.expiresAt === unix(told.expiresAt), "How long the rules last differs from what is shown.");
  must(p.agentExpiresAt === unix(told.agentExpiresAt), "When the agent stops differs from what is shown.");
  must(p.approvalDeadline > BigInt(Math.floor(now / 1000)), "The time to sign these rules has passed.");
  const written = await readWritten(told.termsText, p.termsHash);
  must(written.kind !== "MISSING", "These rules refer to written terms that the server did not send, so nothing can be signed.");
  must(written.kind !== "CHANGED", "The written terms are not the ones the rules refer to.");
  if (found.length) throw new Refused([...new Set(found)]);
  return p;
}

/** Checks that active or proposed rules bytes match their hash and name the build's pinned agent. */
export async function verifyRulesAgent(encoded: string | null, hash: string): Promise<AssetParams> {
  if (!encoded) throw new Refused(["The server did not send these rules in the form that is signed, so nothing can be signed."]);
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = fromHex(encoded); } catch { throw new Refused([UNREADABLE]); }
  if ((await sha256Hex(bytes)) !== hash) throw new Refused(["These are not the rules whose reference you are signing."]);
  const p = readTerms(() => bytes);
  const pinnedAgent = agentPublicKey();
  if (!pinnedAgent) throw new Refused([NO_AGENT_PIN_MESSAGE]);
  if (p.agent !== pinnedAgent) throw new Refused(["The rules name another agent than this app trusts."]);
  return p;
}

/** The rules as the bytes that will be signed have them, refused unless they are the ones the person entered. */
export async function proposedTerms(bytes: Uint8Array<ArrayBuffer>, shown: ShownTerms, group: GroupContracts, now: number): Promise<AssetParams> {
  const terms = readTerms(() => bytes);
  const problems = termsProblems(terms, shown, group, now);
  if ((await sha256Hex(new TextEncoder().encode(shown.termsText ?? NO_TERMS_TEXT))) !== terms.termsHash) problems.push("The written terms are not the ones you entered.");
  if (shown.wordsInForce !== undefined && terms.termsHash !== shown.wordsInForce) problems.push("The written terms are not the ones the rules in force hold.");
  if (problems.length) throw new Refused(problems);
  return terms;
}

/** Every check, then the passkey request whose challenge was computed here. */
export async function checkProposal(operation: AssetOperation, shown: ShownTerms, group: GroupContracts, member: string, now: number) {
  const refuse = (problem: string): never => { throw new Refused([problem]); };
  const fixed = assetPins() ?? refuse("This app does not yet know which group contracts are genuine, so it signs nothing. These actions stay off until the contracts are reviewed.");
  if (group.vaultCode !== fixed.vaultCode || group.mandateCode !== fixed.mandateCode || (group.authorityCode !== undefined && group.authorityCode !== fixed.authorityCode)) {
    refuse("This group's contracts are not the reviewed ones this app knows.");
  }
  const call = operation.invocation;
  const [proposer, params] = call.args;
  if (call.contract !== group.mandate) refuse("The contract called is not this group's.");
  if (call.function !== "propose" || call.args.length !== 2 || call.subInvocations.length) refuse("The action to be signed is not the one you chose.");
  if (proposer?.value !== member) refuse("The proposal is in another member's name.");
  if (params?.type !== "scval") refuse("The new rules cannot be read, so nothing is signed.");
  await proposedTerms(fromBase64Url(params!.value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")), shown, group, now);
  const verified = await verifyPrepared(operation, now);
  await verifyAssetContractsOnChain(group);
  return verified;
}
