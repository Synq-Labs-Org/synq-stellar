/**
 * LOCAL_UNIT. The browser's reader of the two source chain calls and of the receiving address, against the server's own
 * builders. No chain takes part.
 */
import { describe, expect, it } from "vitest";
import type { ArrivalBurn, ArrivalQuote } from "@sync-stellar/schemas";
import { ARRIVAL_RECEIVER, STELLAR } from "../../../plugins/cctp/src/index.ts";
import { USDC } from "../../../packages/registry/src/index.ts";
import { checkArrivalBurn, checkArrivalQuote, RECEIVER_CODE_HASH, STELLAR_USDC, type ArrivalTerms } from "../src/lib/invoiceArrivals.ts";
import { quoteAndBurn } from "./arrival-fixtures.ts";
import { GUEST, OTHER_G, RECIPIENT_C, RECIPIENT_G } from "./business-fixtures.ts";

const NOW = Date.parse("2026-12-23T10:00:00.000Z");
const soon = NOW / 1000 + 3600;
const reference = "5e".repeat(32);
const terms: ArrivalTerms = { assetId: USDC.id, amountAtoms: "50000000", reference, payee: RECIPIENT_G, recovery: GUEST, invoiceExpiresAt: soon + 86_400, maxHours: 6 };
const made = (over: Partial<Parameters<typeof quoteAndBurn>[0]> = {}) => quoteAndBurn({ payee: terms.payee, claimId: reference, atoms: 50_000_000n, recovery: terms.recovery, expiresAt: soon, ...over });
const summary = (quote: ArrivalQuote, over: object): ArrivalQuote => ({ ...quote, summary: { ...quote.summary!, ...over } });
const receiver = (quote: ArrivalQuote, over: object): ArrivalQuote => summary(quote, { receiver: { ...quote.summary!.receiver!, ...over } });
const flip = (data: string, at: number): string => data.slice(0, at) + (data[at] === "1" ? "2" : "1") + data.slice(at + 1);

describe("the calls for paying from another chain", () => {
  it("pins the server's released receiver and testnet USDC", () => {
    expect(RECEIVER_CODE_HASH).toBe(ARRIVAL_RECEIVER.codeHash);
    expect(STELLAR_USDC).toBe(STELLAR.usdc);
  });

  it.each([["an ordinary address", RECIPIENT_G], ["a contract address", RECIPIENT_C]])("passes the server's own calls for a business paid at %s", async (_name, payee) => {
    const { quote, burn } = made({ payee });
    expect(await checkArrivalQuote(quote, { ...terms, payee }, NOW)).toEqual([]);
    expect(await checkArrivalBurn(burn, quote, { ...terms, payee }, NOW)).toEqual([]);
  });

  it("refuses any one changed digit in either call", async () => {
    const { quote, burn } = made();
    for (const which of ["approve", "burn"] as const) {
      for (let at = 2; at < burn[which].data.length; at += 1) {
        const altered: ArrivalBurn = { ...burn, [which]: { ...burn[which], data: flip(burn[which].data, at) } };
        expect(await checkArrivalBurn(altered, quote, terms, NOW), `${which} digit ${at}`).not.toEqual([]);
      }
      expect(await checkArrivalBurn({ ...burn, [which]: { ...burn[which], data: `${burn[which].data}00` } }, quote, terms, NOW)).not.toEqual([]);
      expect(await checkArrivalBurn({ ...burn, [which]: { ...burn[which], to: `0x${"9".repeat(40)}` } }, quote, terms, NOW)).not.toEqual([]);
    }
    expect(await checkArrivalBurn({ ...burn, chainId: 1 }, quote, terms, NOW)).not.toEqual([]);
    expect(await checkArrivalBurn({ ...burn, id: "cd".repeat(32) }, quote, terms, NOW)).not.toEqual([]);
  });

  it.each<[string, Partial<Parameters<typeof quoteAndBurn>[0]>]>([
    ["pays somebody else", { payee: OTHER_G }],
    ["returns money to somebody else", { recovery: OTHER_G }],
    ["is for another invoice", { claimId: "6f".repeat(32) }],
    ["sends another amount", { atoms: 60_000_000n }],
    ["stays open past the hours shown", { expiresAt: NOW / 1000 + 7 * 3600 }],
    ["has already run out", { expiresAt: NOW / 1000 - 1 }],
  ])("refuses a quote that is consistent in itself but %s", async (_name, over) => {
    const { quote, burn } = made(over);
    expect(await checkArrivalQuote(quote, terms, NOW)).not.toEqual([]);
    expect(await checkArrivalBurn(burn, quote, terms, NOW)).not.toEqual([]);
  });

  it("refuses a receiving address or contract terms that do not fit", async () => {
    const { quote } = made();
    const elsewhere = made({ recovery: OTHER_G }).quote.summary!;
    for (const altered of [
      summary(quote, { recipientAddress: elsewhere.recipientAddress }),
      summary(quote, { receiver: null }),
      receiver(quote, { salt: "00".repeat(32) }),
      receiver(quote, { deployer: RECIPIENT_G }),
      receiver(quote, { codeHash: "11".repeat(32) }),
      receiver(quote, { recipient: OTHER_G }),
      receiver(quote, { maxAtoms: "60000000" }),
      receiver(quote, { networkPassphrase: "Public Global Stellar Network ; September 2015" }),
      summary(quote, { maxFeeAtoms: "10" }),
      summary(quote, { recipientType: "ACCOUNT" }),
    ]) {
      expect(await checkArrivalQuote(altered, terms, NOW)).not.toEqual([]);
    }
  });
});
