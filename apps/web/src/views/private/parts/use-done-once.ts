/**
 * A finished move says so once. Opening its screen again, from a chat or after a reload, starts a new one rather than
 * showing the old one's end, which would read as if it had just happened again.
 */
import { useEffect, useMemo } from "react";
import type { Private } from "../../../lib/private/hooks.ts";
import type { Move } from "../route.ts";

const SEEN = "sync-private-seen:";

const slotsOf = (move: Move): string[] =>
  move.move === "put-in" ? ["putIn"] : move.move === "take-out" ? ["takeOut"] : move.move === "pay" ? ["pay"]
    : move.move === "swap" ? ["swap"] : move.move === "lend" ? ["lendIn", "lendOut"] : move.move === "way-out" ? ["exitNote"]
      : move.move === "group" && move.part !== "home" ? [`group${move.part === "add" ? "In" : "Out"}:${move.groupId}`] : [];

export function useDoneOnce(wallet: Private, move: Move, at: string | null): void {
  const { actions, status } = wallet.snapshot;
  const done = slotsOf(move).filter((slot) => actions[slot]?.step === "DONE");
  // Decided on arriving: what ends while the screen is open stays on it.
  const old = useMemo(() => done.filter((slot) => sessionStorage.getItem(SEEN + slot) === actions[slot]!.id), [at, status]);
  useEffect(() => { for (const slot of old) void wallet.client?.dismiss(slot); }, [old]);
  useEffect(() => { for (const slot of done) sessionStorage.setItem(SEEN + slot, actions[slot]!.id); }, [actions, at]);
}
