import { Refusal } from "@sync-stellar/domain";
import type { AccountSendDto, CreateAccountSendRequest, SubmitSignatureRequest } from "@sync-stellar/schemas";
import type { Caller } from "../private/port.ts";

export interface AccountSendPort {
  create(caller: Caller, key: string, input: CreateAccountSendRequest): Promise<AccountSendDto>;
  get(userId: string, id: string): Promise<AccountSendDto>;
  submit(caller: Caller, id: string, signature: SubmitSignatureRequest): Promise<AccountSendDto>;
}

const off = () => Promise.reject(new Refusal("CAPABILITY_UNAVAILABLE", { capability: "account.send" }));
export const unavailableAccountSends: AccountSendPort = { create: off, get: off, submit: off };
