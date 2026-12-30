/**
 * The live check's walk (scripts/live/asset-groups-server.ts) against the fixture chain and a throwaway database.
 * LOCAL_UNIT: nothing is sent to any network and no contract code runs; it shows only that the script drives the
 * routes in an order the server accepts and that a rerun repeats nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { createAssetKeeper, PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { cappedSigner, emptyState, serve, settle, walk, type Live } from "../../../scripts/live/asset-groups-server.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { sponsorSigner } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { USDC, XLM } from "../../../packages/registry/src/index.ts";
import { chainReads, findGroup } from "../../../packages/asset-groups/src/index.ts";
import { readContractIdentity } from "../../../packages/chain-stellar/src/index.ts";
import { GROUP_WASM_PINS } from "../../../packages/ledger/src/index.ts";
import { Refusal } from "../../../packages/domain/src/index.ts";
import { STELLAR } from "../../../plugins/cctp/src/index.ts";
import type { MarketReader } from "../src/market.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";
import { GroupChain } from "../../../tests/integration/wiring/group-chain.ts";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};
// The group of the earlier kind is answered by the fixture its own tests use.
const chain = new AssetChain().over(new GroupChain());
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
const POOL = fixtureContract("asset-pool");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const poll = { attempts: 2, intervalMs: 1 };
let db: Awaited<ReturnType<typeof createDatabase>>;
let app: Awaited<ReturnType<typeof serve>>;
let deps: Parameters<typeof serve>[0];

beforeAll(async () => {
  db = await createDatabase();
  deps = {
    pool: db.pool, client: chain.client(), sponsor: sponsorSigner, agent: Keypair.random().publicKey(), poll,
    options: { enabled: true, pins: PINS, oracle, reviewedPools: reviewedAs(POOL) },
    market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: STELLAR.usdc }] } as unknown as MarketReader,
  };
  app = await serve(deps);
});
afterAll(async () => {
  await app?.close();
  await db?.drop();
});

describe("the live check's walk", () => {
  it("shows each row, and a second run sends nothing", async () => {
    const state = emptyState();
    const funded: string[] = [];
    const lines: string[] = [];
    const keeper = createAssetKeeper({
      pool: db.pool, client: chain.client(), signer: keypairEnvelopeSigner(Keypair.random()), maxFeeStroops: 10_000_000n, poll, retryAfterSeconds: 0,
    });
    const live: Live = {
      http: app.http, state, save: () => {}, sleep: async () => {}, log: (line) => lines.push(line),
      fund: async (label, token, to, atoms) => {
        if (funded.includes(label)) return;
        funded.push(label);
        chain.move(token, to, atoms);
      },
      tick: () => keeper.tickAll(), pool: POOL,
      balance: async (token, holder) => chain.balanceOf(token, holder),
      // The fixture runs no contract: it answers from what it recorded of the revocation.
      agentAllowed: async (authority) => !chain.find(authority)!.active!.revoked,
      agentOutcome: async () => "STOPPED",
      codeHash: async (contract) => (await readContractIdentity(chain.client(), contract)).wasmHash,
      misrecorded: () => serve({ ...deps, pins: { ...GROUP_WASM_PINS, vault: "11".repeat(32) } }),
      checkRecorded: async (groupId, vaultWasm) => {
        const group = (await findGroup(db.pool, groupId))!;
        return chainReads.verifyCode(chain.client(), vaultWasm ? { ...group, hashes: { ...group.hashes, vault: vaultWasm } } : group)
          .then(() => null, (error: unknown) => { if (error instanceof Refusal) return error.code; throw error; });
      },
    };
    const tokens = { usdc: USDC.contract, xlm: XLM.contract };
    await walk(live, tokens);
    expect(Object.keys(state.rows).sort()).toEqual(["P24-T01", "P24-T02", "P24-T03", "P24-T05", "P25-T04", "P25-T05", "thrown-away"]);
    expect(state.done["account:passkey:removed"]).toMatch(/^[0-9a-f]{64}$/);
    // One pause of rules in force and one proposal thrown away, which is the same call on the ledger.
    expect(chain.calls.filter((c) => c.fn === "revoke_agent")).toHaveLength(1);
    expect(chain.calls.filter((c) => c.fn === "pause")).toHaveLength(2);
    expect(Object.values(state.done).every((hash) => /^[0-9a-f]{64}$/.test(hash))).toBe(true);
    const sent = chain.sent.length;
    await settle(db.pool, chain.client(), sponsorSigner);
    await walk(live, tokens);
    expect(chain.sent.length).toBe(sent);
  });

  it("signs nothing past the fee ceiling", async () => {
    const state = emptyState();
    const source = Keypair.random();
    const tx = new TransactionBuilder({ accountId: () => source.publicKey(), sequenceNumber: () => "1", incrementSequenceNumber: () => {} } as never,
      { fee: "600", networkPassphrase: Networks.TESTNET }).setTimeout(60).addOperation(Operation.bumpSequence({ bumpTo: "2" })).build();
    const signer = cappedSigner(keypairEnvelopeSigner(source), state, () => {}, 1000n);
    await signer.signEnvelope(tx.toXdr(), Networks.TESTNET);
    await expect(signer.signEnvelope(tx.toXdr(), Networks.TESTNET)).rejects.toThrow("ceiling");
    expect(state.committed).toBe("600");
  });
});
