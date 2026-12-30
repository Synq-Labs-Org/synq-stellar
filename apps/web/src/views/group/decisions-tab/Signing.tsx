/** The one approval sheet, with the question each kind of action asks. Every signature of these pages goes through here. */
import type { ApprovalProps } from "../../asset-groups/Approval.tsx";
import { ApprovalSheet } from "../../asset-groups/ApprovalSheet.tsx";

const QUESTION: Partial<Record<ApprovalProps["intent"]["kind"], string>> = {
  PAUSE: "Pause the group?", REVOKE: "Stop the agent?", APPROVE: "Sign these rules?", PROPOSE: "Propose these rules?",
};
/** Only what stays true whatever is read after. */
const DONE: Partial<Record<ApprovalProps["intent"]["kind"], string>> = {
  PAUSE: "Only new signed rules start it again. Everyone can still leave.",
  REVOKE: "Only new signed rules start it again. Everyone can still leave.",
};

export function Signing({ approval }: { approval: ApprovalProps | null }) {
  if (!approval) return null;
  const heading = QUESTION[approval.intent.kind];
  const done = DONE[approval.intent.kind];
  return <ApprovalSheet {...approval} {...(heading ? { heading } : {})} {...(done ? { done } : {})} />;
}
