/**
 * A withdrawal that Sync does not pay for and need not be running for: the member's passkey signs the call and any funded
 * testnet account sends it. It needs a public node, the passkey and that account; no server and no database. Works on both
 * vaults (the one that holds USDC, XLM or both, and the older one-coin vault), told apart by the code the ledger shows.
 * Testnet only. Steps and limits: docs/EXITS.md.
 *
 *   node scripts/try/exit-own-fee-payer.ts prepare --account C.. --vault C.. --fee-payer G.. --origin <app origin> --out exit.json \
 *        redeem_in_kind <shares|all>   |   request_redeem <shares|all>   |   cancel_redeem <request_id>   |   cancel_intent <intent_id_hex>
 *        [--passkey <rule number>] [--margin-bps 50] [--give-up cash:USDC|reserved:XLM|pool:C..:USDC]...
 *   node scripts/try/exit-own-fee-payer.ts prepare --account C.. --fee-payer G.. --origin <app origin> --out send.json \
 *        send_eurc <G.. or C..> <atoms|all>      (euros from the account to anywhere; no vault)
 *   FEE_PAYER_SECRET=S.. node scripts/try/exit-own-fee-payer.ts submit --in exit.json --assertion assertion.json --origin <app origin>
 *
 * A second `submit` of the same file never sends again: it looks the first transaction up by its hash.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as coin from "../../packages/asset-groups/src/calls.ts";
import { contractError } from "../../packages/asset-groups/src/errors.ts";
import type { AssetGroup, GroupAsset } from "../../packages/asset-groups/src/types.ts";
import { assertExactAuth, createChainClient, ledgerMs, readContract, readContractIdentity, restoreFirst, toWire, type ChainClient, type Invocation } from "../../packages/chain-stellar/src/index.ts";
import { wake } from "./wake.ts";
import { ledgersFor, Refusal, TESTNET_PASSPHRASE } from "../../packages/domain/src/index.ts";
import { authDigest, authPayload, readRules, verifyAssertion, withSignature, type Assertion, type ContextRule } from "../../packages/identity/src/index.ts";
import { Account, Address, Asset, Keypair, nativeToScVal, Operation, rpc, scValToNative, Transaction, TransactionBuilder, xdr } from "../../packages/identity/test/sdk.ts";
import { GROUP_WASM_PINS } from "../../packages/ledger/src/groups.ts";
import { TESTNET_ASSET_GROUPS } from "../../packages/schemas/src/testnet.ts";
import { REVIEWED_COINS } from "../../packages/schemas/src/coins.ts";

/** COIN holds USDC, XLM, EURC or XLM with USDC; BASE is the older vault of one coin. */
export type VaultKind = "COIN" | "BASE";
const EURC = REVIEWED_COINS.EURC.contract!;
const EXITS = ["redeem_in_kind", "request_redeem", "cancel_redeem", "cancel_intent"] as const;
type ExitFn = (typeof EXITS)[number];
export const NO_MINIMUM_FLAG = "no-minimum-i-accept-whatever-the-vault-pays";
const DEFAULT_MARGIN_BPS = 50;
const MAX_MARGIN_BPS = 1000;
/** About half an hour to sign and send. */
const SIGNING_SECONDS = 30 * 60;
const REQUEST_SECONDS = 7n * 86_400n;
/** What an account keeps back and cannot pay fees from. */
const PAYER_KEEPS = 10_000_000n;

export interface PreparedExit {
  /** EURC: no vault, a transfer of the account's own euros. */
  readonly kind: VaultKind | "EURC";
  readonly account: string;
  readonly contract: string;
  readonly fn: ExitFn | "transfer";
  readonly args: string[];
  readonly feePayer: string;
  readonly ruleId: number;
  readonly verifier: string;
  readonly credentialId: string;
  /** Hex, read from the account's own rule on chain. */
  readonly publicKey: string;
  readonly unsignedEntry: string;
  readonly signatureExpirationLedger: number;
  /** base64url: the WebAuthn challenge the passkey must sign. */
  readonly challenge: string;
  /** What the person reads before signing. */
  readonly shown: string[];
}

/** The transaction a file was sent as, kept so that it is never sent twice. */
export interface Sent {
  readonly challenge: string;
  readonly hash: string;
  /** The last ledger time at which the transaction can be included. */
  readonly maxTime: number;
  /** The node's ledger time just before sending. */
  readonly sentAt: number;
  readonly status?: Outcome;
}
export type Outcome = "SUCCESS" | "FAILED" | "NEVER_INCLUDED" | "UNKNOWN";
export interface SentRecord {
  read: () => Sent | null;
  /** Must be durable when it returns, and must throw if a send is already recorded. */
  begin: (sent: Sent) => void;
  end: (status: Outcome) => void;
}

const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const address = (value: string) => Address.fromString(value).toScVal();
const amount = (atoms: bigint) => `${atoms / 10_000_000n}.${String(atoms % 10_000_000n).padStart(7, "0")}`;

function whole(text: string | undefined, what: string): bigint {
  if (!text || !/^(0|[1-9][0-9]{0,37})$/.test(text)) throw new Error(`not a whole number (${what}): ${text ?? "nothing given"}`);
  return BigInt(text);
}
function hex32(text: string | undefined, what: string): string {
  if (!text || !/^[0-9a-f]{64}$/.test(text)) throw new Error(`${what} is 64 lower-case hex characters`);
  return text;
}

function testnetOnly(client: ChainClient) {
  if (client.network.passphrase !== TESTNET_PASSPHRASE) throw new Error("testnet only");
}

/** Which vault this is, by the code the ledger shows it running. Nobody is asked; other code is refused. */
export async function vaultKind(client: ChainClient, vault: string): Promise<VaultKind> {
  const { wasmHash } = await readContractIdentity(client, vault);
  if (wasmHash === TESTNET_ASSET_GROUPS.vaultWasmHash) return "COIN";
  if (wasmHash === GROUP_WASM_PINS.vault) return "BASE";
  throw new Error(`${vault} runs code ${wasmHash ?? "that is not a contract's"}, which is not a vault this script knows. Nothing was done.`);
}

/** The coin vault's builders read only the vault's address for these calls. */
const coinGroup = (vault: string) => ({ addresses: { vault } }) as AssetGroup;

function legOf(text: string): coin.Leg {
  const [leg, a, b] = text.split(":");
  const asset = (name: string | undefined): GroupAsset => {
    if (name === "USDC" || name === "XLM" || name === "EURC") return name;
    throw new Error(`--give-up names USDC, EURC or XLM, not: ${text}`);
  };
  if (leg === "cash" && a && !b) return { leg: "FREE", asset: asset(a) };
  if (leg === "reserved" && a && !b) return { leg: "RESERVED", asset: asset(a) };
  if (leg === "pool" && a && b) return { leg: "POOL", pool: a, asset: asset(b) };
  throw new Error(`--give-up is cash:USDC, reserved:XLM or pool:C..:USDC, not: ${text}`);
}

async function simulate(client: ChainClient, source: string, call: Invocation) {
  const server = await client.rpc();
  const probe = new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.fn, args: [...call.args] })).setTimeout(60).build();
  const found = await server.simulateTransaction(probe, undefined, "record");
  if (rpc.Api.isSimulationError(found)) {
    const name = contractError(new Refusal("READ_FAILED", { error: found.error }));
    // The names are the coin vault's; the older vault numbers its errors otherwise.
    throw new Error(`the vault refuses this call${name && !/#3\d\d\)/.test(found.error) ? ` (${name})` : ""}: ${found.error}`);
  }
  if (!found.result) throw new Error("the node gave no result for the simulation");
  return { auth: found.result.auth ?? [], value: scValToNative(found.result.retval) as unknown, ledger: found.latestLedger };
}

const number = async (client: ChainClient, contract: string, fn: string, args: xdr.ScVal[]): Promise<bigint> => {
  const { value } = await readContract(client, contract, fn, args);
  if (typeof value !== "bigint") throw new Error(`the vault's answer to ${fn} is not a number`);
  return value;
};

/** The native balance, or a refusal in words: a payer that does not exist on the ledger cannot be read. */
async function payerBalance(client: ChainClient, feePayer: string): Promise<bigint> {
  const native = Asset.native().contractId(TESTNET_PASSPHRASE);
  try {
    return await number(client, native, "balance", [address(feePayer)]);
  } catch (error) {
    if (error instanceof Refusal && error.code === "READ_FAILED") throw new Error(`the fee payer ${feePayer} could not be found with any XLM on testnet; fund it first`);
    throw error;
  }
}

function pickRule(rules: readonly ContextRule[], wanted: string | undefined): ContextRule & { keyData: Buffer; verifier: string } {
  const usable = rules.filter((r): r is ContextRule & { keyData: Buffer; verifier: string } => r.ownerShaped && r.keyData !== null && r.verifier !== null)
    .sort((a, b) => a.id - b.id);
  const rule = wanted === undefined ? usable[0] : usable.find((r) => String(r.id) === wanted || r.name === wanted);
  if (!rule) {
    throw new Error(`the account has no ${wanted === undefined ? "passkey rule" : `passkey rule ${wanted}`}; it has: ${usable.map((r) => `${r.id} (${r.name})`).join(", ") || "none"}`);
  }
  return rule;
}
const credentialOf = (keyData: Buffer) => keyData.subarray(65).toString("base64url");

export interface PrepareInput {
  account: string;
  vault: string;
  fn: string;
  values: readonly string[];
  feePayer: string;
  /** A rule number or name; the lowest numbered passkey rule when left out. */
  passkey?: string;
  marginBps?: number;
  /** Takes zero as the least, said in words by the flag NO_MINIMUM_FLAG. */
  noMinimum?: boolean;
  giveUp?: readonly string[];
}

/** The exact entry the passkey must sign for `call`, and what is shown with it. Shared by every kind of call. */
async function sealed(client: ChainClient, input: { account: string; feePayer: string }, call: Invocation, rules: readonly ContextRule[], rule: ReturnType<typeof pickRule>, shown: string[]) {
  // Asked again with the final numbers, so that what is signed is what was just shown to work.
  const final = await simulate(client, input.feePayer, call);
  assertExactAuth(final.auth, [{ address: input.account, invocation: toWire(call) }], input.feePayer);
  const expiration = final.ledger + ledgersFor(SIGNING_SECONDS, await ledgerMs(client));
  const unsigned = withSignature(final.auth[0]!, expiration, xdr.ScVal.scvVoid());
  const credentialId = credentialOf(rule.keyData);
  const others = rules.filter((r) => r.ownerShaped && r.id !== rule.id);
  shown.push(`passkey:    rule ${rule.id} (${rule.name}), credential ${credentialId.slice(0, 12)}...${others.length ? `; also ${others.map((r) => `rule ${r.id} (${r.name})`).join(", ")}, chosen with --passkey` : ""}`);
  shown.push(`sign by:    about 30 minutes from now (ledger ${expiration})`);
  return {
    account: input.account, contract: call.contract, args: call.args.map((a) => a.toXdr("base64")), feePayer: input.feePayer,
    ruleId: rule.id, verifier: rule.verifier, credentialId, publicKey: rule.keyData.subarray(0, 65).toString("hex"),
    unsignedEntry: unsigned.toXdr("base64"), signatureExpirationLedger: expiration,
    challenge: authDigest(unsigned, [rule.id], TESTNET_PASSPHRASE).toString("base64url"), shown,
  };
}

/** Euros from the member's own account to an address they give: the token's own `transfer`. Sends nothing. */
async function prepareSend(client: ChainClient, input: PrepareInput): Promise<PreparedExit> {
  const [to, wanted] = input.values;
  if (!to || !/^[GC][A-Z2-7]{55}$/.test(to)) throw new Error("send_eurc takes a G or C address, then the atoms or all");
  Address.fromString(to);
  if (to === input.account) throw new Error("that is the account itself");
  if (await payerBalance(client, input.feePayer) <= PAYER_KEEPS) {
    throw new Error(`the fee payer ${input.feePayer} has 1 XLM or less, which it must keep; it cannot pay a fee`);
  }
  const held = await number(client, EURC, "balance", [address(input.account)]);
  const atoms = wanted === "all" ? held : whole(wanted, "atoms, or all");
  if (atoms <= 0n || atoms > held) throw new Error(`cannot send ${atoms} atoms: the account holds ${held} (${amount(held)} EURC)`);
  const rules = await readRules(client, input.account, 0, true);
  const rule = pickRule(rules, input.passkey);
  const shown = [
    `coin:       EURC, contract ${EURC}`,
    `from:       ${input.account}`,
    `to:         ${to} (no memo goes with it; a transfer cannot be taken back)`,
    `amount:     ${amount(atoms)} EURC (${atoms} atoms) of ${amount(held)} held`,
    `paid by:    ${input.feePayer} pays the network fee; no sponsor and no Sync server is used`,
  ];
  const call: Invocation = { contract: EURC, fn: "transfer", args: [address(input.account), address(to), i128(atoms)], sub: [] };
  return { kind: "EURC", fn: "transfer", ...await sealed(client, input, call, rules, rule, shown) };
}

/** Records what the member must sign for this call, after reading what it would do. Sends nothing. */
export async function prepareExit(client: ChainClient, input: PrepareInput): Promise<PreparedExit> {
  testnetOnly(client);
  if (input.fn === "send_eurc") return prepareSend(client, input);
  const fn = EXITS.find((f) => f === input.fn);
  if (!fn) throw new Error(`expected ${EXITS.join(", ")}`);
  const marginBps = input.marginBps ?? DEFAULT_MARGIN_BPS;
  if (!Number.isInteger(marginBps) || marginBps < 0 || marginBps > MAX_MARGIN_BPS) throw new Error(`the margin is 0 to ${MAX_MARGIN_BPS} basis points`);
  if (input.giveUp?.length && fn !== "redeem_in_kind") throw new Error("--give-up is only for redeem_in_kind");
  const kind = await vaultKind(client, input.vault);
  if (input.giveUp?.length && kind !== "COIN") throw new Error("--give-up is only for the vault that holds USDC, XLM or both");
  const forfeit = (input.giveUp ?? []).map(legOf);
  const server = await client.rpc();
  const me = input.account;
  const member = address(me);
  const vault = input.vault;
  if (await payerBalance(client, input.feePayer) <= PAYER_KEEPS) {
    throw new Error(`the fee payer ${input.feePayer} has 1 XLM or less, which it must keep; it cannot pay a fee`);
  }

  // Archived rules are still what the account holds; asking for them must not wait for a restore.
  const rules = await readRules(client, me, 0, true);
  const rule = pickRule(rules, input.passkey);

  // A euro vault keeps its euros where the contract says "usdc", so the coin is named by its address.
  const first = kind === "COIN" && ((await readContract(client, vault, "config")).value as { usdc?: unknown } | null)?.usdc === EURC ? "EURC" : "USDC";
  const shown: string[] = [
    `vault:      ${vault} (${kind !== "COIN" ? "older one-coin vault" : first === "EURC" ? "holds EURC (euros); the contract calls its slot usdc" : "holds USDC, XLM or both"})`,
    `call:       ${fn}`,
    `account:    ${me} (anything paid goes here)`,
    `paid by:    ${input.feePayer} pays the network fee; no sponsor and no Sync server is used`,
  ];

  /** The shares to leave with, of those not held by a withdrawal request. */
  const sharesToLeave = async () => {
    const [held, locked] = await Promise.all([number(client, vault, "shares", [member]), number(client, vault, "locked", [member])]);
    const free = held - locked;
    const shares = input.values[0] === "all" ? free : whole(input.values[0], "shares, or all");
    if (shares <= 0n || shares > free) {
      throw new Error(`cannot leave with ${shares} shares: the account holds ${held}, of which ${locked} are held by withdrawal requests (cancel one to free them), so ${free} can leave`);
    }
    shown.push(`shares:     ${shares} of ${held} held${locked ? ` (${locked} more are held by withdrawal requests)` : ""}`);
    return shares;
  };

  /** The least to accept of each coin: the simulated figure less the margin. Zero only when the vault pays none, or said so. */
  const leasts = (coins: readonly { name: string; expected: bigint | null }[]): bigint[] => {
    const out = coins.map((c) => (input.noMinimum || c.expected === null ? 0n : c.expected * BigInt(10_000 - marginBps) / 10_000n));
    const unprotected = coins.some((c, i) => out[i] === 0n && (c.expected ?? 0n) > 0n) || out.every((n) => n === 0n);
    if (unprotected && !input.noMinimum) throw new Error(`the least amount would be zero; nothing was prepared. To accept that, add --${NO_MINIMUM_FLAG}`);
    for (const [i, c] of coins.entries()) {
      const least = `${amount(out[i]!)} ${c.name} (${out[i]} atoms)`;
      const from = c.expected === null ? "it could not be simulated" : `simulated now: ${amount(c.expected)}, margin ${marginBps} basis points`;
      shown.push(c.expected === 0n && !input.noMinimum
        ? `you get:    no ${c.name}: the vault pays none for this call`
        : `at least:   ${input.noMinimum ? `NOTHING IS GUARANTEED of ${c.name}: you accept any amount, even zero` : least} (${from})`);
    }
    return out;
  };

  const coinNames = async (): Promise<string> => {
    const config = (await readContract(client, vault, "config")).value as { asset?: unknown } | null;
    const token = typeof config?.asset === "string" ? config.asset : null;
    if (!token) return "of the vault's coin";
    return token === Asset.native().contractId(TESTNET_PASSPHRASE) ? "XLM" : `of token ${token}`;
  };

  let call: Invocation;
  const coinCall = (c: coin.Call): Invocation => ({ contract: c.contract, fn: c.fn, args: c.args.map((a) => a.val), sub: [] });
  const baseCall = (name: string, args: xdr.ScVal[]): Invocation => ({ contract: vault, fn: name, args, sub: [] });

  if (fn === "redeem_in_kind") {
    const shares = await sharesToLeave();
    const opId = randomBytes(32).toString("hex");
    const build = (mins: readonly bigint[]) => (kind === "COIN"
      ? coinCall(coin.redeemInKind(coinGroup(vault), { member: me, shares, minUsdc: mins[0]!, minXlm: mins[1]!, forfeit, opId }))
      // Only for a vault that holds no venue receipts: with any, the contract refuses empty lists and nothing is signed.
      : baseCall(fn, [member, i128(shares), i128(mins[0]!), xdr.ScVal.scvVec([]), xdr.ScVal.scvVec([])]));
    const probe = await simulate(client, input.feePayer, build(kind === "COIN" ? [0n, 0n] : [0n]));
    let mins: bigint[];
    if (kind === "COIN") {
      const paid = probe.value;
      if (!Array.isArray(paid) || paid.length !== 2 || paid.some((n) => typeof n !== "bigint")) throw new Error("the simulation did not say what would be paid");
      mins = leasts([{ name: first, expected: paid[0] as bigint }, { name: "XLM", expected: paid[1] as bigint }]);
    } else {
      const base = (probe.value as { base?: unknown } | null)?.base;
      if (typeof base !== "bigint") throw new Error("the simulation did not say what would be paid");
      mins = leasts([{ name: await coinNames(), expected: base }]);
    }
    for (const leg of forfeit) {
      shown.push(`GIVES UP:   for good, your part of ${leg.leg === "POOL" ? `the ${leg.asset} lent to pool ${leg.pool}` : `${leg.leg === "FREE" ? "all the cash" : "the reserved cash"} of ${leg.asset}`}`);
    }
    call = build(mins);
  } else if (fn === "request_redeem") {
    const shares = await sharesToLeave();
    const latest = await server.getLatestLedger();
    const deadline = BigInt(latest.closeTime) + REQUEST_SECONDS;
    // Nothing is paid by this call, so the estimate is the vault's own figure for these shares.
    const estimate = async (): Promise<bigint[]> => {
      if (kind === "COIN") {
        const { value } = await readContract(client, vault, "preview_redeem", [i128(shares)]);
        if (!Array.isArray(value) || value.length !== 2 || value.some((n) => typeof n !== "bigint")) throw new Error("no estimate");
        return value as bigint[];
      }
      const v = (await readContract(client, vault, "valuation")).value as { nav?: unknown; total_shares?: unknown } | null;
      if (typeof v?.nav !== "bigint" || typeof v.total_shares !== "bigint" || v.total_shares === 0n) throw new Error("no estimate");
      return [shares * v.nav / v.total_shares];
    };
    const expected = await estimate().catch((error: unknown) => {
      if (input.noMinimum) return null;
      throw new Error(`what these shares are worth could not be read, so no least amount can be set; redeem_in_kind may still work, or add --${NO_MINIMUM_FLAG} (${error instanceof Error ? error.message : "no answer"})`);
    });
    const names = kind === "COIN" ? [first, "XLM"] : [await coinNames()];
    const mins = leasts(names.map((name, i) => ({ name, expected: expected?.[i] ?? null })));
    const opId = randomBytes(32).toString("hex");
    call = kind === "COIN"
      ? coinCall(coin.requestRedeem(coinGroup(vault), { member: me, shares, minUsdc: mins[0]!, minXlm: mins[1]!, deadline, opId }))
      : baseCall(fn, [member, i128(shares), i128(mins[0]!), u64(deadline)]);
    shown.push(`queued:     this pays nothing yet; the request lasts until ${new Date(Number(deadline) * 1000).toISOString()}, then the shares come back to you by cancel_redeem`);
    if (kind === "COIN") shown.push(`request id: ${opId} (write it down)`);
  } else if (fn === "cancel_redeem") {
    const id = kind === "COIN" ? hex32(input.values[0], "the request id") : String(whole(input.values[0], "the request number"));
    const found = (await readContract(client, vault, "request", kind === "COIN" ? [member, xdr.ScVal.scvBytes(Buffer.from(id, "hex"))] : [u64(BigInt(id))])).value as
      { member?: unknown; shares?: unknown; deadline?: unknown } | null | undefined;
    if (!found || (kind === "BASE" && found.member !== me)) throw new Error(`the vault has no open request ${id} of this account: it was paid or cancelled already, or the id is wrong`);
    const latest = await server.getLatestLedger();
    if (typeof found.deadline === "bigint" && BigInt(latest.closeTime) > found.deadline) {
      throw new Error(`this request has expired: anyone may cancel it with no passkey:\n  stellar contract invoke --network testnet --source <funded> --id ${vault} -- cancel_redeem ${kind === "COIN" ? `--caller <funded G address> --member ${me}` : `--member ${me}`} --id ${id}`);
    }
    shown.push(`request:    ${id}; this unlocks ${String(found.shares)} shares and pays nothing`);
    call = kind === "COIN" ? coinCall(coin.cancelRedeem(coinGroup(vault), me, me, id)) : baseCall(fn, [member, u64(BigInt(id))]);
  } else {
    const id = hex32(input.values[0], "the intent id");
    shown.push(`intent:     ${id}; this stops that deposit and moves nothing`);
    call = baseCall(fn, [member, xdr.ScVal.scvBytes(Buffer.from(id, "hex"))]);
  }

  return { kind, fn, ...await sealed(client, input, call, rules, rule, shown) };
}

/** Run in the browser console on a page of the app's own site: a passkey signs for no other. */
export const consoleSnippet = (prepared: PreparedExit, rpId: string) => `(async () => {
  const b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const t = (a) => btoa(String.fromCharCode(...new Uint8Array(a))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const c = await navigator.credentials.get({ publicKey: { rpId: "${rpId}", challenge: b("${prepared.challenge}"),
    allowCredentials: [{ type: "public-key", id: b("${prepared.credentialId}") }], userVerification: "required" } });
  console.log(JSON.stringify({ credentialId: c.id, clientDataJSON: t(c.response.clientDataJSON),
    authenticatorData: t(c.response.authenticatorData), signature: t(c.response.signature) }));
})()`;

/** The call of the file must be exactly the call in the entry the passkey signs: a file edited later is not sent. */
function signedCall(prepared: PreparedExit) {
  const changed = () => new Error("the file does not match what was prepared for signing (the call was changed); prepare again. Nothing was sent.");
  try {
    const sends = prepared.kind === "EURC";
    // A transfer is taken only of the reviewed euro contract, and only as a send.
    if (sends ? prepared.fn !== "transfer" || prepared.contract !== EURC : !EXITS.includes(prepared.fn as ExitFn)) throw changed();
    const args = prepared.args.map((a) => xdr.ScVal.fromXdr(a, "base64"));
    const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(prepared.unsignedEntry, "base64");
    assertExactAuth([unsigned], [{ address: prepared.account, invocation: toWire({ contract: prepared.contract, fn: prepared.fn, args }) }], prepared.feePayer);
    // Every one of these calls names the member first (the coin vault's cancel names them as the caller).
    if (String(scValToNative(args[0]!)) !== prepared.account) throw changed();
    const digest = authDigest(withSignature(unsigned, prepared.signatureExpirationLedger, xdr.ScVal.scvVoid()), [prepared.ruleId], TESTNET_PASSPHRASE).toString("base64url");
    if (digest !== prepared.challenge) throw changed();
    return { args, unsigned };
  } catch {
    throw changed();
  }
}

/** Looks a sent transaction up. A node that no longer remembers it says nothing about whether it happened. */
async function lookUp(client: ChainClient, sent: Sent, attempts: number, intervalMs: number): Promise<Outcome> {
  const server = await client.rpc();
  for (let i = 0; i < attempts; i++) {
    const found = await server.getTransaction(sent.hash).catch(() => null);
    if (found?.status === rpc.Api.GetTransactionStatus.SUCCESS) return "SUCCESS";
    if (found?.status === rpc.Api.GetTransactionStatus.FAILED) return "FAILED";
    if (found && Number(found.latestLedgerCloseTime) > sent.maxTime && Number(found.oldestLedgerCloseTime) <= sent.sentAt) return "NEVER_INCLUDED";
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  return "UNKNOWN";
}

export interface SubmitOptions { log?: (line: string) => void; intervalMs?: number; record?: SentRecord }

/**
 * Puts the passkey's answer into the recorded entry and sends it once, the fee payer as the transaction's source. An
 * outcome that cannot be read is reported with its hash, and asking again only looks that hash up.
 */
export async function submitExit(client: ChainClient, prepared: PreparedExit, assertion: Assertion, feePayer: Keypair, origin: string,
  options: SubmitOptions = {}): Promise<{ hash: string; status: Outcome }> {
  testnetOnly(client);
  const earlier = options.record?.read();
  if (earlier) return reconcile(client, prepared, earlier, options);
  if (feePayer.publicKey() !== prepared.feePayer) throw new Error("this fee payer is not the one the call was prepared for");
  const { args, unsigned } = signedCall(prepared);
  if (prepared.kind !== "EURC" && await vaultKind(client, prepared.contract) !== prepared.kind) throw new Error("the vault does not run the code this was prepared for; prepare again. Nothing was sent.");
  const server = await client.rpc();
  if ((await server.getLatestLedger()).sequence >= prepared.signatureExpirationLedger) {
    throw new Error("the time to send this signature has passed; prepare and sign again. Nothing was sent.");
  }
  const publicKey = Buffer.from(prepared.publicKey, "hex");
  const rule = (await readRules(client, prepared.account, 0, true)).find((r) => r.id === prepared.ruleId);
  if (!rule?.ownerShaped || rule.verifier !== prepared.verifier || !rule.keyData?.equals(Buffer.concat([publicKey, Buffer.from(prepared.credentialId, "base64url")]))) {
    throw new Error("the account no longer has that passkey rule; prepare again. Nothing was sent.");
  }
  const wrong = "this is not a signature of this call by this account's passkey (another passkey, another call, or another site). Nothing was sent.";
  if (assertion.credentialId !== prepared.credentialId) throw new Error(wrong);
  const verified = await verifyAssertion(assertion, prepared.challenge, publicKey, { rpId: new URL(origin).hostname, rpName: "Sync", origins: [origin] })
    .catch(() => { throw new Error(wrong); });
  const signed = withSignature(unsigned, prepared.signatureExpirationLedger,
    authPayload(prepared.verifier, { credentialId: prepared.credentialId, publicKey }, [prepared.ruleId], verified));
  const balance = await payerBalance(client, feePayer.publicKey());
  const check = async () => {
    const account = await server.getAccount(feePayer.publicKey());
    const built = new TransactionBuilder(account, { fee: "1000", networkPassphrase: TESTNET_PASSPHRASE })
      .addOperation(Operation.invokeContractFunction({ contract: prepared.contract, function: prepared.fn, args, auth: [signed] })).setTimeout(120).build();
    const simulation = await server.simulateTransaction(built, undefined, "enforce");
    if (rpc.Api.isSimulationError(simulation)) throw new Error(`refused before sending: ${simulation.error}`);
    return { built, simulation, asleep: await restoreFirst(server, simulation) };
  };
  let found = await check();
  // Usually the call restores what it needs itself. If it cannot, the restore goes first and needs no further signature.
  if (found.asleep.length) {
    await wake(client, feePayer, found.asleep, balance - PAYER_KEEPS, options.log, options.intervalMs);
    found = await check();
    if (found.asleep.length) throw new Error("refused before sending: entries are still archived after restoring them. Nothing of the exit was sent.");
  }
  const tx: Transaction = rpc.assembleTransaction(found.built, found.simulation).build();
  if (balance < BigInt(tx.fee) + PAYER_KEEPS) {
    throw new Error(`the fee payer has ${amount(balance)} XLM; it needs the fee, at most ${amount(BigInt(tx.fee))} XLM, and 1 XLM it must keep. Nothing was sent.`);
  }
  tx.sign(feePayer);
  const hash = Buffer.from(tx.hash()).toString("hex");
  const sent: Sent = { challenge: prepared.challenge, hash, maxTime: Number(tx.timeBounds!.maxTime), sentAt: Number((await server.getLatestLedger()).closeTime) };
  // Written first: if this process dies now, the next run looks the hash up and sends nothing.
  options.record?.begin(sent);
  options.log?.(`sending ${hash}, fee at most ${amount(BigInt(tx.fee))} XLM`);
  try {
    if ((await server.sendTransaction(tx)).status === "ERROR") options.log?.("the node refused the transaction; checking by hash");
  } catch {
    options.log?.("no reply to the send; checking by hash");
  }
  const status = await lookUp(client, sent, 30, options.intervalMs ?? 1000);
  if (status !== "UNKNOWN") options.record?.end(status);
  return { hash, status };
}

/** For a file that was already sent: only asks what became of it. */
export async function reconcile(client: ChainClient, prepared: PreparedExit, sent: Sent, options: SubmitOptions = {}): Promise<{ hash: string; status: Outcome }> {
  testnetOnly(client);
  if (sent.challenge !== prepared.challenge) throw new Error("the record beside this file is of another call; nothing was sent");
  options.log?.(`this file was already sent as ${sent.hash}; looking it up, not sending again`);
  if (sent.status) return { hash: sent.hash, status: sent.status };
  const status = await lookUp(client, sent, 30, options.intervalMs ?? 1000);
  if (status !== "UNKNOWN") options.record?.end(status);
  return { hash: sent.hash, status };
}

/** The send of `path`, kept in `path`.sent. */
export function fileRecord(path: string): SentRecord {
  const at = `${path}.sent`;
  const read = () => (existsSync(at) ? JSON.parse(readFileSync(at, "utf8")) as Sent : null);
  return {
    read,
    begin: (sent) => writeFileSync(at, JSON.stringify(sent), { flag: "wx", mode: 0o600, flush: true }),
    end: (status) => writeFileSync(at, JSON.stringify({ ...read()!, status }), { mode: 0o600, flush: true }),
  };
}

/** A file that was sent and has no settled answer is not written over. */
export function freeOutput(path: string): void {
  const record = fileRecord(path).read();
  if (record && !record.status) throw new Error(`${path} was sent as ${record.hash} and has no answer yet; run submit with it again, or choose another --out`);
  rmSync(`${path}.sent`, { force: true });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      account: { type: "string" }, vault: { type: "string" }, "fee-payer": { type: "string" }, passkey: { type: "string" }, out: { type: "string" },
      in: { type: "string" }, assertion: { type: "string" }, origin: { type: "string" }, "margin-bps": { type: "string" },
      "give-up": { type: "string", multiple: true }, [NO_MINIMUM_FLAG]: { type: "boolean" },
      rpc: { type: "string", default: "https://soroban-testnet.stellar.org" },
    },
  });
  const need = (name: "account" | "vault" | "fee-payer" | "out" | "in" | "assertion" | "origin" | "rpc") => {
    const value = values[name];
    if (typeof value !== "string" || !value) throw new Error(`--${name} is needed`);
    return value;
  };
  const client = createChainClient({ rpcUrl: need("rpc"), passphrase: TESTNET_PASSPHRASE });
  const [step, fn, ...rest] = positionals;
  if (step === "prepare" && fn) {
    const rpId = new URL(need("origin")).hostname;
    const out = need("out");
    freeOutput(out);
    const margin = values["margin-bps"];
    const prepared = await prepareExit(client, {
      account: need("account"), vault: fn === "send_eurc" ? "" : need("vault"), fn, values: rest, feePayer: need("fee-payer"),
      ...(typeof values.passkey === "string" ? { passkey: values.passkey } : {}),
      ...(typeof margin === "string" ? { marginBps: Number(whole(margin, "margin in basis points")) } : {}),
      noMinimum: values[NO_MINIMUM_FLAG] === true,
      giveUp: (values["give-up"] as string[] | undefined) ?? [],
    });
    writeFileSync(out, JSON.stringify(prepared, null, 2));
    console.log(`${prepared.shown.join("\n")}\n\nRead the lines above. If they are what you want, open a page of the app's site (${rpId}), run this in the browser console, and save the line it prints as assertion.json:\n\n${consoleSnippet(prepared, rpId)}`);
    return;
  }
  if (step === "submit") {
    const input = need("in");
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as unknown;
    const prepared = read(input) as PreparedExit;
    const record = fileRecord(input);
    const log = (line: string) => console.log(line);
    const earlier = record.read();
    // Looking a sent file up needs no key and no signature.
    if (earlier) {
      const found = await reconcile(client, prepared, earlier, { log, record });
      console.log(`${found.status} ${found.hash}`);
      if (found.status !== "SUCCESS") process.exitCode = 1;
      return;
    }
    const secret = process.env.FEE_PAYER_SECRET;
    if (!secret) throw new Error("FEE_PAYER_SECRET is needed");
    delete process.env.FEE_PAYER_SECRET;
    let feePayer: Keypair;
    try {
      feePayer = Keypair.fromSecret(secret);
    } catch {
      // The library's message can echo the input.
      throw new Error("FEE_PAYER_SECRET is not a Stellar secret key");
    }
    log(prepared.shown.join("\n"));
    const done = await submitExit(client, prepared, read(need("assertion")) as Assertion, feePayer, need("origin"), { log, record });
    console.log(`${done.status} ${done.hash}`);
    if (done.status !== "SUCCESS") process.exitCode = 1;
    return;
  }
  throw new Error("expected prepare or submit; see the top of this file");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Refusal ? `${error.code} ${JSON.stringify(error.detail)}` : error instanceof Error ? error.message : "failed");
    process.exitCode = 1;
  });
}
