/** Quotes and calls built with the server's own builders, and the wallet double beside them. Tests only. */
import type { ArrivalBurn, ArrivalQuote, ArrivalStatus, MyArrivals } from "@sync-stellar/schemas";
import { ARRIVAL_RECEIVER, buildArrivalApproveCall, buildArrivalBurnCall, STELLAR, verifiedArrivalReceiver } from "../../../plugins/cctp/src/index.ts";
import { receiverSalt } from "../../../packages/funding/src/arrivals/chain.ts";
import { contractIdFor } from "../../../packages/sponsor/src/deployment.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { OTHER_G } from "./business-fixtures.ts";

/** Stands for the account the server creates receivers from. */
const DEPLOYER = OTHER_G;
/** A contract address made from a number, for an account. */
export const someContract = (n: number): string => contractIdFor(TESTNET_PASSPHRASE, DEPLOYER, Buffer.alloc(32, n));
export const CHAIN_ID = "ab".repeat(32);
export const CLAIM = "cd".repeat(32);
export const SOURCES: MyArrivals["sources"] = [
  { sourceDomain: 26, chainId: 5042002, sourceName: "Arc testnet", sourceToken: "0x3600000000000000000000000000000000000000", minutes: 1 },
];
const UNIT = 10_000_000n;

export function transferOf(account: string, over: { atoms?: bigint; expiresAt?: number; id?: string } = {}): { quote: ArrivalQuote; burn: ArrivalBurn } {
  const atoms = over.atoms ?? 25n * UNIT;
  const expiresAt = over.expiresAt ?? Math.floor(Date.now() / 1000) + 24 * 3600 - 60;
  const id = over.id ?? CHAIN_ID;
  const config = { asset: STELLAR.usdc, recipient: account, claimId: CLAIM, minAmount: atoms, maxAmount: atoms, recovery: account, expiresAt };
  const salt = receiverSalt(config);
  const address = contractIdFor(TESTNET_PASSPHRASE, DEPLOYER, salt);
  const call = {
    kind: "PERSONAL" as const, recipient: verifiedArrivalReceiver({ address, kind: "PERSONAL", codeHash: ARRIVAL_RECEIVER.codeHash }),
    claimId: CLAIM, amountAtoms: atoms, maxFeeAtoms: 0n,
  };
  const burn = buildArrivalBurnCall(call);
  const approve = buildArrivalApproveCall(call);
  const quote: ArrivalQuote = {
    id, canBurn: true, reason: null, pair: { id: "arc-testnet:stellar-testnet", flag: "bridge.arc-testnet-stellar-testnet", status: "VERIFIED_FLAG_OFF" },
    claimId: CLAIM, expiresAt,
    summary: {
      lines: ["From Arc testnet (chain 5042002)."], sourceChainId: 5042002, burnAmountAtoms: String(atoms), burnAmountCctp: String(atoms / 10n),
      maxFeeAtoms: "0", minReceivedAtoms: String(atoms), recipientType: "RECEIVER_CONTRACT", recipientAddress: address, payee: account,
      recovery: account, irreversible: true,
      receiver: {
        deployer: DEPLOYER, salt: salt.toString("hex"), networkPassphrase: TESTNET_PASSPHRASE, codeHash: ARRIVAL_RECEIVER.codeHash, asset: STELLAR.usdc,
        recipient: account, claimId: CLAIM, minAtoms: String(atoms), maxAtoms: String(atoms), recovery: account, expiresAt,
      },
    },
  };
  return {
    quote,
    burn: { id, chainId: burn.chainId, approve: { to: approve.to, data: approve.data }, burn: { to: burn.to, data: burn.data }, expiresAt, lines: ["From Arc testnet."] },
  };
}

export function statusOf(account: string, state: ArrivalStatus["state"], over: Partial<MyArrivals["arrivals"][number]> = {}): MyArrivals["arrivals"][number] {
  const { quote } = transferOf(account);
  return {
    id: CHAIN_ID, kind: "PERSONAL", state, claimId: CLAIM, amountAtoms: "250000000", minReceivedAtoms: "250000000",
    recipient: quote.summary!.recipientAddress, payee: account, recovery: account, expiresAt: quote.expiresAt, sources: [], creditTxHash: null,
    creditedAtoms: null, recoveries: [], note: null, outlook: null, createdAt: new Date().toISOString(), ...over,
  };
}

export * from "./wallet-double.ts";
