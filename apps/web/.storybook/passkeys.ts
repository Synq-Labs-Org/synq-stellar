/** A made-up list of passkeys, as the server gives it. */
import type { PasskeyList } from "@sync-stellar/schemas";
import { contract } from "./example.ts";

const id = (n: number): string => btoa(String.fromCharCode(...new Array<number>(16).fill(n))).replace(/=+$/, "");
const key = (n: number): string => btoa(String.fromCharCode(4, ...new Array<number>(64).fill(n))).replace(/=+$/, "");

export const passkey = (n: number, ruleId: number | null = n - 1, over: object = {}): PasskeyList["passkeys"][number] => ({
  credentialId: id(n), role: n === 1 ? "OWNER" : "RECOVERY", kind: "PLATFORM", active: ruleId !== null, publicKey: key(n), ruleId,
  removed: false, current: n === 1, addable: ruleId === null, ...over,
} as PasskeyList["passkeys"][number]);

export const passkeyList = (count: number): PasskeyList => ({
  smartAccount: contract("A"), passkeys: Array.from({ length: count }, (_, i) => passkey(i + 1)), change: null,
} as unknown as PasskeyList);
