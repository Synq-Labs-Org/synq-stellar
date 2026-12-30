/**
 * USDC leaving Stellar for an address on a pinned chain. The person's own account approves the exact amount to Circle's
 * token messenger and burns it; Circle's Forwarding Service mints on the other side and takes its fee from the amount.
 * No destination caller is set, so anybody can mint an attested message where the service does not.
 */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { createPublicClient, encodeFunctionData, getAddress, http, parseAbi } from "viem";
import { chainOf, EVM_CHAINS } from "./chains.ts";
import { IRIS_SANDBOX, STANDARD_FINALITY, STELLAR } from "./config.ts";
import { contractBytes32, type Hex } from "./hook.ts";
import { decodeMessage, type CctpMessage } from "./message.ts";

/** "cctp-forward", padded: the hook that asks Circle to mint on the destination. */
export const FORWARD_HOOK: Hex = "0x636374702d666f72776172640000000000000000000000000000000000000000";
/** The most ever signed away as a fee, whatever is quoted: 2 USDC, in the six decimals of the message. */
export const MAX_FORWARD_FEE = 2_000_000n;
/** Circle's limit on one burn, in Stellar atoms. */
export const MAX_DEPARTURE_ATOMS = 10_000_000n * 10n ** 7n;
/**
 * Seconds from the burn on Stellar to Circle's mint on each chain, by domain: one testnet transfer to each on
 * 2026-12-30 (evidence/other-chains/live-out.jsonl). Usual, not promised.
 */
export const DEPARTURE_SECONDS: Readonly<Record<number, number>> = { 26: 7, 6: 7, 2: 10, 3: 8, 0: 10 };

/** Circle's local minter on every Ethereum-family testnet. Money sent to it, or to the others here, is lost. */
const TOKEN_MINTER = "0xb43db544E2c27092c107639Ad201b3dEfAbcF192";
const CIRCLE_CONTRACTS = new Set(EVM_CHAINS.flatMap((c) => [c.usdc, c.tokenMessenger, c.messageTransmitter, TOKEN_MINTER]).map((a) => a.toLowerCase()));

/** The address as typed, only with its checksum right: a mistyped letter is refused rather than paid. */
export function departureRecipient(address: string): Hex {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Refusal("REQUEST_INVALID", { field: "recipient" });
  let checksummed: Hex;
  try { checksummed = getAddress(address); } catch { throw new Refusal("REQUEST_INVALID", { field: "recipient" }); }
  if (checksummed !== address) throw new Refusal("REQUEST_INVALID", { field: "checksum" });
  // The zero address and the precompile range hold nothing that can give money back.
  if (BigInt(address) <= 0xffffn) throw new Refusal("RECIPIENT_CANNOT_RECEIVE", { field: "zero" });
  if (CIRCLE_CONTRACTS.has(address.toLowerCase())) throw new Refusal("RECIPIENT_CANNOT_RECEIVE", { field: "contract" });
  return checksummed;
}

/** What is burned: the typed atoms cut to six decimals. The rest stays in the account. */
export function departureAtoms(atoms: bigint): bigint {
  const burned = atoms - (atoms % 10n);
  if (burned <= 0n || burned > MAX_DEPARTURE_ATOMS) throw new Refusal("REQUEST_INVALID", { field: "amountAtoms" });
  return burned;
}

export interface DepartureTerms {
  /** The person's own account: who burns, and who signs. */
  readonly account: string;
  readonly domain: number;
  readonly recipient: Hex;
  /** Stellar atoms (seven decimals), a multiple of ten. */
  readonly amountAtoms: bigint;
  /** Stellar atoms; the most that may be taken from the amount. */
  readonly maxFeeAtoms: bigint;
}

export interface DepartureCall { readonly contract: string; readonly fn: string; readonly args: readonly { name: string; type: "address" | "bytes32" | "u32" | "i128"; value: string; val: xdr.ScVal }[] }

const address = (name: string, value: string) => ({ name, type: "address" as const, value, val: Address.fromString(value).toScVal() });
const i128 = (name: string, value: bigint) => ({ name, type: "i128" as const, value: String(value), val: nativeToScVal(value, { type: "i128" }) });
const u32 = (name: string, value: number) => ({ name, type: "u32" as const, value: String(value), val: xdr.ScVal.scvU32(value) });
const bytes32 = (name: string, value: Hex) => ({ name, type: "bytes32" as const, value: value.slice(2).toLowerCase(), val: xdr.ScVal.scvBytes(Buffer.from(value.slice(2), "hex")) });

const word = (evm: Hex): Hex => `0x${evm.slice(2).toLowerCase().padStart(64, "0")}`;
const NOBODY: Hex = `0x${"00".repeat(32)}`;

/** Lets the token messenger take exactly the amount, until that ledger. It moves nothing. */
export const departureApproveCall = (t: DepartureTerms, expirationLedger: number): DepartureCall => ({
  contract: STELLAR.usdc, fn: "approve",
  args: [address("from", t.account), address("spender", STELLAR.tokenMessengerMinter), i128("amount", t.amountAtoms), u32("expiration_ledger", expirationLedger)],
});

export const departureBurnCall = (t: DepartureTerms): DepartureCall => ({
  contract: STELLAR.tokenMessengerMinter, fn: "deposit_for_burn_with_hook",
  args: [
    address("caller", t.account), i128("amount", t.amountAtoms), u32("destination_domain", chainOf(t.domain).domain),
    bytes32("mint_recipient", word(t.recipient)), address("burn_token", STELLAR.usdc), bytes32("destination_caller", NOBODY),
    i128("max_fee", t.maxFeeAtoms), u32("min_finality_threshold", STANDARD_FINALITY), bytes32("hook_data", FORWARD_HOOK),
  ],
});

/** The attested message must say exactly what was signed. Anything else is not this person's transfer. */
export function departureMessage(hex: string, t: DepartureTerms): CctpMessage {
  const m = decodeMessage(hex);
  const chain = chainOf(t.domain);
  const wrong = Object.entries({
    version: m.version === 1 && m.body.version === 1,
    sourceDomain: m.sourceDomain === STELLAR.domain,
    destinationDomain: m.destinationDomain === chain.domain,
    sender: m.sender === contractBytes32(STELLAR.tokenMessengerMinter),
    recipient: m.recipient === word(chain.tokenMessenger),
    destinationCaller: m.destinationCaller === NOBODY,
    mintRecipient: m.body.mintRecipient === word(t.recipient),
    burnToken: m.body.burnToken === contractBytes32(STELLAR.usdc),
    messageSender: m.body.messageSender === contractBytes32(t.account),
    amount: m.body.amount === t.amountAtoms / 10n,
    maxFee: m.body.maxFee === t.maxFeeAtoms / 10n,
    feeExecuted: m.body.feeExecuted <= m.body.maxFee,
    finality: m.minFinalityThreshold === STANDARD_FINALITY && m.finalityThresholdExecuted >= STANDARD_FINALITY,
    hook: m.body.hookData.toLowerCase() === FORWARD_HOOK,
    nonce: !/^0+$/.test(m.nonce),
  }).filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) throw new Refusal("CCTP_MESSAGE_MISMATCH", { fields: wrong.join(",") });
  return m;
}

/**
 * The most to sign as the fee for this chain, in Stellar atoms: Circle's high quote for forwarding and a twentieth over,
 * since the whole of it is taken. Refused when Circle cannot be asked or quotes more than the cap.
 */
export async function quoteForwardFee(domain: number, amountAtoms: bigint, get: typeof fetch = fetch, level: "cap" | "floor" = "cap"): Promise<bigint> {
  const chain = chainOf(domain);
  let rows: { finalityThreshold?: number; minimumFee?: number; forwardFee?: { med?: number; high?: number } }[];
  try {
    const answer = await get(`${IRIS_SANDBOX}/v2/burn/USDC/fees/${STELLAR.domain}/${chain.domain}?forward=true`,
      { redirect: "error", signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) throw new Error(String(answer.status));
    rows = await answer.json() as typeof rows;
    if (!Array.isArray(rows)) throw new Error("shape");
  } catch {
    throw new Refusal("READ_UNAVAILABLE", { field: "fee" });
  }
  const row = rows.find((r) => r.finalityThreshold === STANDARD_FINALITY);
  const high = row?.forwardFee?.high;
  const bps = row?.minimumFee;
  if (typeof high !== "number" || !Number.isSafeInteger(high) || high <= 0 || typeof bps !== "number" || bps < 0) {
    throw new Refusal("READ_UNAVAILABLE", { field: "fee" });
  }
  // Basis points may be a fraction; counted in hundredths and rounded up.
  const protocol = (amountAtoms / 10n * BigInt(Math.ceil(bps * 100)) + 999_999n) / 1_000_000n;
  // The cap is what gets signed and charged in full. The floor is what still has to be covered just
  // before the burn: the quote moves by the second, so it is not asked to stay under the cap's own level.
  const med = row?.forwardFee?.med;
  if (level === "floor" && (typeof med !== "number" || !Number.isSafeInteger(med) || med <= 0)) {
    throw new Refusal("READ_UNAVAILABLE", { field: "fee" });
  }
  const fee = level === "floor" ? BigInt(med!) + protocol : BigInt(high) + (BigInt(high) + 19n) / 20n + protocol;
  if (fee > MAX_FORWARD_FEE) throw new Refusal("FEE_ABOVE_MAXIMUM");
  return fee * 10n;
}

const TRANSMITTER = parseAbi([
  "function usedNonces(bytes32) view returns (uint256)",
  "function receiveMessage(bytes message, bytes attestation) returns (bool)",
]);

/** The call anybody can send on the destination chain to mint an attested message. */
export function manualMint(domain: number, message: Hex, attestation: Hex): { chainId: number; to: Hex; data: Hex } {
  const chain = chainOf(domain);
  return { chainId: chain.chainId, to: chain.messageTransmitter, data: encodeFunctionData({ abi: TRANSMITTER, functionName: "receiveMessage", args: [message, attestation] }) };
}

export interface MintReader {
  /** Whether both nodes show this nonce used, deep enough that a reorganisation is not expected to undo it. */
  minted(domain: number, nonce: string): Promise<boolean>;
}

export function createMintReader(): MintReader {
  return {
    async minted(domain, nonce) {
      const chain = chainOf(domain);
      const seen = await Promise.all(chain.rpcUrls.map(async (url) => {
        const client = createPublicClient({ transport: http(url, { timeout: 10_000 }) });
        const [chainId, head] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
        if (chainId !== chain.chainId) throw new Refusal("NETWORK_MISMATCH", { chain: chain.slug });
        return (await client.readContract({
          address: chain.messageTransmitter, abi: TRANSMITTER, functionName: "usedNonces", args: [`0x${nonce}`],
          blockNumber: head - BigInt(chain.confirmations - 1),
        })) !== 0n;
      }));
      return seen.every(Boolean);
    },
  };
}

/** Which chains money may leave to, from the server's setting. Closed where not named. */
export function departureGate(opened: string | undefined, passphrase: string, testnet: string): { open(domain: number): boolean } {
  const names = (opened ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  if (names.length && passphrase !== testnet) throw new Error("DEPARTURE_ROUTES opens test routes only, and this is not Stellar testnet: unset it");
  const open = new Set(names.map((name) => {
    const chain = EVM_CHAINS.find((c) => `bridge.stellar-testnet-${c.slug}` === name);
    if (!chain) throw new Error(`DEPARTURE_ROUTES: no route is named "${name}"`);
    return chain.domain;
  }));
  return { open: (domain) => open.has(domain) };
}
