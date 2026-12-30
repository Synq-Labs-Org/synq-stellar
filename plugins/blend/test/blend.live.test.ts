// TESTNET_READ: simulations and ledger entry reads against public testnet. No key, no transaction. This is not
// evidence for any vault case (supply, withdraw or debt transactions).
import { contract, rpc } from "@stellar/stellar-sdk";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { expect, it } from "vitest";
import {
  BLEND_POOL, CIRCLE_USDC, XLM, buildBorrow, buildSupply, positionView, probeBlend, readSnapshot, reserveView,
} from "../src/index.ts";

const RPC = "https://soroban-testnet.stellar.org";
const client = createChainClient({ rpcUrl: RPC });
/** The preflight spike's contract; its positions were all closed. */
const SPIKE_VAULT = "CCBVDCF4UNZEG3BKMVX27NZQWPVQHGU4N7SVQWHOV3UXFLGXKBVHLAWT";

it("pinned identity matches testnet", { timeout: 60_000 }, async () => {
  expect(await probeBlend(client)).toMatchObject({ status: "ENABLED", reasons: [] });
});

it("the pool's published ABI matches the requests the vault builds", { timeout: 60_000 }, async () => {
  const wasm = await new rpc.Server(RPC).getContractWasmByContractId(BLEND_POOL.address);
  const spec = contract.Spec.fromWasm(Buffer.from(wasm));
  expect(spec.getFunc("submit").inputs.map((i) => i.name.toString())).toEqual(["from", "spender", "to", "requests"]);
  const request = spec.findEntry("Request").value as { fields: { name: { toString(): string } }[] };
  expect(request.fields.map((f) => f.name.toString())).toEqual(["address", "amount", "request_type"]);
  for (const fn of ["get_reserve", "get_positions", "get_config", "get_reserve_emissions", "get_reserve_list", "get_admin"]) {
    expect(() => spec.getFunc(fn)).not.toThrow();
  }
});

it("reads reserves, rates, liquidity and a position, and builds without sending", { timeout: 90_000 }, async () => {
  const observed = await readSnapshot(client, SPIKE_VAULT);
  const snapshot = observed.value;
  const usdc = reserveView(snapshot, CIRCLE_USDC);
  const position = positionView(snapshot, 86_400n);
  console.log(JSON.stringify({ ledger: observed.ledger, at: observed.observedAt, usdc, health: position.health,
    prices: snapshot.reserves.map((r) => r.price && { price: r.price.atoms, age: r.ledgerTime - r.price.feedTime }),
    emissions: snapshot.reserves.map((r) => [r.supplyEmissionTime, r.debtEmissionTime]) },
  (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  expect(observed.evidenceHash).toMatch(/^[0-9a-f]{64}$/);
  expect(usdc.supplied).toBeGreaterThan(usdc.borrowed);
  expect(usdc.availableLiquidity).toBeLessThanOrEqual(usdc.supplied - usdc.borrowed);
  expect(usdc.rates.borrow.rateWad).toBeGreaterThan(usdc.rates.supply.rateWad);
  expect(usdc.trust.caveat).toBe("testnet pool with operator-set prices");
  expect(reserveView(snapshot, XLM).supplied).toBeGreaterThan(0n);

  const ctx = { snapshot, now: snapshot.ledgerTime, lastWriteLedger: null };
  expect(buildSupply(ctx, { asset: CIRCLE_USDC, amount: 10_000_000n, idle: 10_000_000n }))
    .toMatchObject({ action: "SUPPLY", amount: 10_000_000n });
  expect(() => buildBorrow(ctx, { asset: CIRCLE_USDC, amount: 10_000_000n, debtPolicy: null })).toThrow("BORROW_DENIED");
});
