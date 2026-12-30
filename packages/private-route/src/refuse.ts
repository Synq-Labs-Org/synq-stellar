import { Refusal } from "@sync-stellar/domain";

export function refuse(field: string, reason = "refused"): never {
  throw new Refusal("REQUEST_INVALID", { field, reason });
}
