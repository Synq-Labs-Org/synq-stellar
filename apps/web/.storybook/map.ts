/** A made-up money model of a group, built by the app's own `moneyMap`. */
import { moneyMap, type MapInput, type MoneyMap } from "../src/lib/map.ts";
import { pageGeometry } from "../src/lib/orbit.ts";
import { fromMap } from "../src/views/group/money.tsx";
import { ADA, GROUP, MEI, RAVI } from "./example.ts";

const members = [[ADA, "Ada Example"], [RAVI, "Ravi Example"], [MEI, "Mei Example"]].map(([userId, displayName]) => ({ userId: userId!, displayName: displayName!, role: "MEMBER" as const, smartAccount: null }));

export function model(nav: string | null = "3000000000", quality = "OK"): MoneyMap {
  const vault = { groupId: GROUP, quality, evidence: "LOCAL_UNIT", pending: [], confirmed: {
    ledger: 1, observedAt: "2026-12-23T10:00:00.000Z", navAtoms: nav, liquidAtoms: "3000000000", reservedExitAtoms: "0",
    totalShares: "300", myShares: "100", myLockedShares: "0" } } as MapInput["vault"];
  const shares = { groupId: GROUP, evidence: "LOCAL_UNIT", totalShares: "300", members: members.map((m) => ({ userId: m.userId, shares: "100" })) } as MapInput["shares"];
  return moneyMap({ me: ADA, members, vault, vaultError: null, shares, holdings: null, proposal: null, minLiquidBps: 2000 });
}

export const money = (of: MoneyMap) => fromMap(of, GROUP);
export const geometry = pageGeometry(1140, 900, 70, false);
