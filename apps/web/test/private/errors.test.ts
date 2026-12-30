import { describe, expect, it } from "vitest";
import { codeOf } from "../../src/lib/private/errors.ts";

describe("a connection that is gone", () => {
  it("is said as that, also when it is the network's node that did not answer", () => {
    expect(codeOf(new TypeError("Failed to fetch"))).toEqual({ code: "OFFLINE" });
    expect(codeOf(Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" }))).toEqual({ code: "OFFLINE" });
    expect(codeOf(new Error("something else"))).toEqual({ code: "UNKNOWN" });
  });
});
