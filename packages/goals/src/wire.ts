/** The shape of an invocation as the API and the signing code show it (@sync-stellar/schemas), as types only. */
import type { Invocation } from "@sync-stellar/schemas";
export type { Invocation };
export type InvocationArg = Invocation["args"][number];
