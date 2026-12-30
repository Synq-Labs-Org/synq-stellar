import { checkAnswer, type CheckInput } from "../../src/check/index.ts";
import type { CheckFailureCode, Fact, FactLabel } from "../../src/shapes/index.ts";
import { asset, c, cash, d, f, h, m, OTHER_SALT, SALT } from "../shapes/kit.ts";
import { makeRef } from "../../src/shapes/index.ts";

export { c, cash, d, f, h, m, OTHER_SALT, SALT };
export const w = (i = 0) => makeRef("WISH", SALT, i);

const money = (i: number, label: FactLabel, more: Partial<Fact> = {}): Fact => ({ ...cash, ref: f(i), label, ...more }) as Fact;
export const facts: readonly Fact[] = [
  cash,
  money(1, "GROUP_DEBT"),
  money(2, "PAYMENT"),
  money(3, "RULE_IN_FORCE", { source: "SIGNED_RULES", assetId: null, value: { kind: "WORDS", words: "lending allowed" } }),
  money(4, "PRICE", { state: "STALE" }),
  money(5, "LENDING_RATE", { state: "UNKNOWN", value: null, assetId: asset("USDC") }),
  money(6, "MEMBER_SHARE", { person: m(0) }),
  money(7, "AVAILABILITY", { source: "RECORDS", assetId: null, value: { kind: "WORDS", words: "paused" } }),
  money(8, "WITHDRAWAL"),
  money(9, "GROUP_LENT"),
  money(10, "YOU_WROTE", { source: "ASKER" }),
  money(11, "PAYMENT", { person: m(0) }),
  money(12, "PAYMENT", { person: m(1) }),
  money(13, "PAYMENT", { state: "UNFINISHED", pending: "UNCONFIRMED" } as Partial<Fact>),
];
export const context: CheckInput = {
  asker: m(0), wishOwners: new Map([[w(0), m(0)], [w(1), m(1)]]),
  kind: "GROUP", salt: SALT, facts: new Map(facts.map((x) => [x.ref, x])),
  messages: new Map([[c(0), m(0)], [c(1), m(1)]]), passages: new Set([h(0)]), wishes: new Set([w(0), w(1)]), drafts: new Set([d(0)]),
};
export const answer = (blocks: unknown[], more: Record<string, unknown> = {}) => ({ outcome: "ANSWER", ask: "NOTHING", blocks, unknown: [], buttons: [], ...more });
export const sentence = (text: string, refs: string[] = [c(0)]) => ({ kind: "SENTENCE", text, refs });
export const codes = (raw: unknown, ctx: CheckInput = context): CheckFailureCode[] => {
  const result = checkAnswer(raw, ctx);
  return result.ok ? [] : result.failures.map((x) => x.code);
};
export const say = (text: string, refs: string[] = [c(0)]) => codes(answer([sentence(text, refs)]));
