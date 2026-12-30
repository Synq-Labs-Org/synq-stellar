/** LOCAL_UNIT: lending from the wallet's one-time address and bringing it back, against the test server's doubles. */
import { describe, expect, it } from "vitest";
import { REVIEWED_POOLS } from "../../../../packages/asset-groups/src/reviewed-pools.ts";
import { ApiFailure } from "../../src/lib/api.ts";
import type { PrivateClient } from "../../src/lib/private/client.ts";
import { LENDING } from "../../src/lib/private/pins.ts";
import { World } from "./world.ts";

const ONE = 10_000_000n;
const action = (client: PrivateClient, slot: string) => client.snapshot().actions[slot]!;
const turns = async (client: PrivateClient) => { for (let i = 0; i < 3; i++) await client.tick(); };

describe("lending from a one-time address", () => {
  it("pins the reviewed pool and its code", () => {
    // The first of the list is the one lending from a one-time address goes to; the others are for group vaults.
    expect([REVIEWED_POOLS[0]!.pool, REVIEWED_POOLS[0]!.codeHash]).toEqual([LENDING.pool, LENDING.codeHash]);
  });

  async function lent() {
    const w = new World();
    const client = await w.funded();
    await client.lend(10n * ONE);
    await turns(client);
    expect(action(client, "lendIn")).toMatchObject({ step: "DONE" });
    return { w, client };
  }

  it("lends, reads what it is worth, brings all of it back and closes the address", async () => {
    const { w, client } = await lent();
    await client.readLending();
    const value = client.snapshot().lending!;
    expect(value).toMatchObject({ worth: 10n * ONE, rate: null, idle: 0n });
    await client.lendBack();
    await turns(client);
    expect(action(client, "lendOut")).toMatchObject({ step: "DONE", amount: 10n * ONE });
    expect([w.lent.get(value.address), w.balances.has(value.address), w.count("privateAddressCall")]).toEqual([0n, false, 3]);
    await client.sync();
    expect(client.snapshot().balances[0]!.available).toBe(100n * ONE);
    // Out and back, each once: what came back is not also listed as money put in.
    expect(client.snapshot().history.filter((h) => h.amount === 10n * ONE).map((h) => h.type)).toEqual(["LENT_BACK", "LENT"]);
  });

  it("asks about a lost answer with the same signed call and lends once", async () => {
    const w = new World();
    const client = await w.funded();
    const send = w.handlers.privateAddressCall!;
    const bodies: unknown[] = [];
    w.handlers.privateAddressCall = async (options) => {
      bodies.push(options.body);
      w.handlers.privateAddressCall = (again) => { bodies.push(again.body); return send(again); };
      throw new ApiFailure("NETWORK");
    };
    await client.lend(10n * ONE);
    expect(action(client, "lendIn")).toMatchObject({ step: "LENDING", error: { code: "OFFLINE" } });
    const reloaded = w.client();
    await reloaded.init();
    await turns(reloaded);
    expect(action(reloaded, "lendIn").step).toBe("DONE");
    expect(bodies[1]).toEqual(bodies[0]);
    expect([w.count("privateAddressCallPrepare"), [...w.lent.values()]]).toEqual([1, [10n * ONE]]);
  });

  it("gives an unanswered call up only once its signature can no longer be applied", async () => {
    const w = new World();
    const client = await w.funded();
    w.handlers.privateAddressCall = () => { throw new ApiFailure("NETWORK"); };
    await client.lend(10n * ONE);
    await turns(client);
    expect(action(client, "lendIn").step).toBe("LENDING");
    w.ledger += 61;
    await turns(client);
    expect(action(client, "lendIn")).toMatchObject({ step: "FAILED", error: { code: "EXPIRED" } });
  });

  it("says so when the pool cannot pay, and the money stays lent", async () => {
    const { w, client } = await lent();
    w.handlers.privateAddressCallPrepare = () => { throw new ApiFailure("PAYMENT_REFUSED", 409); };
    await client.lendBack();
    await turns(client);
    expect(action(client, "lendOut")).toMatchObject({ step: "FAILED", error: { code: "LENDING_CANNOT_PAY_NOW" } });
    expect([...w.lent.values()]).toEqual([10n * ONE]);
  });
});
