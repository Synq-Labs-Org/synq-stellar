/**
 * A member bringing their own USDC from another chain: what this browser keeps about it, and every step that changes it.
 *
 * Money must never be sent twice. So the record is written and read back before the step it guards, and the one step
 * that can move money, `calls` to `sending`, is taken under a Web Lock from the stored record. Only the wallet's own
 * refusal goes back. Everything else that is not a hash means "not known".
 */
import type { ArrivalBurn, ArrivalQuote } from "@sync-stellar/schemas";
import { parseDecimal, USDC_DECIMALS } from "./amount.ts";
import { api, ApiFailure } from "./api.ts";
import {
  currentAccount, onChain as walletOn, readFunds, receiptOf, sendCall, shortOf, walletRefused, type Eip1193,
} from "./evmWallet.ts";
import { chainByDomain, type SourceChain } from "./chains.ts";
import { checkGroupBurn, checkPersonalBurn, SOURCE, type PersonalTerms } from "./invoiceArrivals.ts";

/** Circle's limit on one burn on Arc testnet (docs/preflight/cctp.json), in Stellar atoms. */
const MAX_ATOMS = 10_000_000n * 10n ** 7n;

/** The typed amount in Stellar atoms, or null unless it is above nothing, exact in six decimals and within the limit. */
export function amountAtoms(text: string): string | null {
  const units = parseDecimal(text, USDC_DECIMALS - 1);
  const atoms = units === null ? 0n : units * 10n;
  return atoms > 0n && atoms <= MAX_ATOMS ? String(atoms) : null;
}

export type Phase = "asking" | "calls" | "manual" | "sending" | "sent";
export interface Kept {
  v: 1;
  id: string;
  atoms: string;
  /** The chain picked, by Circle's number; absent for Arc. */
  domain?: number;
  phase: Phase;
  /** When it was started, in milliseconds. */
  at: number;
  quote: ArrivalQuote;
  calls: ArrivalBurn | null;
  /** The wallet account that approved. */
  from: string | null;
  approveHash: string | null;
  approved: boolean;
  burnHash: string | null;
  /** Set where the money is to join a group: what the passkey signed, which the calls are read against. */
  group?: KeptGroup;
}
export interface KeptGroup {
  groupId: string;
  name: string;
  receiver: string;
  claimId: string;
  expiresAt: number;
}

const PREFIX = "sync.from-chain.";
const CHANGED = "sync:from-chain";
const HASH = /^0x[0-9a-fA-F]{64}$/;
const PHASES: readonly string[] = ["asking", "calls", "manual", "sending", "sent"];

const chainOf = (kept: Pick<Kept, "domain">): SourceChain => {
  const chain = chainByDomain(kept.domain ?? SOURCE.domain);
  if (!chain) throw new Stopped("GONE");
  return chain;
};

/** Why a step was not taken. Nothing was sent by a step that throws this. */
export class Stopped extends Error {
  readonly why: Why;
  readonly problems: readonly string[];
  constructor(why: Why, problems: readonly string[] = []) {
    super(why);
    this.why = why;
    this.problems = problems;
  }
}
export type Why =
  | "BUSY" | "NOT_KEPT" | "NO_LOCKS" | "GONE" | "DIFFERS" | "WRONG_CHAIN" | "WRONG_ACCOUNT" | "SHORT_USDC" | "SHORT_GAS"
  | "UNREADABLE" | "REFUSED" | "APPROVAL_FAILED" | "APPROVAL_WAITING" | "NOT_APPROVED";

/**
 * The burns this page has asked a wallet for and not heard about, and when. Held in memory only: a reload or another
 * tab knows nothing of it, and reads "sending" as not known.
 */
const asking = new Map<string, number>();
/** Longer than this without an answer is not known, whatever the wallet may still say. */
const WALLET_ANSWER_MS = 2 * 60_000;
export const walletIsAsking = (id: string, now = Date.now()): boolean => now - (asking.get(id) ?? -Infinity) < WALLET_ANSWER_MS;
/** What a reload does to the above. For tests. */
export const forgetWalletRequests = (): void => asking.clear();

export const canLock = (): boolean => typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";

/** One tab at a time, for one account. */
async function locked<T>(account: string, work: () => T): Promise<T> {
  if (!canLock()) throw new Stopped("NO_LOCKS");
  return (await navigator.locks.request(`${PREFIX}${account}`, () => work())) as T;
}

/** "unreadable": something is kept and cannot be understood, so nothing may be assumed unsent. */
export function readKept(account: string): Kept | "unreadable" | null {
  let text: string | null;
  try { text = localStorage.getItem(`${PREFIX}${account}`); } catch { return "unreadable"; }
  if (text === null) return null;
  try {
    const k = JSON.parse(text) as Kept;
    return k.v === 1 && /^[0-9a-f]{64}$/.test(k.id) && /^[0-9]+$/.test(k.atoms) && PHASES.includes(k.phase) && !!k.quote ? k : "unreadable";
  } catch {
    return "unreadable";
  }
}

const changed = () => window.dispatchEvent(new Event(CHANGED));

/** Stored and read back, or nothing goes on. */
function store(key: string, value: unknown): void {
  const text = JSON.stringify(value);
  try {
    localStorage.setItem(key, text);
    if (localStorage.getItem(key) !== text) throw new Error();
  } catch {
    throw new Stopped("NOT_KEPT");
  }
  changed();
}
const keep = (account: string, kept: Kept) => store(`${PREFIX}${account}`, kept);
function remove(account: string): void {
  localStorage.removeItem(`${PREFIX}${account}`);
  changed();
}

/** Calls `onChange` when this or another tab writes. */
export function watchKept(onChange: () => void): () => void {
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => { window.removeEventListener(CHANGED, onChange); window.removeEventListener("storage", onChange); };
}

/** Transfers this browser is done with: seen to their end, or known or said never to have been sent. */
export function setAside(account: string): ReadonlySet<string> {
  try {
    const ids = JSON.parse(localStorage.getItem(`${PREFIX}aside.${account}`) ?? "[]") as unknown;
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}
const aside = (account: string, id: string) => store(`${PREFIX}aside.${account}`, [...setAside(account), id].slice(-50));

/** The record of exactly this transfer, in one of these phases. */
function expect(account: string, id: string, ...phases: Phase[]): Kept {
  const kept = readKept(account);
  if (!kept || kept === "unreadable" || kept.id !== id || !phases.includes(kept.phase)) throw new Stopped("GONE");
  return kept;
}

/**
 * Gets the two calls for a checked quote, once, and keeps them. Whatever fails here, nothing was sent: the calls are
 * only ever signed from what is kept.
 */
export async function takeCalls(
  account: string, quote: ArrivalQuote, atoms: string, key: string, now = Date.now(), domain: number = SOURCE.domain,
): Promise<Kept> {
  return take(account, { id: quote.id!, atoms, ...(domain === SOURCE.domain ? {} : { domain }), at: now, quote },
    () => api("arrivalBurn", { params: { id: quote.id! }, body: {}, key }),
    (calls) => checkPersonalBurn(calls, quote, { amountAtoms: atoms, account, sourceDomain: domain }, Date.now()));
}

/** The same for money that joins a group. `ask` is how the calls are come by; `group` is what the passkey signed. */
export async function takeGroupCalls(
  account: string, id: string, atoms: string, domain: number, group: KeptGroup, ask: () => Promise<ArrivalBurn>, now = Date.now(),
): Promise<Kept> {
  const quote: ArrivalQuote = { id, canBurn: true, reason: null, pair: null, claimId: group.claimId, expiresAt: group.expiresAt, summary: null };
  return take(account, { id, atoms, domain, at: now, quote, group }, ask,
    async (calls) => checkGroupBurn(calls, groupTerms({ id, atoms, domain, group }), Date.now()));
}

const groupTerms = (kept: { id: string; atoms: string; domain?: number; group: KeptGroup }) => ({
  id: kept.id, sourceDomain: kept.domain ?? SOURCE.domain, amountAtoms: kept.atoms,
  receiver: kept.group.receiver, claimId: kept.group.claimId, expiresAt: kept.group.expiresAt,
});

async function take(
  account: string, start: Pick<Kept, "id" | "atoms" | "domain" | "at" | "quote" | "group">,
  ask: () => Promise<ArrivalBurn>, check: (calls: ArrivalBurn) => Promise<string[]>,
): Promise<Kept> {
  const { id } = start;
  await locked(account, () => {
    if (readKept(account) !== null) throw new Stopped("BUSY");
    keep(account, { v: 1, ...start, phase: "asking", calls: null, from: null, approveHash: null, approved: false, burnHash: null });
  });
  let calls: ArrivalBurn;
  try {
    calls = await ask();
  } catch (failure) {
    // Refused or lost, the calls never came here. (Another tab may have dropped it first.)
    await drop(account, id).catch(() => {});
    throw failure;
  }
  const problems = await check(calls);
  if (problems.length) {
    await drop(account, id).catch(() => {});
    throw new Stopped("DIFFERS", problems);
  }
  return locked(account, () => {
    const kept: Kept = { ...expect(account, id, "asking"), calls, phase: "calls" };
    keep(account, kept);
    return kept;
  });
}

/** Forgets one that provably was not sent: no burn was ever asked of a wallet, and the calls were not shown. */
export async function drop(account: string, id: string): Promise<void> {
  await locked(account, () => {
    expect(account, id, "asking", "calls");
    aside(account, id);
    remove(account);
  });
}

/** The calls are about to be shown for a wallet this page cannot see: from now on it may have been sent. */
export async function showByHand(account: string, id: string): Promise<void> {
  await locked(account, () => keep(account, { ...expect(account, id, "calls"), phase: "manual" }));
}

/** Everything a signature depends on, read again now. */
async function ready(wallet: Eip1193, account: string, kept: Kept, from: string) {
  const chain = chainOf(kept);
  const terms: PersonalTerms = { amountAtoms: kept.atoms, account, sourceDomain: chain.domain };
  if (!kept.calls) throw new Stopped("GONE");
  const problems = kept.group ? checkGroupBurn(kept.calls, groupTerms({ ...kept, group: kept.group }), Date.now())
    : await checkPersonalBurn(kept.calls, kept.quote, terms, Date.now());
  if (problems.length) throw new Stopped("DIFFERS", problems);
  let onChain: boolean, now: string | null, funds;
  try {
    onChain = await walletOn(wallet, chain);
    now = await currentAccount(wallet);
    funds = onChain && now === from ? await readFunds(wallet, from, chain) : null;
  } catch {
    throw new Stopped("UNREADABLE");
  }
  if (!onChain) throw new Stopped("WRONG_CHAIN");
  if (now !== from || !funds) throw new Stopped("WRONG_ACCOUNT");
  const units = BigInt(kept.atoms) / 10n;
  const short = shortOf(funds, units, chain);
  if (short) throw new Stopped(short === "usdc" ? "SHORT_USDC" : "SHORT_GAS");
  return { calls: kept.calls, funds, units };
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function mined(wallet: Eip1193, hash: string, everyMs: number, tries: number) {
  for (let i = 0; i < tries; i++) {
    try {
      const found = await receiptOf(wallet, hash);
      if (found) return found;
    } catch { /* asked again */ }
    await pause(everyMs);
  }
  return null;
}

export interface Waiting { everyMs: number; tries: number }
const WAITING: Waiting = { everyMs: 1500, tries: 80 };

/**
 * Lets Circle's token messenger take exactly this amount, and waits for that to be on the chain. It moves no money, so
 * it may be asked again.
 */
export async function approve(wallet: Eip1193, account: string, id: string, from: string, waiting = WAITING): Promise<void> {
  let kept = expect(account, id, "calls");
  const { calls, funds, units } = await ready(wallet, account, kept, from);
  if (funds.allowance !== units) {
    let hash = kept.from === from ? kept.approveHash : null;
    // One already sent and not yet mined is waited for, not sent again.
    if (hash && (await receiptOf(wallet, hash).catch(() => null)) !== null) hash = null;
    if (!hash) {
      try {
        hash = await sendCall(wallet, from, calls.approve);
      } catch (error) {
        throw new Stopped(walletRefused(error) ? "REFUSED" : "UNREADABLE");
      }
      kept = expect(account, id, "calls");
      keep(account, { ...kept, from, approveHash: hash, approved: false });
    }
    const result = await mined(wallet, hash, waiting.everyMs, waiting.tries);
    if (result === null) throw new Stopped("APPROVAL_WAITING");
    if (result === "reverted") {
      keep(account, { ...expect(account, id, "calls"), approveHash: null });
      throw new Stopped("APPROVAL_FAILED");
    }
  }
  keep(account, { ...expect(account, id, "calls"), from, approved: true });
}

/**
 * The one step that moves money. Returns once the hash is kept. A wallet's refusal puts it back; any other end leaves
 * it "sending", which reads as not known and is never sent again.
 */
export async function burn(wallet: Eip1193, account: string, id: string): Promise<string> {
  const before = expect(account, id, "calls");
  if (!before.approved || !before.from) throw new Stopped("NOT_APPROVED");
  const from = before.from;
  const { calls, funds, units } = await ready(wallet, account, before, from);
  if (funds.allowance < units) {
    keep(account, { ...expect(account, id, "calls"), approved: false, approveHash: null });
    throw new Stopped("NOT_APPROVED");
  }
  await locked(account, () => keep(account, { ...expect(account, id, "calls"), phase: "sending" }));
  let hash: string;
  asking.set(id, Date.now());
  try {
    hash = await sendCall(wallet, from, calls.burn);
    asking.delete(id);
  } catch (error) {
    asking.delete(id);
    // Said again, so that the screen stops saying the wallet is being asked.
    changed();
    if (!walletRefused(error)) throw error;
    keep(account, { ...expect(account, id, "sending"), phase: "calls" });
    throw new Stopped("REFUSED");
  }
  // Kept before anything else is done with it. Where it cannot be kept the record stays "sending", which is never
  // sent again, and the hash is still returned to be reported.
  try { recordHash(account, id, hash); } catch { /* as above */ }
  return hash;
}

/** Keeps a burn's hash, whether the wallet gave it or the member did. */
export function recordHash(account: string, id: string, hash: string): void {
  if (!HASH.test(hash)) throw new Stopped("UNREADABLE");
  const kept = readKept(account);
  if (!kept || kept === "unreadable" || kept.id !== id || kept.phase === "asking") return;
  keep(account, { ...kept, phase: "sent", burnHash: hash.toLowerCase() });
}

/** Tells the server which transaction to follow. Safe to repeat: the same hash is the same report. */
export async function report(id: string, hash: string): Promise<void> {
  await api("arrivalSource", { params: { id }, body: { txHash: hash } });
}
/** The server's refusal of a hash it cannot take while another is still being looked at. */
export const hashNotTaken = (error: unknown): boolean => error instanceof ApiFailure && error.code === "REQUEST_INVALID";

/** The wallet's own receipt says the burn failed, so nothing left the wallet and it may be sent again. */
export async function failedOnChain(wallet: Eip1193, account: string, id: string): Promise<boolean> {
  const kept = expect(account, id, "sent");
  if (!kept.burnHash || !kept.calls || !(await walletOn(wallet, chainOf(kept))) || (await receiptOf(wallet, kept.burnHash)) !== "reverted") return false;
  await locked(account, () => keep(account, { ...expect(account, id, "sent"), phase: "calls", burnHash: null }));
  return true;
}

/** Its end has been seen: nothing more is shown for it. */
export async function finish(account: string, id: string): Promise<void> {
  await locked(account, () => {
    aside(account, id);
    const kept = readKept(account);
    if (kept && kept !== "unreadable" && kept.id === id) remove(account);
  });
}

/**
 * Lets go of one that may have been sent, on the member's word that their wallet shows no burn. Only once its time is
 * over. A burn that was made after all still comes back to their account when its hash is given.
 */
export async function letGo(account: string, id: string | null, expiresAt: number | null, now = Date.now()): Promise<void> {
  if (expiresAt !== null && now < expiresAt * 1000) throw new Stopped("BUSY");
  await locked(account, () => {
    if (id) aside(account, id);
    const kept = readKept(account);
    if (kept === "unreadable" || (kept && kept.id === id)) remove(account);
  });
}
