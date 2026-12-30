/** LOCAL_UNIT. What a goal's screens say, and that no altered request reaches the passkey. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Address } from "@stellar/stellar-sdk";
import { expectedInvocation, goalId, noteHash, TESTNET_GOALS, type GoalAction, type Terms } from "@sync-stellar/goals/terms";
import { scValOf } from "../../../packages/goals/src/chain.ts";
import type { Goal, GoalOperation, Invocation } from "@sync-stellar/schemas";
import { checkGoalOperation, trustedTerms, type Asked } from "../src/lib/goals-check.ts";
import { actions, answers, people, phaseOf, progress, quickAmounts, sharesFor, timeLeft } from "../src/lib/goals.ts";
import { ApiFailure } from "../src/lib/api.ts";
import { failureWords } from "../src/views/goals/flow.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { authDigest, decodeEntry, toBase64Url } from "../src/lib/signing.ts";

vi.mock("../src/lib/chain-read.ts", async (load) => ({ ...(await load<object>()), currentLedger: async () => 1000 }));

const address = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const [ME, BO, SHOP, VAULT] = [address(1), address(2), address(3), address(4)];
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const NOW = 1_900_000_000_000;

async function goal(over: Partial<Goal> = {}, terms: Partial<Terms> = {}): Promise<Goal> {
  const t: Terms = {
    creator: ME, members: [ME, BO], token: USDC, payee: SHOP, target: 10_000_000n, deadline: BigInt(NOW / 1000 + 86_400 * 12),
    noteHash: await noteHash("Boat", ""), salt: "ab".repeat(32), ...terms,
  };
  return {
    id: await goalId(TESTNET_GOALS.contract, t), groupId: "g", contract: TESTNET_GOALS.contract, title: "Boat", note: "", creatorId: "me", asset: "USDC",
    terms: { ...t, members: [...t.members], target: String(t.target), deadline: String(t.deadline) },
    members: [{ address: ME, personId: "me" }, { address: BO, personId: "bo" }], payeeId: null, state: "OPEN", raisedAtoms: "4000000", fullAt: "0",
    givers: [{ address: BO, personId: "bo", atoms: "4000000" }], myAddress: ME, current: true, fromVault: false, createdTx: null, payment: null,
    pending: [], declinedIds: [], returned: [], blocked: { payee: false, members: [] }, ...over,
  };
}

/** The unsigned entry a server would send for these calls, and the digest of it. */
async function operation(call: Invocation, id: string, terms: Goal["terms"]): Promise<GoalOperation> {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const scAddress = (a: string) => Buffer.from(Address.fromString(a).toScAddress().toXdr());
  const text = (s: string) => Buffer.concat([u32(s.length), Buffer.from(s), Buffer.alloc((4 - (s.length % 4)) % 4)]);
  const node = (c: Invocation | Invocation["subInvocations"][number]): Buffer => {
    const subs = "subInvocations" in c ? c.subInvocations : [];
    return Buffer.concat([u32(0), scAddress(c.contract), text(c.function), u32(c.args.length), ...c.args.map((a) => Buffer.from(scValOf(a).toXdr())), u32(subs.length), ...subs.map(node)]);
  };
  const entry = Buffer.concat([u32(1), scAddress(ME), Buffer.alloc(8, 7), u32(1010), u32(1), node(call)]).toString("base64");
  const count = 1 + call.subInvocations.length;
  const digest = await authDigest(decodeEntry(entry), Array<number>(count).fill(3));
  const networkId = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TESTNET_PASSPHRASE))).toString("hex");
  return {
    operationId: "o", kind: "GOAL_GIVE", groupId: "g", goalId: id, networkId, invocation: call, summary: "not believed",
    signingPayload: toBase64Url(digest), expiresAt: new Date(NOW + 120_000).toISOString(), credentialId: "YQ", rpId: location.hostname,
    allowCredentials: [{ type: "public-key", id: "YQ" }],
    authorization: { unsignedEntry: entry, networkPassphrase: TESTNET_PASSPHRASE, contextRuleIds: Array<number>(count).fill(3) },
    terms, warnings: [], signatureExpirationLedger: 1010,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.stubGlobal("location", { hostname: "localhost" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("before the passkey", () => {
  const cases = async (): Promise<[string, Asked, GoalAction][]> => {
    const g = await goal();
    const terms = await trustedTerms(g);
    return [
      ["create", { kind: "create", title: "Boat", note: "", asset: "USDC", target: terms.target, deadline: Number(terms.deadline), payee: SHOP, mostMembers: 2 }, { fn: "create", terms }],
      ["give", { kind: "give", goal: g, amount: 5n }, { fn: "give", member: ME, id: g.id, token: USDC, amount: 5n }],
      ["from the vault", { kind: "give_from_vault", goal: g, amount: 5n, vault: VAULT, shares: 6n, minUsdc: 5n, minXlm: 0n },
        { fn: "give_from_vault", member: ME, id: g.id, token: USDC, amount: 5n, vault: VAULT, shares: 6n, minUsdc: 5n, minXlm: 0n, opId: "cd".repeat(32) }],
      ["take back", { kind: "take_back", goal: g, amount: 5n }, { fn: "take_back", member: ME, id: g.id, amount: 5n }],
      ["cancel", { kind: "cancel", goal: g }, { fn: "cancel", id: g.id }],
    ];
  };

  it("passes an honest request of every kind", async () => {
    for (const [name, asked, action] of await cases()) {
      const g = await goal();
      const op = await operation(expectedInvocation(action), g.id, g.terms);
      await expect(checkGoalOperation(op, asked, NOW), name).resolves.toMatchObject({ signingPayload: op.signingPayload });
    }
  });

  it("refuses any other amount, address or goal than the one asked for", async () => {
    const g = await goal();
    const give = { fn: "give", member: ME, id: g.id, token: USDC, amount: 5n } as const;
    const asked: Asked = { kind: "give", goal: g, amount: 5n };
    for (const changed of [{ ...give, amount: 6n }, { ...give, member: BO }, { ...give, token: VAULT }, { ...give, id: "ef".repeat(32) }]) {
      await expect(checkGoalOperation(await operation(expectedInvocation(changed), g.id, g.terms), asked, NOW)).rejects.toThrow("PAYLOAD_MISMATCH");
    }
    // The entry says one thing and the list beside it another.
    const honest = await operation(expectedInvocation(give), g.id, g.terms);
    const swapped = await operation(expectedInvocation({ ...give, amount: 500n }), g.id, g.terms);
    await expect(checkGoalOperation({ ...honest, authorization: swapped.authorization, signingPayload: swapped.signingPayload }, asked, NOW)).rejects.toThrow("PAYLOAD_MISMATCH");
    await expect(checkGoalOperation({ ...honest, expiresAt: new Date(NOW + 3_600_000).toISOString() }, asked, NOW)).rejects.toThrow("too long");
    await expect(checkGoalOperation({ ...honest, signatureExpirationLedger: 900_000 }, asked, NOW)).rejects.toThrow();
  });

  it("believes a payee, amount or name only from terms that are the goal's", async () => {
    const g = await goal();
    await expect(trustedTerms(g)).resolves.toMatchObject({ payee: SHOP });
    await expect(trustedTerms({ ...g, terms: { ...g.terms, payee: BO } })).rejects.toThrow("not this goal's");
    await expect(trustedTerms({ ...g, title: "Car" })).rejects.toThrow("name or note");
    await expect(trustedTerms({ ...g, asset: "XLM" })).rejects.toThrow("the coin differs");
    const asked: Asked = { kind: "create", title: "Boat", note: "", asset: "USDC", target: 10_000_000n, deadline: Number(g.terms.deadline), payee: BO, mostMembers: 2 };
    const terms = await trustedTerms(g);
    await expect(checkGoalOperation(await operation(expectedInvocation({ fn: "create", terms }), g.id, g.terms), asked, NOW)).rejects.toThrow("who gets paid");
  });
});

describe("what the screens say", () => {
  it("follows the contract's own rules for what may be done", async () => {
    const open = await goal();
    expect([phaseOf(open, NOW), progress(open), timeLeft(open.terms.deadline, NOW)]).toEqual(["open", 0.4, "12 days left"]);
    expect(actions(open, "me", NOW)).toEqual({ give: true, takeBack: false, cancel: true, decline: false });
    expect(actions(open, "bo", NOW).cancel).toBe(false);
    const full = await goal({ raisedAtoms: "10000000", fullAt: String(NOW / 1000), givers: [{ address: ME, personId: "me", atoms: "10000000" }] });
    expect([phaseOf(full, NOW), actions(full, "me", NOW).takeBack, actions(full, "me", NOW).cancel]).toEqual(["full", false, false]);
    expect(actions(full, "me", NOW + 8 * 86_400_000).takeBack).toBe(true);
    const missed = await goal({ givers: [{ address: ME, personId: "me", atoms: "4000000" }] });
    const later = NOW + 13 * 86_400_000;
    expect([phaseOf(missed, later), actions(missed, "me", later)]).toEqual(["missed", { give: false, takeBack: true, cancel: false, decline: false }]);
  });

  it("says for each person what has become of their money", async () => {
    const g = await goal({ state: "CANCELLED", givers: [{ address: ME, personId: "me", atoms: "1" }], returned: [{ address: BO, personId: "bo", atoms: "2" }] });
    expect(people(g, NOW).map((p) => [p.text, p.atoms])).toEqual([["waiting", 1n], ["back", 2n]]);
    expect(people({ ...g, blocked: { payee: false, members: [ME] } }, NOW)[0]!.text).toBe("held");
    const asked = await goal({ fromVault: true, declinedIds: ["me"] });
    expect(answers(asked, NOW).map((a) => a.answer)).toEqual(["Not me", "Yes"]);
  });

  it("offers round amounts and works out the shares for a gift from the vault", () => {
    expect(quickAmounts(3_600_000_000n)).toEqual([500_000_000n, 1_000_000_000n, 3_600_000_000n]);
    expect(quickAmounts(0n)).toEqual([]);
    expect(sharesFor(60n, 1000n, 210n)).toBe(286n);
    expect(sharesFor(211n, 1000n, 210n)).toBeNull();
  });
});

describe("a step refused because old data is asleep", () => {
  it("says to approve it again, and never that it is still being checked", () => {
    const words = failureWords(new ApiFailure("RESTORE_NEEDED", 409));
    expect(words).toContain("approve your step again");
    expect(words).not.toMatch(/check/i);
    expect(new ApiFailure("RESTORE_NEEDED", 409).refused).toBe(true);
  });
});
