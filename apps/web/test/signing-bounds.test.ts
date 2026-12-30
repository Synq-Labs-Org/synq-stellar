/**
 * LOCAL_UNIT. Regression tests for signing bounds:
 * - paymentCheck judges approval lifetime from the browser's own currentLedger read, never the server's word.
 * - guest checkout and walletSend refuse absurd/zero sequence numbers, odd preconditions, and long time bounds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as chain from "../src/lib/chain-read.ts";
import { checkPayment, checkSignatureLife, Mismatch } from "../src/lib/paymentCheck.ts";
import { checkGuestPayment } from "../src/lib/invoices.ts";
import { setPaymentPins } from "../src/lib/pins.ts";
import { readWalletSend, type Expected } from "../src/lib/walletSend.ts";
import { nodeAt } from "./ledger-fixture.ts";
import { PINS, world } from "./payment-fixtures.ts";
import { checkoutOf, descriptorOf, GUEST, hashesOf, RECIPIENT_G } from "./business-fixtures.ts";
import { Account, Asset, Memo, Networks, Operation, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
beforeEach(() => {
  setPaymentPins(PINS);
  if (!globalThis.location) vi.stubGlobal("location", { hostname: "localhost", origin: "http://localhost" });
});
afterEach(() => vi.restoreAllMocks());

describe("payment approval lifetime comes from the browser's own ledger read", () => {
  it("refuses a forged far-future expiresLedger even when the server reports a matching ledger", async () => {
    const base = world("pay");
    const real = base.intent.expiresLedger - 24;
    const far = real + 3_000_000;
    const built = world("pay", {
      expiry: far,
      root: (root) => ({
        ...root,
        args: root.args.map((a) => (a.type === "struct" && "expires_ledger" in a.fields
          ? { ...a, fields: { ...a.fields, expires_ledger: { type: "u32" as const, value: far } } }
          : a)),
      }),
    });
    const p = built.payload;
    const forged = { ...p, expiresLedger: far, ledger: far - 24, shown: { ...p.shown, signed: { ...p.shown.signed, expiresLedger: String(far) } } };
    nodeAt(real);
    await expect(checkPayment(forged, built.context, "localhost")).rejects.toThrow(/stay valid far longer/);
  });

  it("enforces the exact ledger slack boundary and refuses already-expired ledgers", async () => {
    const built = world("pay");
    // expiresAt is 120s ahead (24 ledgers) + 12 ledgers slack = 36 ledgers allowed.
    nodeAt(built.payload.expiresLedger - 36);
    await expect(checkPayment(built.payload, built.context, "localhost")).resolves.toBeDefined();

    nodeAt(built.payload.expiresLedger - 37);
    await expect(checkPayment(built.payload, built.context, "localhost")).rejects.toBeInstanceOf(Mismatch);

    nodeAt(built.payload.expiresLedger + 1);
    await expect(checkPayment(built.payload, built.context, "localhost")).rejects.toThrow(/expired/);
  });
});

describe("a page and a server that read the ledger time differently", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const expiresAt = new Date(now + 120_000).toISOString();
  // What a server signs for two minutes and one of margin at each close time.
  const signed = [[2500, 72], [5000, 36], [6000, 30]] as const;

  it.each(signed)("accepts what an honest server makes at %i ms a ledger", async (ms, ledgers) => {
    nodeAt(1000);
    vi.spyOn(chain, "ledgerTargetMs").mockResolvedValue(ms);
    await expect(checkSignatureLife(1000 + ledgers, expiresAt, now)).resolves.toBeUndefined();
  });

  it.each(signed)("refuses, at %i ms, a signature longer than the network's own figure allows", async (ms, ledgers) => {
    nodeAt(1000);
    vi.spyOn(chain, "ledgerTargetMs").mockResolvedValue(ms);
    // At 5 and 6 seconds the bound stays the old one of 36 ledgers.
    await expect(checkSignatureLife(1000 + Math.max(36, ledgers) + 13, expiresAt, now)).rejects.toThrow(/far longer/);
  });

  it("does not take a longer life on anyone's word when the network cannot be asked", async () => {
    nodeAt(1000);
    vi.spyOn(chain, "ledgerTargetMs").mockRejectedValue(new chain.NoAnswer());
    await expect(checkSignatureLife(1072, expiresAt, now)).rejects.toBeInstanceOf(chain.NoAnswer);
    await expect(checkSignatureLife(1036, expiresAt, now)).resolves.toBeUndefined();
  });
});

describe("guest checkout rejects transactions that can freeze the account or stay usable too long", () => {
  const now = Date.parse("2026-12-23T10:00:00.000Z");
  const validUntil = "2026-12-23T10:05:00.000Z";
  const maxTime = Math.floor(Date.parse(validUntil) / 1000);

  const buildGuest = (seqBefore: string, opts: Record<string, unknown> = {}) => {
    const d = descriptorOf();
    const { reference } = hashesOf(d);
    const tx = new TransactionBuilder(new Account(GUEST, seqBefore), {
      fee: "100", networkPassphrase: Networks.TESTNET, memo: Memo.hash(reference),
      timebounds: { minTime: 0, maxTime },
      ...opts,
    }).addOperation(Operation.payment({ destination: RECIPIENT_G, asset: Asset.native(), amount: "12.5" })).build();
    return { tx, checkout: checkoutOf(d) };
  };

  it("refuses precondition type 2 (minAccountSequence) combined with INT64_MAX sequence", async () => {
    const { tx, checkout } = buildGuest("9223372036854775806", { minAccountSequence: "0" });
    expect(tx.sequence).toBe("9223372036854775807");
    const check = await checkGuestPayment({ xdr: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), validUntil }, checkout, GUEST, now);
    expect(check.details).toBeNull();
    expect(check.problems.join(" ")).toMatch(/XDR_PRECONDITIONS/);
  });

  it("refuses an absurd sequence number even with plain time bounds", async () => {
    const { tx, checkout } = buildGuest("9223372036854775806");
    const check = await checkGuestPayment({ xdr: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), validUntil }, checkout, GUEST, now);
    expect(check.details).toBeNull();
    expect(check.problems.join(" ")).toMatch(/sequence number/);
  });

  it("refuses a zero sequence number", async () => {
    const { tx, checkout } = buildGuest("-1");
    expect(tx.sequence).toBe("0");
    const check = await checkGuestPayment({ xdr: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), validUntil }, checkout, GUEST, now);
    expect(check.details).toBeNull();
    expect(check.problems.join(" ")).toMatch(/sequence number/);
  });

  it("refuses validUntil far in the future", async () => {
    const far = new Date(now + 11 * 60_000).toISOString();
    const { tx, checkout } = buildGuest("10", { timebounds: { minTime: 0, maxTime: Math.floor(Date.parse(far) / 1000) } });
    const check = await checkGuestPayment({ xdr: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), validUntil: far }, checkout, GUEST, now);
    expect(check.details).toBeNull();
    expect(check.problems.join(" ")).toMatch(/far longer/);
  });

  it("accepts a normal sequence number and plain time bounds within 10 minutes", async () => {
    const { tx, checkout } = buildGuest("10");
    const check = await checkGuestPayment({ xdr: tx.toXdr(), txHash: Buffer.from(tx.hash()).toString("hex"), validUntil }, checkout, GUEST, now);
    expect(check.problems).toEqual([]);
    expect(check.details).not.toBeNull();
  });
});

describe("walletSend rejects absurd or zero sequence numbers and precondition v2", () => {
  const expected: Expected = { source: GUEST, destination: RECIPIENT_G, asset: "XLM", atoms: "15000000", createAccount: false };
  const build = (seqBefore: string, opts: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new TransactionBuilder(new Account(GUEST, seqBefore), {
      fee: "1000", networkPassphrase: Networks.TESTNET, timebounds: { minTime: now, maxTime: now + 300 }, ...opts,
    }).addOperation(Operation.payment({ destination: RECIPIENT_G, asset: Asset.native(), amount: "1.5000000" })).build().toXdr();
  };

  it("refuses INT64_MAX sequence, zero sequence, and minAccountSequence", () => {
    expect(() => readWalletSend(build("9223372036854775806"), expected)).toThrow(/sequence/);
    expect(() => readWalletSend(build("-1"), expected)).toThrow(/sequence/);
    expect(() => readWalletSend(build("10", { minAccountSequence: "0" }), expected)).toThrow(/no time limit/);
  });
});
