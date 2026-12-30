import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { I128_MAX } from "@sync-stellar/domain";
import { decodeIntent, encodeIntent, intentHash, intentSchema, predictedAccountAddress, termsHash, type PaymentIntent } from "../src/index.ts";
import { contractAt, FACTORY, fundedDeposit, hex, KEY_DATA, intent, payment, vaultDeposit, accountAt } from "./fixtures.ts";

const positive = fc.bigInt({ min: 1n, max: I128_MAX }).map(String);
const hex32 = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => Buffer.from(b).toString("hex"));
const arbitrary: fc.Arbitrary<PaymentIntent> = fc.record({
  amount: positive, fee: positive, max: positive, id: hex32, quote: hex32, expiresAt: fc.integer({ min: 1, max: 2 ** 40 }),
  ledger: fc.integer({ min: 1, max: 0xffff_ffff }), key: fc.stringMatching(/^[A-Za-z0-9._:-]{8,64}$/), shape: fc.constantFrom(payment, vaultDeposit, fundedDeposit),
}).map((r) => intent({ ...r.shape(), amountAtoms: r.amount, maxFeeAtoms: r.max }, {
  intentId: r.id, idempotencyKey: r.key, expiresAt: r.expiresAt, expiresLedger: r.ledger, fee: { ...intent().fee, atoms: r.fee, quoteHash: r.quote },
}));

/** Every leaf of an object as a path. */
function paths(value: unknown, at: (string | number)[] = []): (string | number)[][] {
  if (value === null || typeof value !== "object") return [at];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => paths(v, [...at, k]));
}
/** Another valid-looking value of the same type. */
function altered(value: unknown): unknown {
  if (value === null) return hex("altered");
  if (typeof value === "number") return value + 1;
  const text = value as string;
  if (/^C[A-Z2-7]{55}$/.test(text)) return contractAt(`altered ${text}`);
  if (/^G[A-Z2-7]{55}$/.test(text)) return accountAt(`altered ${text}`);
  if (/^[0-9]+$/.test(text)) return String(BigInt(text) + 1n);
  if (/^[0-9a-f]{64}$/.test(text)) return hex(`altered ${text}`);
  return `${text}x`;
}
const withAt = (value: unknown, path: (string | number)[], next: unknown): unknown => {
  const copy = structuredClone(value) as Record<string | number, unknown>;
  let node = copy;
  for (const k of path.slice(0, -1)) node = node[k] as Record<string | number, unknown>;
  node[path.at(-1)!] = next;
  return copy;
};

describe("canonical encoding", () => {
  it("decodes to what was encoded, whatever order the keys came in", () => {
    const reorder = (v: unknown): unknown => v !== null && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)])) : v;
    fc.assert(fc.property(arbitrary, (i) => {
      const text = encodeIntent(i);
      expect(text.startsWith("sync-stellar/payment-intent/1\n")).toBe(true);
      expect(decodeIntent(text)).toEqual(i);
      expect(encodeIntent(reorder(i) as PaymentIntent)).toBe(text);
    }));
  });

  it("gives every intent that differs in any field another hash", () => {
    for (const shape of [payment(), vaultDeposit(), fundedDeposit()]) {
      const base = intent(shape);
      const hash = intentHash(base);
      for (const path of paths(base)) {
        const changed = withAt(base, path, altered(path.reduce<unknown>((v, k) => (v as Record<string | number, unknown>)[k], base)));
        const parsed = intentSchema.safeParse(changed);
        // Either the change is not an intent at all, or it is another one.
        if (parsed.success) expect(intentHash(parsed.data), path.join(".")).not.toBe(hash);
      }
    }
  });

  it("refuses bytes that are not the canonical form, another domain, extra fields and numbers for amounts", () => {
    const text = encodeIntent(intent());
    expect(() => decodeIntent(text.replace("payment-intent/1", "payment-intent/2"))).toThrow("INTENT_NOT_CANONICAL");
    expect(() => decodeIntent(text.replace('"version":1', '"version": 1'))).toThrow("INTENT_NOT_CANONICAL");
    expect(() => decodeIntent(`${text}\n`)).toThrow("INTENT_NOT_CANONICAL");
    expect(() => decodeIntent(text.replace('"version":1', '"extra":1,"version":1'))).toThrow("INTENT_INVALID");
    expect(() => decodeIntent(text.replace('"amountAtoms":"50000000"', '"amountAtoms":50000000'))).toThrow("INTENT_INVALID");
    for (const amountAtoms of ["0", "01", "1.5", "-1", "1e7", (I128_MAX + 1n).toString()]) {
      expect(() => encodeIntent(intent({ ...payment(), amountAtoms }))).toThrow("INTENT_INVALID");
    }
  });

  it("gives the same request the same terms hash across attempts", () => {
    expect(termsHash(intent().terms)).toBe(termsHash(intent(payment(), { intentId: hex("other"), idempotencyKey: "another-key" }).terms));
    expect(termsHash(intent().terms)).not.toBe(termsHash({ ...intent().terms, amountAtoms: "1" }));
  });
});

describe("the passkey an account address is derived from", () => {
  const credential = "ab".repeat(16);
  it.each([["zeros", `04${"0".repeat(128)}`], ["a point off the curve", `${KEY_DATA.slice(0, 128)}${KEY_DATA.slice(128, 130) === "00" ? "01" : "00"}`]])("refuses %s", (_name, key) => {
    expect(() => predictedAccountAddress(FACTORY, `${key}${credential}`)).toThrow();
  });
  it("takes a real key, and the credential ID decides the address with it", () => {
    const key = KEY_DATA.slice(0, 130);
    expect(predictedAccountAddress(FACTORY, `${key}${credential}`)).not.toBe(predictedAccountAddress(FACTORY, `${key}${"cd".repeat(16)}`));
  });
});
