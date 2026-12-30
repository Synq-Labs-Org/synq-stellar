import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { encodeParams, type MandateParams } from "../src/index.ts";

const directory = new URL("../../../tests/unit/mandate-vectors/", import.meta.url);
const BIGINTS = new Set(["maxAction", "maxPeriodSpend", "periodSecs", "agentBudget", "agentExpiresAt", "oracleMaxAge", "approvalDeadline", "expiresAt", "maxDebt"]);
const files = readdirSync(directory).filter((f) => f.endsWith(".json")).sort();

describe("mandate test vectors", () => {
  it("has three vectors", () => expect(files).toHaveLength(3));
  it.each(files)("P03-T02 %s re-encodes to the recorded XDR and hash", (file) => {
    const vector = JSON.parse(readFileSync(new URL(file, directory), "utf8"), (key, value) => (BIGINTS.has(key) ? BigInt(value as string) : value)) as
      { params: MandateParams; xdrHex: string; hash: string };
    expect(encodeParams(vector.params)).toEqual({ xdrHex: vector.xdrHex, hash: vector.hash });
  });
});
