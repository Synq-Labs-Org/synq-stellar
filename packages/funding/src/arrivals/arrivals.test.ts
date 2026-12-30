/** LOCAL_UNIT tests for the arrival funding service with in-memory ports. No live chain or database. */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import {
  ARC, ARRIVAL_RECEIVER, DEPOSIT_RECEIVER_CODE_HASH, verifiedReceiver, EMPTY_ARRIVAL_LEDGER, STELLAR, arrivalClaimKey, arrivalHook, claimArrival, creditArrival, decodeMessage,
  personalAccount, verifiedArrivalReceiver, type ArrivalClaimCandidate, type ArrivalClaimOutcome, type ArrivalClaimRecord,
  type ArrivalCreditCandidate, type ArrivalCreditOutcome, type ArrivalCreditRecord, type ArrivalKind, type Hex,
} from "@sync-stellar/plugin-cctp";
import { describe, expect, it } from "vitest";
import {
  arrivalIntentId, createArrivalFundingService, expectedReceiverConfig, normalizeArrivalRequest,
  type ArrivalAction, type ArrivalChainPort, type ArrivalClaimStatus, type ArrivalIntent, type ArrivalReceiverConfig,
  type ArrivalReceiverInfo, type ArrivalRequest, type ArrivalRouteGate, type ArrivalStore,
} from "./index.ts";
import recorded from "../../../../plugins/cctp/test/fixtures/recorded-testnet.json" with { type: "json" };

const G = "GB5R7SUDSGDIT65CKYECCE4RZFOHW2H55K534GVGBX6KPQAHSQJB4BHM";
const G2 = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";
const RECEIVER_C = "CCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYIAM";
const CLAIM = "ab".repeat(32);
const NOW = 2_000;
const EXPIRES = 10_000;
const UNIT = 10_000_000n;

const openGate: ArrivalRouteGate = { assert: () => {} };
const txHashOf = (actionKey: string) => createHash("sha256").update(actionKey).digest("hex");

class FakeChain implements ArrivalChainPort {
  nowValue = NOW;
  readonly receivers = new Map<string, ArrivalReceiverInfo>();
  readonly failingAccounts = new Set<string>();
  readonly nonceUsed = new Set<string>();
  readonly confirmed = new Map<string, string>();
  readonly actions: ArrivalAction[] = [];
  readonly eventsList: ChainEvent[] = [];
  readonly balances = new Map<string, bigint>();
  onExecute?: (action: ArrivalAction, txHash: string) => void;
  now(): number { return this.nowValue; }
  async latestLedger(): Promise<number> { return 6_400_000; }
  async receiverCodeLedgersLeft(): Promise<number> { return 120 * 17_280; }
  async receiverInfo(address: string): Promise<ArrivalReceiverInfo> {
    return this.receivers.get(address) ?? { exists: false, codeHash: null, config: null, finalized: null };
  }
  async verifyAccount(address: string): Promise<void> {
    if (this.failingAccounts.has(address)) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "account" });
  }
  async isNonceUsed(nonce: string): Promise<boolean> { return this.nonceUsed.has(nonce); }
  async confirmedTx(actionKey: string): Promise<string | null> { return this.confirmed.get(actionKey) ?? null; }
  async execute(action: ArrivalAction): Promise<{ state: string; txHash: string | null }> {
    this.actions.push(action);
    const txHash = txHashOf(action.actionKey);
    this.onExecute?.(action, txHash);
    return { state: "CONFIRMED", txHash };
  }
  async events(contracts: readonly string[]): Promise<readonly ChainEvent[]> {
    return this.eventsList.filter((e) => contracts.includes(e.contract));
  }
  async balance(token: string, holder: string): Promise<bigint> { return this.balances.get(`${token}:${holder}`) ?? 0n; }
}

class MemoryStore implements ArrivalStore {
  readonly intents = new Map<string, ArrivalIntent>();
  readonly burnIssued = new Set<string>();
  readonly sources = new Map<string, string>();
  readonly destinations = new Map<string, string>();
  readonly recoveries = new Map<string, { txHash: string; atoms: bigint }>();
  readonly quarantines: { ref: string; reason: string }[] = [];
  ledger = EMPTY_ARRIVAL_LEDGER;
  defaultStatus: ArrivalClaimStatus = { claimable: true };
  statuses = new Map<string, ArrivalClaimStatus>();
  async createIntent(intent: ArrivalIntent): Promise<{ created: boolean; existing: ArrivalIntent }> {
    const existing = this.intents.get(intent.id);
    if (existing) return { created: false, existing };
    this.intents.set(intent.id, intent);
    return { created: true, existing: intent };
  }
  async getIntent(id: string): Promise<ArrivalIntent | null> { return this.intents.get(id) ?? null; }
  async markBurnIssued(id: string): Promise<boolean> {
    if (this.burnIssued.has(id)) return false;
    this.burnIssued.add(id);
    return true;
  }
  async recordSourceTx(id: string, txHash: string): Promise<"RECORDED" | "EXISTS" | "CONFLICT"> {
    const prior = this.sources.get(id);
    if (!prior) { this.sources.set(id, txHash); return "RECORDED"; }
    return prior === txHash ? "EXISTS" : "CONFLICT";
  }
  async claimStatus(intent: ArrivalIntent): Promise<ArrivalClaimStatus> {
    return this.statuses.get(intent.id) ?? this.defaultStatus;
  }
  async saveClaim(candidate: ArrivalClaimCandidate): Promise<ArrivalClaimOutcome> {
    const outcome = claimArrival(this.ledger, candidate);
    this.ledger = outcome.ledger;
    return outcome;
  }
  async saveCredit(candidate: ArrivalCreditCandidate): Promise<ArrivalCreditOutcome> {
    const outcome = creditArrival(this.ledger, candidate);
    this.ledger = outcome.ledger;
    return outcome;
  }
  async getClaim(sourceDomain: number, nonce: string): Promise<ArrivalClaimRecord | null> {
    return this.ledger.claims[arrivalClaimKey(sourceDomain, nonce)] ?? null;
  }
  async getCredit(claimId: string): Promise<ArrivalCreditRecord | null> {
    return Object.values(this.ledger.credits).find((c) => c.claimId === claimId) ?? null;
  }
  async getDestinationTx(sourceDomain: number, nonce: string): Promise<string | null> {
    return this.destinations.get(`${sourceDomain}:${nonce}`) ?? null;
  }
  async recordDestination(sourceDomain: number, nonce: string, txHash: string): Promise<void> {
    this.destinations.set(`${sourceDomain}:${nonce}`, txHash);
  }
  async recordRecovery(sourceDomain: number, nonce: string, txHash: string, atoms: bigint): Promise<void> {
    this.recoveries.set(`${sourceDomain}:${nonce}`, { txHash, atoms });
  }
  async recoveryCount(): Promise<number> { return this.recoveries.size; }
  async quarantine(ref: string, reason: string): Promise<void> { this.quarantines.push({ ref, reason }); }
}

function personalRequest(overrides: Partial<ArrivalRequest> = {}): ArrivalRequest {
  return {
    kind: "PERSONAL", sourceDomain: ARC.domain, claimId: CLAIM, amountAtoms: UNIT, maxFeeAtoms: 0n,
    recovery: G2, destination: { type: "ACCOUNT", address: G }, ...overrides,
  };
}

function receiverConfig(): ArrivalReceiverConfig {
  return { asset: STELLAR.usdc, recipient: G, claimId: CLAIM, minAmount: UNIT, maxAmount: UNIT, recovery: G2, expiresAt: EXPIRES };
}

function receiverRequest(kind: ArrivalKind = "INVOICE", overrides: Partial<ArrivalRequest> = {}): ArrivalRequest {
  return {
    kind, sourceDomain: ARC.domain, claimId: CLAIM, amountAtoms: UNIT, maxFeeAtoms: 0n, recovery: G2,
    destination: { type: "RECEIVER", address: RECEIVER_C, recipient: G, expiresAt: EXPIRES }, ...overrides,
  };
}

function withReceiver(chain: FakeChain, overrides: Partial<ArrivalReceiverConfig> = {}): void {
  const config = { ...receiverConfig(), ...overrides };
  chain.receivers.set(RECEIVER_C, { exists: true, codeHash: ARRIVAL_RECEIVER.codeHash, config, finalized: false });
}

// ---- synthetic message layouts derived from the recorded fixture (never live evidence) ----
const baseBytes = Buffer.from(recorded.iris.body.messages[0]!.message.slice(2), "hex");
const synthetic = (hook: Hex) => Buffer.concat([baseBytes.subarray(0, 376), Buffer.from(hook.slice(2), "hex")]);
const asEmitted = (attested: Buffer): Buffer => {
  const b = Buffer.from(attested);
  b.fill(0, 12, 44); b.fill(0, 144, 148); b.fill(0, 312, 376);
  return b;
};
const hex = (b: Buffer): Hex => `0x${b.toString("hex")}`;
function sourceReceipt(message: Buffer) {
  const word = (n: number) => n.toString(16).padStart(64, "0");
  const data = `0x${word(32)}${word(message.length)}${message.toString("hex")}`;
  return {
    status: "success" as const,
    logs: [{ address: ARC.messageTransmitter, topics: ["0x8c5261668696ce22758910d05bab8f186d6eb247ceac2af2e82c7dc17669b036"], data }],
  };
}
function scAddress(a: string): xdr.ScVal { return Address.fromString(a).toScVal(); }
function scMap(entries: [string, xdr.ScVal][]): xdr.ScVal {
  return xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
}
const b64 = (v: xdr.ScVal) => v.toXdr("base64");
const bytes32 = (h: string) => nativeToScVal(Buffer.from(h, "hex"), { type: "bytes" });
function finalizedEvent(txHash: string, receiver: string, claimId: string, amount: bigint, recipient: string): ChainEvent {
  return {
    eventId: `f:${txHash}`, contract: receiver, ledger: 1, txHash, kind: "finalized",
    body: {
      topics: [b64(xdr.ScVal.scvSymbol("finalized")), b64(bytes32(claimId))],
      value: b64(scMap([["amount", nativeToScVal(amount, { type: "i128" })], ["recipient", scAddress(recipient)]])),
    },
  };
}
function recoveredEvent(txHash: string, receiver: string, claimId: string, amount: bigint, recovery: string): ChainEvent {
  return {
    eventId: `r:${txHash}`, contract: receiver, ledger: 1, txHash, kind: "recovered",
    body: {
      topics: [b64(xdr.ScVal.scvSymbol("recovered")), b64(bytes32(claimId))],
      value: b64(scMap([["amount", nativeToScVal(amount, { type: "i128" })], ["recovery", scAddress(recovery)]])),
    },
  };
}
function recordedForwarderEvent(txHash: string, recipient: string): ChainEvent {
  const raw = recorded.mint.events.find((e) => e.contract === STELLAR.forwarder)!;
  // The recorded event paid G = recorded fixture recipient; only use it for that account.
  expect(recipient).toBe(G);
  return {
    eventId: "recorded-forwarder", contract: raw.contract, ledger: 1, txHash, kind: "mint_and_forward",
    body: { topics: raw.topics as string[], value: raw.value as string },
  };
}

const service = (gate: ArrivalRouteGate = openGate) => {
  const chain = new FakeChain();
  const store = new MemoryStore();
  return { chain, store, svc: createArrivalFundingService({ chain, store, gate }) };
};

function invoiceChallenge(svc: ReturnType<typeof service>["svc"], req: ArrivalRequest, chain: FakeChain, store: MemoryStore) {
  return (async () => {
    if (req.destination.type === "RECEIVER") withReceiver(chain);
    const plan = await svc.prepareBurn(req);
    const recipient = req.destination.type === "RECEIVER"
      ? verifiedArrivalReceiver({ address: req.destination.address, kind: req.kind, codeHash: ARRIVAL_RECEIVER.codeHash })
      : personalAccount(req.destination.address);
    const attested = synthetic(arrivalHook(recipient, req.claimId));
    const emitted = asEmitted(attested);
    const message = hex(attested);
    const sourceMessage = hex(emitted);
    const nonce = decodeMessage(message).nonce;
    const claim = await svc.claimArrival(plan.intentId, sourceMessage, { message, attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer");
    void store;
    return { plan, attested: message, sourceMessage, nonce, claim };
  })();
}

describe("arrival funding service", () => {
  it("keeps every pair off by default and refuses before any burn or persistence", async () => {
    const chain = new FakeChain();
    const store = new MemoryStore();
    const svc = createArrivalFundingService({ chain, store });
    const quote = await svc.quoteArrival(personalRequest());
    expect(quote).toMatchObject({ canBurn: false, reason: "CCTP_ROUTE_DISABLED" });
    await expect(svc.prepareBurn(personalRequest())).rejects.toThrow("CCTP_ROUTE_DISABLED");
    expect(chain.actions).toHaveLength(0);
    expect(store.intents.size).toBe(0);
    expect(store.burnIssued.size).toBe(0);
  });

  it("verifies the real receiver code hash and exact config before burn; pays once", async () => {
    const { chain, store, svc } = service();
    withReceiver(chain);
    const quote = await svc.quoteArrival(receiverRequest());
    expect(quote).toMatchObject({ canBurn: true, reason: null, payee: G });
    expect(quote.display).toMatchObject({ recipientAddress: RECEIVER_C, recipientKind: "INVOICE", claimId: CLAIM, irreversible: true });
    const plan = await svc.prepareBurn(receiverRequest());
    expect(plan.burn.chainId).toBe(ARC.chainId);
    expect(plan.display.lines.join("\n")).toContain(RECEIVER_C);
    expect(store.burnIssued.size).toBe(1);
    await expect(svc.prepareBurn(receiverRequest())).rejects.toThrow("BURN_ALREADY_ISSUED");

    // A different code hash or config never yields a burn.
    const badCode = service();
    withReceiver(badCode.chain);
    badCode.chain.receivers.set(RECEIVER_C, { exists: true, codeHash: "00".repeat(32), config: receiverConfig(), finalized: false });
    expect(await badCode.svc.quoteArrival(receiverRequest())).toMatchObject({ canBurn: false, reason: "RECEIVER_CODE_MISMATCH" });
    await expect(badCode.svc.prepareBurn(receiverRequest())).rejects.toThrow("RECEIVER_CODE_MISMATCH");
    const badConfig = service();
    withReceiver(badConfig.chain, { maxAmount: UNIT + 1n });
    expect(await badConfig.svc.quoteArrival(receiverRequest())).toMatchObject({ canBurn: false, reason: "RECEIVER_CONFIG_MISMATCH" });
    await expect(badConfig.svc.prepareBurn(receiverRequest())).rejects.toThrow("RECEIVER_CONFIG_MISMATCH");
    const missing = service();
    expect(await missing.svc.quoteArrival(receiverRequest())).toMatchObject({ canBurn: false, reason: "RECEIVER_NOT_READY" });
    const unverified = service();
    unverified.chain.failingAccounts.add(G);
    expect(await unverified.svc.quoteArrival(personalRequest())).toMatchObject({ canBurn: false, reason: "ACCOUNT_NOT_VERIFIED" });
    await expect(unverified.svc.prepareBurn(personalRequest())).rejects.toThrow("ACCOUNT_NOT_VERIFIED");
    expect(() => normalizeArrivalRequest({ ...personalRequest(), kind: "INVOICE" })).toThrow("CCTP_INVOICE_REQUIRES_RECEIVER");
    expect(expectedReceiverConfig(normalizeArrivalRequest(receiverRequest()))).toEqual(receiverConfig());
    expect(arrivalIntentId(normalizeArrivalRequest(receiverRequest()))).toHaveLength(64);
  });

  it("records one source tx, matches only the expected source message and quarantines the rest", async () => {
    const { chain, store, svc } = service();
    const plan = await svc.prepareBurn(personalRequest());
    const tx = "0x" + "aa".repeat(32);
    expect(await svc.recordSource(plan.intentId, tx)).toBe("RECORDED");
    expect(await svc.recordSource(plan.intentId, tx)).toBe("EXISTS");
    await expect(svc.recordSource(plan.intentId, "0x" + "bb".repeat(32))).rejects.toThrow("SOURCE_TX_CONFLICT");
    await expect(svc.recordSource(plan.intentId, "nope")).rejects.toThrow("CCTP_BAD_TX_HASH");

    const attested = synthetic(arrivalHook(personalAccount(G), CLAIM));
    const emitted = asEmitted(attested);
    const confirmed = await svc.confirmSource(plan.intentId, sourceReceipt(emitted));
    expect(confirmed.sourceMessage).toBe(hex(emitted));
    expect(confirmed.nonce).toBe("0".repeat(64));
    const wrongHook = synthetic(arrivalHook(personalAccount(G2), CLAIM));
    await expect(svc.confirmSource(plan.intentId, sourceReceipt(asEmitted(wrongHook)))).rejects.toThrow("SOURCE_TX_DOES_NOT_MATCH_INTENT");
    expect(store.quarantines.some((q) => q.reason === "SOURCE_TX_DOES_NOT_MATCH_INTENT")).toBe(true);
    expect(chain.eventsList).toHaveLength(0);
  });

  it("verifies attestation, claims once, keeps a second burn and a voided invoice as recovery", async () => {
    const { chain, store, svc } = service();
    const plan = await svc.prepareBurn(personalRequest());
    const attested = synthetic(arrivalHook(personalAccount(G), CLAIM));
    const emitted = asEmitted(attested);
    const message = hex(attested);
    const sourceMessage = hex(emitted);
    const verified = await svc.verifyAttestations(plan.intentId, sourceMessage, [{ message, attestation: "0x1234" }], 6_400_000);
    expect(verified.verification.receivedAtoms).toBe(UNIT);
    const first = await svc.claimArrival(plan.intentId, sourceMessage, { message, attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer-a");
    expect(first.outcome.action).toBe("CLAIMED");
    const again = await svc.claimArrival(plan.intentId, sourceMessage, { message, attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer-b");
    expect(again.outcome.action).toBe("DUPLICATE");
    expect(Object.keys(store.ledger.claims)).toHaveLength(1);

    // A second valid message (different attester nonce) for the same claim is recovery only.
    const second = Buffer.from(attested);
    second.fill(0x5a, 12, 44);
    const secondClaim = await svc.claimArrival(plan.intentId, sourceMessage, { message: hex(second), attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer-b");
    expect(secondClaim.outcome).toMatchObject({ action: "RECOVERY", recovery: G2, reason: "CLAIM_ALREADY_CLAIMED" });
    expect(store.ledger.credits).toEqual({});

    // Altered amount/hook attestation is refused before a claim exists.
    const wrongAmount = Buffer.from(attested);
    wrongAmount.fill(0, 216, 248);
    wrongAmount.writeBigUInt64BE(1n, 240);
    await expect(svc.verifyAttestations(plan.intentId, sourceMessage, [{ message: hex(wrongAmount), attestation: "0x1234" }], 6_400_000))
      .rejects.toThrow("CCTP_MESSAGE_MISMATCH");
    const wrongHook = synthetic(arrivalHook(personalAccount(G2), CLAIM));
    await expect(svc.verifyAttestations(plan.intentId, sourceMessage, [{ message: hex(wrongHook), attestation: "0x1234" }], 6_400_000))
      .rejects.toThrow("CCTP_MESSAGE_MISMATCH");

    // Invoice gone after burn: recorded as recovery to the fixed address, never credited.
    const late = service();
    late.store.defaultStatus = { claimable: false, reason: "INVOICE_VOID" };
    withReceiver(late.chain);
    const latePlan = await late.svc.prepareBurn(receiverRequest());
    const lateAttested = synthetic(arrivalHook(
      verifiedArrivalReceiver({ address: RECEIVER_C, kind: "INVOICE", codeHash: ARRIVAL_RECEIVER.codeHash }),
      CLAIM,
    ));
    const lateEmitted = asEmitted(lateAttested);
    const lateClaim = await late.svc.claimArrival(latePlan.intentId, hex(lateEmitted), { message: hex(lateAttested), attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer");
    expect(lateClaim.outcome).toMatchObject({ action: "RECOVERY", recovery: G2, reason: "CLAIM_NOT_PAYABLE:INVOICE_VOID" });
    expect(late.store.ledger.credits).toEqual({});
    expect(Object.keys(late.store.ledger.claims)).toHaveLength(1);
    expect(chain.actions).toHaveLength(0);
  });

  it("relays mint once, reconciles a used nonce and credits a direct account from the forwarder event once", async () => {
    const { chain, store, svc } = service();
    const { plan, attested, nonce } = await invoiceChallenge(svc, personalRequest(), chain, store);
    const minted = await svc.relayMint(plan.intentId, attested, "0x1234");
    expect(minted).toMatchObject({ status: "DEST_CONFIRMED" });
    expect(chain.actions).toHaveLength(1);
    expect(chain.actions[0]!.kind).toBe("CCTP_MINT");
    expect(chain.actions[0]!.actionKey).toBe(`cctp-mint:${ARC.domain}:${nonce}`);
    const mintTx = minted.txHash!;
    chain.nonceUsed.add(nonce);
    const again = await svc.relayMint(plan.intentId, attested, "0x1234");
    expect(again).toEqual({ status: "DEST_CONFIRMED", txHash: mintTx });
    expect(chain.actions).toHaveLength(1);

    // A used nonce with no recorded tx is never re-minted.
    const fresh = service();
    const challenge = await invoiceChallenge(fresh.svc, personalRequest(), fresh.chain, fresh.store);
    fresh.chain.nonceUsed.add(challenge.nonce);
    await expect(fresh.svc.relayMint(challenge.plan.intentId, challenge.attested, "0x1234")).rejects.toThrow("RECONCILIATION_REQUIRED");
    expect(fresh.chain.actions).toHaveLength(0);

    const creditTx = "bb".repeat(32);
    chain.eventsList.push(recordedForwarderEvent(creditTx, G));
    const credit = await svc.settleDestination(plan.intentId, nonce, creditTx, "relayer-b");
    expect(credit).toMatchObject({ status: "CREDITED", txHash: creditTx });
    expect(store.ledger.credits[arrivalClaimKey(ARC.domain, nonce)]).toMatchObject({ atoms: UNIT, recipient: G });
    const duplicate = await svc.settleDestination(plan.intentId, nonce, creditTx, "relayer-c");
    expect(duplicate.status).toBe("DUPLICATE");
    expect(Object.keys(store.ledger.credits)).toHaveLength(1);
    // A second transaction is never another credit.
    chain.eventsList.push(recordedForwarderEvent("cc".repeat(32), G));
    expect((await svc.settleDestination(plan.intentId, nonce, "cc".repeat(32), "relayer-d")).status).toBe("DUPLICATE");
    expect(Object.keys(store.ledger.credits)).toHaveLength(1);
  });

  it("finalizes a receiver once, credits from its event, and sends excess/late funds only to recovery", async () => {
    const { chain, store, svc } = service();
    withReceiver(chain);
    const plan = await svc.prepareBurn(receiverRequest());
    const recipient = verifiedArrivalReceiver({
      address: RECEIVER_C, kind: "INVOICE", codeHash: ARRIVAL_RECEIVER.codeHash,
    });
    const attested = synthetic(arrivalHook(recipient, CLAIM));
    const emitted = asEmitted(attested);
    const claim = await svc.claimArrival(plan.intentId, hex(emitted), { message: hex(attested), attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer");
    expect(claim.outcome.action).toBe("CLAIMED");
    const nonce = claim.verified.verification.message.nonce;
    chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, UNIT);
    chain.onExecute = (action, txHash) => {
      if (action.kind === "RECEIVER_FINALIZE") {
        chain.eventsList.push(finalizedEvent(txHash, RECEIVER_C, CLAIM, UNIT, G));
        chain.receivers.set(RECEIVER_C, { exists: true, codeHash: ARRIVAL_RECEIVER.codeHash, config: receiverConfig(), finalized: true });
        chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 0n);
      }
    };
    const settled = await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "relayer-b");
    expect(settled).toMatchObject({ status: "CREDITED" });
    expect(store.ledger.credits[arrivalClaimKey(ARC.domain, nonce)]).toMatchObject({ atoms: UNIT, recipient: G });
    expect(chain.actions.map((a) => a.kind)).toEqual(["RECEIVER_FINALIZE"]);
    expect(await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "relayer-c")).toMatchObject({ status: "DUPLICATE" });

    // Below minimum waits; void/late funds stay pending until expiry then recover to the fixed address.
    const below = service();
    withReceiver(below.chain);
    const belowPlan = await below.svc.prepareBurn(receiverRequest());
    const belowAttested = synthetic(arrivalHook(recipient, CLAIM));
    const belowClaim = await below.svc.claimArrival(belowPlan.intentId, hex(asEmitted(belowAttested)), { message: hex(belowAttested), attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer");
    below.chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, UNIT - 1n);
    expect(await below.svc.settleDestination(belowPlan.intentId, belowClaim.verified.verification.message.nonce, "00".repeat(32), "relayer"))
      .toMatchObject({ status: "AWAITING_FUNDS", balance: UNIT - 1n });
    expect(below.chain.actions).toHaveLength(0);

    const late = service();
    withReceiver(late.chain);
    late.store.defaultStatus = { claimable: false, reason: "INVOICE_VOID" };
    const latePlan = await late.svc.prepareBurn(receiverRequest());
    const lateAttested = synthetic(arrivalHook(recipient, CLAIM));
    const lateClaim = await late.svc.claimArrival(latePlan.intentId, hex(asEmitted(lateAttested)), { message: hex(lateAttested), attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "relayer");
    expect(lateClaim.outcome.action).toBe("RECOVERY");
    late.chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 500n);
    late.chain.nowValue = EXPIRES - 1;
    expect(await late.svc.settleDestination(latePlan.intentId, lateClaim.verified.verification.message.nonce, "00".repeat(32), "relayer"))
      .toEqual({ status: "RECOVERY_PENDING_EXPIRY", expiresAt: EXPIRES });
    expect(late.chain.actions).toHaveLength(0);
    late.chain.nowValue = EXPIRES;
    late.chain.onExecute = (action, txHash) => {
      if (action.kind === "RECEIVER_RECOVER") {
        late.chain.eventsList.push(recoveredEvent(txHash, RECEIVER_C, CLAIM, 500n, G2));
        late.chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 0n);
      }
    };
    const recovered = await late.svc.settleDestination(latePlan.intentId, lateClaim.verified.verification.message.nonce, "00".repeat(32), "relayer", 0);
    expect(recovered).toMatchObject({ status: "RECOVERED", atoms: 500n });
    expect(late.store.recoveries.get(`${ARC.domain}:${lateClaim.verified.verification.message.nonce}`)).toMatchObject({ atoms: 500n });
    expect(late.store.ledger.credits).toEqual({});
  });

  // A group's receiver keeps no terms the arrival receiver's way: they come from its own constructor and the vault.
  describe("money into a group", () => {
    const VAULT = "CBELTNVMHMO5PDETHVPWW6RDULYRLVLNS54Y4OCOMN4TFYUECASDBTVH";
    const ARRIVAL_VAULT_OTHER = "CCTONHZJXTKV6XJZ4I45TA7MLQQ2NREI3BOZUF3SUBZW2AFB5JLZHKH6";
    const MEMBER = "CCI6PEGI3DSSG2PMRR6UYUZQZWSARTY2QUR4C3PIQWVDDUWW7PTF623S";
    const request = () => receiverRequest("GROUP", { recovery: MEMBER, destination: { type: "RECEIVER", address: RECEIVER_C, recipient: VAULT, expiresAt: EXPIRES } });
    const facts = (finalized: boolean): ArrivalReceiverInfo => ({
      exists: true, codeHash: DEPOSIT_RECEIVER_CODE_HASH, config: null, finalized,
      group: {
        vault: VAULT, asset: STELLAR.usdc, intentId: CLAIM, member: MEMBER, recovery: MEMBER,
        registered: { member: MEMBER, receiver: RECEIVER_C, maxAmount: UNIT, expiresAt: EXPIRES },
      },
    });
    async function claimed(status?: ArrivalClaimStatus) {
      const made = service();
      if (status) made.store.defaultStatus = status;
      made.chain.receivers.set(RECEIVER_C, facts(false));
      const plan = await made.svc.prepareBurn(request());
      const recipient = verifiedReceiver({ address: RECEIVER_C, kind: "GROUP", codeHash: DEPOSIT_RECEIVER_CODE_HASH, pinnedCodeHash: DEPOSIT_RECEIVER_CODE_HASH });
      const attested = synthetic(arrivalHook(recipient, CLAIM));
      const claim = await made.svc.claimArrival(plan.intentId, hex(asEmitted(attested)), { message: hex(attested), attestation: "0x1234" }, 6_400_000, "0x" + "aa".repeat(32), "worker");
      made.chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, UNIT);
      return { ...made, plan, claim, nonce: claim.verified.verification.message.nonce };
    }
    const event = (kind: "finalized" | "recovered", txHash: string): ChainEvent => ({
      eventId: `${kind}:${txHash}`, contract: RECEIVER_C, ledger: 1, txHash, kind,
      body: {
        topics: [b64(xdr.ScVal.scvSymbol(kind)), b64(bytes32(CLAIM))],
        value: b64(scMap([["amount", nativeToScVal(UNIT, { type: "i128" })], ...(kind === "finalized" ? [["shares", nativeToScVal(UNIT, { type: "i128" })] as [string, xdr.ScVal]] : [])])),
      },
    });

    it("claims, has the receiver join the vault once, and credits the group", async () => {
      const { chain, svc, store, plan, claim, nonce } = await claimed();
      expect(claim.outcome.action).toBe("CLAIMED");
      chain.onExecute = (action, txHash) => {
        expect(action).toMatchObject({ kind: "RECEIVER_FINALIZE", contract: RECEIVER_C });
        chain.eventsList.push(event("finalized", txHash));
        chain.receivers.set(RECEIVER_C, facts(true));
        chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 0n);
      };
      expect(await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "worker")).toMatchObject({ status: "CREDITED" });
      expect(store.ledger.credits[arrivalClaimKey(ARC.domain, nonce)]).toMatchObject({ atoms: UNIT, recipient: VAULT });
      expect(chain.actions).toHaveLength(1);
    });

    it("gives it back to the member at once when the group cannot take it", async () => {
      const { chain, svc, store, plan, claim, nonce } = await claimed({ claimable: false, reason: "GROUP_CANNOT_TAKE" });
      expect(claim.outcome.action).toBe("RECOVERY");
      chain.onExecute = (action, txHash) => {
        expect(action.kind).toBe("RECEIVER_RECOVER");
        chain.eventsList.push(event("recovered", txHash));
        chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 0n);
      };
      expect(await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "worker")).toMatchObject({ status: "RECOVERED", atoms: UNIT });
      expect(store.ledger.credits).toEqual({});
    });

    const group = facts(false).group!;
    it.each([
      ["another vault", { vault: ARRIVAL_VAULT_OTHER }],
      ["another member", { member: ARRIVAL_VAULT_OTHER }],
      ["another way out", { recovery: ARRIVAL_VAULT_OTHER }],
      ["another intent", { intentId: "12".repeat(32) }],
      ["no registration", { registered: null }],
      ["a registration for another receiver", { registered: { ...group.registered!, receiver: ARRIVAL_VAULT_OTHER } }],
      ["a registration for another amount", { registered: { ...group.registered!, maxAmount: UNIT + 10n } }],
      ["a registration with another end", { registered: { ...group.registered!, expiresAt: EXPIRES + 1 } }],
    ])("gives out no burn when the receiver or the vault shows %s", async (_name, change) => {
      const { chain, svc } = service();
      chain.receivers.set(RECEIVER_C, { ...facts(false), group: { ...group, ...change } });
      await expect(svc.prepareBurn(request())).rejects.toMatchObject({ code: expect.stringMatching(/^RECEIVER_(CONFIG_MISMATCH|NOT_READY)$/) });
    });

    it("never has one transfer join twice: a second claim and a second settle change nothing", async () => {
      const { chain, svc, store, plan, nonce } = await claimed();
      chain.onExecute = (_action, txHash) => {
        chain.eventsList.push(event("finalized", txHash));
        chain.receivers.set(RECEIVER_C, facts(true));
        chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 0n);
      };
      await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "worker");
      expect(await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "after a restart")).toMatchObject({ status: "DUPLICATE" });
      expect(chain.actions).toHaveLength(1);
      expect(Object.keys(store.ledger.credits)).toHaveLength(1);
    });

    it("waits, and claims nothing as done, while the money or the receipt is not on the ledger", async () => {
      const { chain, svc, store, plan, nonce } = await claimed();
      chain.balances.set(`${STELLAR.usdc}:${RECEIVER_C}`, 0n);
      expect(await svc.settleDestination(plan.intentId, nonce, "00".repeat(32), "worker")).toMatchObject({ status: "AWAITING_FUNDS" });
      expect([chain.actions.length, store.ledger.credits]).toEqual([0, {}]);
    });
  });
});
