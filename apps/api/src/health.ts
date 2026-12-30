import { connect } from "node:net";
import type { Pool } from "pg";
import { readWorkerPasses, WORKER_SERVICES } from "@sync-stellar/ledger";
import type { Health } from "@sync-stellar/schemas";
import type { ComponentStatus, HealthPort } from "./ports.ts";
import { feeAccountLevel } from "./sponsor-reserve.ts";
import { watchStatus } from "./watch/status.ts";

/** The Temporal probe only shows that the frontend port accepts connections, not that workers are polling. */
export function healthPort(pool: Pool, config: { temporalAddress?: string | undefined; rpcUrl?: string | undefined }): HealthPort {
  return {
    async database() {
      await pool.query("SELECT 1");
      return "UP";
    },
    async temporal() {
      if (!config.temporalAddress) return "NOT_CONFIGURED";
      const at = new URL(`tcp://${config.temporalAddress}`);
      return new Promise<ComponentStatus>((resolve) => {
        const socket = connect({ host: at.hostname, port: Number(at.port) });
        const finish = (status: ComponentStatus): void => { socket.destroy(); resolve(status); };
        socket.setTimeout(1500, () => finish("DOWN"));
        socket.once("connect", () => finish("UP"));
        socket.once("error", () => finish("DOWN"));
      });
    },
    async rpc() {
      if (!config.rpcUrl) return "NOT_CONFIGURED";
      const response = await fetch(config.rpcUrl, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(1500),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      });
      const body = (await response.json()) as { result?: { status?: string } };
      return response.ok && body.result?.status === "healthy" ? "UP" : "DOWN";
    },
    async services() {
      const passes = await readWorkerPasses(pool);
      return Object.fromEntries(WORKER_SERVICES.map((name) => [name, passes[name].running ? "RUNNING" : "NOT_RUNNING"])) as NonNullable<Health["services"]>;
    },
    feeAccount: () => feeAccountLevel(pool),
    watch: async () => {
      const found = await watchStatus(pool);
      return { state: found.state, notices: [...found.notices] };
    },
  };
}
