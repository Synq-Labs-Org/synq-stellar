/**
 * The only gate before a passkey or a wallet is asked to sign a payment. The authorization entry is decoded here and
 * compared, call by call, with what is on screen, with what the member typed and with contracts fixed in this build.
 * The server's own summary is not trusted. Any difference, extra call, unknown field or missing part refuses.
 */
import type { PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import type { Asked } from "./asked.ts";
import { DEFAULT_LEDGER_MS, ledgersFor } from "@sync-stellar/domain/ledger-time";
import { currentLedger, ledgerTargetMs } from "./chain-read.ts";
import { TESTNET_PASSPHRASE } from "./network.ts";
import { paymentPins, TOKENS, type Pins } from "./pins.ts";
import { accountAddressOf, authDigest, decodeEntry, toBase64Url, type Call, type Entry, type Value } from "./signing.ts";

export type Payload = PaymentSigningPayload;
type Signer = Payload["signers"][number];
export type PasskeySigner = Extract<Signer, { type: "PASSKEY" }>;
export type WalletSigner = Extract<Signer, { type: "WALLET" }>;

export interface Context {
  payment: PaymentDto;
  asked: Asked | null;
  /** The member's own account address, as the server's balances name it. */
  account: string | null;
  /** The vault of the group a contribution goes to. */
  vault: string | null;
  now: number;
}

export interface Checked {
  passkey: { digest: Uint8Array<ArrayBuffer>; rpId: string; credentialId: string; address: string } | null;
  wallet: { entry: Entry; address: string } | null;
  /** Read out of the checked entry: what the signatures cover. */
  signed: [string, string][];
}

export class Mismatch extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`PAYMENT_MISMATCH: ${problems.join(" ")}`);
    this.problems = problems;
  }
}
const no = (problem: string): never => { throw new Mismatch([problem]); };
const same = (a: unknown, b: unknown, problem: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) no(problem); };
/** Longest an approval may live: beyond this a signature stays usable for longer than a payment needs. */
const MAX_LIFE_MS = 10 * 60_000;
/** A signature ends at a ledger, not at a time: how long past the shown expiry that ledger may be. */
const MAX_SIGNATURE_OVERRUN_MS = 24 * 3_600_000;
/** Time a node may lag, or ledgers may run late, before an honest request is refused. */
const SLACK_SECONDS = 60;

/**
 * A signature ends at a ledger, and only the network can say how far off that is: the server's ledger could make months
 * look like two minutes. So the browser asks a node itself, and refuses when there is no answer.
 */
export async function checkSignatureLife(expiresLedger: number, expiresAt: string, now: number): Promise<void> {
  if (!Number.isInteger(expiresLedger)) no("The server did not say how long the signature would stay valid.");
  const latest = await currentLedger();
  if (expiresLedger < latest) no("This request has expired.");
  const ahead = expiresLedger - latest;
  const remaining = (Date.parse(expiresAt) - now) / 1000;
  /**
   * Never stricter than at five seconds a ledger: the server may still be counting with an older, slower target, and a
   * network that slows down only shortens what a signature lives. A faster target allows more ledgers.
   */
  const within = (ms: number) => ahead <= ledgersFor(remaining, Math.min(ms, DEFAULT_LEDGER_MS)) + ledgersFor(SLACK_SECONDS, Math.min(ms, DEFAULT_LEDGER_MS));
  if (within(DEFAULT_LEDGER_MS)) return;
  // More ledgers than five seconds would give: only the network's own figure, asked again, can allow it.
  const ms = await ledgerTargetMs(true);
  if (!within(ms)) no("The signature would stay valid far longer than shown.");
}

const address = (v: string): Value => ({ t: "address", v });
const i128 = (v: string): Value => ({ t: "i128", v });
const struct = (fields: Record<string, Value>): Value => ({ t: "map", v: Object.keys(fields).sort().map((k) => [{ t: "symbol", v: k }, fields[k]!]) });
const transfer = (token: string, from: string, to: string, atoms: string): Call =>
  ({ contract: token, fn: "transfer", args: [address(from), address(to), i128(atoms)], sub: [] });
const fieldOf = (value: Value | undefined, name: string): Value =>
  (value?.t === "map" ? value.v.find(([k]) => k.t === "symbol" && k.v === name)?.[1] : undefined) ?? no(`The call has no "${name}".`);

/** The request as typed, against the payment the screen shows. */
export function requestProblems(payment: PaymentDto, asked: Asked | null): string[] {
  if (!asked) return ["This payment was not started in this tab, so what you asked for cannot be checked. Start it again."];
  const found: string[] = [];
  if (asked.address === undefined && asked.personId === undefined && asked.groupId === undefined) found.push("Who you chose to pay is not known here.");
  if (payment.kind !== asked.kind) found.push("It is another kind of payment than you asked for.");
  if (payment.asset !== asked.asset) found.push("The token differs from the one you chose.");
  if (payment.amountAtoms !== asked.atoms) found.push("The amount differs from what you entered.");
  if (payment.feeMode !== asked.feeMode || (payment.fee && payment.fee.asset !== asked.feeMode)) found.push("The fee is in another token than you chose.");
  if (payment.fee && BigInt(payment.fee.atoms) > BigInt(asked.maxFeeAtoms)) found.push("The fee is above the limit you set.");
  if (asked.wallet ? payment.source.type !== "WALLET" || payment.source.address !== asked.wallet : payment.source.type !== "ACCOUNT") found.push("It does not pay from where you chose.");
  if (asked.address !== undefined && payment.payee.address !== asked.address) found.push("The recipient address differs from the one you entered.");
  if (asked.personId !== undefined && (payment.payee.type !== "PERSON" || payment.payee.personId !== asked.personId)) found.push("It goes to another person than you chose.");
  if (asked.groupId !== undefined && (payment.payee.type !== "GROUP" || payment.payee.groupId !== asked.groupId)) found.push("It goes to another group than you chose.");
  return found;
}

export async function checkPayment(payload: Payload, context: Context, host = globalThis.location?.hostname): Promise<Checked> {
  const { payment, asked, account, vault, now } = context;
  const problems = requestProblems(payment, asked);
  if (problems.length) throw new Mismatch(problems);
  const pins: Pins = paymentPins() ?? no("This app does not yet know which payment contracts are genuine, so it signs nothing. Payments stay off until they are reviewed.");
  const fee = payment.fee ?? no("There is no exact fee yet.");
  if (payload.paymentId !== payment.id) no("The request is for another payment.");
  if (payload.networkPassphrase !== TESTNET_PASSPHRASE) no("The request is not for Stellar testnet.");
  if (payload.expiresAt !== payment.expiresAt) no("The expiry differs from the one shown.");
  const expires = Date.parse(payload.expiresAt);
  if (!(expires > now)) no("This request has expired.");
  if (expires - now > MAX_LIFE_MS) no("The approval would stay usable for too long.");
  if (!Number.isInteger(payload.ledger) || payload.ledger > payload.expiresLedger) no("The server did not say how long the signature would stay valid.");
  // A loose first bound on the server's own two figures; `checkSignatureLife` below holds the exact one.
  if (now + (payload.expiresLedger - payload.ledger) * DEFAULT_LEDGER_MS > expires + MAX_SIGNATURE_OVERRUN_MS) no("The signature would stay valid far longer than shown.");

  const deposit = payment.kind === "GROUP_DEPOSIT";
  const wallet = payment.source.type === "WALLET";
  if (deposit && !wallet) no("A group deposit from your own account is made on the group's Deposit screen.");
  const passkeys = payload.signers.filter((s): s is PasskeySigner => s.type === "PASSKEY");
  const wallets = payload.signers.filter((s): s is WalletSigner => s.type === "WALLET");
  // A wallet alone pays a person; a contribution from it also needs the member; the account needs only the passkey.
  const [wantPasskeys, wantWallets] = wallet ? [deposit ? 1 : 0, 1] : [1, 0];
  if (passkeys.length !== wantPasskeys || wallets.length !== wantWallets) no("The signers asked for are not those of this payment.");

  const token = TOKENS[payment.asset];
  const feeToken = TOKENS[fee.asset];
  const source = payment.source.address;
  const to = payment.payee.address;
  const amount = payment.amountAtoms;
  const feePaid = transfer(feeToken, source, pins.feeRecipient, fee.atoms);
  const feeArg = (ledger: number): Value => struct({ amount: i128(fee.atoms), expires_ledger: { t: "u32", v: String(ledger) }, id: { t: "bytes", v: payment.id }, token: address(feeToken) });

  const entryOf = (unsigned: string, signer: string, contexts: number): Entry => {
    const entry = decodeEntry(unsigned);
    if (entry.address !== signer) no("The entry to sign is for another account.");
    if (entry.expiryLedger !== payload.expiresLedger) no("The signature would stay valid until another ledger than shown.");
    if (entry.contexts !== contexts) no("The number of calls differs.");
    if (entry.root.contract !== pins.router) no("The contract called is not this app's payment router.");
    return entry;
  };
  const expectRoot = (entry: Entry, fn: string, args: Value[], sub: Call[]): void => {
    if (entry.root.fn !== fn) no(`The contract function is not "${fn}".`);
    same(entry.root.args, args, "The arguments of the call differ from the payment shown.");
    same(entry.root.sub, sub, "The transfers being authorised are not exactly the payment and fee shown.");
  };

  const checked: Checked = { passkey: null, wallet: null, signed: [] };
  let fn = "pay";
  let creates = false;

  if (!deposit) {
    const signer = wallet ? wallets[0]! : passkeys[0]!;
    if (signer.address !== source) no("Another account is asked to pay.");
    if (!wallet && account !== source) no("This is not your account.");
    const unsigned = signer.unsignedEntry ?? no("The server did not send the entry to check, so nothing is signed.");
    if (signer.type === "WALLET" && signer.signatureExpirationLedger !== payload.expiresLedger) no("The signature would stay valid until another ledger than shown.");
    const entry = entryOf(unsigned, source, signer.contexts);
    creates = entry.root.fn === "create_and_pay";
    if (creates !== payment.activatesAccount || (creates && wallet)) no("Whether this creates your account differs from what is shown.");
    fn = creates ? "create_and_pay" : "pay";
    let first: Value = address(source);
    if (!creates && signer.type === "PASSKEY" && signer.newAccount !== null) no("The request would create an account that is not shown.");
    if (creates) {
      // The key data is the server's to choose, so the account it makes must be the paying one, and hold this passkey.
      const data = entry.root.args[0];
      const made = (signer as PasskeySigner).newAccount;
      const credential = (signer as PasskeySigner).credentialId;
      if (!made) return no("The server did not say how the new account is made.");
      if (made.factory !== pins.factory) no("The account would be made by a factory this app does not know.");
      if (data?.t !== "bytes" || data.v !== made.keyData || !data.v.startsWith("04")) return no("The new account's key differs from the one in the call.");
      const bytes = Uint8Array.from(data.v.match(/../g)!, (h) => parseInt(h, 16));
      if (toBase64Url(bytes.slice(65)) !== credential) no("The new account would be controlled by another passkey.");
      if ((await accountAddressOf(pins.factory, bytes)) !== source) no("The new account is not the one shown as paying.");
      first = data;
    }
    expectRoot(entry, fn, [first, address(token), address(to), i128(amount), feeArg(payload.expiresLedger)], [transfer(token, source, to, amount), feePaid]);
    if (signer.type === "WALLET") checked.wallet = { entry, address: source };
    else checked.passkey = await passkeyOf(signer as PasskeySigner, entry, payload, host, now);
  } else {
    fn = "fund_and_deposit";
    const [payer, member] = [wallets[0]!, passkeys[0]!];
    if (payer.address !== source) no("Another wallet is asked to pay.");
    if (!account || member.address !== account) no("The deposit would be credited to another account than yours.");
    if (!vault || to !== vault) no("The money would go somewhere else than the group's vault.");
    if (payment.asset !== "USDC") no("The group's deposit is in USDC.");
    if (payer.signatureExpirationLedger !== payload.expiresLedger) no("The signature would stay valid until another ledger than shown.");
    if (member.newAccount !== null) no("The request would create an account that is not shown.");
    const mine = entryOf(member.unsignedEntry ?? no("The server did not send the entry to check, so nothing is signed."), account!, member.contexts);
    const theirs = entryOf(payer.unsignedEntry, source, payer.contexts);
    // The terms the server chooses are shown, and the two signers must be given the same ones.
    const chosen = theirs.root.args[2];
    const [minShares, key, mandate, deadline, quote] = ["min_shares", "key", "mandate_hash", "deadline", "quote"].map((n) => fieldOf(chosen, n)) as [Value, Value, Value, Value, Value];
    // The signature itself lives only as long as its expiry ledger; this is the vault's own limit.
    if (deadline.t !== "u64" || !(Number(deadline.v) * 1000 > now)) no("The deposit's deadline has passed.");
    if (minShares.t !== "i128" || !(BigInt(minShares.v) > 0n)) no("The deposit accepts no shares.");
    if (quote.t !== "map" || quote.v.map(([k]) => (k.t === "symbol" ? k.v : "")).join() !== "ledger,liabilities,total_shares") no("The vault quote has unknown fields.");
    const terms = struct({ amount: i128(amount), asset: address(token), deadline, key, mandate_hash: mandate, min_shares: minShares, quote, vault: address(to) });
    const args = [address(source), address(account!), terms, feeArg(payload.expiresLedger)];
    expectRoot(theirs, fn, args, [transfer(token, source, account!, amount), feePaid]);
    expectRoot(mine, fn, args, [{
      contract: to, fn: "deposit", args: [address(account!), i128(amount), minShares, key, mandate, deadline, quote],
      sub: [transfer(token, account!, to, amount)],
    }]);
    checked.wallet = { entry: theirs, address: source };
    checked.passkey = await passkeyOf(member, mine, payload, host, now);
    checked.signed.push(["Lowest number of shares you accept", (minShares as { v: string }).v], ["Deposit deadline", new Date(Number((deadline as { v: string }).v) * 1000).toISOString()]);
  }

  // The server's own summary must agree as well, though nothing rests on it.
  const summary: Record<string, unknown> = payload.shown.signed;
  const read: Record<string, string> = {
    action: fn, intentId: payment.id, tokenContract: token, amountAtoms: amount, feeTokenContract: feeToken, feeAtoms: fee.atoms,
    expiresLedger: String(payload.expiresLedger),
    ...(deposit ? { vault: to, member: account!, payer: source } : { recipient: to }),
    ...(fn === "pay" ? { payer: source } : {}),
  };
  if (Object.entries(read).some(([name, value]) => summary?.[name] !== value)) no("The server's summary does not match what would be signed.");
  // Last, so that nothing is asked of the node about a request already refused.
  await checkSignatureLife(payload.expiresLedger, payload.expiresAt, now);

  checked.signed.unshift(
    [deposit ? "Vault" : "Recipient address", to],
    ["Amount (atoms) and token contract", `${amount} of ${token}`],
    ["Fee (atoms), token contract and who receives it", `${fee.atoms} of ${feeToken} to ${pins.feeRecipient}`],
    ["Payment reference", payment.id],
    ["Signature usable until ledger", String(payload.expiresLedger)],
    ["Contract and function", `${pins.router} ${fn}`],
  );
  return checked;
}

export async function passkeyOf(signer: PasskeySigner, entry: Entry, payload: Pick<Payload, "expiresAt">, host: string | undefined, now: number): Promise<NonNullable<Checked["passkey"]>> {
  const ids = signer.contextRuleIds ?? no("The server did not say which passkey rule signs, so nothing is signed.");
  // The passkey request has its own, shorter life. It may end before the payment does, never after.
  const until = Date.parse(signer.expiresAt);
  if (!(until > now && until <= Date.parse(payload.expiresAt))) no("The passkey request's time does not fit the payment shown.");
  if (ids.length !== entry.contexts || ids.some((id) => !Number.isInteger(id) || id < 0)) no("The passkey rules differ from the calls.");
  const options = signer.publicKey as { rpId?: unknown; challenge?: unknown; allowCredentials?: { id?: unknown }[] };
  const rpId = typeof options.rpId === "string" ? options.rpId : "";
  if (!rpId || !host || (host !== rpId && !host.endsWith(`.${rpId}`))) no("The passkey request is for another site.");
  if (options.allowCredentials?.length !== 1 || options.allowCredentials[0]!.id !== signer.credentialId) no("The passkey request names another passkey.");
  const digest = await authDigest(entry, ids);
  if (toBase64Url(digest) !== options.challenge) no("The passkey challenge is not the digest of this request.");
  return { digest, rpId, credentialId: signer.credentialId, address: signer.address };
}
