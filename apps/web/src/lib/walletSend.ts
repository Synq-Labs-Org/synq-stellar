/**
 * The classic transaction a linked wallet is asked to sign, read here before the wallet sees it. It passes only if it is
 * exactly the one payment shown: from that wallet, to that address, that much of that asset, no memo, a short time
 * bound, a bounded fee, unsigned, and nothing else.
 */
import { EURC_ISSUER, TOKENS, USDC_ISSUER } from "./pins.ts";
import { reader, strkey } from "./signing.ts";
import type { HeldAsset } from "./payments.ts";

/** The most this app lets a wallet bid: for a payment between classic accounts, and for one into a contract account. */
export const MOST_FEE = { classic: 10_000n, transfer: 5_000_000n } as const;
const LONGEST_SECONDS = 900;
/** No account reaches this: it is a ledger a billion on. */
export const ABSURD_SEQUENCE = 1n << 62n;

export interface Expected {
  source: string;
  destination: string;
  asset: HeldAsset;
  atoms: string;
  /** Only when the member chose to open the destination's account with this payment. */
  createAccount: boolean;
}
export interface Read {
  operation: "PAYMENT" | "CREATE_ACCOUNT" | "TRANSFER";
  maxFeeStroops: bigint;
  until: number;
}

export function readWalletSend(unsigned: string, expected: Expected, now = Date.now()): Read {
  const no = (reason: string): never => {
    throw new Error(`PAYLOAD_MISMATCH: ${reason}`);
  };
  const data = Uint8Array.from(atob(unsigned), (c) => c.charCodeAt(0));
  const xdr = reader(data);
  const u64 = () => (BigInt(xdr.u32()) << 32n) | BigInt(xdr.u32());
  const zero = (what: string) => { if (xdr.u32() !== 0) no(what); };
  /** A classic account, never a muxed one. */
  const account = () => { zero("an unsupported account"); return strkey(6 << 3, xdr.bytes(32)); };
  const same = (found: string, wanted: string, what: string) => { if (found !== wanted) no(`${what} differs`); };

  if (xdr.u32() !== 2) no("not a transaction");
  same(account(), expected.source, "the paying wallet");
  const fee = BigInt(xdr.u32());
  /*
   * A sequence near the largest one would leave the account unable to send again. With plain time bounds (the only kind
   * taken here) the network accepts just the account's next number, so it cannot jump; an absurd one is refused too.
   */
  const sequence = u64();
  if (sequence <= 0n || sequence >= ABSURD_SEQUENCE) no("the sequence number is not one an account can have");
  if (xdr.u32() !== 1) no("no time limit");
  const from = u64();
  const until = u64();
  const seconds = BigInt(Math.floor(now / 1000));
  if (until <= seconds) no("expired");
  if (until - seconds > BigInt(LONGEST_SECONDS) || until <= from) no("the time limit is too long");
  zero("it carries a memo");
  if (xdr.u32() !== 1) no("more than one operation");
  zero("the operation has a source of its own");

  const contract = expected.destination.startsWith("C");
  const type = xdr.u32();
  let operation: Read["operation"];
  if (type === 1 && !contract) {
    operation = "PAYMENT";
    same(account(), expected.destination, "the recipient");
    const kind = xdr.u32();
    let asset: string;
    if (kind === 0) asset = "XLM";
    else if (kind === 1) {
      const code = new TextDecoder().decode(xdr.bytes(4));
      const issuer = account();
      asset = code === "USDC" && issuer === USDC_ISSUER ? "USDC" : code === "EURC" && issuer === EURC_ISSUER ? "EURC" : "another";
    } else asset = "another";
    same(asset, expected.asset, "the asset");
    same(String(u64()), expected.atoms, "the amount");
  } else if (type === 0 && !contract) {
    operation = "CREATE_ACCOUNT";
    if (!expected.createAccount || expected.asset !== "XLM") no("it opens an account that was not asked for");
    same(account(), expected.destination, "the recipient");
    same(String(u64()), expected.atoms, "the amount");
  } else if (type === 24 && contract) {
    operation = "TRANSFER";
    /** One call: the token's transfer of that amount from the wallet to the recipient. */
    const call = () => {
      same(xdr.address(), TOKENS[expected.asset], "the token");
      same(new TextDecoder().decode(xdr.padded(xdr.u32())), "transfer", "the function");
      const args = xdr.list(() => xdr.value());
      same(args.map((a) => a.type).join(), "address,address,i128", "the arguments");
      same(args[0]!.value, expected.source, "the paying wallet");
      same(args[1]!.value, expected.destination, "the recipient");
      same(args[2]!.value, expected.atoms, "the amount");
    };
    zero("not a contract call");
    call();
    const authorised = xdr.u32();
    if (authorised > 1) no("it asks for more authority");
    if (authorised === 1) {
      zero("it asks for another signer's authority");
      zero("not a contract call");
      call();
      zero("it authorises calls under the transfer");
    }
  } else {
    return no("not the payment shown");
  }

  if (fee > (contract ? MOST_FEE.transfer : MOST_FEE.classic)) no("the network fee is too high");
  if (contract) {
    // The rest is the network's resource declaration, which moves nothing: it ends before an empty signature list.
    if (xdr.u32() !== 1 || data.length - xdr.position() < 8 || data.slice(-4).some((b) => b !== 0)) no("unexpected data");
  } else {
    zero("unexpected data");
    zero("already signed");
    if (!xdr.done()) no("unexpected data");
  }
  return { operation, maxFeeStroops: fee, until: Number(until) * 1000 };
}
