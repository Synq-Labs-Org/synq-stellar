/** LOCAL_UNIT. Reading less and waiting less: nothing is kept after it is answered, and nothing fails quietly. */
import { describe, expect, it, vi } from "vitest";
import { createPipeline, frugal, gate, keypairAuthSigner, keypairEnvelopeSigner, lightLedger, outcome, together, type ActionRequest, type RpcPort } from "../src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, memoryStore } from "./fixtures.ts";

const later = <T>(value: T, ms = 5) => new Promise<T>((done) => setTimeout(() => done(value), ms));
const failing = (message: string, ms = 5) => new Promise<never>((_, fail) => setTimeout(() => fail(new Error(message)), ms));

describe("reads made at once", () => {
  it("answers in the order asked, and reports the failure that asking one after another would have met first", async () => {
    expect(await together([later(1, 10), later("two", 1)])).toEqual([1, "two"]);
    await expect(together([later(1), failing("second", 20), failing("third", 1)])).rejects.toThrow("second");
    await expect(together([failing("first", 20), failing("second", 1)])).rejects.toThrow("first");
  });

  it("waits for every read before it fails, so none is left running or unhandled", async () => {
    const done: string[] = [];
    await expect(together([failing("x", 1), later("y", 20).then((v) => { done.push(v); return v; })])).rejects.toThrow("x");
    expect(done).toEqual(["y"]);
  });

  it("holds an outcome until it is asked for", async () => {
    const [good, bad] = await Promise.all([outcome(later(3)), outcome(failing("no"))]);
    expect(good()).toBe(3);
    expect(() => bad()).toThrow("no");
  });
});

describe("one action's view of a node", () => {
  const node = () => {
    const state = { calls: 0, busy: 0, most: 0, fail: false };
    const read = async (value: unknown) => {
      state.calls++;
      state.most = Math.max(state.most, ++state.busy);
      try {
        return await (state.fail ? failing("down") : later(value));
      } finally {
        state.busy--;
      }
    };
    return { state, server: { getNetwork: () => read("net"), simulateTransaction: (tx: string) => read(tx), sendTransaction: (tx: string) => read(tx) } };
  };

  it("keeps at most the limit in flight, also across two views that share a gate", async () => {
    const { state, server } = node();
    const slot = gate(3);
    const [a, b] = [frugal(server, slot), frugal(server, slot)];
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).simulateTransaction(`t${i}`)));
    expect([state.calls, state.most]).toEqual([10, 3]);
  });

  it("asks identical reads in flight once, and asks again once answered: nothing is cached", async () => {
    const { state, server } = node();
    const view = frugal(server);
    expect(await Promise.all([view.getNetwork(), view.getNetwork(), view.simulateTransaction("a"), view.simulateTransaction("b")])).toEqual(["net", "net", "a", "b"]);
    expect(state.calls).toBe(3);
    await view.getNetwork();
    expect(state.calls).toBe(4);
  });

  it("gives two reads that differ only inside an object argument their own answers", async () => {
    let calls = 0;
    const view = frugal({ simulateTransaction: async (request: object) => { calls++; return later(JSON.stringify(request)); } });
    const answers = await Promise.all([
      view.simulateTransaction({ pool: { id: "a" }, keys: [1] }), view.simulateTransaction({ pool: { id: "b" }, keys: [1] }),
      view.simulateTransaction({ keys: [1], pool: { id: "a" } }),
    ]);
    // The third is the first with its names in another order: the same question, asked once.
    expect([answers, calls]).toEqual([[answers[0], '{"pool":{"id":"b"},"keys":[1]}', answers[0]], 2]);
    // An argument whose content cannot be told is never shared.
    class Opaque { id: string; constructor(id: string) { this.id = id; } }
    await Promise.all([view.simulateTransaction(new Opaque("a")), view.simulateTransaction(new Opaque("a"))]);
    expect(calls).toBe(4);
  });

  it("gives a failure to everyone waiting on it, frees its place and asks afresh next time; sending is never shared", async () => {
    const { state, server } = node();
    const view = frugal(server, gate(1));
    state.fail = true;
    const results = await Promise.allSettled([view.getNetwork(), view.getNetwork()]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    state.fail = false;
    expect(await view.getNetwork()).toBe("net");
    await Promise.all([view.sendTransaction("s"), view.sendTransaction("s")]);
    expect(state.calls).toBe(4);
  });
});

describe("the latest ledger without its metadata", () => {
  const port = (health: unknown) => {
    const asked: string[] = [];
    const server = {
      getHealth: async () => { asked.push("health"); if (health instanceof Error) throw health; return health; },
      getLatestLedger: async () => { asked.push("latest"); return { sequence: 7, closeTime: "70", id: "x" }; },
    } as unknown as RpcPort;
    return { asked, view: lightLedger(server) };
  };

  it("takes the number and close time the node gives with its health", async () => {
    const { asked, view } = port({ status: "healthy", latestLedger: 9, latestLedgerCloseTime: "90" });
    expect(await view.getLatestLedger()).toEqual({ sequence: 9, closeTime: "90" });
    expect(await view.getLatestLedger()).toEqual({ sequence: 9, closeTime: "90" });
    // Asked each time.
    expect(asked).toEqual(["health", "health"]);
  });

  it.each([
    ["no close time", { status: "healthy", latestLedger: 9 }],
    ["not healthy", { status: "unhealthy", latestLedger: 9, latestLedgerCloseTime: "90" }],
    ["nonsense", { status: "healthy", latestLedger: "many", latestLedgerCloseTime: "90" }],
  ])("asks the long way where the health answer has %s", async (_what, health) => {
    const { asked, view } = port(health);
    expect(await view.getLatestLedger()).toMatchObject({ sequence: 7, closeTime: "70" });
    expect(asked).toEqual(["health", "latest"]);
  });

  it("asks the long way where the node answers its health with a JSON-RPC error, as an unhealthy one does", async () => {
    const asked: string[] = [];
    const view = lightLedger({
      getHealth: async () => { asked.push("health"); throw { code: -32603, message: "latency since last known ledger closed is too high" }; },
      getLatestLedger: async () => { asked.push("latest"); return { sequence: 7, closeTime: "70", id: "x" }; },
    } as unknown as RpcPort);
    expect(await view.getLatestLedger()).toMatchObject({ sequence: 7, closeTime: "70" });
    expect(asked).toEqual(["health", "latest"]);
  });

  it("fails where the node cannot be reached", async () => {
    await expect(port(new Error("429")).view.getLatestLedger()).rejects.toThrow("429");
  });
});

describe("waiting after sending", () => {
  async function looks(lookup: () => Promise<unknown>) {
    const s = depositScenario();
    const rpc = new FixtureRpc();
    rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
    let asked = 0;
    const server = { ...rpc.asPort(), getTransaction: async () => { asked++; return lookup(); } } as unknown as RpcPort;
    const pipeline = createPipeline({
      client: { ...rpc.client(), rpc: async () => server }, store: memoryStore(), envelopeSigner: keypairEnvelopeSigner(s.source),
      authSigners: [{ address: s.member.publicKey(), signAuthEntry: keypairAuthSigner(s.member).signAuthEntry }],
      poll: { attempts: 4, intervalMs: 1000 },
    });
    const request: ActionRequest = {
      actionKey: "a", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
      auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
    };
    vi.useFakeTimers();
    try {
      const running = pipeline.run(request);
      const started = Date.now();
      await vi.runAllTimersAsync();
      const record = await running;
      return { record, asked, waited: Date.now() - started };
    } finally {
      vi.useRealTimers();
    }
  }

  it("looks twice a second, for no less and no more time than the attempts it was given", async () => {
    const { record, asked, waited } = await looks(async () => ({ status: "NOT_FOUND" }));
    expect(record).toMatchObject({ state: "UNKNOWN", denialCode: "POLL_TIMEOUT" });
    expect([asked, waited]).toEqual([8, 4000]);
  });

  it("gives a node that fails or says to slow down the whole interval, out of the same patience", async () => {
    const { record, asked, waited } = await looks(async () => { throw new Error("429"); });
    expect(record).toMatchObject({ state: "UNKNOWN", denialCode: "POLL_TIMEOUT" });
    expect([asked, waited]).toEqual([4, 4000]);
  });
});
