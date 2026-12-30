/** Which notes pay. A spend takes at most two, so larger amounts are first gathered by merging. */
import { Refusal } from "@sync-stellar/domain";
import { U64_MAX } from "./bytes.ts";
import { balance, spendable, type OwnNote, type WalletState } from "./state.ts";

export type Plan =
  | { kind: "spend"; inputs: OwnNote[]; change: bigint }
  /** Too many small notes: merge these two, wait, sync and plan again. */
  | { kind: "merge"; inputs: [OwnNote, OwnNote]; mergesNeeded: number };

/** `total` is what has to come out of the notes: the amount and any public fee. */
export function planSpend(state: WalletState, asset: number, total: bigint): Plan {
  if (total <= 0n || total > U64_MAX) throw new Refusal("AMOUNT_BAD");
  const notes = spendable(state, asset).sort((a, b) => a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : a.position - b.position);

  const one = notes.find((n) => n.amount >= total);
  if (one) return { kind: "spend", inputs: [one], change: one.amount - total };

  let pair: [OwnNote, OwnNote] | undefined;
  for (let low = 0, high = notes.length - 1; low < high;) {
    const sum = notes[low]!.amount + notes[high]!.amount;
    if (sum < total) low++;
    else {
      if (!pair || sum < pair[0].amount + pair[1].amount) pair = [notes[low]!, notes[high]!];
      high--;
    }
  }
  if (pair) {
    const change = pair[0].amount + pair[1].amount - total;
    // Both outputs must fit 64 bits; one large note alone would have been taken above.
    if (change > U64_MAX) throw new Refusal("AMOUNT_BAD");
    return { kind: "spend", inputs: pair, change };
  }

  let sum = 0n, used = 0;
  for (let i = notes.length - 1; i >= 0 && sum < total; i--, used++) sum += notes[i]!.amount;
  if (sum >= total) {
    return { kind: "merge", inputs: [notes[notes.length - 1]!, notes[notes.length - 2]!], mergesNeeded: used - 2 };
  }
  const { available, pending } = balance(state, asset);
  if (available + pending >= total) throw new Refusal("WAITING_FOR_PENDING", { available: String(available), pending: String(pending) });
  throw new Refusal("NOT_ENOUGH", { available: String(available) });
}
