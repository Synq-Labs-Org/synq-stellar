import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { xdr } from "@stellar/stellar-sdk";
import {
  approvalSummary, canonicalJson, compareAddresses, compileMandate, encodeParams, FIELD_NAMES,
  type CompileInput, type FieldName, type MandateParams, type Preferences,
} from "../src/index.ts";
import { account, compileInput, confirmed, contract, hex, preferences, USERS, VALUES } from "./helpers.ts";

function compiled(input: CompileInput) {
  const result = compileMandate(input);
  if (!result.ok) throw new Error(JSON.stringify(result.conflicts));
  return result;
}
const base = compiled(compileInput());

const shuffled = <T>(items: readonly T[]): fc.Arbitrary<T[]> =>
  fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });
const reorderKeys = <T extends object>(value: T): fc.Arbitrary<T> =>
  shuffled(Object.entries(value)).map((entries) => Object.fromEntries(entries) as T);

const reordered: fc.Arbitrary<CompileInput> = fc.tuple(
  shuffled(compileInput().members), shuffled(compileInput().pools), shuffled(USERS), shuffled(VALUES.assets as string[]),
  shuffled(VALUES.protocols as string[]), shuffled(["m1", "m2"]), reorderKeys(preferences()), reorderKeys(compileInput().context),
).map(([members, pools, users, assets, protocols, sources, keys, context]) => {
  const set = preferences({ assets, protocols }, sources);
  const prefs = Object.fromEntries(Object.keys(keys).map((k) => [k, set[k as FieldName]])) as Preferences;
  return { members, pools, context, confirmed: users.map((u) => confirmed(u, prefs)) };
});

/** One different value per preference. Debt fields keep borrowing on. */
const CHANGED: { [name in FieldName]: unknown } = {
  objective: "GROWTH", horizonDays: 91, minLiquidBps: 2001, assets: [VALUES.debtAsset, contract(10), contract(12)], protocols: ["blend"],
  maxPoolExposureBps: 4999, maxActionAtoms: "1000000001", maxTurnoverAtoms: "5000000001", turnoverPeriodSeconds: 86401,
  maxCostAtoms: "10000001", borrowingAllowed: false, debtAsset: contract(10), debtCapAtoms: "250000001", minHealthBps: 15001,
  oracleMaxAgeSeconds: 601, oracleMaxDeviationBps: 101, maxExitDays: 8,
};

function paramChanges(p: MandateParams): Record<keyof MandateParams, MandateParams[]> {
  const pool = p.pools[0]!;
  const withPool = (change: Partial<typeof pool>): MandateParams => ({ ...p, pools: [{ ...pool, ...change }, ...p.pools.slice(1)] });
  return {
    version: [{ ...p, version: p.version + 1 }],
    groupId: [{ ...p, groupId: hex(99) }], networkId: [{ ...p, networkId: hex(99) }],
    vault: [{ ...p, vault: contract(99) }], authority: [{ ...p, authority: contract(99) }], asset: [{ ...p, asset: contract(99) }],
    members: [{ ...p, members: p.members.slice(1) }, { ...p, members: [...p.members, contract(99)].sort(compareAddresses) }],
    pools: [{ ...p, pools: [] }, { ...p, pools: p.pools.slice(1) }, withPool({ wasmHash: hex(99) }), withPool({ maxExposureBps: 1 }),
      withPool({ pool: contract(1) })],
    debt: [{ ...p, debt: null }, { ...p, debt: { ...p.debt!, asset: contract(99) } }, { ...p, debt: { ...p.debt!, maxDebt: p.debt!.maxDebt + 1n } },
      { ...p, debt: { ...p.debt!, minHealthBps: p.debt!.minHealthBps + 1 } }],
    minLiquidBps: [{ ...p, minLiquidBps: p.minLiquidBps + 1 }],
    maxAction: [{ ...p, maxAction: p.maxAction + 1n }], maxPeriodSpend: [{ ...p, maxPeriodSpend: p.maxPeriodSpend + 1n }],
    periodSecs: [{ ...p, periodSecs: p.periodSecs + 1n }], agentBudget: [{ ...p, agentBudget: p.agentBudget + 1n }],
    agent: [{ ...p, agent: account(99) }], agentExpiresAt: [{ ...p, agentExpiresAt: p.agentExpiresAt + 1n }],
    oracleMaxAge: [{ ...p, oracleMaxAge: p.oracleMaxAge + 1n }], oracleMaxDevBps: [{ ...p, oracleMaxDevBps: p.oracleMaxDevBps + 1 }],
    approvalDeadline: [{ ...p, approvalDeadline: p.approvalDeadline + 1n }], expiresAt: [{ ...p, expiresAt: p.expiresAt + 1n }],
    termsHash: [{ ...p, termsHash: hex(99) }],
  };
}

describe("P03-T02 canonicalization", () => {
  it("P03-T02 reordering equivalent input gives identical XDR and hash", () => {
    fc.assert(fc.property(reordered, (input) => {
      const result = compiled(input);
      expect(result.xdrHex).toBe(base.xdrHex);
      expect(result.hash).toBe(base.hash);
    }), { numRuns: 100 });
  });

  it("P03-T02 changing any single MandateParams field changes the hash and the summary", () => {
    const changes = paramChanges(base.params);
    expect(Object.keys(changes).sort()).toEqual(Object.keys(base.params).sort());
    const seen = new Set([base.hash]);
    for (const [field, variants] of Object.entries(changes)) {
      for (const variant of variants) {
        const { hash } = encodeParams(variant);
        expect(seen.has(hash), field).toBe(false);
        seen.add(hash);
        expect(approvalSummary(variant), field).not.toBe(base.summary);
      }
    }
  });

  it("P03-T02 changing any single preference changes the hash", () => {
    for (const name of FIELD_NAMES) {
      // Withdrawing borrowing permission is only consistent together with a zero cap.
      const also = name === "borrowingAllowed" ? { debtCapAtoms: "0" } : {};
      expect(compiled(compileInput(preferences({ [name]: CHANGED[name], ...also }))).hash, name).not.toBe(base.hash);
    }
  });

  it("P03-T02 random amounts that differ give different hashes", () => {
    fc.assert(fc.property(fc.bigInt(1n, 1n << 126n), fc.bigInt(1n, 1n << 126n), (a, b) => {
      fc.pre(a !== b);
      expect(encodeParams({ ...base.params, maxAction: a }).hash).not.toBe(encodeParams({ ...base.params, maxAction: b }).hash);
    }));
  });

  it("P03-T02 source message IDs are covered by terms_hash", () => {
    expect(compiled(compileInput(preferences({}, ["m1", "m3"]))).params.termsHash).not.toBe(base.params.termsHash);
  });

  it("encodes a struct as a map with sorted symbol keys and None as void", () => {
    const entries = xdr.ScVal.fromXDR(encodeParams({ ...base.params, debt: null }).xdrHex, "hex");
    const json = JSON.stringify(entries.toJSON());
    const keys = [...json.matchAll(/"key":\{"symbol":"([a-z_]+)"\}/g)].map((m) => m[1]!).filter((k) => !["pool", "wasm_hash", "max_exposure_bps"].includes(k));
    expect(keys).toHaveLength(21);
    expect(keys).toEqual([...keys].sort());
    expect(json).toContain('"key":{"symbol":"debt"},"val":"void"');
  });

  it("orders accounts before contracts and by bytes", () => {
    expect(compareAddresses(account(255), contract(0))).toBeLessThan(0);
    expect(compareAddresses(contract(1), contract(2))).toBeLessThan(0);
  });

  it("refuses unsorted or duplicate members and pools, as the contract does", () => {
    const p = base.params;
    expect(() => encodeParams({ ...p, members: [...p.members].reverse() })).toThrow("ADDRESSES_NOT_STRICTLY_ASCENDING");
    expect(() => encodeParams({ ...p, members: [p.members[0]!, p.members[0]!] })).toThrow("ADDRESSES_NOT_STRICTLY_ASCENDING");
    expect(() => encodeParams({ ...p, pools: [...p.pools].reverse() })).toThrow("ADDRESSES_NOT_STRICTLY_ASCENDING");
    expect(() => encodeParams({ ...p, maxAction: 1n << 127n })).toThrow("PARAMS_NOT_ENCODABLE");
    expect(() => encodeParams({ ...p, periodSecs: 1n << 64n })).toThrow("PARAMS_NOT_ENCODABLE");
  });

  it("canonical JSON refuses floats and undefined", () => {
    expect(canonicalJson({ b: 1, a: ["x"] })).toBe('{"a":["x"],"b":1}');
    expect(() => canonicalJson({ a: 1.5 })).toThrow("TERMS_NOT_CANONICAL");
    expect(() => canonicalJson({ a: undefined })).toThrow("TERMS_NOT_CANONICAL");
  });
});
