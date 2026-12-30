import { makeRef, newTurnSalt, type KnownFact, type TurnSalt } from "../../src/shapes/index.ts";

export const SALT = "bcdfghjk" as TurnSalt;
export const OTHER_SALT = "zzzzzzzz" as TurnSalt;
export const f = (i = 0) => makeRef("FACT", SALT, i);
export const c = (i = 0) => makeRef("MESSAGE", SALT, i);
export const h = (i = 0) => makeRef("PASSAGE", SALT, i);
export const m = (i = 0) => makeRef("PERSON", SALT, i);
export const d = (i = 0) => makeRef("DRAFT", SALT, i);
export const asset = (symbol: "USDC" | "XLM") => `stellar:${"a".repeat(64)}:e1:${symbol}:C${"A".repeat(55)}:7`;
export const NOW = "2026-12-25T13:00:00Z";
export const cash: KnownFact = {
  ref: f(), label: "GROUP_CASH", assetId: asset("USDC"), person: null, source: "LEDGER", state: "OK",
  readAt: "2026-12-25T12:04:30Z", ledger: 123, value: { kind: "MONEY", atoms: "4125000000" },
};
export const randomSalt = () => newTurnSalt();
