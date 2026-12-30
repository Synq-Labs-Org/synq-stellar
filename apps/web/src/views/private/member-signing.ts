/**
 * Signing for a member the group knows by a private address. The server refuses them a passkey request; this device checks
 * the same call and signs it with the key made from their words. `useApproval` uses it, so every screen stays as it is.
 */
import { useContext, useEffect, useRef, useState } from "react";
import type { AssetOperation, PrivateCallRequest, Transaction } from "@sync-stellar/schemas";
import { ApiFailure } from "../../lib/api.ts";
import type { Intent } from "../../lib/asset-groups-operation.ts";
import type { MemberChecked } from "../../lib/private/group.ts";
import type { ActionView } from "../../lib/private/types.ts";
import { PrivateContext } from "./context.ts";

export const isPrivateMember = (error: unknown): boolean => error instanceof ApiFailure && error.field === "PrivateMember";

/** Why nothing can be signed here, in plain words, and whether the 12 words would mend it. */
export interface Away { words: string; restore: boolean }

const asOperation = ({ call, proposes }: MemberChecked): AssetOperation => ({
  ...call, ...(proposes ? { proposes } : {}), signingPayload: "", credentialId: "", consent: { ...call.consent, signatureExpirationLedger: 0 },
} as unknown as AssetOperation);

/** The hash of the rules a private member is about to propose; a passkey request says it in its own call instead. */
export const proposesOf = (operation: AssetOperation): string | null => (operation as { proposes?: string }).proposes ?? null;

const transaction = (finality: Transaction["finality"]): Transaction =>
  ({ finality, state: finality === "PENDING" ? "SUBMITTED" : finality } as Transaction);
/** What became of the call, from the wallet's own record of it. */
export function sentState(action: ActionView | undefined, operationId: string): Transaction {
  if (action?.id !== operationId) return transaction("PENDING");
  if (action.step === "DONE") return transaction("CONFIRMED");
  if (action.step !== "FAILED") return transaction("PENDING");
  return transaction(action.error?.code === "OUTCOME_UNKNOWN" ? "UNKNOWN" : "FAILED");
}

export function useMemberSigning({ groupId, request, intent, round, on, prepared, refused }: {
  groupId: string; request: PrivateCallRequest | undefined; intent: Intent; round: number;
  /** True once the server has said this member signs with their private address. */
  on: boolean;
  prepared: (operation: AssetOperation, checked: MemberChecked) => void;
  refused: (failure: unknown) => void;
}) {
  const wallet = useContext(PrivateContext);
  const [mismatch, setMismatch] = useState(false);
  const status = wallet?.snapshot.status ?? "ABSENT";
  const client = wallet?.client ?? null;
  const asked = useRef<{ round: number; made: Promise<MemberChecked> } | null>(null);
  useEffect(() => {
    if (!on || !request || !client || status !== "ON") return;
    let live = true;
    setMismatch(false);
    // One prepare per round, also when React runs the effect twice.
    asked.current = asked.current?.round === round ? asked.current : { round, made: client.prepareGroupCall(groupId, { request, intent }) };
    asked.current.made.then(
      (checked) => { if (live) prepared(asOperation(checked), checked); },
      (failure: unknown) => {
        if (!live) return;
        if ((failure as { code?: string }).code === "WRONG_WORDS") setMismatch(true);
        else refused(failure);
      },
    );
    return () => { live = false; };
  }, [on, client, status, round]);

  const away: Away | null = !on ? null
    : status === "OFF" ? { words: "Private money isn't on on this device. This group knows you by a private address, so signing needs your 12 words here.", restore: true }
      : mismatch ? { words: "The words on this device don't hold your address in this group. Restore the words you joined it with.", restore: true }
        : status === "ABSENT" ? { words: "This group knows you by a private address, and private money is switched off on this server, so this can't be signed here.", restore: false }
          : status === "ERROR" ? { words: "Private money can't be opened just now, so this can't be signed yet. Try again shortly.", restore: false }
            : null;
  return {
    away,
    action: wallet?.snapshot.actions[`groupCall:${groupId}`],
    send: (operationId: string) => client!.sendGroupCall(groupId, operationId),
  };
}
