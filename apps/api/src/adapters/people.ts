import type { Pool } from "pg";
import {
  acceptGroupInvitation, acceptRequest, blockRequest, blockUser, cancelRequest, createInviteLink, declineGroupInvitation, declineRequest, eraseDirectMessage, findPerson,
  getInviteLink, getProfile, inviteToGroup, listPeople, markChatRead, openInviteLink, postDirectMessage, readDirectMessages, readMemberEvents,
  readPhoto, removeContact, removePhoto, requestByInviteLink, revokeInviteLink, sendRequest, setPhoto, unblockUser, withdrawInvitation,
  type EventHub,
} from "@sync-stellar/conversation";
import { Refusal } from "@sync-stellar/domain";
import { readUsername, setUsername, usernameStatus } from "@sync-stellar/identity";

/** Accounts as people see each other. Like every port, the actor comes from the session. */
export function peoplePort(pool: Pool, hub: EventHub) {
  return {
    usernameStatus: async (name: string, addressHash: string) => ({ status: await usernameStatus(pool, name, addressHash) }),
    me: (userId: string) => getProfile(pool, userId),
    async setUsername(userId: string, username: string) {
      await setUsername(pool, userId, username);
      return getProfile(pool, userId);
    },
    async setPhoto(userId: string, image: string) {
      await setPhoto(pool, userId, image);
      return getProfile(pool, userId);
    },
    async removePhoto(userId: string) {
      await removePhoto(pool, userId);
      return getProfile(pool, userId);
    },
    photo: (viewer: string, personId: string) => readPhoto(pool, viewer, personId),
    async find(userId: string, typed: string) {
      // A name that can never exist is simply not found.
      const { name, status } = readUsername(typed);
      if (status !== "OK") throw new Refusal("RESOURCE_NOT_FOUND");
      return findPerson(pool, userId, name);
    },
    list: (userId: string) => listPeople(pool, userId),
    sendRequest: (userId: string, personId: string) => sendRequest(pool, userId, personId),
    acceptRequest: (userId: string, id: string) => acceptRequest(pool, userId, id),
    declineRequest: (userId: string, id: string) => declineRequest(pool, userId, id),
    blockRequest: (userId: string, id: string) => blockRequest(pool, userId, id),
    cancelRequest: (userId: string, id: string) => cancelRequest(pool, userId, id),
    removeContact: (userId: string, personId: string) => removeContact(pool, userId, personId),
    block: (userId: string, personId: string) => blockUser(pool, userId, personId),
    unblock: (userId: string, personId: string) => unblockUser(pool, userId, personId),
    messages: (userId: string, chatId: string, options: { after?: string; limit?: number }) => readDirectMessages(pool, userId, chatId, options),
    postMessage: (userId: string, chatId: string, clientKey: string, text: string) => postDirectMessage(pool, userId, chatId, { clientKey, text }),
    eraseMessage: (userId: string, chatId: string, messageId: string) => eraseDirectMessage(pool, userId, chatId, messageId),
    markRead: (userId: string, chatId: string, seq: string) => markChatRead(pool, userId, chatId, seq),
    events: (userId: string, options: { after?: string; limit?: number }) => readMemberEvents(pool, userId, options),
    subscribe: (userId: string, options: { after?: string; signal: AbortSignal }) => hub.subscribeMember(userId, options),
    invite: (userId: string, groupId: string, personId: string) => inviteToGroup(pool, userId, groupId, personId),
    withdrawInvitation: (userId: string, groupId: string, id: string) => withdrawInvitation(pool, userId, groupId, id),
    acceptInvitation: (userId: string, id: string) => acceptGroupInvitation(pool, userId, id),
    declineInvitation: (userId: string, id: string) => declineGroupInvitation(pool, userId, id),
    inviteLink: (userId: string) => getInviteLink(pool, userId),
    createInviteLink: (userId: string) => createInviteLink(pool, userId),
    revokeInviteLink: (userId: string) => revokeInviteLink(pool, userId),
    openInviteLink: (viewer: string | null, token: string) => openInviteLink(pool, viewer, token),
    requestByInviteLink: (userId: string, token: string) => requestByInviteLink(pool, userId, token),
  };
}
export type PeoplePort = ReturnType<typeof peoplePort>;
