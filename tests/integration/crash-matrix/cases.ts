/** Every step at which the worker is killed, and what must be true there and afterwards. */
import type { FaultPoint } from "./worker-process.ts";

export const HAPPY = ["VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED", "SUBMITTED", "CONFIRMED", "RECONCILED"];
export const NEVER_SENT = ["VALIDATED", "RESERVED", "SIMULATED", "SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN", "FAILED"];

export interface Case {
  readonly step: string; readonly point: FaultPoint; readonly stateAtKill: string; readonly sentAtKill: 0 | 1;
  readonly sent: 0 | 1; readonly path: readonly string[]; readonly pending?: boolean;
}
const at = (step: string, point: FaultPoint, stateAtKill: string, sentAtKill: 0 | 1, over: Partial<Case> = {}): Case =>
  ({ step, point, stateAtKill, sentAtKill, sent: 1, path: HAPPY, ...over });

export const CASES: readonly Case[] = [
  at("during outbox dispatch, after the rows are read", "dispatch_read", "PROPOSED", 0),
  at("during outbox dispatch, while the row is being admitted", "admitting", "PROPOSED", 0),
  at("before signing", "before_sign", "RESERVED", 0),
  at("after signing, before persisting", "after_sign", "SIMULATED", 0),
  at("after persisting, before sending", "after_persist", "SIGNED_PERSISTED", 0),
  at("after marking the send, before it leaves", "before_send", "SUBMITTED", 0, { sent: 0, path: NEVER_SENT }),
  at("after sending, before recording", "after_send_unrecorded", "SUBMITTED", 1),
  at("while waiting for confirmation", "pending_poll", "SUBMITTED", 1, {
    pending: true, path: [...HAPPY.slice(0, 5), "UNKNOWN", ...HAPPY.slice(5)],
  }),
  at("after the confirmation arrives, before the state changes", "confirmation_received", "SUBMITTED", 1),
  at("after confirmation is recorded, before reconciliation", "after_confirm", "CONFIRMED", 1),
];

