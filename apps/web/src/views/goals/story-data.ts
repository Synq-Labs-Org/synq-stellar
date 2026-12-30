/** Made-up goals for the stories, in the shape the server answers with. */
import type { Goal } from "@sync-stellar/schemas";
import { ADA, contract, HASH, MEI, NOOR, RAVI, TX } from "../../../.storybook/example.ts";

export const NOW = Date.parse("2026-12-30T12:00:00Z");
const U = 10_000_000n;
export const units = (n: number) => String(BigInt(Math.round(n * 1000)) * (U / 1000n));
const PEOPLE = [[ADA, "A"], [RAVI, "B"], [MEI, "C"], [NOOR, "D"]] as const;
export const PAYEE = contract("P");

export function goal(over: { gave?: readonly number[]; target?: number; deadlineDays?: number; extra?: Partial<Goal>; names?: number } = {}): Goal {
  const people = PEOPLE.slice(0, over.names ?? PEOPLE.length);
  const gave = over.gave ?? [200, 240, 200, 0];
  const givers = people.map(([personId, c], i) => ({ personId, address: contract(c), atoms: units(gave[i] ?? 0) })).filter((g) => g.atoms !== "0");
  const raised = String(givers.reduce((sum, g) => sum + BigInt(g.atoms), 0n));
  const target = units(over.target ?? 1000);
  const deadline = String(Math.floor(NOW / 1000) + (over.deadlineDays ?? 12) * 86_400);
  return {
    id: HASH, groupId: "11111111-1111-4111-8111-111111111111", contract: contract("G"), title: "Cabin in March", note: "", creatorId: ADA, asset: "USDC",
    terms: { creator: contract("A"), members: people.map(([, c]) => contract(c)), token: contract("U"), payee: PAYEE, target, deadline, noteHash: HASH, salt: HASH },
    members: people.map(([personId, c]) => ({ personId, address: contract(c) })), payeeId: null, state: "OPEN", raisedAtoms: raised,
    fullAt: raised === target ? String(Math.floor(NOW / 1000) - 60) : "0", givers, myAddress: contract("A"), current: true, fromVault: false,
    createdTx: TX, payment: null, pending: [], declinedIds: [], returned: [], blocked: { payee: false, members: [] }, ...over.extra,
  };
}

export const paid = () => goal({ gave: [200, 240, 200, 360], extra: { state: "PAID", payment: { txHash: TX, at: "2026-12-30T14:12:00Z" } } });
export const full = () => goal({ gave: [200, 240, 200, 360] });
export const payFailed = () => goal({ gave: [200, 240, 200, 360], extra: { blocked: { payee: true, members: [] } } });
export const sending = () => goal({ deadlineDays: -1, extra: { returned: [{ personId: RAVI, address: contract("B"), atoms: units(240) }] } });
export const allBack = () => goal({ deadlineDays: -1, gave: [0, 0, 0, 0], extra: {
  returned: [["A", ADA, 200], ["B", RAVI, 240], ["C", MEI, 200]].map(([c, personId, n]) => ({ personId: personId as string, address: contract(c as string), atoms: units(n as number) })),
} });
export const held = () => goal({ deadlineDays: -1, gave: [200, 0, 0, 0], extra: { blocked: { payee: false, members: [contract("A")] } } });
export const question = (gave: readonly number[] = [0, 90, 90, 0], extra: Partial<Goal> = {}) =>
  goal({ gave, target: 300, extra: { fromVault: true, title: "Sunday's table", declinedIds: [NOOR], creatorId: RAVI, ...extra } });
