/** The client's encoding and ids are the contract's: the vectors are written by its own test. */
import { readFileSync } from "node:fs";
import { scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { ASSETS } from "@sync-stellar/registry";
import { describe, expect, it } from "vitest";
import { addressParts, encodeTerms, expectedInvocation, GOAL_COINS, goalId, isAddress, newGoalProblems, noteHash, TESTNET_GOALS, type Terms } from "../src/terms.ts";

interface Vector { contract: string; id: string; terms: Omit<Terms, "target" | "deadline"> & { target: string; deadline: string } }
const vectors = JSON.parse(readFileSync(new URL("../vectors/terms.json", import.meta.url), "utf8")) as Vector[];
const termsOf = (v: Vector): Terms => ({ ...v.terms, target: BigInt(v.terms.target), deadline: BigInt(v.terms.deadline) });

describe("goal terms", () => {
  it.each(vectors.map((v, i) => [i, v] as const))("vector %i has the contract's id", async (_i, v) => {
    expect(await goalId(v.contract, termsOf(v))).toBe(v.id);
  });

  it("encodes as the chain library reads it back", () => {
    for (const v of vectors) {
      const bytes = Buffer.from(encodeTerms(termsOf(v)));
      const read = scValToNative(xdr.ScVal.fromXdr(bytes)) as Record<string, unknown>;
      expect(Object.keys(read)).toEqual(["creator", "deadline", "members", "note_hash", "payee", "salt", "target", "token"]);
      expect([read.creator, read.payee, read.token, read.members, read.target, read.deadline])
        .toEqual([v.terms.creator, v.terms.payee, v.terms.token, v.terms.members, BigInt(v.terms.target), BigInt(v.terms.deadline)]);
    }
  });

  it("reads addresses as the chain library does and refuses a wrong checksum", () => {
    const address = TESTNET_GOALS.contract;
    expect(Buffer.from(addressParts(address).key)).toEqual(Buffer.from(StrKey.decodeContract(address)));
    expect(isAddress(address)).toBe(true);
    expect(isAddress(`${address.slice(0, -1)}${address.endsWith("A") ? "B" : "A"}`)).toBe(false);
  });

  it("names every coin the registry has, and no other", () => {
    expect(GOAL_COINS.map((c) => [c.symbol, c.contract])).toEqual(expect.arrayContaining(ASSETS.map((a) => [a.symbol, a.contract])));
    expect(GOAL_COINS).toHaveLength(ASSETS.length);
  });

  it("hashes the title and note so that neither can pass for the other", async () => {
    expect(await noteHash("a", "b")).not.toBe(await noteHash("ab", ""));
    expect(await noteHash("a", "b")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("builds only the transfer the action needs, from the member to the goal", () => {
    const member = vectors[0]!.terms.creator;
    const token = vectors[0]!.terms.token;
    const give = expectedInvocation({ fn: "give", member, id: vectors[0]!.id, token, amount: 5n });
    expect(give.subInvocations).toEqual([{ contract: token, function: "transfer", args: [
      { name: "from", type: "address", value: member }, { name: "to", type: "address", value: TESTNET_GOALS.contract }, { name: "amount", type: "i128", value: "5" }] }]);
    const from = expectedInvocation({ fn: "give_from_vault", member, id: vectors[0]!.id, token, amount: 5n, vault: vectors[1]!.terms.creator, shares: 7n, minUsdc: 5n, minXlm: 0n, opId: "11".repeat(32) });
    expect(from.subInvocations.map((s) => [s.contract, s.function])).toEqual([[vectors[1]!.terms.creator, "redeem_in_kind"], [token, "transfer"]]);
    expect(expectedInvocation({ fn: "take_back", member, id: vectors[0]!.id, amount: 5n }).subInvocations).toEqual([]);
    expect(expectedInvocation({ fn: "cancel", id: vectors[0]!.id }).subInvocations).toEqual([]);
  });

  it("says in plain words what is wrong with a new goal", () => {
    const good = { title: "Trip", note: "", asset: "USDC", target: 10_000_000n, deadline: 2_000, payee: vectors[0]!.terms.payee, members: 3 };
    expect(newGoalProblems(good, 1_000)).toEqual([]);
    expect(newGoalProblems({ ...good, title: " ", target: 1n, deadline: 1_000, asset: "DOGE", members: 17, payee: "x" }, 1_000)).toHaveLength(6);
    expect(newGoalProblems({ ...good, payee: TESTNET_GOALS.contract }, 1_000)).toEqual(["Money sent to this address could never come out."]);
  });
});
