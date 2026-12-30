/**
 * Quotes and calls for paying an invoice from another chain, built with the server's own builders so that the browser's
 * separate reader is held to them. Local only: nothing is sent to any chain.
 */
import type { ArrivalBurn, ArrivalQuote } from "@sync-stellar/schemas";
import { ARRIVAL_RECEIVER, buildArrivalApproveCall, buildArrivalBurnCall, STELLAR, verifiedArrivalReceiver } from "../../../plugins/cctp/src/index.ts";
import { receiverSalt } from "../../../packages/funding/src/arrivals/chain.ts";
import { contractIdFor } from "../../../packages/sponsor/src/deployment.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { OTHER_G } from "./business-fixtures.ts";

export const ARRIVAL_ID = "ab".repeat(32);
/** Stands for the account the server creates receivers from. */
export const DEPLOYER = OTHER_G;

export interface Terms { payee: string; claimId: string; atoms: bigint; recovery: string; expiresAt: number; deployer?: string }

export function quoteAndBurn(t: Terms): { quote: ArrivalQuote; burn: ArrivalBurn } {
  const config = { asset: STELLAR.usdc, recipient: t.payee, claimId: t.claimId, minAmount: t.atoms, maxAmount: t.atoms, recovery: t.recovery, expiresAt: t.expiresAt };
  const deployer = t.deployer ?? DEPLOYER;
  const salt = receiverSalt(config);
  const address = contractIdFor(TESTNET_PASSPHRASE, deployer, salt);
  const call = {
    kind: "INVOICE" as const, recipient: verifiedArrivalReceiver({ address, kind: "INVOICE", codeHash: ARRIVAL_RECEIVER.codeHash }),
    claimId: t.claimId, amountAtoms: t.atoms, maxFeeAtoms: 0n,
  };
  const burn = buildArrivalBurnCall(call);
  const approve = buildArrivalApproveCall(call);
  const quote: ArrivalQuote = {
    id: ARRIVAL_ID, canBurn: true, reason: null, pair: { id: "arc-testnet:stellar-testnet", flag: "bridge.arc-testnet-stellar-testnet", status: "VERIFIED_FLAG_OFF" },
    claimId: t.claimId, expiresAt: t.expiresAt,
    summary: {
      lines: ["From Arc testnet (chain 5042002).", `Money that arrives later comes back to ${t.recovery}.`], sourceChainId: 5042002,
      burnAmountAtoms: String(t.atoms), burnAmountCctp: String(t.atoms / 10n), maxFeeAtoms: "0", minReceivedAtoms: String(t.atoms),
      recipientType: "RECEIVER_CONTRACT", recipientAddress: address, payee: t.payee, recovery: t.recovery, irreversible: true,
      receiver: {
        deployer, salt: salt.toString("hex"), networkPassphrase: TESTNET_PASSPHRASE, codeHash: ARRIVAL_RECEIVER.codeHash, asset: STELLAR.usdc,
        recipient: t.payee, claimId: t.claimId, minAtoms: String(t.atoms), maxAtoms: String(t.atoms), recovery: t.recovery, expiresAt: t.expiresAt,
      },
    },
  };
  return {
    quote,
    burn: {
      id: ARRIVAL_ID, chainId: burn.chainId, approve: { to: approve.to, data: approve.data }, burn: { to: burn.to, data: burn.data },
      expiresAt: t.expiresAt, lines: quote.summary!.lines,
    },
  };
}
