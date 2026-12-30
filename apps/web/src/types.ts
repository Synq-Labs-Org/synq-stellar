import type { RouteResponse } from "@sync-stellar/schemas";

export type SessionResponse = RouteResponse<"authSession">;
export type Group = RouteResponse<"createGroup">;
export type Member = RouteResponse<"getGroup">["members"][number];
export type Names = (userId: string) => string;
