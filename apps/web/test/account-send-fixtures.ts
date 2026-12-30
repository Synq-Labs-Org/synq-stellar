/** A made-up euro transfer as the server answers it, for the unit tests and the stories. */
import type { AccountSendDto } from "@sync-stellar/schemas";
import type { AskedSend } from "../src/lib/accountSend.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { contract, HASH } from "./helpers.ts";

export const ASKED: AskedSend = { account: contract("A"), amountAtoms: "50000", payee: { type: "ADDRESS", address: contract("B") } };

export function accountSend(over: Partial<AccountSendDto> = {}): AccountSendDto {
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  return {
    id: "eeeeeeee-1111-4111-8111-eeeeeeeeeeee", state: "PREPARED", source: ASKED.account, destination: contract("B"), personId: null,
    asset: "EURC", amountAtoms: ASKED.amountAtoms, expiresAt, transaction: null,
    approval: {
      networkId: HASH, signingPayload: "AAAA", expiresAt, credentialId: "AAAA", rpId: "localhost", allowCredentials: [], authorization: {} as never,
      invocation: { contract: TOKENS.EURC, function: "transfer", subInvocations: [], args: [
        { name: "from", type: "address", value: ASKED.account }, { name: "to", type: "address", value: contract("B") }, { name: "amount", type: "i128", value: ASKED.amountAtoms },
      ] },
    },
    ...over,
  };
}
