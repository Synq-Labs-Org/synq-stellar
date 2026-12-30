/** Everything a member can do with a person or an invitation, each said in words when it is done. */
import type { Profile } from "@sync-stellar/schemas";
import { api } from "../../lib/api.ts";
import { ENDED, gone } from "../../lib/invitations.ts";
import { callName } from "../../ui/Person.tsx";

/** One action at a time. `what` names it if it fails; `work` answers with what to say. */
export type Act = (what: string, request: unknown, work: (key: string) => Promise<string>) => Promise<void>;

export const removeQuestion = (person: Profile): string =>
  `Remove ${callName(person)}? Neither of you can message the other. What was said stays readable.`;
export const blockQuestion = (person: Profile): string =>
  `Block ${callName(person)}? They are removed from your contacts and are not told. Groups you share and money are not touched.`;

export interface Invitation { invitationId: string; groupId: string; groupName: string }

export function actions(act: Act, joined: (invitation: Invitation) => void) {
  return {
    add: (person: Profile) => act("Adding", ["add", person.userId], async (key) => {
      const result = await api("sendRequest", { body: { personId: person.userId }, key });
      return result.person.relation === "CONTACT" ? `You and ${callName(person)} are now contacts.` : `Request sent to ${callName(person)}.`;
    }),
    accept: (person: Profile, requestId: string) => act("Accepting", ["accept", requestId], async (key) => {
      await api("acceptRequest", { params: { id: requestId }, body: {}, key });
      return `You and ${callName(person)} are now contacts.`;
    }),
    decline: (person: Profile, requestId: string) => act("Declining", ["decline", requestId], async (key) => {
      await api("declineRequest", { params: { id: requestId }, body: {}, key });
      return `Declined. ${callName(person)} is not told.`;
    }),
    blockRequest: (person: Profile, requestId: string) => act("Blocking", ["block", requestId], async (key) => {
      await api("blockRequest", { params: { id: requestId }, body: {}, key });
      return `Blocked ${callName(person)}.`;
    }),
    cancel: (person: Profile, requestId: string) => act("Cancelling", ["cancel", requestId], async (key) => {
      await api("cancelContactRequest", { params: { id: requestId }, body: {}, key });
      return `Cancelled the request to ${callName(person)}.`;
    }),
    join: (invitation: Invitation) => act("Joining", ["join", invitation.invitationId], async (key) => {
      try {
        const { groupId } = await api("acceptGroupInvitation", { params: { id: invitation.invitationId }, body: {}, key });
        joined({ ...invitation, groupId });
      } catch (error) {
        if (gone(error)) return ENDED;
        throw error;
      }
      return `You joined ${invitation.groupName}.`;
    }),
    declineGroup: (invitation: Invitation) => act("Declining", ["declineGroup", invitation.invitationId], async (key) => {
      try {
        await api("declineGroupInvitation", { params: { id: invitation.invitationId }, body: {}, key });
      } catch (error) {
        if (gone(error)) return ENDED;
        throw error;
      }
      return `Declined the invitation to ${invitation.groupName}.`;
    }),
    remove: (person: Profile) => act("Removing", ["remove", person.userId], async (key) => {
      await api("removeContact", { params: { userId: person.userId }, body: {}, key });
      return `Removed ${callName(person)}.`;
    }),
    block: (person: Profile) => act("Blocking", ["blockUser", person.userId], async (key) => {
      await api("blockUser", { params: { userId: person.userId }, body: {}, key });
      return `Blocked ${callName(person)}.`;
    }),
    unblock: (person: Profile) => act("Unblocking", ["unblock", person.userId], async (key) => {
      await api("unblockUser", { params: { userId: person.userId }, body: {}, key });
      return `Unblocked ${callName(person)}. You are not contacts again until one of you asks.`;
    }),
    invite: (person: Profile, group: { id: string; name: string }) => act("Inviting", ["invite", group.id, person.userId], async (key) => {
      await api("inviteToGroup", { params: { id: group.id }, body: { personId: person.userId }, key });
      return `Invited ${callName(person)} to ${group.name}. They join when they confirm.`;
    }),
  };
}
export type Actions = ReturnType<typeof actions>;
