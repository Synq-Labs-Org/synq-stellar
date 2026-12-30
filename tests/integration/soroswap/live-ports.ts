/**
 * DCA ports for the live T02 run: real testnet quotes and a real venue call by the TEST vault-owner on our
 * DEVELOPER-CONTROLLED pool. The mandate view is a test stand-in held in the test database, not a chain mandate.
 */
import { readFileSync } from "node:fs";
import { keypairAuthSigner, keypairEnvelopeSigner, type Checkpoint } from "../../../packages/chain-stellar/src/index.ts";
import { createPipelineExecutor, type DcaPorts } from "../../../packages/dca/src/index.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { buildOrder, quote, readPool, readRate, venueRequest } from "../../../plugins/soroswap/src/index.ts";
import { testMandate } from "./mandate.ts";
import { client, type Deployment, EVIDENCE, key, scValToNative, xdr } from "../../../plugins/soroswap/scripts/testnet.ts";

export const deployment = () => JSON.parse(readFileSync(`${EVIDENCE}deployment.json`, "utf8")) as Deployment;

export function livePorts(pool: Pool, checkpoint?: (point: Checkpoint) => void): DcaPorts {
  const { devRoute } = deployment();
  const owner = key("owner"), fee = key("fee");
  const now = () => Math.floor(Date.now() / 1000);
  const executor = createPipelineExecutor({
    pool, client, envelopeSigner: keypairEnvelopeSigner(fee), authSigners: [keypairAuthSigner(owner)],
    request: (a) => venueRequest(owner.publicKey(), a.venue, devRoute, "ENTER", a.amount),
    measure: async (row) => {
      const value = row.effect?.returnValue;
      return typeof value === "string" ? (scValToNative(xdr.ScVal.fromXdr(value, "base64")) as bigint) : null;
    },
    maxFeeStroops: 20_000_000n, now, ...(checkpoint ? { checkpoint } : {}),
  });
  return {
    mandate: testMandate(pool),
    async quote(schedule, deadline) {
      const [reserves, rate] = await Promise.all([readPool(client, devRoute), readRate(client)]);
      const q = quote(devRoute, reserves, rate, "ENTER", schedule.amountPerSlot);
      const order = buildOrder(schedule.venue, devRoute, q, {
        maxSlippageBps: schedule.maxSlippageBps, maxImpactBps: schedule.maxImpactBps, maxAmount: schedule.amountPerSlot,
        deadline: BigInt(deadline), now: BigInt(now()),
      });
      return { amount: order.amount, minOut: order.minOut, minEffect: order.minEffect };
    },
    find: executor.find,
    drop: executor.drop,
    submit: executor.submit,
  };
}
