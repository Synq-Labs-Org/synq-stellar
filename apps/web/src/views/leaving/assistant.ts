/**
 * Whether the AI service may still hold a copy of a group's message, so that erasing says so. The line begins "If Sync read it",
 * and only two answers leave it out: the server has no AI at all (the route does not exist), or the AI was never opened
 * to this group. Off now is not enough, since it may have been on before, and a read that fails says nothing.
 */
import { assistantStatusSchema } from "@sync-stellar/schemas";
import { ApiFailure, failureOf, limited } from "../../lib/api.ts";

export async function aiMayHaveRead(groupId: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const status = await limited(`/v1/groups/${encodeURIComponent(groupId)}/assistant`,
      { headers: { accept: "application/json" }, credentials: "same-origin", ...(signal ? { signal } : {}) },
      async (response) => {
        if (!response.ok) throw await failureOf(response);
        return assistantStatusSchema.parse(await response.json());
      });
    return status.group?.allowed !== false;
  } catch (failure) {
    // A group that is not found is also answered 404, and says nothing about the AI.
    return !(failure instanceof ApiFailure && failure.status === 404 && failure.code !== "GROUP_NOT_FOUND");
  }
}
