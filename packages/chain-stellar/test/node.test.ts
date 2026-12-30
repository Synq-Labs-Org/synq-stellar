/** LOCAL_UNIT. A read the node did not answer: asked once more if that can help, and marked. Nothing signed is repeated. */
import { describe, expect, it } from "vitest";
import { asOneAction, createChainClient, steady, transient, unanswered, type RpcPort } from "../src/index.ts";

const busy = () => ({ code: -32004, message: "preflight queue full; retry later" });
const unsignedTx = { signatures: [], operations: [{ auth: [] }] };

/** A node that throws what it is given, in turn, and then answers. */
function node(...failures: unknown[]) {
  const asked: string[] = [];
  const answer = (method: string) => async () => {
    asked.push(method);
    if (failures.length) throw failures.shift();
    return { passphrase: "Test SDF Network ; September 2015", method };
  };
  const methods = ["getNetwork", "getAccount", "getHealth", "getLatestLedger", "getLedgerEntries", "getContractData", "simulateTransaction", "getTransaction", "getEvents", "sendTransaction"];
  const server = Object.fromEntries(methods.map((m) => [m, answer(m)])) as unknown as Record<string, (arg?: unknown) => Promise<unknown>>;
  return { asked, view: steady(server as unknown as RpcPort, 1) as unknown as typeof server };
}
const failure = async (work: Promise<unknown>) => work.then(() => { throw new Error("answered"); }, (error: unknown) => error);

describe("a passing failure of the node", () => {
  it.each(["getAccount", "getHealth", "getLatestLedger", "getLedgerEntries", "getContractData", "simulateTransaction"])("is read again once by %s", async (method) => {
    const { asked, view } = node(busy());
    expect(await view[method]!(unsignedTx)).toMatchObject({ method });
    expect(asked).toEqual([method, method]);
  });

  it("is given up after the second time, and marked", async () => {
    const { asked, view } = node(busy(), busy());
    const error = await failure(view.getLedgerEntries!());
    expect([asked.length, unanswered(error), (error as { code: number }).code]).toEqual([2, true, -32004]);
  });

  it.each([
    ["a transaction with a signature", { signatures: [{}], operations: [] }],
    ["an operation with a signed authorisation", { signatures: [], operations: [{ auth: [{}] }] }],
  ])("is not repeated for a simulation of %s", async (_what, tx) => {
    const { asked, view } = node(busy());
    expect(unanswered(await failure(view.simulateTransaction!(tx)))).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("never repeats or marks a send", async () => {
    const { asked, view } = node(busy());
    expect(unanswered(await failure(view.sendTransaction!()))).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["a socket that closed", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), true],
    ["a gateway error", Object.assign(new Error("bad gateway"), { response: { status: 502 } }), true],
    ["an internal error of the node", { code: -32603, message: "internal" }, true],
    ["a request the node calls malformed", { code: -32602, message: "invalid params" }, false],
    ["something else", new Error("unexpected"), false],
  ])("is told from the rest: %s", (_what, error, is) => {
    expect(transient(error)).toBe(is);
  });

  it("leaves an answer that there is no such entry as it is", async () => {
    for (const absent of [{ code: 404, message: "Contract data not found" }, new Error("Account not found: G")]) {
      const { asked, view } = node(absent);
      expect(unanswered(await failure(view.getContractData!()))).toBe(false);
      expect(asked).toHaveLength(1);
    }
  });

  it("returns a simulation that ends in a contract's error as the answer it is", async () => {
    const answers = [{ error: "HostError: Error(Contract, #1)" }];
    let asked = 0;
    const view = steady({ simulateTransaction: async () => { asked++; return answers[0]; } } as unknown as RpcPort, 1);
    expect(await view.simulateTransaction(unsignedTx as never)).toBe(answers[0]);
    expect(asked).toBe(1);
  });

  it("is marked too where the client first asks which network it is on", async () => {
    const client = createChainClient({ rpcUrl: "https://fixture.invalid", server: { getNetwork: async () => { throw busy(); } } as unknown as RpcPort });
    expect(unanswered(await failure(client.rpc()))).toBe(true);
  });
});

describe("one action's reads", () => {
  it("are at most six in flight however many parts ask, and another action's are its own", async () => {
    let [busy, most] = [0, 0];
    const view = steady({
      getLedgerEntries: async () => {
        most = Math.max(most, ++busy);
        await new Promise((done) => setTimeout(done, 5));
        busy--;
      },
    } as unknown as RpcPort);
    const many = () => Promise.all(Array.from({ length: 10 }, () => view.getLedgerEntries()));
    await asOneAction(() => Promise.all([many(), many()]));
    expect(most).toBe(6);
    most = 0;
    await Promise.all([asOneAction(many), asOneAction(many)]);
    expect(most).toBe(12);
  });
});
