/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles answer in whatever shape a test asks for */
import { describe, expect, it } from "vitest";
import { askPaymentId, openAsk, sealAsk } from "../../../../packages/private-wallet/src/requests.ts";
import { checkProof, proofCode } from "../../../../packages/private-wallet/src/proof.ts";
import { buildPayment } from "../../../../packages/private-wallet/src/spend.ts";
import { ApiFailure } from "../../src/lib/api.ts";
import { checkPaymentProof, proofLink, proofText, takeProof } from "../../src/lib/payment-proof.ts";
import { FRIEND, ME, PASSPHRASE, POOL, World, XLM } from "./world.ts";

const ONE = 10_000_000n;
const PART = "66666666-6666-4666-8666-666666666666";
const BILL = "77777777-7777-4777-8777-777777777777";
const place = (requesterId: string, payerId: string, partId = PART) => ({ passphrase: PASSPHRASE, partId, requesterId, payerId });

/** The friend asks me; the server holds the claim as the real one does. */
async function asked(w: World, amount = 25n * ONE) {
  const part: any = { id: PART, personId: ME, state: "waiting", sealed: null, requestId: null, mine: true };
  let claim: string | null = null;
  w.handlers.claimPrivatePart = ({ body }) => {
    if (part.state === "paid") throw new ApiFailure("REQUEST_NOT_OPEN", 409);
    if (claim && claim !== body.claim) throw new ApiFailure("REQUEST_PAYING", 409);
    claim = body.claim;
    part.state = "paying";
    return {};
  };
  w.handlers.sentPrivatePart = () => { part.state = "sent"; return {}; };
  return {
    part,
    async bill(mine: { viewPublic: Uint8Array }) {
      part.sealed = sealAsk({ asset: XLM, amount, title: "Dinner" }, place(FRIEND, ME), w.friend.wallet.secrets.viewSecret(), mine.viewPublic);
      return { id: BILL, creatorId: FRIEND, private: true, parts: [part] } as any;
    },
  };
}

/** My receiving key, as the friend would hold it. */
const myKey = async (w: World) => {
  let key: any;
  w.meddle.set("putPrivateReceivingKey", (answer) => { key = { viewPublic: Buffer.from(answer.viewPublic, "hex"), owner: answer.owner }; return answer; });
  return () => key;
};

async function funded(w: World) {
  const read = await myKey(w);
  const client = await w.funded();
  await client.publishKey();
  return { client, key: read() };
}

describe("paying a private request", () => {
  it("pays what was sealed, once, with no passkey, and marks the ledger with the request", async () => {
    const w = new World();
    const request = await asked(w);
    const { client, key } = await funded(w);
    const bill = await request.bill(key);
    const signs = w.signs;
    await client.payRequest({ billId: BILL, partId: PART, bill } as any).catch(() => {});
    w.handlers.bill = () => bill;
    await client.payRequest({ billId: BILL, partId: PART });
    expect(w.signs).toBe(signs);
    expect(client.snapshot().actions.pay).toMatchObject({ step: "DONE", amount: 25n * ONE, personId: FRIEND });
    expect(request.part.state).toBe("sent");
    await w.friend.sync();
    expect(w.friend.total(XLM)).toBe(25n * ONE);
    const notes = w.friend.state.notes.filter((n) => n.paymentId === Buffer.from(askPaymentId(PART)).toString("hex"));
    expect(notes).toHaveLength(1);

    // Again, as if the server still called it open: the ledger shows it paid and nothing is sent.
    const relays = w.count("privateRelay");
    request.part.state = "waiting";
    await client.dismiss("pay");
    await client.payRequest({ billId: BILL, partId: PART });
    expect(client.snapshot().actions.pay?.error?.code).toBe("ALREADY_PAID");
    expect(w.count("privateRelay")).toBe(relays);

    // A proof of it, checked against the pool.
    const [line] = client.snapshot().history.filter((h) => h.type === "SENT");
    expect(await client.canProve(line!.id)).toBe(true);
    const proof = (await client.proveOne({ entryId: line!.id, reader: "Sam", other: "Maya" }))!;
    const ports = { prover: w.pool.prover, chain: w.chain, pool: POOL };
    const code = proofCode(proof);
    const link = proofLink(code, "https://app.test", "/");
    expect(link.startsWith("https://app.test/#/proof/syncproof1.")).toBe(true);
    expect(proofText(link)).toBe(code);
    expect((await checkPaymentProof(link, ports)).status).toBe("ON_LEDGER");
    expect((await checkProof(JSON.stringify({ ...proof, amount: "1" }), {
      prover: w.pool.prover, network: PASSPHRASE, pool: POOL, ledger: w.chain.pool(POOL),
    })).status).toBe("NOT_ON_LEDGER");
    expect((await checkPaymentProof("hello", ports)).status).toBe("NOT_A_PROOF");
    await expect(checkPaymentProof(link, { ...ports, chain: { pool: () => { throw new Error("offline"); } } })).rejects.toThrow();

    const out = (await client.exportHistory(() => "=Maya"))!;
    expect(out.csv).toContain("cannot show that no line is missing");
    expect(out.csv).toContain("'=Maya");
    expect(JSON.parse(out.json).lines.some((l: any) => l.opening === proof.rho)).toBe(true);
  });

  it("refuses a second device while the first holds it, and words it cannot open", async () => {
    const w = new World();
    const request = await asked(w);
    const { client, key } = await funded(w);
    const bill = await request.bill(key);
    w.handlers.bill = () => bill;
    // Another device's claim.
    w.handlers.claimPrivatePart!({ params: { id: PART }, body: { claim: "88888888-8888-4888-8888-888888888888" } });
    const relays = w.count("privateRelay");
    await client.payRequest({ billId: BILL, partId: PART });
    expect(client.snapshot().actions.pay?.step).toBe("FAILED");
    expect(w.count("privateRelay")).toBe(relays);

    // Sealed for another part: it does not open here.
    const moved = { ...bill, parts: [{ ...request.part, id: "99999999-9999-4999-8999-999999999999" }] };
    w.handlers.bill = () => moved;
    expect(await client.openRequest(moved, moved.parts[0].id)).toBeNull();
  });
});

describe("asking privately", () => {
  it("sends the server only sealed words, and calls it paid only when the money is here", async () => {
    const w = new World();
    const { client, key } = await funded(w);
    let sent: any;
    w.handlers.createBill = ({ body }) => { sent = body; return { id: BILL, creatorId: ME, private: true, parts: [] }; };
    await client.askPrivately({ context: { kind: "direct", personId: FRIEND }, title: "Secret dinner", parts: [{ personId: FRIEND, asset: 1, amount: 12n * ONE }] });
    expect(JSON.stringify(sent)).not.toContain("Secret");
    expect(JSON.stringify(sent)).not.toContain(String(12n * ONE));
    const partId = sent.parts[0].id as string;
    const opened = openAsk(sent.parts[0].sealed, place(ME, FRIEND, partId), w.friend.wallet.secrets.viewSecret(), key.viewPublic);
    expect(opened).toMatchObject({ asset: 1, amount: 12n * ONE, title: "Secret dinner" });

    const bill = { id: BILL, creatorId: ME, private: true, parts: [{ id: partId, personId: FRIEND, state: "sent", sealed: sent.parts[0].sealed }] } as any;
    let told = 0;
    w.handlers.privatePartReceived = () => { told++; return {}; };
    expect((await client.findArrivals([bill]))?.received).toEqual([]);

    const friendPays = async (amount: bigint) => {
      await w.friend.payIn(1, amount);
      await w.friend.sync();
      const built = await buildPayment(w.friend.wallet, w.friend.state, {
        to: key, asset: 1, amount, inputs: [w.friend.state.notes.find((n) => !n.spent && n.amount === amount)!], deadline: w.friend.deadline, paymentId: askPaymentId(partId),
      });
      w.friend.mark(built);
      await w.pool.transact(built.spend);
    };
    // Too little with the right mark is not payment.
    await friendPays(1n * ONE);
    await client.sync();
    expect(await client.findArrivals([bill])).toEqual({ received: [], wrong: [partId], twice: [] });
    expect(told).toBe(0);
  });
});

describe("one private request paid twice, both landed", () => {
  it("leaves both payments spendable by the one who asked, and says so to the server", async () => {
    const w = new World();
    const { client, key } = await funded(w);
    await client.takeOut({ asset: 1, amount: 100n * ONE });
    let sent: any;
    w.handlers.createBill = ({ body }) => { sent = body; return { id: BILL, creatorId: ME, private: true, parts: [] }; };
    await client.askPrivately({ context: { kind: "direct", personId: FRIEND }, title: "Rent", parts: [{ personId: FRIEND, asset: 1, amount: 7n * ONE }] });
    const partId = sent.parts[0].id as string;
    const part: any = { id: partId, personId: FRIEND, state: "sent", sealed: sent.parts[0].sealed };
    const told: unknown[] = [];
    w.handlers.privatePartReceived = ({ body }) => { told.push(body); part.state = body.twice ? "attention" : "paid"; return {}; };

    const friendPays = async () => {
      await w.friend.payIn(1, 7n * ONE);
      await w.friend.sync();
      const built = await buildPayment(w.friend.wallet, w.friend.state, {
        to: key, asset: 1, amount: 7n * ONE, inputs: [w.friend.state.notes.find((n) => !n.spent && n.amount === 7n * ONE)!],
        deadline: w.friend.deadline, paymentId: askPaymentId(partId),
      });
      w.friend.mark(built);
      await w.pool.transact(built.spend);
    };
    const bill = () => ({ id: BILL, creatorId: ME, private: true, parts: [part] }) as any;
    await friendPays();
    await client.sync();
    expect((await client.findArrivals([bill()]))?.received).toEqual([partId]);
    await friendPays();
    await client.sync();
    expect((await client.findArrivals([bill()]))?.twice).toEqual([partId]);
    expect(told).toEqual([{ twice: false }, { twice: true }]);
    expect(part.state).toBe("attention");
    // The two notes are the same but for their place in the pool, and each can be spent.
    const before = client.snapshot().balances[0]!.available!;
    expect(before).toBe(14n * ONE);
    await client.takeOut({ asset: 1, amount: 14n * ONE });
    expect(client.snapshot().actions.takeOut).toMatchObject({ step: "DONE" });
    await client.sync();
    expect(client.snapshot().balances[0]!.available).toBe(0n);
  });
});

describe("a proof link", () => {
  it("is taken out of the address bar", () => {
    let replaced = "";
    expect(takeProof({ hash: "#/proof/syncproof1.abc", pathname: "/", search: "" }, { replaceState: (_a: any, _b: any, url: any) => { replaced = url; } })).toBe("syncproof1.abc");
    expect(replaced).toBe("/#/proof");
  });
});
