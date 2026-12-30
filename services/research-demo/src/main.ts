/**
 * DEVELOPER-RUN paid service (we operate it; it is not a third party). Testnet only.
 * RESEARCH_PAY_TO=<G address> node_modules/.bin/tsx services/research-demo/src/main.ts
 */
import { createPaidService } from "../../../plugins/x402/src/server.ts";
import { TESTNET_USDC } from "../../../packages/research-purse/src/index.ts";
import { observationDocument } from "./observations.ts";

const payTo = process.env.RESEARCH_PAY_TO;
if (!payTo) throw new Error("RESEARCH_PAY_TO is required");
const port = Number(process.env.RESEARCH_PORT ?? 4021);
const server = await createPaidService({
  path: "/v1/observations", payTo, asset: TESTNET_USDC, priceAtoms: BigInt(process.env.RESEARCH_PRICE_ATOMS ?? "100000"),
  maxTimeoutSeconds: 60, origin: () => `http://127.0.0.1:${port}`, produce: () => observationDocument(),
  onSettle: (hash) => console.log("settled", hash),
});
server.listen(port, "127.0.0.1", () => console.log(`developer-run research service on http://127.0.0.1:${port}/v1/observations`));
