import { StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { inspectAccount, keyData, sym, type BindingFailure, type Credential } from "../src/index.ts";
import { ACCOUNT, accountLedger, LEDGER, passkey, PINS, ruleFor, type Spec } from "./account-ledger.ts";

const [owner, spare, third] = [passkey(1), passkey(2), passkey(3)];
const inspect = (spec: Spec, passkeys: Credential[] = [owner, spare]) => inspectAccount(accountLedger(spec).client, ACCOUNT, PINS, passkeys);
const good: Spec = { rules: [ruleFor(0, owner)] };

describe("P19-T03 account binding check", () => {
  it("passes an account with its owner passkey, with a recovery passkey and after a rotation", async () => {
    expect(await inspect(good)).toMatchObject({ verified: true, rules: [{ ruleId: 0, credentialId: owner.credentialId }] });
    expect(await inspect({ rules: [ruleFor(0, owner), ruleFor(1, spare)] })).toMatchObject({ verified: true });
    // The owner was replaced: rule 0 is gone and the IDs have a gap.
    expect(await inspect({ rules: [ruleFor(1, spare), ruleFor(2, third)] }, [passkey(1, { active: false, removed: true }), spare, third]))
      .toMatchObject({ verified: true, rules: [{ ruleId: 1 }, { ruleId: 2 }] });
    // Halfway through a rotation all three hold a rule, and one added on chain may not be recorded as working yet.
    const pending = passkey(3, { active: false, approvedBy: spare.credentialId });
    expect(await inspect({ rules: [ruleFor(0, owner), ruleFor(1, spare), ruleFor(2, pending)] }, [owner, spare, pending])).toMatchObject({ verified: true });
  });

  const stranger = passkey(7);
  const elsewhere = StrKey.encodeContract(Buffer.alloc(32, 4));
  const hostile: [string, BindingFailure, Spec, Credential[]?][] = [
    ["a second rule with a stranger's key", "KEY_UNKNOWN", { rules: [ruleFor(0, owner), ruleFor(1, stranger)] }],
    ["only a stranger's key", "KEY_UNKNOWN", { rules: [ruleFor(0, stranger)] }],
    ["a second signer in the owner's rule", "SIGNER_COUNT", { rules: [{ id: 0, signers: [{ key: keyData(owner) }, { key: keyData(stranger) }] }] }],
    ["a rule with a policy and no signer", "POLICY", { rules: [ruleFor(0, owner), { id: 1, signers: [], policies: [0] }] }],
    ["a policy on the owner's rule", "POLICY", { rules: [{ ...ruleFor(0, owner), policies: [0] }] }],
    ["a delegated signer", "SIGNER_KIND", { rules: [ruleFor(0, owner), { id: 1, signers: [{ delegated: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 5)) }] }] }],
    ["the owner's key through another verifier", "VERIFIER_UNKNOWN", { rules: [{ id: 0, signers: [{ key: keyData(owner), verifier: elsewhere }] }] }],
    ["an expiry", "EXPIRY", { rules: [ruleFor(0, owner, { validUntil: LEDGER + 5 })] }],
    ["a narrower context", "CONTEXT_TYPE", { rules: [ruleFor(0, owner, { type: xdr.ScVal.scvVec([sym("CallContract")]) })] }],
    ["changed account code", "CODE_CHANGED", { ...good, wasmHash: "ab".repeat(32) }],
    ["changed verifier code", "VERIFIER_CHANGED", { ...good, verifierWasmHash: "ab".repeat(32) }],
    ["state other code wrote", "UNKNOWN_STATE", { ...good, extraKey: "Admin" }],
    ["a rule the count does not include", "UNKNOWN_STATE", { rules: [ruleFor(0, owner), ruleFor(1, spare)], count: 1 }],
    ["a missing rule entry", "ARCHIVED", { rules: [ruleFor(0, owner), { ...ruleFor(1, spare), missing: true }] }],
    ["an archived rule entry", "ARCHIVED", { rules: [ruleFor(0, owner, { ttl: LEDGER - 1 })] }],
    ["an archived signer entry", "ARCHIVED", { ...good, signerTtl: LEDGER - 1 }],
    ["an archived account", "ARCHIVED", { ...good, instanceTtl: LEDGER - 1 }],
    ["more rules than a member can have", "RULE_COUNT", { rules: [0, 1, 2, 3].map((id) => ruleFor(id, passkey(id + 1))) }, [1, 2, 3, 4].map((n) => passkey(n))],
    ["a rule history too long to read", "RULE_COUNT", { ...good, nextId: 10_000 }],
    ["one passkey holding two rules", "KEY_DUPLICATE", { rules: [ruleFor(0, owner), ruleFor(1, owner)] }],
    ["a rule for a removed passkey", "KEY_REMOVED", { rules: [ruleFor(0, owner), ruleFor(1, spare)] }, [owner, passkey(2, { active: false, removed: true })]],
    ["a rule for a passkey nobody approved", "KEY_UNKNOWN", { rules: [ruleFor(0, owner), ruleFor(1, spare)] }, [owner, passkey(2, { active: false, approvedBy: null })]],
    ["no working passkey", "NO_PASSKEY", good, [passkey(1, { active: false, approvedBy: "x" })]],
    ["no registered passkey at all", "KEY_UNKNOWN", good, []],
  ];
  it.each(hostile)("refuses %s", async (_what, reason, spec, passkeys) => {
    expect(await inspect(spec, passkeys)).toEqual({ verified: false, ledger: LEDGER, reason });
  });

  it("throws rather than judging an account it could not read, or one read from behind", async () => {
    const down = accountLedger(good);
    down.state.down = true;
    await expect(inspectAccount(down.client, ACCOUNT, PINS, [owner])).rejects.toThrow("READ_UNAVAILABLE");
    await expect(inspectAccount(accountLedger(good).client, ACCOUNT, PINS, [owner], LEDGER + 1)).rejects.toThrow("READ_BEHIND");
    const behind = accountLedger(good);
    behind.state.onRead = (read) => { if (read >= 2) behind.state.sequence = LEDGER - 1; };
    await expect(inspectAccount(behind.client, ACCOUNT, PINS, [owner])).rejects.toThrow("READ_BEHIND");
  });

  it("judges one snapshot: a rule that changes between reads does not slip through", async () => {
    const ledger = accountLedger(good);
    ledger.state.onRead = (read) => {
      if (read >= 2) ledger.state.spec = { rules: [ruleFor(0, owner), ruleFor(1, stranger)] };
    };
    expect(await inspectAccount(ledger.client, ACCOUNT, PINS, [owner])).toMatchObject({ verified: false, reason: "UNREADABLE" });
    const swapped = accountLedger(good);
    swapped.state.onRead = (read) => { if (read >= 2) swapped.state.spec = { rules: [ruleFor(0, stranger)] }; };
    expect(await inspectAccount(swapped.client, ACCOUNT, PINS, [owner])).toMatchObject({ verified: false, reason: "KEY_UNKNOWN" });
  });

  it("asks once for an account's usual rules and again only when its rule IDs have gone further, still judging the last read", async () => {
    const usual = accountLedger(good);
    expect(await inspectAccount(usual.client, ACCOUNT, PINS, [owner])).toMatchObject({ verified: true });
    expect(usual.state.reads).toBe(2);
    // Two passkeys replaced over the years: the live rule is past the IDs asked for with the counters.
    const moved: Spec = { rules: [ruleFor(4, owner)] };
    const further = accountLedger(moved);
    expect(await inspectAccount(further.client, ACCOUNT, PINS, [owner])).toMatchObject({ verified: true, rules: [{ ruleId: 4 }] });
    expect(further.state.reads).toBe(3);
    const changed = accountLedger(moved);
    changed.state.onRead = (read) => { if (read === 3) changed.state.spec = { rules: [ruleFor(4, stranger)] }; };
    expect(await inspectAccount(changed.client, ACCOUNT, PINS, [owner])).toMatchObject({ verified: false, reason: "KEY_UNKNOWN" });
  });
});
