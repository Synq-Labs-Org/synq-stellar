/**
 * Leaving a group chat, removing a member, and erasing one's own message: the calls and the server's words. The screens
 * are in views/leaving.
 */
import type { ChatEvent, ChatMessage, LeaveCheckResponse, LeaveGroupResponse, RemoveMemberResponse } from "@sync-stellar/schemas";
import { api } from "./api.ts";

export const leaveGroup = (groupId: string, key?: string): Promise<LeaveGroupResponse> => api("leaveGroup", { params: { id: groupId }, body: {}, ...(key ? { key } : {}) });
/** What leaving would meet: to be shown before the person confirms. */
export const checkLeave = (groupId: string): Promise<LeaveCheckResponse> => api("checkLeave", { params: { id: groupId } });
export const removeMember = (groupId: string, userId: string, key?: string): Promise<RemoveMemberResponse> =>
  api("removeMember", { params: { id: groupId, userId }, body: {}, ...(key ? { key } : {}) });
export const eraseMessage = (groupId: string, messageId: string): Promise<ChatEvent> =>
  api("eraseMessage", { params: { id: groupId, messageId }, body: {} });
export const eraseChatMessage = (chatId: string, messageId: string): Promise<ChatMessage> =>
  api("eraseChatMessage", { params: { id: chatId, messageId }, body: {} });

export const STILL_OPEN: Record<LeaveGroupResponse["open"][number], string> = {
  SHARES: "Take your money out first.",
  WITHDRAWAL: "A withdrawal of yours is still waiting. Finish or cancel it first.",
  DEPOSIT: "A deposit of yours is still on its way. Wait for it to arrive, then take it out.",
  PAYMENT: "A payment of yours into the group is still on its way. Wait for it to finish.",
  SIGNATURE: "Something you signed for the group is still on its way. Wait for it to finish.",
};

/** What a person should know before they leave a group whose rules name them. */
export const RULES_WARNING: Record<NonNullable<LeaveCheckResponse["rulesNameYou"]>, string> = {
  IN_FORCE: "The group's rules name you, so the others will need new rules.",
  FIRST: "This group cannot start its rules without you. If you leave, the others will have to make a new group.",
};

export const REMOVAL_REFUSED: Record<RemoveMemberResponse["why"][number], string> = {
  ONLY_MAKER: "Only the person who made the group can remove somebody before it is set up.",
  NOT_IN_RULES: "Only people named in the group's rules can remove somebody.",
  NAMED_IN_RULES: "The group's rules or set-up still name this person.",
  HOLDS_SOMETHING: "This person still has money in the group, or on its way.",
};

/** A line the server wrote itself, such as who left. It is nobody's message. */
export const isNotice = (event: ChatEvent): boolean => event.kind === "MESSAGE" && event.actor === "system";

export const isErased = (event: ChatEvent): boolean => event.kind === "MESSAGE" && (event.payload as { erased?: unknown } | null)?.erased === true;

/** Events in sequence order, one for each number. The one thing that replaces what is there is a message erased since. */
export const merge = (list: readonly ChatEvent[], event: ChatEvent): ChatEvent[] => {
  if (list.some((e) => e.seq === event.seq)) return list.map((e) => (e.seq === event.seq && isErased(event) ? event : e));
  return [...list, event].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : 1));
};
