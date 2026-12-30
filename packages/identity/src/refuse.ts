import { Refusal } from "@sync-stellar/domain";

/** `code` is one of the API's public codes; `reason` says which check failed. */
export const authFailed = (reason: string) => new Refusal("AUTH_FAILED", { reason });
export const signatureInvalid = (reason: string) => new Refusal("SIGNATURE_INVALID", { reason });
