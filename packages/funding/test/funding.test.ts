/** LOCAL_UNIT. The transfer events are recorded testnet reads (plugins/cctp/test/fixtures). */
import type { ChainEvent } from "@sync-stellar/chain-stellar";
import { STELLAR } from "@sync-stellar/plugin-cctp";
import { describe, expect, it } from "vitest";
import { advance, applyCredit, createIntent, intentFromJson, intentToJson, sacTransfer, STATES, type Deposit, type IntentFields } from "../src/index.ts";
import recorded from "../../../plugins/cctp/test/fixtures/recorded-testnet.json" with { type: "json" };

const fields: IntentFields = {
  route: "CCTP", networkId: "11".repeat(32), groupId: "00000000-0000-0000-0000-000000000001", userId: "00000000-0000-0000-0000-000000000002",
  member: "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE", vault: STELLAR.forwarder, receiver: STELLAR.tokenMessengerMinter, asset: STELLAR.usdc,
  amount: 10_000_000n, mandateHash: "22".repeat(32), minShares: 2n, expiresAt: 2_000_000_000, recovery: STELLAR.messageTransmitter, maxFee: 0n, clientKey: "k",
};
const event = (e: { contract: string; topics: string[]; value: string }): ChainEvent =>
  ({ eventId: "RECORDED", contract: e.contract, ledger: 1, txHash: "00".repeat(32), kind: "transfer", body: { topics: e.topics, value: e.value } });

describe("intent", () => {
  it("has a stable id and detects any altered field", () => {
    const intent = createIntent(fields);
    expect(createIntent({ ...fields }).id).toBe(intent.id);
    expect(intentFromJson(intentToJson(intent))).toEqual(intent);
    for (const change of [{ member: STELLAR.usdc }, { amount: "20000000" }, { recovery: STELLAR.usdc }, { expiresAt: 1 }, { mandateHash: "33".repeat(32) }]) {
      expect(() => intentFromJson({ ...intentToJson(intent), ...change })).toThrow("INTENT_TAMPERED");
    }
    expect(createIntent({ ...fields, route: "REFERENCED" }).muxId).toBeTypeOf("bigint");
  });

  it("P05-T04 refuses CCTP dust and P05-T03 a muxed contract receiver", () => {
    expect(() => createIntent({ ...fields, amount: 10_000_001n })).toThrow("AMOUNT_HAS_CCTP_DUST");
    expect(() => createIntent({ ...fields, receiver: "WCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYAAAAAAAAAAAFLDG6" })).toThrow("INTENT_INVALID");
  });
});

describe("state machine", () => {
  const start: Deposit = { intent: createIntent(fields), state: "CREATED", flags: [], progress: {}, credit: null };

  it("never moves backwards and never reaches CREDITED without a credit", () => {
    const later = advance(start, "ATTESTED");
    expect(advance(later, "READY")).toBe(later);
    expect(() => advance(later, "CREDITED")).toThrow("CREDIT_REQUIRES_VAULT_EVENT");
    expect(STATES.at(-1)).toBe("CREDITED");
  });

  it("keeps the first credit", () => {
    const credit = { txHash: "aa", atoms: 10_000_000n, shares: 2n, ledger: 1 };
    const first = applyCredit(start, credit);
    expect(first.outcome).toBe("CREDITED");
    expect(applyCredit(first.deposit, credit).outcome).toBe("DUPLICATE");
    expect(applyCredit(first.deposit, { ...credit, txHash: "bb" })).toEqual({ deposit: first.deposit, outcome: "CONFLICT" });
    expect(() => applyCredit(start, { ...credit, atoms: 10_000_001n })).toThrow("CREDIT_OUT_OF_BOUNDS");
    expect(() => applyCredit(start, { ...credit, shares: 1n })).toThrow("CREDIT_OUT_OF_BOUNDS");
  });
});

describe("recorded testnet transfer events", () => {
  it("reads to_muxed_id from muxed account and muxed contract transfers", () => {
    const m = sacTransfer(event(recorded.muxTransfers.M.events[0]!), STELLAR.usdc);
    const w = sacTransfer(event(recorded.muxTransfers.W.events[0]!), STELLAR.usdc);
    expect(m).toMatchObject({ amount: 1_000_000n, muxId: 424242n });
    expect(w).toMatchObject({ amount: 1_000_000n, muxId: 42n, to: "CCEWWBSY2Y2EJMKJR25HRXIX7JVNVA77TB66F56F5MILGYUJZFPRYIAM" });
    const plain = recorded.mint.events.find((e) => e.n[0] === "transfer")!;
    expect(sacTransfer(event(plain), STELLAR.usdc)).toMatchObject({ from: STELLAR.forwarder, amount: 10_000_000n, muxId: null });
    expect(sacTransfer(event(plain), STELLAR.forwarder)).toBeNull();
  });
});
