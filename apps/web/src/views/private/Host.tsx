/** Holds `usePrivate` once, near the top, and hands what it returns to whoever asks through the context. */
import { useEffect } from "react";
import { readTracked, track } from "../../lib/operations.ts";
import { usePrivate, type Private } from "../../lib/private/hooks.ts";
import { isOver } from "../../lib/private/types.ts";
import { useFreshExitCheck } from "./fresh-exit.ts";
import { sentState } from "./member-signing.ts";

export function PrivateHost({ userId, onChange }: { userId: string; onChange: (wallet: Private) => void }) {
  const wallet = usePrivate(userId);
  useEffect(() => { onChange(wallet); }, [wallet.snapshot, wallet.client, onChange]);
  useFreshExitCheck(wallet.snapshot.actions);
  // A private member's call that ended after its sheet was closed is not left reading as unanswered.
  useEffect(() => {
    for (const action of Object.values(wallet.snapshot.actions)) {
      if (action.kind !== "groupCall" || !isOver(action.step)) continue;
      const kept = readTracked(action.id);
      if (kept && kept.transaction?.finality !== sentState(action, action.id).finality) track({ ...kept, transaction: sentState(action, action.id) });
    }
  }, [wallet.snapshot.actions]);
  return null;
}
