/** Made-up answers about closing, for the stories and the tests. */
import type { CloseCheck, ClosingStatus } from "@sync-stellar/schemas";

export const OFF: ClosingStatus = { enabled: false, closure: null, refused: false, confirmWith: ["PASSKEY"], passkeyTooNew: false };
export const OPEN: ClosingStatus = { ...OFF, enabled: true };
export const WAITING: ClosingStatus = { ...OPEN, closure: { askedAt: "2026-12-25T10:00:00.000Z", closesAt: "2027-01-01T10:00:00.000Z", eraseMessages: true } };
export const EMPTY: CloseCheck = { open: [], leftovers: [] };
export const LEFTOVER: CloseCheck = { open: [], leftovers: [{ asset: "XLM", address: `C${"A".repeat(55)}`, amountAtoms: "5000" }] };
const GROUP = "11111111-1111-4111-8111-111111111111";
export const EVERYTHING_OPEN: CloseCheck = { leftovers: [], open: [
  { what: "MONEY", asset: "USDC", amountAtoms: "125000000" },
  { what: "GROUP", id: GROUP, name: "Lisbon trip fund" },
  { what: "GROUP_MONEY", id: GROUP, name: "Lisbon trip fund" },
  { what: "GOAL_MONEY", id: "cd".repeat(32), name: "Cabin in March", asset: "USDC", amountAtoms: "200000000" },
  { what: "GOAL_PAYS_YOU", id: "ef".repeat(32), name: "Boat", asset: "USDC", amountAtoms: "500000000", until: "2027-01-06T10:00:00.000Z" },
  { what: "MOVING" },
  { what: "REQUEST" },
  { what: "INVOICE", id: "22222222-2222-4222-8222-222222222222", name: "Corner shop" },
  { what: "BUSINESS", id: "22222222-2222-4222-8222-222222222222", name: "Corner shop" },
] };
export const GOALS_STOP: CloseCheck = { open: [], leftovers: [], stopping: [
  { id: "cd".repeat(32), name: "Cabin in March", full: false }, { id: "ef".repeat(32), name: "Boat", full: true },
] };
