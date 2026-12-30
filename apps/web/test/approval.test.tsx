// @vitest-environment jsdom
import { StrictMode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressListXdr, mandateParamsXdr, receiptsXdr, vaultIntentXdr,
  type DepositIntent, type Invocation, type PreparedOperation,
} from "@sync-stellar/schemas";
import { Address, Keypair, nativeToScVal, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { authDigest as serverDigest } from "../../../packages/identity/src/approval.ts";
import { ApprovalRefused, checkApprovalOperation, needsNodeCheck, problems, type Expected } from "../src/lib/approval.ts";
import { rememberedGroupContracts, rememberGroupContracts } from "../src/lib/asset-groups-known.ts";
import { NODE_URL } from "../src/lib/chain-read.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { clearOperations } from "../src/lib/operations.ts";
import { setAgentPublicKey, TOKENS } from "../src/lib/pins.ts";
import { signingHeaders } from "../src/lib/api.ts";
import { ApprovalReview } from "../src/ui/ApprovalReview.tsx";
import { MandateCard, Mandates } from "../src/views/Mandates.tsx";
import { GROUP, HASH, json, OTHER, refusal, signature, TX } from "./helpers.ts";
import {
  LEGACY_AGENT, LEGACY_CONTRACTS, legacyMandate as mandate, legacyNodeEntries, legacyPrepared as prepared,
  MEMBER, OTHER_CONTRACT, POOL, RECEIVER, scValOfArg, STUCK, VENUE,
} from "./approval-fixtures.ts";

vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
vi.mock("../../../packages/ledger/src/index.ts", () => ({}));

const INTENT_ID = "12".repeat(32);
const OTHER_AGENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 99)).publicKey();
const DEPLOYMENT = { status: "READY", ...LEGACY_CONTRACTS, asset: TOKENS.USDC, founders: [MEMBER], contracts: [] };

const later = () => Date.now() + 600_000;
const expected = (deadline = later()): Expected => ({ kind: "MANDATE_APPROVAL", groupId: GROUP, mandate: mandate(deadline) });
const sign = () => vi.fn<(operation: PreparedOperation) => Promise<typeof signature>>(async () => signature);
const button = () => screen.queryByRole("button", { name: "Sign with passkey" }) as HTMLButtonElement | null;

function stubBackend(over: { passkeys?: () => Response; node?: () => Response | Promise<Response>; deployment?: () => Response; mandates?: () => Response; extra?: (url: string, init?: RequestInit) => Response | Promise<Response> } = {}) {
  return vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url, init) => {
    if (url === NODE_URL) return over.node ? over.node() : json(legacyNodeEntries());
    if (url.endsWith("/deployment")) return over.deployment ? over.deployment() : json(DEPLOYMENT);
    if (url.endsWith("/mandates")) return over.mandates ? over.mandates() : json({ mandates: [mandate(later(), "ACTIVE")] });
    // Asked to see whether another passkey could be offered; this backend does not run the account service.
    if (url === "/v1/account/passkeys") return over.passkeys ? over.passkeys() : refusal("CAPABILITY_UNAVAILABLE", 503);
    if (over.extra) return over.extra(url, init);
    return json({
      operationId: "33333333-3333-4333-8333-333333333333", groupId: GROUP, executionId: OTHER,
      transaction: { finality: "PENDING", state: "SUBMITTED", txHash: TX },
    });
  });
}

function review(operation: PreparedOperation, signer = sign(), want = expected()) {
  const prepare = vi.fn(async () => operation);
  render(<StrictMode><ApprovalReview expected={want} prepare={prepare} onClose={() => {}} sign={signer} /></StrictMode>);
  return { prepare, signer };
}

const navQuoteXdr = (ledger = 100, liabilities = 0n, totalShares = 1000n) => xdr.ScVal.scvMap([
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("ledger"), val: xdr.ScVal.scvU32(ledger) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("liabilities"), val: nativeToScVal(liabilities, { type: "i128" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("total_shares"), val: nativeToScVal(totalShares, { type: "i128" }) }),
]).toXdr("base64");

function withDeepNesting(invocation: Invocation): PreparedOperation {
  const leaf = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(TOKENS.USDC).toScAddress(),
      functionName: "transfer",
      args: [Address.fromString(MEMBER).toScVal(), Address.fromString(POOL).toScVal(), nativeToScVal(1n, { type: "i128" })],
    })),
    subInvocations: [],
  });
  const sub = invocation.subInvocations[0] ?? { contract: TOKENS.USDC, function: "transfer", args: [{ name: "a", type: "address", value: MEMBER }, { name: "b", type: "address", value: POOL }, { name: "c", type: "i128", value: "1" }] };
  const middle = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(sub.contract).toScAddress(),
      functionName: sub.function,
      args: sub.args.map(scValOfArg),
    })),
    subInvocations: [leaf],
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(MEMBER).toScAddress(), nonce: 7n, signatureExpirationLedger: 2000, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(invocation.contract).toScAddress(),
        functionName: invocation.function,
        args: invocation.args.map(scValOfArg),
      })),
      subInvocations: [middle],
    }),
  });
  const ids = [0, 0, 0];
  return prepared(later(), {
    invocation: { ...invocation, subInvocations: [sub] },
    authorization: { networkPassphrase: TESTNET_PASSPHRASE, unsignedEntry: entry.toXdr("base64"), contextRuleIds: ids },
    signingPayload: serverDigest(entry, ids, TESTNET_PASSPHRASE).toString("base64url"),
  });
}

function honestCases(now: number): { label: string; expected: Expected; operation: PreparedOperation }[] {
  const sec = Math.floor(now / 1000);
  const expIso = new Date((sec + 600) * 1000).toISOString();
  const expSec = String(sec + 600);
  const redeemDeadline = String(sec + 7 * 86_400);
  const m = mandate((sec + 600) * 1000);
  const nativeIntent: DepositIntent = {
    intentId: INTENT_ID, groupId: GROUP, route: "NATIVE", receiver: LEGACY_CONTRACTS.vault, muxId: null,
    expectedAtoms: "10000000", minSharesAtoms: "9900000", feeAtoms: null, mandateHash: HASH,
    expiresAt: expIso, member: MEMBER, expectedSharesAtoms: "10000000",
  };
  const refIntent: DepositIntent = {
    ...nativeIntent, route: "REFERENCED", receiver: RECEIVER,
  };
  const receipts = [{ receipt: TOKENS.XLM, minAtoms: "198000000", symbol: "XLM", decimals: 7 }];
  const forfeit = [{ receipt: STUCK, symbol: "STUCK", decimals: 7, amountAtoms: "30000000" }];
  const arg = (name: string, type: Invocation["args"][number]["type"], value: string) => ({ name, type, value });
  const xfer = (to: string, amount: string) => ({
    contract: TOKENS.USDC, function: "transfer",
    args: [arg("from", "address", MEMBER), arg("to", "address", to), arg("amount", "i128", amount)],
  });

  const make = (kind: PreparedOperation["kind"], invocation: Invocation, summary = `Summary ${HASH}`) =>
    prepared((sec + 600) * 1000, { kind, invocation, summary });

  return [
    {
      label: "MANDATE_APPROVAL",
      expected: { kind: "MANDATE_APPROVAL", groupId: GROUP, mandate: m, contracts: LEGACY_CONTRACTS },
      operation: make("MANDATE_APPROVAL", {
        contract: LEGACY_CONTRACTS.mandate, function: "approve", subInvocations: [],
        args: [arg("member", "address", MEMBER), arg("hash", "bytes32", HASH)],
      }),
    },
    {
      label: "MANDATE_PROPOSE",
      expected: { kind: "MANDATE_PROPOSE", groupId: GROUP, mandate: m, contracts: LEGACY_CONTRACTS },
      operation: make("MANDATE_PROPOSE", {
        contract: LEGACY_CONTRACTS.mandate, function: "propose", subInvocations: [],
        args: [arg("proposer", "address", MEMBER), arg("params", "scval", mandateParamsXdr(m.params))],
      }),
    },
    {
      label: "DEPOSIT",
      expected: { kind: "DEPOSIT", groupId: GROUP, intent: nativeIntent, contracts: LEGACY_CONTRACTS, agent: LEGACY_AGENT },
      operation: make("DEPOSIT", {
        contract: LEGACY_CONTRACTS.vault, function: "deposit",
        args: [
          arg("member", "address", MEMBER), arg("amount", "i128", nativeIntent.expectedAtoms),
          arg("min_shares", "i128", nativeIntent.minSharesAtoms), arg("key", "bytes32", INTENT_ID),
          arg("mandate_hash", "bytes32", HASH), arg("deadline", "u64", expSec), arg("quote", "scval", navQuoteXdr()),
        ],
        subInvocations: [xfer(LEGACY_CONTRACTS.vault, nativeIntent.expectedAtoms)],
      }),
    },
    {
      label: "REGISTER_INTENT",
      expected: { kind: "REGISTER_INTENT", groupId: GROUP, intent: refIntent, contracts: LEGACY_CONTRACTS, agent: LEGACY_AGENT },
      operation: make("REGISTER_INTENT", {
        contract: LEGACY_CONTRACTS.vault, function: "register_intent", subInvocations: [],
        args: [arg("intent", "scval", vaultIntentXdr({
          id: INTENT_ID, member: MEMBER, receiver: RECEIVER, maxAmount: refIntent.expectedAtoms,
          minShares: refIntent.minSharesAtoms, mandateHash: HASH, expiresAt: expSec,
        }))],
      }),
    },
    {
      label: "CANCEL_INTENT",
      expected: { kind: "CANCEL_INTENT", groupId: GROUP, intent: refIntent, contracts: LEGACY_CONTRACTS },
      operation: make("CANCEL_INTENT", {
        contract: LEGACY_CONTRACTS.vault, function: "cancel_intent", subInvocations: [],
        args: [arg("member", "address", MEMBER), arg("id", "bytes32", INTENT_ID)],
      }),
    },
    {
      label: "REPAY (from wallet)",
      expected: { kind: "REPAY", groupId: GROUP, pool: POOL, amountAtoms: "50000", fromWallet: true, contracts: LEGACY_CONTRACTS },
      operation: make("REPAY", {
        contract: LEGACY_CONTRACTS.vault, function: "repay_debt",
        args: [arg("member", "address", MEMBER), arg("pool", "address", POOL), arg("asset", "address", TOKENS.USDC), arg("amount", "i128", "50000"), arg("from_wallet", "bool", "true")],
        subInvocations: [xfer(LEGACY_CONTRACTS.vault, "50000")],
      }),
    },
    {
      label: "REPAY (from vault cash)",
      expected: { kind: "REPAY", groupId: GROUP, pool: POOL, amountAtoms: "50000", fromWallet: false, contracts: LEGACY_CONTRACTS },
      operation: make("REPAY", {
        contract: LEGACY_CONTRACTS.vault, function: "repay_debt", subInvocations: [],
        args: [arg("member", "address", MEMBER), arg("pool", "address", POOL), arg("asset", "address", TOKENS.USDC), arg("amount", "i128", "50000"), arg("from_wallet", "bool", "false")],
      }),
    },
    {
      label: "PAUSE",
      expected: { kind: "PAUSE", groupId: GROUP, contracts: LEGACY_CONTRACTS },
      operation: make("PAUSE", { contract: LEGACY_CONTRACTS.mandate, function: "pause", subInvocations: [], args: [arg("member", "address", MEMBER)] }),
    },
    {
      label: "AGENT_REVOKE",
      expected: { kind: "AGENT_REVOKE", groupId: GROUP, contracts: LEGACY_CONTRACTS },
      operation: make("AGENT_REVOKE", { contract: LEGACY_CONTRACTS.mandate, function: "revoke_agent", subInvocations: [], args: [arg("member", "address", MEMBER)] }),
    },
    {
      label: "REDEEM_REQUEST",
      expected: { kind: "REDEEM_REQUEST", groupId: GROUP, shares: "5", minOutAtoms: "9", deadlineSeconds: 7 * 86_400, contracts: LEGACY_CONTRACTS },
      operation: make("REDEEM_REQUEST", {
        contract: LEGACY_CONTRACTS.vault, function: "request_redeem", subInvocations: [],
        args: [arg("member", "address", MEMBER), arg("shares", "i128", "5"), arg("min_out", "i128", "9"), arg("deadline", "u64", redeemDeadline)],
      }),
    },
    {
      label: "REDEEM_CANCEL",
      expected: { kind: "REDEEM_CANCEL", groupId: GROUP, requestId: "1", contracts: LEGACY_CONTRACTS },
      operation: make("REDEEM_CANCEL", {
        contract: LEGACY_CONTRACTS.vault, function: "cancel_redeem", subInvocations: [],
        args: [arg("member", "address", MEMBER), arg("id", "u64", "1")],
      }),
    },
    {
      label: "REDEEM_UNWIND",
      expected: { kind: "REDEEM_UNWIND", groupId: GROUP, requestId: "1", from: VENUE, sale: true, contracts: LEGACY_CONTRACTS },
      operation: make("REDEEM_UNWIND", {
        contract: LEGACY_CONTRACTS.vault, function: "unwind_for_exit", subInvocations: [],
        args: [arg("member", "address", MEMBER), arg("id", "u64", "1"), arg("pool", "address", VENUE)],
      }),
    },
    {
      label: "REDEEM_IN_KIND",
      expected: { kind: "REDEEM_IN_KIND", groupId: GROUP, vault: LEGACY_CONTRACTS.vault, member: MEMBER, shares: "500", minBaseAtoms: "99000000", receipts, forfeit, contracts: LEGACY_CONTRACTS },
      operation: make("REDEEM_IN_KIND", {
        contract: LEGACY_CONTRACTS.vault, function: "redeem_in_kind", subInvocations: [],
        args: [
          arg("member", "address", MEMBER), arg("shares", "i128", "500"), arg("min_base", "i128", "99000000"),
          arg("receipts", "scval", receiptsXdr(receipts)), arg("forfeit", "scval", addressListXdr(forfeit.map((f) => f.receipt))),
        ],
      }),
    },
  ];
}

function mutateArg(arg: Invocation["args"][number]): Invocation["args"][number] {
  if (arg.type === "address") return { ...arg, value: OTHER_CONTRACT };
  if (arg.type === "bytes32") return { ...arg, value: TX };
  if (arg.type === "bool") return { ...arg, value: String(arg.value !== "true") };
  if (arg.type === "u64" && arg.name === "deadline") return { ...arg, value: String(BigInt(arg.value) + 1000n) };
  if (arg.type === "u32" || arg.type === "u64" || arg.type === "i128") return { ...arg, value: String(BigInt(arg.value) + 1n) };
  // scval: substitute an altered ScVal.
  return { ...arg, value: xdr.ScVal.scvVec([]).toXdr("base64") };
}

beforeEach(() => {
  clearOperations();
  setAgentPublicKey(LEGACY_AGENT);
  vi.stubGlobal("fetch", stubBackend());
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  setAgentPublicKey(null);
  vi.unstubAllGlobals();
});

describe("approval review", () => {
  it("shows the exact recipient, network, amounts, expiry, version, policy and payload, and signs that operation", async () => {
    const operation = prepared(later());
    const fetcher = stubBackend();
    vi.stubGlobal("fetch", fetcher);
    const { signer, prepare } = review(operation);
    await screen.findByText("Your account");
    const text = document.body.textContent!;
    for (const part of [
      LEGACY_CONTRACTS.mandate, MEMBER, HASH, "Stellar testnet", operation.networkId, "100.0000001 (1000000001 atoms at 7 decimals)",
      "Mandate version 3, objective INCOME", operation.signingPayload, "s left",
      "Do not send money straight to this address. It is not counted for anyone and cannot be had back. Use Deposit.",
    ]) expect(text).toContain(part);
    expect(prepare).toHaveBeenCalledTimes(1);

    await userEvent.click(button()!);
    await screen.findByText("Submitted");
    expect(signer.mock.calls[0]![0]).toBe(operation);
    expect(screen.queryByText("Confirmed")).toBeNull();
    const sent = fetcher.mock.calls.filter(([url]) => url.endsWith(`/v1/operations/${operation.operationId}/signature`));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]![1]!.body as string)).toEqual(signature);
    expect(button()).toBeNull();
  });

  it("cannot sign an expired request and offers a new one", async () => {
    const { signer, prepare } = review(prepared(Date.now() - 1000));
    await screen.findByText("This request has expired.");
    expect(button()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Prepare a new request" }));
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    expect(signer).not.toHaveBeenCalled();
  });

  it("cannot sign after the mandate's approval deadline", async () => {
    const { signer } = review(prepared(later()), sign(), expected(Date.now() - 5000));
    await screen.findByText("This request has expired.");
    expect(button()).toBeNull();
    expect(signer).not.toHaveBeenCalled();
  });

  it("does not submit a signature that arrives after expiry", async () => {
    const fetcher = stubBackend();
    vi.stubGlobal("fetch", fetcher);
    const slow = vi.fn(async () => { await new Promise((r) => setTimeout(r, 400)); return signature; });
    review(prepared(Date.now() + 300), slow);
    await screen.findByText("Your account");
    await userEvent.click(button()!);
    await screen.findByText(/expired before it was signed/);
    expect(fetcher.mock.calls.some(([url]) => url.endsWith("/signature"))).toBe(false);
  });

  it.each<[string, Partial<PreparedOperation>]>([
    ["another network", { networkId: HASH }],
    ["another group", { groupId: OTHER }],
    ["another hash", { invocation: { contract: LEGACY_CONTRACTS.mandate, function: "approve", subInvocations: [], args: [{ name: "member", type: "address", value: MEMBER }, { name: "hash", type: "bytes32", value: TX }] } }],
    ["another function", { invocation: { contract: LEGACY_CONTRACTS.mandate, function: "transfer", subInvocations: [], args: [{ name: "member", type: "address", value: MEMBER }, { name: "hash", type: "bytes32", value: HASH }] } }],
  ])("blocks signing for %s", async (_name, change) => {
    const { signer } = review(prepared(later(), change));
    await screen.findByText("Signing is blocked.");
    expect(button()!.disabled).toBe(true);
    expect(signer).not.toHaveBeenCalled();
  });

  it("shows a plain message and Try again when the node is unreachable for a mandate approval", async () => {
    vi.stubGlobal("fetch", stubBackend({ node: () => Promise.reject(new TypeError("down")) }));
    const { signer } = review(prepared(later()));
    expect(await screen.findByText(/network could not be asked/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(button()!.disabled).toBe(true);
    expect(signer).not.toHaveBeenCalled();
  });

  it("says nothing was sent when the server refuses, and lets the member retry", async () => {
    vi.stubGlobal("fetch", stubBackend({ extra: () => refusal("QUOTA_EXCEEDED", 429) }));
    review(prepared(later()));
    await screen.findByText("Your account");
    await userEvent.click(button()!);
    await screen.findByText(/quota is used up/);
    expect(button()!.disabled).toBe(false);
  });

  it("treats a lost answer as unknown, does not offer a second signature, and asks again with the same key", async () => {
    const operation = prepared(later());
    const replies = [
      () => { throw new TypeError("offline"); },
      () => refusal("RATE_LIMITED", 429),
      () => json({ operationId: operation.operationId, groupId: GROUP, executionId: OTHER, transaction: { finality: "UNKNOWN", state: "UNKNOWN", txHash: TX } }),
    ];
    const fetcher = stubBackend({ extra: () => replies.shift()!() });
    vi.stubGlobal("fetch", fetcher);
    const { signer } = review(operation);
    await screen.findByText("Your account");
    await userEvent.click(button()!);
    const again = await screen.findByRole("button", { name: "Ask for the result of this same request" });
    expect(button()).toBeNull();
    await userEvent.click(again);
    await screen.findByText(/Too many requests/);
    expect(button()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Ask for the result of this same request" }));
    await screen.findByText(/do not send it again/);
    const keys = fetcher.mock.calls.filter(([url]) => url.endsWith("/signature")).map((c) => (c[1]!.headers as Record<string, string>)["idempotency-key"]);
    expect(new Set(keys).size).toBe(1);
    expect(signer).toHaveBeenCalledTimes(1);
  });

  it("reports a cancelled passkey prompt without sending", async () => {
    const fetcher = stubBackend();
    vi.stubGlobal("fetch", fetcher);
    review(prepared(later()), vi.fn(async () => { throw Object.assign(new Error("x"), { name: "NotAllowedError" }); }));
    await screen.findByText("Your account");
    await userEvent.click(button()!);
    await screen.findByText(/cancelled or timed out. Nothing was sent/);
    expect(fetcher.mock.calls.some(([url]) => url.endsWith("/signature"))).toBe(false);
  });
});

describe("another passkey", () => {
  const OTHER_ID = Buffer.alloc(16, 2).toString("base64url");
  const listed = (operation: PreparedOperation, others: object[]) => () => json({ smartAccount: null, change: null, passkeys: [{ credentialId: operation.credentialId }, ...others].map((p, i) => ({
    role: i ? "RECOVERY" : "OWNER", active: true, kind: "EMULATOR", publicKey: "BA", ruleId: i, removed: false, current: !i, addable: false, ...p,
  })) });
  const offer = () => screen.queryByRole("button", { name: "Use another passkey" });
  /** `answers` is what the server prepares when a passkey is named. */
  function shown(others: object[], answers: (operation: PreparedOperation) => PreparedOperation) {
    const operation: PreparedOperation = { ...prepared(later()), credentialId: Buffer.alloc(16, 1).toString("base64url") };
    vi.stubGlobal("fetch", stubBackend({ passkeys: listed(operation, others) }));
    const sent: Record<string, string>[] = [];
    const prepare = vi.fn(async () => {
      sent.push(signingHeaders());
      return "x-sync-passkey" in sent.at(-1)! ? answers(operation) : operation;
    });
    render(<ApprovalReview expected={expected()} prepare={prepare} onClose={() => {}} sign={sign()} />);
    return { operation, sent };
  }

  it("prepares again for the other one and sets the first request aside", async () => {
    const { operation, sent } = shown([{ credentialId: OTHER_ID }], (o) => ({ ...o, credentialId: OTHER_ID }));
    await waitFor(() => expect(offer()).toBeTruthy());
    await userEvent.click(offer()!);
    await waitFor(() => expect(sent.at(-1)).toEqual({ "x-sync-passkey": OTHER_ID, "x-sync-replaces": operation.operationId }));
    await screen.findByText("Your account");
    expect(screen.queryByText("Signing is blocked.")).toBeNull();
    // Said for that one request only.
    expect(signingHeaders()).toEqual({});
  });

  it("signs nothing when the server answers with another passkey than the one chosen", async () => {
    shown([{ credentialId: OTHER_ID }], (o) => o);
    await waitFor(() => expect(offer()).toBeTruthy());
    await userEvent.click(offer()!);
    await screen.findByText("The request names another passkey than the one you chose.");
    expect(button()?.disabled ?? true).toBe(true);
  });

  it.each([["there is only one", []], ["the other has no rule yet", [{ credentialId: OTHER_ID, ruleId: null }]],
    ["the other was removed", [{ credentialId: OTHER_ID, removed: true }]], ["the other is not working", [{ credentialId: OTHER_ID, active: false }]]] as const)(
    "offers no choice when %s", async (_why, others) => {
      shown([...others], (o) => o);
      await screen.findByText("Your account");
      await new Promise((done) => setTimeout(done, 20));
      expect(offer()).toBeNull();
    });
});

describe("strict allow-list for every older group operation kind", () => {
  it("accepts every honest kind and refuses every single altered field", () => {
    const now = Date.now();
    const cases = honestCases(now);
    const extraSub = { contract: TOKENS.USDC, function: "transfer", args: [{ name: "a", type: "address" as const, value: MEMBER }, { name: "b", type: "address" as const, value: POOL }, { name: "c", type: "i128" as const, value: "1" }] };

    for (const c of cases) {
      expect(problems(c.operation, c.expected, now), `honest ${c.label}`).toEqual([]);
      const inv = c.operation.invocation;
      // Changed contract
      expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, contract: OTHER_CONTRACT }, summary: c.operation.summary }), c.expected, now), `${c.label} contract`).not.toEqual([]);
      // Changed function
      expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, function: "activate" }, summary: c.operation.summary }), c.expected, now), `${c.label} function`).not.toEqual([]);
      // Every individual argument changed
      inv.args.forEach((arg, idx) => {
        const args = inv.args.map((a, i) => (i === idx ? mutateArg(a) : a));
        expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, args }, summary: c.operation.summary }), c.expected, now), `${c.label} arg ${idx}`).not.toEqual([]);
      });
      // Extra argument and missing argument
      expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, args: [...inv.args, { name: "x", type: "i128", value: "1" }] }, summary: c.operation.summary }), c.expected, now), `${c.label} extra arg`).not.toEqual([]);
      expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, args: inv.args.slice(0, -1) }, summary: c.operation.summary }), c.expected, now), `${c.label} missing arg`).not.toEqual([]);
      // Extra nested call
      expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, subInvocations: [...inv.subInvocations, extraSub] }, summary: c.operation.summary }), c.expected, now), `${c.label} extra sub`).not.toEqual([]);
      // Duplicated nested call
      if (inv.subInvocations.length > 0) {
        const firstSub = inv.subInvocations[0]!;
        expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, subInvocations: [firstSub, firstSub] }, summary: c.operation.summary }), c.expected, now), `${c.label} dup sub`).not.toEqual([]);
        // Altered nested amount, asset, recipient
        expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, subInvocations: [{ ...firstSub, args: [firstSub.args[0]!, firstSub.args[1]!, { ...firstSub.args[2]!, value: String(BigInt(firstSub.args[2]!.value) + 1n) }] }] }, summary: c.operation.summary }), c.expected, now), `${c.label} sub amount`).not.toEqual([]);
        expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, subInvocations: [{ ...firstSub, contract: TOKENS.XLM }] }, summary: c.operation.summary }), c.expected, now), `${c.label} sub asset`).not.toEqual([]);
        expect(problems(prepared(now + 600_000, { kind: c.operation.kind, invocation: { ...inv, subInvocations: [{ ...firstSub, args: [firstSub.args[0]!, { ...firstSub.args[1]!, value: OTHER_CONTRACT }, firstSub.args[2]!] }] }, summary: c.operation.summary }), c.expected, now), `${c.label} sub recipient`).not.toEqual([]);
      }
      // Deeper nesting in signed entry bytes
      expect(problems(withDeepNesting(inv), c.expected, now), `${c.label} deeper nesting`).not.toEqual([]);
      // Shown invocation disagrees with signed bytes
      expect(problems({ ...c.operation, invocation: { ...inv, contract: OTHER_CONTRACT } }, c.expected, now), `${c.label} invocation mismatch`).not.toEqual([]);
    }
    // Unknown kind refused
    expect(problems(cases[0]!.operation, { kind: "UNKNOWN_KIND", groupId: GROUP } as unknown as Expected, now)).not.toEqual([]);
  });

  it("refuses exits and stops only when remembered vault differs, never when node is down or agent pin is missing", async () => {
    const now = Date.now();
    setAgentPublicKey(null);
    const fetcher = stubBackend({ node: () => Promise.reject(new TypeError("down")) });
    vi.stubGlobal("fetch", fetcher);

    const exits = honestCases(now).filter((c) => !needsNodeCheck(c.expected.kind));
    expect(exits.map((e) => e.expected.kind)).toEqual(expect.arrayContaining([
      "CANCEL_INTENT", "REPAY", "PAUSE", "AGENT_REVOKE", "REDEEM_REQUEST", "REDEEM_CANCEL", "REDEEM_UNWIND", "REDEEM_IN_KIND",
    ]));

    for (const c of exits) {
      localStorage.clear();
      const withoutMemory = { ...c.expected };
      delete withoutMemory.contracts;
      const checked = await checkApprovalOperation(c.operation, withoutMemory, now, "localhost");
      expect(checked.digest).toHaveLength(32);
      expect(fetcher).not.toHaveBeenCalled();

      // With locally remembered contracts, a swapped contract is refused while the node stays unreachable.
      rememberGroupContracts(GROUP, { vault: OTHER_CONTRACT, mandate: RECEIVER, authority: POOL });
      await expect(checkApprovalOperation(c.operation, withoutMemory, now, "localhost")).rejects.toThrow(ApprovalRefused);
      expect(rememberedGroupContracts(GROUP)!.vault).toBe(OTHER_CONTRACT);
    }
  });

  it("refuses entry and authority kinds when agent pin is missing, agent differs, or node wiring breaks", async () => {
    const now = Date.now();
    const entries = honestCases(now).filter((c) => needsNodeCheck(c.expected.kind));
    expect(entries.map((e) => e.expected.kind)).toEqual(["MANDATE_APPROVAL", "MANDATE_PROPOSE", "DEPOSIT", "REGISTER_INTENT"]);

    for (const c of entries) {
      setAgentPublicKey(null);
      await expect(checkApprovalOperation(c.operation, c.expected, now, "localhost")).rejects.toThrow(/agent rules cannot be approved in this build/i);
      setAgentPublicKey(OTHER_AGENT);
      await expect(checkApprovalOperation(c.operation, c.expected, now, "localhost")).rejects.toThrow(/another agent/);
      setAgentPublicKey(LEGACY_AGENT);
      vi.stubGlobal("fetch", stubBackend({ node: () => json(legacyNodeEntries(LEGACY_CONTRACTS, { authorityLinks: [LEGACY_CONTRACTS.mandate, POOL] })) }));
      await expect(checkApprovalOperation(c.operation, c.expected, now, "localhost")).rejects.toThrow(/name each other/);
    }
  });
});

describe("mandate card and activation checks", () => {
  it("offers approval only while open and in time, and marks what changed", () => {
    const onApprove = vi.fn();
    const open = mandate(later());
    const older = { ...open, id: TX, version: 2, params: { ...open.params, maxAction: "1" } };
    const { rerender } = render(<MandateCard mandate={open} previous={older} now={Date.now()} onApprove={onApprove} />);
    expect(screen.getByRole("button", { name: "Review and approve" })).toBeTruthy();
    expect(screen.getByText(/Changed from version 2: 0.0000001 USDC/)).toBeTruthy();
    rerender(<MandateCard mandate={mandate(Date.now() - 1000)} previous={null} now={Date.now()} onApprove={onApprove} />);
    expect(screen.queryByRole("button", { name: "Review and approve" })).toBeNull();
    expect(screen.getByText("Approval deadline passed")).toBeTruthy();
    rerender(<MandateCard mandate={mandate(later(), "DRAFT")} previous={null} now={Date.now()} onApprove={onApprove} />);
    expect(screen.queryByRole("button", { name: "Review and approve" })).toBeNull();
  });

  it("refuses activating an older mandate when node is down or agent pin is missing or wrong", async () => {
    const approved = mandate(later(), "APPROVED");
    const fetcher = stubBackend({
      node: () => Promise.reject(new TypeError("down")),
      mandates: () => json({ mandates: [approved] }),
    });
    vi.stubGlobal("fetch", fetcher);
    render(<Mandates groupId={GROUP} names={() => "Ada"} revision="0" />);
    await userEvent.click(await screen.findByRole("button", { name: "Activate" }));
    expect(await screen.findByText(/network could not be asked/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(fetcher.mock.calls.some(([u]) => u.includes("/activation"))).toBe(false);

    cleanup();
    setAgentPublicKey(null);
    render(<Mandates groupId={GROUP} names={() => "Ada"} revision="0" />);
    expect(await screen.findByText(/agent rules cannot be approved in this build/i)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Activate" }));
    expect(fetcher.mock.calls.some(([u]) => u.includes("/activation"))).toBe(false);

    cleanup();
    setAgentPublicKey(OTHER_AGENT);
    render(<Mandates groupId={GROUP} names={() => "Ada"} revision="0" />);
    await userEvent.click(await screen.findByRole("button", { name: "Activate" }));
    expect(await screen.findByText(/another agent/)).toBeTruthy();
    expect(fetcher.mock.calls.some(([u]) => u.includes("/activation"))).toBe(false);
  });
});

describe("selling the group's token for a withdrawal", () => {
  const unwind = (from = VENUE) => prepared(later(), {
    kind: "REDEEM_UNWIND",
    invocation: {
      contract: LEGACY_CONTRACTS.vault, function: "unwind_for_exit", subInvocations: [],
      args: [{ name: "member", type: "address", value: MEMBER }, { name: "id", type: "u64", value: "1" }, { name: "pool", type: "address", value: from }],
    },
  });
  const want: Expected = { kind: "REDEEM_UNWIND", groupId: GROUP, requestId: "1", from: VENUE, sale: true };

  it("says it is sold at the market price, who bears a difference, and that the amount is not fixed", async () => {
    review(unwind(), sign(), want);
    await screen.findByText("Your account");
    const text = document.body.textContent!;
    expect(text).toContain("The group's token will be sold for USDC at the market price");
    expect(text).toContain("every member bears it in proportion to their share, you included");
    expect(text).toContain("not fixed until you are paid");
    expect(text).not.toMatch(/lending/);
  });

  it("blocks a permission for another source than the one shown or a missing source", () => {
    expect(problems(unwind(), want, Date.now())).toEqual([]);
    expect(problems(unwind(OTHER_CONTRACT), want, Date.now())).not.toEqual([]);
    expect(problems(unwind(), { ...want, from: null }, Date.now())).not.toEqual([]);
  });
});

describe("leaving in kind", () => {
  const vault = LEGACY_CONTRACTS.vault, xlm = TOKENS.XLM, stuck = STUCK;
  const want: Expected = {
    kind: "REDEEM_IN_KIND", groupId: GROUP, vault, member: MEMBER, shares: "500", minBaseAtoms: "99000000",
    receipts: [{ receipt: xlm, minAtoms: "198000000", symbol: "XLM", decimals: 7 }],
    forfeit: [{ receipt: stuck, symbol: "STUCK", decimals: 7, amountAtoms: "30000000" }],
  };
  const operation = (over: Partial<Record<"member" | "shares" | "min_base" | "receipts" | "forfeit", string>> = {}, to = vault) => {
    const values = { member: MEMBER, shares: "500", min_base: "99000000", receipts: receiptsXdr([{ receipt: xlm, minAtoms: "198000000" }]), forfeit: addressListXdr([stuck]), ...over };
    const types = { member: "address", shares: "i128", min_base: "i128", receipts: "scval", forfeit: "scval" } as const;
    return prepared(later(), {
      kind: "REDEEM_IN_KIND",
      invocation: {
        contract: to, function: "redeem_in_kind", subInvocations: [],
        args: (Object.keys(types) as (keyof typeof types)[]).map((name) => ({ name, type: types[name], value: values[name] })),
      },
    });
  };

  it("lists every token with its least amount and warns about what is given up", async () => {
    review(operation(), sign(), want);
    await screen.findByText("Your account");
    const text = document.body.textContent!.replaceAll("\u00a0", " ");
    expect(text).toContain("At least 9.9 USDC");
    expect(text).toContain("At least 19.8 XLM");
    expect(text).toContain("You give up your share of STUCK");
  });

  it("blocks anything that is not exactly what was shown", () => {
    expect(problems(operation(), want, Date.now())).toEqual([]);
    for (const changed of [
      operation({}, OTHER_CONTRACT), operation({ member: OTHER_CONTRACT }), operation({ shares: "501" }), operation({ min_base: "1" }),
      operation({ receipts: receiptsXdr([{ receipt: xlm, minAtoms: "1" }]) }), operation({ forfeit: addressListXdr([stuck, xlm]) }),
      operation({ forfeit: addressListXdr([]) }),
    ]) expect(problems(changed, want, Date.now())).not.toEqual([]);
  });
});
