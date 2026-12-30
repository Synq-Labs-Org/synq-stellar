import type { Transaction } from "@stellar/stellar-sdk";
import type { RpcPort } from "@sync-stellar/chain-stellar";
import { FixtureRpc } from "../../chain-stellar/test/fixtures.ts";

/** The fixture RPC with gates, so that a test can act while a call is in the middle. */
export class GatedRpc extends FixtureRpc {
  gates: Partial<Record<"simulate" | "send", { reached: () => void; open: Promise<void> }>> = {};
  /** `arrived` resolves when the next call of this kind arrives, which is then held until `release`. */
  hold(kind: "simulate" | "send") {
    let release!: () => void, reached!: () => void;
    const open = new Promise<void>((done) => { release = done; });
    const arrived = new Promise<void>((done) => { reached = done; });
    this.gates[kind] = { reached, open };
    return { arrived, release };
  }
  private async pass(kind: "simulate" | "send") {
    const gate = this.gates[kind];
    if (!gate) return;
    delete this.gates[kind];
    gate.reached();
    await gate.open;
  }
  override asPort(): RpcPort {
    const port = super.asPort() as unknown as Record<"simulateTransaction" | "sendTransaction", (...args: unknown[]) => Promise<unknown>>;
    return {
      ...port,
      simulateTransaction: async (tx: Transaction, resources: unknown, mode: string) => {
        if (mode !== "record") await this.pass("simulate");
        return port.simulateTransaction(tx, resources, mode);
      },
      sendTransaction: async (tx: Transaction) => {
        await this.pass("send");
        return port.sendTransaction(tx);
      },
    } as unknown as RpcPort;
  }
}
