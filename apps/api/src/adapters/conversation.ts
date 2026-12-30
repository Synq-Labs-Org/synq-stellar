import type { Pool } from "pg";
import {
  appendEvent, checkLeave, createGroup, eraseGroupMessage, getGroup, leaveGroup, removeMember, matchGroupHolds, setGroupHolds, listGroups, listMembers, postMessage, readEvents,
  type EventHub,
} from "@sync-stellar/conversation";
import { requireGroupName } from "@sync-stellar/identity";
import type { ConversationPort } from "../ports.ts";
import { standingPort, type StandingPort } from "./standing.ts";

export function conversationPort(pool: Pool, hub: EventHub, standing: StandingPort = standingPort(null)): ConversationPort {
  return {
    createGroup: async (userId, name, holds) => createGroup(pool, userId, { name: requireGroupName(name), holds }),
    setGroupHolds: (userId, groupId, holds) => setGroupHolds(pool, userId, groupId, holds),
    matchGroupHolds: (groupId) => matchGroupHolds(pool, groupId),
    getGroup: (userId, groupId) => getGroup(pool, userId, groupId),
    listGroups: (userId) => listGroups(pool, userId),
    listMembers: (userId, groupId) => listMembers(pool, userId, groupId),
    postMessage: (userId, groupId, clientKey, text) => postMessage(pool, userId, groupId, { clientKey, text }),
    appendEvent: (userId, groupId, input) => appendEvent(pool, userId, groupId, input),
    readEvents: (userId, groupId, options) => readEvents(pool, userId, groupId, options),
    subscribe: (userId, groupId, options) => hub.subscribe(userId, groupId, options),
    leaveGroup: (userId, groupId) => leaveGroup(pool, userId, groupId, (db) => standing.leaving(db, userId, groupId)),
    checkLeave: (userId, groupId) => checkLeave(pool, userId, groupId, (db) => standing.leaving(db, userId, groupId)),
    removeMember: (userId, groupId, targetId) => removeMember(pool, userId, groupId, targetId, (db) => standing.removing(db, userId, groupId, targetId)),
    eraseMessage: (userId, groupId, messageId) => eraseGroupMessage(pool, userId, groupId, messageId),
  };
}
