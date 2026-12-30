/**
 * EURC out of the member's own passkey account. The server prepares; what the passkey is asked to sign is checked here
 * against what was typed, then recomputed from the entry itself (lib/signing.ts) before the passkey sees it.
 */
import type { AccountSendDto, CreateAccountSendRequest, Invocation } from "@sync-stellar/schemas";
import { api } from "./api.ts";
import { TOKENS } from "./pins.ts";
import { signPrepared } from "./signing.ts";

/** What this screen asked for. `account` is the member's own, as the app knows it. */
export interface AskedSend {
  readonly account: string;
  readonly payee: CreateAccountSendRequest["payee"];
  readonly amountAtoms: string;
}

/** Empty when the answer is the transfer that was asked for and nothing more. */
export function accountSendProblems(send: AccountSendDto, asked: AskedSend): string[] {
  const found: string[] = [];
  if (send.asset !== "EURC") found.push("It is another coin than EURC.");
  if (send.source !== asked.account) found.push("It does not come from your account.");
  if (send.amountAtoms !== asked.amountAtoms) found.push("The amount differs from what you entered.");
  if (asked.payee.type === "ADDRESS" && send.destination !== asked.payee.address) found.push("The recipient address differs from the one you entered.");
  if (asked.payee.type === "PERSON" && send.personId !== asked.payee.personId) found.push("It goes to another person than you chose.");
  if (send.destination === send.source) found.push("It would not leave your account.");
  const call: Invocation | undefined = send.approval?.invocation;
  if (!call) return [...found, "There is nothing to sign."];
  const want = [["address", send.source], ["address", send.destination], ["i128", asked.amountAtoms]];
  if (call.contract !== TOKENS.EURC || call.function !== "transfer" || call.subInvocations.length
    || JSON.stringify(call.args.map((a) => [a.type, a.value])) !== JSON.stringify(want)) {
    found.push("What would be signed is not exactly this transfer of EURC.");
  }
  return found;
}

/** Builds it on the server and holds the answer to what was asked. Nothing is signed; a problem throws. */
export async function prepareAccountSend(asked: AskedSend, key: string): Promise<AccountSendDto> {
  const made = await api("createAccountSend", { body: { payee: asked.payee, asset: "EURC", amountAtoms: asked.amountAtoms }, key });
  if (made.state !== "PREPARED") return made;
  const problems = accountSendProblems(made, asked);
  if (problems.length) throw new Error(`PAYLOAD_MISMATCH: ${problems.join(" ")}`);
  return made;
}

/** The passkey, then the one send. A lost answer is not a failure: ask `readAccountSend`, never prepare another. */
export async function approveAccountSend(send: AccountSendDto, asked: AskedSend): Promise<AccountSendDto> {
  const problems = accountSendProblems(send, asked);
  if (problems.length) throw new Error(`PAYLOAD_MISMATCH: ${problems.join(" ")}`);
  const signature = await signPrepared(send.approval!);
  return api("submitAccountSend", { params: { id: send.id }, body: signature });
}

export const readAccountSend = (id: string): Promise<AccountSendDto> => api("accountSend", { params: { id } });
