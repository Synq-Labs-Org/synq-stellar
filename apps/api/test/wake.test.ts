/** LOCAL_UNIT: what a member is asked to pay for waking their own old data, and what is relayed for them. */
import { describe, expect, it, vi } from "vitest";
import { Account, Address, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, Transaction, TransactionBuilder, XdrLargeInt, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { USDC, XLM } from "@sync-stellar/registry";
import { FEES } from "../src/payments/config.ts";
import { createWake } from "../src/wake/index.ts";

const PASSPHRASE = Networks.TESTNET;
const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const key = (n: number) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(contract(9)).toScAddress(), key: xdr.ScVal.scvU32(n), durability: xdr.ContractDataDurability.persistent }));
const KEYS = [key(0), key(1)].map((k) => k.toXdr("base64"));
const OPERATION = "0e4b8a52-6d1c-4f0e-9a57-0b7c5f0f3a11";
const wallet = Keypair.random();
const ourPayer = Keypair.random().publicKey();
const usdcTaker = Keypair.random().publicKey();

function setup(options: { xlm?: bigint; usdc?: bigint; asleep?: boolean; refused?: boolean; cost?: string; onItsWay?: { paid?: boolean; found?: string }; sponsor?: () => Promise<unknown>; door?: { sequence: string } } = {}) {
  const { xlm = 100_000_000n, usdc = 0n, asleep = true, refused = true, cost = "500000", onItsWay, door } = options;
  const noted = new Set<string>();
  const sent: Transaction[] = [];
  const prepared: { contract: string; args: xdr.ScVal[] }[] = [];
  const stored: unknown[][] = [];
  const server = {
    getAccount: async (id: string) => new Account(id, door?.sequence ?? "1"),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({ latestLedger: 100, entries: keys.map((k) => ({ key: k, liveUntilLedgerSeq: asleep ? 1 : 1000, val: {} })) }),
    simulateTransaction: async (tx: Transaction) => {
      const op = tx.operations[0]!;
      if (op.type === "restoreFootprint") {
        return { _parsed: true, id: "F", latestLedger: 100, events: [], minResourceFee: cost, transactionData: new SorobanDataBuilder().setReadWrite([key(0), key(1)]).setResourceFee(BigInt(cost)) };
      }
      const token = op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract" ? Address.fromScAddress(op.func.invokeContract.contractAddress).toString() : "";
      return { _parsed: true, id: "F", latestLedger: 100, events: [], minResourceFee: "1", transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: new XdrLargeInt("i128", token === XLM.contract ? xlm : usdc).toScVal() } };
    },
    sendTransaction: async (tx: Transaction) => { sent.push(tx); return { status: door ? "ERROR" : "PENDING" }; },
    getTransaction: async () => ({ status: door ? "NOT_FOUND" : onItsWay?.found ?? "SUCCESS" }),
  };
  const pool = {
    query: async (sql: string, args: unknown[]) => {
      if (sql.startsWith("SELECT 1 FROM operations")) return { rows: args[0] === OPERATION && args[1] === "me" ? [{}] : [] };
      if (sql.includes("FROM executions")) return { rows: refused ? [{ keys: KEYS }] : [] };
      if (sql.includes("FROM wallet_bindings")) return { rows: [{ address: wallet.publicKey() }] };
      if (sql.includes("FROM users")) return { rows: [{ smart_account: contract(3) }] };
      if (sql.startsWith("SELECT e.tx_hash")) return { rows: onItsWay?.paid && args[2] !== OPERATION ? [{ tx_hash: "cd" }] : [] };
      if (sql.startsWith("SELECT tx_hash FROM wake_sends")) return { rows: [...noted].filter((hash) => hash !== args[1]).map((tx_hash) => ({ tx_hash })) };
      if (sql.startsWith("INSERT INTO wake_sends")) {
        const rowCount = noted.has(args[0] as string) ? 0 : 1;
        noted.add(args[0] as string);
        return { rows: [], rowCount };
      }
      if (sql.startsWith("DELETE FROM wake_sends")) { noted.delete(args[0] as string); return { rows: [] }; }
      if (sql.startsWith("INSERT INTO operations")) { stored.push(args); return { rows: [] }; }
      return { rows: [{ approval: {}, subject: JSON.stringify({ keys: KEYS, amount: "900000", token: XLM.contract }) }] };
    },
  };
  const approvals = {
    choose: async () => ({ credentialId: "cred" }),
    prepare: async (input: { contract: string; args: xdr.ScVal[] }) => {
      prepared.push(input);
      throw new Refusal("STOPPED_HERE");
    },
    complete: async () => ({ requestKey: "r", contract: XLM.contract, fn: "transfer", args: [], auth: [] }),
  };
  const sponsor = vi.fn(options.sponsor ?? (async () => ({ state: "CONFIRMED", txHash: "ab" })));
  const wake = createWake({
    pool: pool as never, client: { network: { passphrase: PASSPHRASE }, rpc: async () => server } as never, origin: "http://localhost",
    approvals: approvals as never, sponsorFor: () => ({ sponsor }) as never, anyAccount: ourPayer, recipient: ourPayer,
    usdc: { recipient: usdcTaker, fees: FEES, prices: { observe: async () => ["a", "b"].map((source) => ({ source, usdcAtomsPerXlm: 2_000_000n, observedAt: Math.floor(Date.now() / 1000) })) } },
  });
  return { wake, sent, prepared, stored, sponsor, noted };
}

const signature = {} as never;

describe("waking old data", () => {
  it("quotes the real cost and the most it can ever be, and nothing when nothing is archived", async () => {
    expect(await setup().wake.quote("me", OPERATION)).toMatchObject({ needed: true, aboutStroops: "500100", accountStroops: "1150100", maxStroops: "15000000" });
    expect(await setup({ asleep: false }).wake.quote("me", OPERATION)).toMatchObject({ needed: false, aboutStroops: "0" });
    expect(await setup({ refused: false }).wake.quote("me", OPERATION)).toMatchObject({ needed: false, aboutStroops: "0" });
  });

  it("finds nothing for somebody else's step or a made-up one", async () => {
    const { wake } = setup();
    for (const [user, id] of [["you", OPERATION], ["me", "not-an-id"]] as const) {
      await expect(wake.quote(user, id)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
      await expect(wake.pay(user, id)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    }
  });

  it("refuses a cost above 1.5 XLM", async () => {
    await expect(setup({ cost: "20000000" }).wake.quote("me", OPERATION)).rejects.toMatchObject({ code: "FEE_CEILING_EXCEEDED" });
  });

  it("asks an account to pay in XLM, or in USDC at the payment rate when it holds too little XLM", async () => {
    const paid = async (options: Parameters<typeof setup>[0]) => {
      const { wake, prepared } = setup(options);
      await expect(wake.pay("me", OPERATION)).rejects.toMatchObject({ code: "STOPPED_HERE" });
      return { contract: prepared[0]!.contract, atoms: BigInt((prepared[0]!.args[2] as Extract<xdr.ScVal, { type: "scvI128" }>).i128.lo), to: Address.fromScVal(prepared[0]!.args[1]!).toString() };
    };
    expect(await paid({})).toEqual({ contract: XLM.contract, atoms: 1_150_100n, to: ourPayer });
    // USDC goes to who holds a line for it, not to the fee payer.
    expect(await paid({ xlm: 0n, usdc: 10_000_000n })).toEqual({ contract: USDC.contract, atoms: 230_020n, to: usdcTaker });
    await expect(setup({ xlm: 0n, usdc: 0n }).wake.pay("me", OPERATION)).rejects.toMatchObject({ code: "NOT_ENOUGH_FUNDS" });
  });

  it("says how much is missing when neither coin is enough", async () => {
    await expect(setup({ xlm: 150_000n, usdc: 0n }).wake.pay("me", OPERATION)).rejects.toMatchObject({ code: "NOT_ENOUGH_FUNDS", detail: { field: "1000100" } });
    expect(await setup({ xlm: 150_000n }).wake.quote("me", OPERATION)).toMatchObject({ accountStroopsHeld: "150000" });
  });

  it("asks and sends nothing while an earlier try may still land, on any device", async () => {
    const paying = setup({ onItsWay: { paid: true } });
    for (const call of [paying.wake.pay("me", OPERATION), paying.wake.wallet("me", OPERATION)]) await expect(call).rejects.toMatchObject({ code: "WAKE_PENDING" });
    expect(await paying.wake.quote("me", OPERATION)).toMatchObject({ pending: "cd" });
    // The very payment that is on its way may be asked about again: the pipeline looks it up by its hash.
    expect(await paying.wake.submitPayment("me", "s", OPERATION, signature)).toMatchObject({ status: "AWAKE" });
    const unseen = setup({ onItsWay: { found: "NOT_FOUND" } });
    unseen.noted.add("ee");
    await expect(unseen.wake.pay("me", OPERATION)).rejects.toMatchObject({ code: "WAKE_PENDING" });
    await expect(unseen.wake.submitPayment("me", "s", OPERATION, signature)).rejects.toMatchObject({ code: "WAKE_PENDING" });
    expect([unseen.prepared.length, unseen.sponsor.mock.calls.length, unseen.sent.length]).toEqual([0, 0, 0]);
  });

  it("tells a payment the ledger refused from one still unanswered", async () => {
    const answered = (state: string) => setup({ sponsor: async () => ({ state, txHash: "ab" }) }).wake.submitPayment("me", "s", OPERATION, signature);
    expect((await answered("FAILED")).status).toBe("FAILED");
    expect((await answered("UNKNOWN")).status).toBe("PENDING");
  });

  it("charges nothing once the data is awake", async () => {
    const { wake, prepared, sent } = setup({ asleep: false });
    await expect(wake.pay("me", OPERATION)).rejects.toMatchObject({ code: "NOTHING_TO_WAKE" });
    await expect(wake.wallet("me", OPERATION)).rejects.toMatchObject({ code: "NOTHING_TO_WAKE" });
    expect(await wake.submitWallet("me", OPERATION, "AAAA")).toEqual({ status: "AWAKE", txHash: null });
    expect([prepared.length, sent.length]).toEqual([0, 0]);
    const late = setup({ sponsor: async () => { throw new Refusal("NOTHING_TO_WAKE"); } });
    expect(await late.wake.submitPayment("me", "s", OPERATION, signature)).toEqual({ status: "AWAKE", txHash: null });
  });

  it("sends the payment with exactly what it paid for", async () => {
    const { wake, sponsor } = setup();
    expect(await wake.submitPayment("me", "s", OPERATION, signature)).toEqual({ status: "AWAKE", txHash: "ab" });
    expect(sponsor.mock.calls[0]).toMatchObject([{ wake: { keys: KEYS, paidStroops: 900_000n } }]);
  });

  it.each([["no end to its time", 0], ["an end further off than was asked for", 3600]])("refuses a wallet's restore with %s, sending nothing", async (_, seconds) => {
    const { wake, sent, noted } = setup();
    const changed = new TransactionBuilder(new Account(wallet.publicKey(), "1"), { fee: "100", networkPassphrase: PASSPHRASE })
      .addOperation(Operation.restoreFootprint({})).setSorobanData(new SorobanDataBuilder().setReadWrite([key(0), key(1)]).build()).setTimeout(seconds).build();
    changed.sign(wallet);
    await expect(wake.submitWallet("me", OPERATION, changed.toXdr())).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    expect(sent).toEqual([]);
    expect(noted.size).toBe(0);
  });

  it.each([["unused", "1", "FAILED", 0], ["used", "9", "PENDING", 1]])("keeps a restore refused at the door on record only if its sequence number is %s", async (_, sequence, status, kept) => {
    const { wake, noted } = setup({ door: { sequence } });
    const built = TransactionBuilder.fromXdr((await setup().wake.wallet("me", OPERATION)).transaction, PASSPHRASE) as Transaction;
    built.sign(wallet);
    expect((await wake.submitWallet("me", OPERATION, built.toXdr())).status).toBe(status);
    expect(noted.size).toBe(kept);
  }, 20_000);

  it("relays a linked wallet's own restore of these entries, and nothing else", async () => {
    const { wake, sent } = setup();
    const built = await wake.wallet("me", OPERATION);
    const signed = (tx: Transaction) => { tx.sign(wallet); return tx.toXdr(); };
    const restore = (source: string, keys: xdr.LedgerKey[], fee = "100") => new TransactionBuilder(new Account(source, "1"), { fee, networkPassphrase: PASSPHRASE })
      .addOperation(Operation.restoreFootprint({})).setSorobanData(new SorobanDataBuilder().setReadWrite(keys).build()).setTimeout(60).build();
    const refused = [
      "not a transaction",
      built.transaction, // unsigned
      signed(restore(ourPayer, [key(0)])),
      signed(restore(wallet.publicKey(), [key(7)])),
      signed(restore(wallet.publicKey(), [key(0)], "20000000")),
      signed(new TransactionBuilder(new Account(wallet.publicKey(), "1"), { fee: "100", networkPassphrase: PASSPHRASE })
        .addOperation(Operation.bumpSequence({ bumpTo: "9" })).setTimeout(60).build()),
    ];
    for (const transaction of refused) await expect(wake.submitWallet("me", OPERATION, transaction)).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    expect(sent).toEqual([]);
    const answer = await wake.submitWallet("me", OPERATION, signed(TransactionBuilder.fromXdr(built.transaction, PASSPHRASE) as Transaction));
    expect(answer.status).toBe("AWAKE");
    expect(sent).toHaveLength(1);
    // The same signed bytes again are only looked up.
    await wake.submitWallet("me", OPERATION, signed(TransactionBuilder.fromXdr(built.transaction, PASSPHRASE) as Transaction));
    expect(sent).toHaveLength(1);
  });
});
