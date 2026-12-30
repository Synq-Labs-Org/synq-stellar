/** EXAMPLE DATA for the browser preview only: withdrawals in several states and deposits to follow. Nothing here is real. */
import { GROUP, HASH, TX, contract, json } from "../helpers.ts";

const at = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const request = (requestId: string, state: string, reason: string | null, estimated: string, over: object = {}) => ({
  requestId, memberId: null, mine: true, state, reason, estimatedAtoms: estimated, setAsideAtoms: "0", payoutAtoms: null, unwindFrom: null,
  txHash: null, deadline: at(-6000), updatedAt: at(5), ...over,
});
const ids = ["1a", "2b", "3c"].map((x) => x.repeat(32));
const base = (intentId: string, route: string) => ({ intentId, groupId: GROUP, route, flags: [] as string[], sourceTxHash: null as string | null, destinationTxHash: null, updatedAt: at(3) });
const intent = (intentId: string, route: string, expectedAtoms: string) => ({
  intentId, groupId: GROUP, route, receiver: contract("D"), muxId: null, expectedAtoms, minSharesAtoms: "495000000", feeAtoms: null,
  mandateHash: HASH, expiresAt: at(-600), member: contract("A"), expectedSharesAtoms: "500000000",
});
/** Which deposits the preview follows. */
export const followed = ids.map((intentId) => ({ intentId, intent: null }));

export const moneyReplies: [RegExp, () => Response][] = [
  [/redemptions$/, () => json({ redemptions: [
    request("4", "PAID", null, "100000000", { payoutAtoms: "100000000", txHash: TX }),
    request("5", "OPEN", "LAST_ATTEMPT_FAILED", "150000000"),
    request("6", "OPEN", "TRANSACTION_UNRESOLVED", "50000000"),
    request("7", "OPEN", "SALE_SIGNATURE_NEEDED", "200000000", { unwindFrom: contract("H") }),
  ] })],
  [new RegExp(`funding/${ids[0]}$`), () => json({ ...base(ids[0]!, "CCTP"), funded: false, state: "ATTESTED", sourceTxHash: `0x${"cd".repeat(32)}`, intent: intent(ids[0]!, "CCTP", "500000000") })],
  [new RegExp(`funding/${ids[1]}$`), () => json({ ...base(ids[1]!, "NATIVE"), funded: false, state: "CREATED", intent: intent(ids[1]!, "NATIVE", "250000000") })],
  [new RegExp(`funding/${ids[2]}$`), () => json({ ...base(ids[2]!, "NATIVE"), funded: true, state: "CREDITED", sourceTxHash: TX,
    creditedAtoms: "1200000000", creditedShares: "1200000000", creditTxHash: HASH, creditLedger: 6397600 })],
];
