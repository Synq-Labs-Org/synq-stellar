/** When the second passkey is asked for. */
import { describe, expect, it } from "vitest";
import { shouldNudge } from "../src/lib/passkey-nudge.ts";

const passkey = (active: boolean) => ({ credentialId: "a", role: "OWNER" as const, kind: "PLATFORM" as const, active });
const one = { passkeys: [passkey(true)] };
const money = (XLM: string, groups = 0) => ({ atoms: { XLM, USDC: "0" }, groups });

describe("the second passkey", () => {
  it("is asked for only with one passkey and something to lose", () => {
    expect(shouldNudge(one, money("0"), null)).toBe(false);
    expect(shouldNudge(one, money("1"), null)).toBe(true);
    expect(shouldNudge(one, money("0", 1), null)).toBe(true);
    expect(shouldNudge({ passkeys: [] }, money("1"), null)).toBe(false);
    expect(shouldNudge({ passkeys: [passkey(true), passkey(true)] }, money("1", 2), null)).toBe(false);
    // One that cannot sign yet is not a second.
    expect(shouldNudge({ passkeys: [passkey(true), passkey(false)] }, money("1"), null)).toBe(true);
  });

  it("stays away once put off, until the money grows or a group is joined", () => {
    const later = money("100", 1);
    expect(shouldNudge(one, money("100", 1), later)).toBe(false);
    expect(shouldNudge(one, money("149", 1), later)).toBe(false);
    expect(shouldNudge(one, money("150", 1), later)).toBe(true);
    expect(shouldNudge(one, money("100", 2), later)).toBe(true);
    expect(shouldNudge(one, money("10", 0), later)).toBe(false);
    expect(shouldNudge(one, money("5", 0), money("0", 1))).toBe(true);
  });
});
