/**
 * How a test or a script brings someone into a group: a contact request and its accept, then a group invitation and its
 * accept. `post` must throw unless the answer is a success, and gives the parsed body.
 */
export async function joinGroupAsContact<A>(
  post: (actor: A, path: string, body: object) => Promise<unknown>,
  inviter: A,
  invitee: { readonly actor: A; readonly userId: string },
  groupId: string,
): Promise<{ groupId: string }> {
  const personId = invitee.userId;
  const { person } = await post(inviter, "/v1/people/requests", { personId }) as { person: { relation: string; requestId: string | null } };
  if (person.relation === "REQUESTED") await post(invitee.actor, `/v1/people/requests/${person.requestId}/accept`, {});
  const { invitationId } = await post(inviter, `/v1/groups/${groupId}/invitations`, { personId }) as { invitationId: string };
  return await post(invitee.actor, `/v1/group-invitations/${invitationId}/accept`, {}) as { groupId: string };
}
