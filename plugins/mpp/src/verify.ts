/** What both ends require of a channel before any voucher is signed or accepted. */
import type { ChannelState } from "./chain.ts";
import { MppRefusal, type ServiceQuote } from "./quote.ts";

export function assertChannelMatchesQuote(state: ChannelState, quote: ServiceQuote): void {
  const differs = (field: string, actual: string) => new MppRefusal("CHANNEL_MISMATCH", { field, actual });
  if (state.wasmHash !== quote.channelWasmHash) throw differs("wasmHash", state.wasmHash);
  if (state.token !== quote.asset) throw differs("token", state.token);
  if (state.to !== quote.recipient) throw differs("recipient", state.to);
  if (state.refundWaitingPeriod < quote.minRefundWaitingLedgers) throw differs("refundWaitingPeriod", String(state.refundWaitingPeriod));
  if (state.deposited > quote.maxSessionCapAtoms) throw differs("deposited", state.deposited.toString());
}
