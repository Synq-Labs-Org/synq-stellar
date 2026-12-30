import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalStep, emailKeys, maskEmail, parseEmail } from "../src/index.ts";

const key = () => randomBytes(32).toString("base64");
const env = { EMAIL_LOOKUP_KEY: key(), EMAIL_KEYS: `a:${key()}` };

describe("email addresses", () => {
  it("compares without regard to case and keeps dots and tags apart", () => {
    const keys = emailKeys(env)!;
    const of = (text: string) => keys.lookup(parseEmail(text));
    expect(of(" Ann.Lee+x@Example.COM ")).toBe(of("ann.lee+x@example.com"));
    expect(of("annlee@example.com")).not.toBe(of("ann.lee@example.com"));
    expect(of("ann@example.com")).not.toBe(of("ann+x@example.com"));
    expect(parseEmail("Ann@BÜCHER.example").deliver).toBe("Ann@xn--bcher-kva.example");
  });

  it.each(["", "a", "@example.com", "a@", "a@b", "a@@example.com", "a b@example.com", "a@exa mple.com", '"a"@example.com', "a..b@example.com", ".a@example.com", "аnn@example.com",
    "a@127.0.0.1", "a@[127.0.0.1]", "a@example.com\nBcc: b@example.com", "a@example.com,b@example.com", "Ann <a@example.com>", "a@-x.com", "a@example.com/x", "a@example.com?x", `${"a".repeat(65)}@example.com`])(
    "refuses %j", (text) => { expect(() => parseEmail(text)).toThrow(expect.objectContaining({ code: "EMAIL_UNSUPPORTED" })); });

  it("opens what it sealed, only as what it was, and still after a new key is put first", () => {
    const sealed = emailKeys(env)!.seal("ann@example.com", "address");
    const later = emailKeys({ ...env, EMAIL_KEYS: `b:${key()},${env.EMAIL_KEYS}` })!;
    expect(sealed).not.toContain("ann");
    expect(later.open(sealed, "address")).toBe("ann@example.com");
    expect(() => later.open(sealed, "outbox:1")).toThrow("could not be opened");
    expect(later.sign("x", "a").digest).toBe(emailKeys(env)!.sign("x").digest);
    expect(later.sign("x").digest).not.toBe(later.sign("x", "a").digest);
    expect(later.lookup(parseEmail("ann@example.com"))).toBe(emailKeys(env)!.lookup(parseEmail("ann@example.com")));
  });

  it("is off without keys and refuses to start with half of them", () => {
    expect(emailKeys({})).toBeNull();
    for (const bad of [{ EMAIL_LOOKUP_KEY: key() }, { EMAIL_KEYS: `a:${key()}` }, { EMAIL_LOOKUP_KEY: "short", EMAIL_KEYS: `a:${key()}` }, { EMAIL_LOOKUP_KEY: key(), EMAIL_KEYS: "a:short" }]) {
      expect(() => emailKeys(bad)).toThrow(expect.objectContaining({ code: "ENV_INVALID" }));
    }
  });

  it("hides most of an address and refuses a proof for something unreadable", () => {
    expect(maskEmail("ann@example.com")).toBe("a…@example.com");
    expect(() => canonicalStep(emailKeys(env), { action: "FIRST_PASSKEY", target: "x" })).toThrow();
    expect(() => canonicalStep(emailKeys(env), { action: "LINK_WALLET", target: "CABC" })).toThrow();
    expect(() => canonicalStep(null, { action: "LINK_EMAIL", target: "a@example.com" })).toThrow(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
    expect(canonicalStep(emailKeys(env), { action: "LINK_EMAIL", target: "A@example.com" })).toEqual(canonicalStep(emailKeys(env), { action: "LINK_EMAIL", target: "a@example.com" }));
    const a = "11111111-1111-4111-8111-111111111111";
    const b = "22222222-2222-4222-8222-222222222222";
    expect(canonicalStep(null, { action: "BUSINESS_ROLES", target: `${a}:${b}:WALLET,BILLING` }))
      .toEqual(canonicalStep(null, { action: "BUSINESS_ROLES", target: `${a}:${b}:BILLING,WALLET` }));
    expect(canonicalStep(null, { action: "BUSINESS_ROLES", target: `${a}:${b}:` })).toMatchObject({ action: "BUSINESS_ROLES" });
    expect(() => canonicalStep(null, { action: "BUSINESS_ROLES", target: `${a}:${b}:ADMIN` })).toThrow();
    expect(() => canonicalStep(null, { action: "BUSINESS_ROLES", target: `${a}:${b}:OWNER,` })).toThrow();
    expect(() => canonicalStep(null, { action: "BUSINESS_ROLES", target: `${a}:not-a-uuid:OWNER` })).toThrow();
    const cAddr = `C${"A".repeat(55)}`;
    const gAddr = `G${"A".repeat(55)}`;
    expect(canonicalStep(null, { action: "BUSINESS_RECEIVING", target: `${a}:CONTRACT_C:${cAddr}` })).toMatchObject({ action: "BUSINESS_RECEIVING" });
    expect(canonicalStep(null, { action: "BUSINESS_RECEIVING", target: `${a}:CLASSIC_G:${gAddr}` })).toMatchObject({ action: "BUSINESS_RECEIVING" });
    expect(() => canonicalStep(null, { action: "BUSINESS_RECEIVING", target: `${a}:CONTRACT_C:${gAddr}` })).toThrow();
    expect(() => canonicalStep(null, { action: "BUSINESS_RECEIVING", target: `${a}:CLASSIC_G:${cAddr}` })).toThrow();
  });
});
