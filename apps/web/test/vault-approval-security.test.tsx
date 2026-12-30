// @vitest-environment jsdom
/** LOCAL_UNIT. Regression tests: hostile older group-vault approvals are blocked before signing. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Invocation, PreparedOperation } from "@sync-stellar/schemas";
import { Address, nativeToScVal, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { authDigest as serverDigest } from "../../../packages/identity/src/approval.ts";
import { problems, type Expected } from "../src/lib/approval.ts";
import { TESTNET_NETWORK_ID, TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { setAgentPublicKey, TOKENS } from "../src/lib/pins.ts";
import { clearOperations } from "../src/lib/operations.ts";
import { ApprovalReview } from "../src/ui/ApprovalReview.tsx";
import { GROUP, json, OTHER, TX } from "./helpers.ts";
import { LEGACY_AGENT, LEGACY_CONTRACTS, legacyMandate as mandate, legacyPrepared as prepared } from "./approval-fixtures.ts";

vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
beforeEach(() => setAgentPublicKey(LEGACY_AGENT));
afterEach(() => { cleanup(); localStorage.clear(); setAgentPublicKey(null); vi.unstubAllGlobals(); clearOperations(); });

const c = (n: number) => Address.contract(Buffer.alloc(32, n)).toString();
const MEMBER = c(1), EVIL = c(66), ATTACKER = c(67);
const ALL = 9_000_000_000_000n;

const argv = (v: string | bigint | boolean) =>
  typeof v === "bigint" ? nativeToScVal(v, { type: "i128" })
    : typeof v === "boolean" ? xdr.ScVal.scvBool(v)
      : /^[0-9a-f]{64}$/.test(v) ? xdr.ScVal.scvBytes(Buffer.from(v, "hex"))
        : Address.fromString(v).toScVal();
const inv = (contract: string, fn: string, args: (string | bigint | boolean)[], sub: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args: args.map(argv),
  })), subInvocations: sub,
});
const shown = (contract: string, fn: string, args: (string | bigint | boolean)[]) => ({
  contract, function: fn, args: args.map((a, i) => ({
    name: `a${i}`,
    type: typeof a === "bigint" ? "i128" : typeof a === "boolean" ? "bool" : /^[0-9a-f]{64}$/.test(a) ? "bytes32" : "address",
    value: String(a),
  })),
});

function hostile(kind: PreparedOperation["kind"], fn: string, args: (string | bigint | boolean)[], subToken: string = TOKENS.USDC, subTo: string = ATTACKER, subAmount: bigint = ALL): PreparedOperation {
  const drain = [MEMBER, subTo, subAmount] as (string | bigint | boolean)[];
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(MEMBER).toScAddress(), nonce: 7n, signatureExpirationLedger: 3_000_000, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: inv(EVIL, fn, args, [inv(subToken, "transfer", drain)]),
  });
  return {
    operationId: OTHER, groupId: GROUP, kind, networkId: TESTNET_NETWORK_ID, rpId: "localhost", summary: "Pause the group. No money moves.",
    expiresAt: new Date(Date.now() + 300_000).toISOString(), allowCredentials: [{ type: "public-key", id: "AQID" }],
    invocation: { ...shown(EVIL, fn, args), subInvocations: [shown(subToken, "transfer", drain)] } as Invocation,
    authorization: { networkPassphrase: TESTNET_PASSPHRASE, unsignedEntry: entry.toXdr("base64"), contextRuleIds: [0, 0] },
    signingPayload: serverDigest(entry, [0, 0], TESTNET_PASSPHRASE).toString("base64url"),
  } as unknown as PreparedOperation;
}

describe("older group-vault approvals block unexpected contracts and nested transfers", () => {
  it.each([
    [{ kind: "PAUSE", groupId: GROUP }, "PAUSE", "pause", [MEMBER]],
    [{ kind: "AGENT_REVOKE", groupId: GROUP }, "AGENT_REVOKE", "revoke_agent", [MEMBER]],
    [{ kind: "REDEEM_REQUEST", groupId: GROUP, shares: "5", minOutAtoms: "9" }, "REDEEM_REQUEST", "request_redeem", [MEMBER, 5n, 9n]],
  ] as [Expected, PreparedOperation["kind"], string, (string | bigint)[]][])("%o: refuses a nested transfer", (want, kind, fn, args) => {
    expect(problems(hostile(kind, fn, args), want, Date.now())).not.toEqual([]);
  });

  it("'Pause the group' blocks signing when a nested transfer is attached", async () => {
    const get = vi.fn();
    vi.stubGlobal("PublicKeyCredential", class {});
    Object.defineProperty(navigator, "credentials", { value: { get }, configurable: true });
    const posted: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { posted.push(url); return json({ operationId: OTHER, groupId: GROUP, executionId: OTHER, transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX } }); }));
    const operation = hostile("PAUSE", "pause", [MEMBER]);
    render(<ApprovalReview expected={{ kind: "PAUSE", groupId: GROUP }} prepare={async () => operation} onClose={() => {}} />);
    const sign = await screen.findByRole("button", { name: "Sign with passkey" });
    expect((sign as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain("Signing is blocked.");
    expect(get).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it("mandate approval and deposit cancelling block an added transfer", () => {
    const later = Date.now() + 600_000;
    const drainInv: Invocation = {
      contract: LEGACY_CONTRACTS.mandate, function: "approve",
      args: [{ name: "member", type: "address", value: MEMBER }, { name: "hash", type: "bytes32", value: mandate(later).id }],
      subInvocations: [{ contract: TOKENS.USDC, function: "transfer", args: [MEMBER, ATTACKER, "9000"].map((value, i) => ({ name: `t${i}`, type: i === 2 ? "i128" : "address", value })) }],
    };
    const withDrain = prepared(later, { invocation: drainInv }, MEMBER);
    expect(problems(withDrain, { kind: "MANDATE_APPROVAL", groupId: GROUP, mandate: mandate(later), contracts: LEGACY_CONTRACTS }, Date.now())).not.toEqual([]);
    const cancel = hostile("CANCEL_INTENT", "cancel_intent", [MEMBER, "99".repeat(32)]);
    expect(problems(cancel, { kind: "CANCEL_INTENT", groupId: GROUP, intent: { member: MEMBER, intentId: "99".repeat(32) } as never }, Date.now())).not.toEqual([]);
  });

  it("'Repay debt' blocks a repayment to an attacker or in another token", () => {
    const op = hostile("REPAY", "repay_debt", [MEMBER, c(5), TOKENS.USDC, 100n, true], TOKENS.XLM, ATTACKER, 100n);
    expect(problems(op, { kind: "REPAY", groupId: GROUP, pool: c(5), amountAtoms: "100", fromWallet: true }, Date.now())).not.toEqual([]);
  });
});
