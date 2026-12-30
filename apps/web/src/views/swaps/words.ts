/** What a swap may be said to be. */
import type { SwapDto } from "@sync-stellar/schemas";
import { formatAtoms, percent } from "../../lib/amount.ts";
import { outcomeOf, outcomeText } from "../../lib/payments.ts";
import type { Status } from "../../lib/status.ts";

const DETAIL = {
  asking: "Nothing has been sent. It needs your approval first.",
  pending: "Approved. It is not done until it reads Confirmed.",
  open: "Still checking. It is not confirmed, and an approval that was asked for can still be used. Do not swap again.",
  confirmed: "The finished transaction was checked against what you approved.",
  failed: "It did not go through and no longer can. Nothing was exchanged and no fee was taken from you.",
};

export function swapStatus(swap: SwapDto): { status: Status; label: string; detail: string } {
  const { status, label } = outcomeText(swap);
  return { status, label, detail: DETAIL[outcomeOf(swap)] };
}

type Rate = SwapDto["price"]["quoted"];
/** Coin bought for one coin sold; both have seven decimals. */
export const rateText = (rate: Rate, sell: string, buy: string): string =>
  `1 ${sell} = ${formatAtoms(BigInt(rate.num) * 10_000_000n / BigInt(rate.den), 7)} ${buy}`;

/** How far the quoted price is from a source, in words. */
export function against(quoted: Rate, source: Rate): string {
  const bps = BigInt(quoted.num) * BigInt(source.den) * 10_000n / (BigInt(quoted.den) * BigInt(source.num)) - 10_000n;
  if (bps === 0n) return "the quote is the same";
  return `the quote is ${percent(Number(bps < 0n ? -bps : bps))} ${bps < 0n ? "below" : "above"} it`;
}
