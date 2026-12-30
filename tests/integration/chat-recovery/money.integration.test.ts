/**
 * Money cards: one per fact read from a chain, none before it. The deposit credit runs the real funding pipeline against
 * the fixture chain; the other states are written the way the funding and redemption workers write them. LOCAL_UNIT.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call } from "../../../apps/api/test/support.ts";
import { fundingCardSchema, redeemCardSchema, sharesCardSchema, type ChatEvent } from "../../../packages/schemas/src/index.ts";
import { createPipeline } from "../../../packages/chain-stellar/src/index.ts";
import { createFunding, createStellarPort } from "../../../packages/funding/src/index.ts";
import { createExecutionStore, GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { recordDeposits } from "../../../workers/workflow/src/dispatch.ts";
import { openStream } from "../tenancy/client.ts";
import { createWorld, type World } from "../tenancy/world.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w.close(); });

const cards = async (...kinds: ChatEvent["kind"][]): Promise<ChatEvent[]> =>
  ((await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}/events?limit=500`)).json().events as ChatEvent[]).filter((e) => kinds.includes(e.kind));
const states = async (kind: ChatEvent["kind"]) => (await cards(kind)).map((e) => (e.payload as { state: string }).state);

function funding() {
  const client = w.chain.client();
  const refuse = async (): Promise<never> => { throw new Error("nothing is signed here"); };
  const pipeline = createPipeline({ client, store: createExecutionStore(w.pool), envelopeSigner: { publicKey: w.worker.source.publicKey(), signEnvelope: refuse } });
  return createFunding(w.pool, {
    stellar: createStellarPort({ client, pipeline, source: w.worker.source.publicKey(), maxFeeStroops: 0n, db: w.pool }),
    source: { receipt: async () => null } as never, attestations: { poll: refuse } as never, route: async () => ({ enabled: true, failures: [] }) as never,
    receiverWasmHash: GROUP_WASM_PINS["deposit-receiver"], now: () => Math.floor(Date.now() / 1000),
  });
}

describe("deposit cards", () => {
  it("announce a credit once, however often the chain is looked at", async () => {
    expect(await cards("SHARES_CREDITED")).toEqual([]);
    const pipeline = funding();
    await pipeline.markReady(w.native);
    await recordDeposits(w.pool, pipeline);
    await Promise.all(Array.from({ length: 4 }, () => pipeline.confirmCredit(w.native)));
    await pipeline.confirmCredit(w.native);
    await w.pool.query("UPDATE deposit_intents SET updated_at = now()");
    const [card, ...rest] = await cards("SHARES_CREDITED");
    expect(rest).toEqual([]);
    expect(sharesCardSchema.parse(card!.payload)).toMatchObject({ intentId: w.native, memberId: w.alice.id, amountAtoms: "10000000000" });
  });

  it("say nothing about money until a chain has shown it", async () => {
    const set = (state: string) => w.pool.query("UPDATE deposit_intents SET state = $2 WHERE id = $1", [w.cctp, state]);
    for (const state of ["SOURCE_SUBMITTED", "ATTESTING", "ATTESTED", "DEST_SUBMITTED"]) await set(state);
    expect(await cards("FUNDING_STATE")).toEqual([]);
    for (const state of ["SOURCE_CONFIRMED", "SOURCE_CONFIRMED", "DEST_CONFIRMED", "DEST_CONFIRMED"]) await set(state);
    // A state seen again after a restart moved it back and forth is still one card.
    await set("SOURCE_CONFIRMED");
    expect(await states("FUNDING_STATE")).toEqual(["SOURCE_CONFIRMED", "DEST_CONFIRMED"]);
    for (const card of await cards("FUNDING_STATE")) fundingCardSchema.parse(card.payload);
  });
});

describe("withdrawal cards", () => {
  const write = (set: string, values: unknown[] = []) => w.pool.query(`UPDATE redemption_requests SET ${set}, updated_at = now() WHERE request_id = 1`, values);

  it("announce the request, money set aside and the payment, each once", async () => {
    expect(await states("REDEEM_STATE")).toEqual(["REQUESTED"]);
    // A second pass of the worker, with a new reason and estimate, is not news.
    await write("reason = 'POOL_ILLIQUID', estimated_atoms = 900");
    await write("reason = 'MEMBER_SIGNATURE_NEEDED', estimated_atoms = 901");
    expect(await states("REDEEM_STATE")).toEqual(["REQUESTED"]);
    await write("earmarked = 500");
    await write("earmarked = 500");
    await write("earmarked = 0");
    await write("earmarked = 500");
    expect(await states("REDEEM_STATE")).toEqual(["REQUESTED", "SET_ASIDE"]);
    await write("state = 'PAID', payout_atoms = 900, closing_tx = $1", ["ab".repeat(32)]);
    await write("state = 'PAID'");
    const all = await cards("REDEEM_STATE");
    expect(all.map((e) => redeemCardSchema.parse(e.payload))).toMatchObject([
      { state: "REQUESTED" }, { state: "SET_ASIDE", amountAtoms: "500" }, { state: "PAID", amountAtoms: "900", txHash: "ab".repeat(32), memberId: w.alice.id },
    ]);
    const seqs = (await cards("REDEEM_STATE", "FUNDING_STATE", "SHARES_CREDITED")).map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("come back in the same order, each once, to a member who reloads or reconnects", async () => {
    const stored = ((await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}/events?limit=500`)).json().events as ChatEvent[]);
    expect(stored.map((e) => e.seq)).toEqual(stored.map((_, i) => String(i + 1)));
    for (const after of [undefined, "0", stored.at(-4)!.seq]) {
      const stream = await openStream(w.base, w.alice, w.groupId, after);
      await stream.until(() => stream.seqs().includes(stored.length));
      stream.close();
      expect(stream.seqs()).toEqual(stored.map((e) => Number(e.seq)).filter((n) => n > Number(after ?? 0)));
    }
    for (const kind of ["SHARES_CREDITED", "FUNDING_STATE", "REDEEM_STATE"] as const) {
      const facts = stored.filter((e) => e.kind === kind).map((e) => JSON.stringify(e.payload));
      expect(facts.length).toBeGreaterThan(0);
      expect(new Set(facts).size).toBe(facts.length);
    }
  });

  it("are not shown to another group", async () => {
    const other = (await call(w.app, w.carol, "GET", `/v1/groups/${w.groupB}/events?limit=500`)).json().events as ChatEvent[];
    expect(other.filter((e) => ["REDEEM_STATE", "FUNDING_STATE", "SHARES_CREDITED"].includes(e.kind))).toEqual([]);
  });
});
