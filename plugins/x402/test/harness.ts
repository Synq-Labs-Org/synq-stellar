/** A developer-run service, a purse on a throwaway database and the client, all over the fixture ledger. */
import type { AddressInfo } from "node:net";
import { Keypair } from "@stellar/stellar-sdk";
import { testnetDescriptor } from "@sync-stellar/domain";
import { buildSnapshot, serializeSnapshot } from "@sync-stellar/intelligence";
import { createResearchPurse, inspectContent, OBSERVATIONS_SCHEMA, TESTNET_USDC, type PurseLimits, type ServiceGrant } from "@sync-stellar/research-purse";
import { createEd25519Signer } from "@x402/stellar";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createGuardedGet, createResearchClient, rpcChain, type Checkpoint, type GuardedGet, type ResearchService } from "../src/index.ts";
import { createPaidService } from "../src/server.ts";
import { localLedger } from "./local-ledger.ts";

export const PRICE = 100_000n;
export const FUNDS = 20_000_000n;
export const NETWORK_ID = testnetDescriptor("https://soroban-testnet.stellar.org").networkId;

/** FIXTURE observations: fixed numbers, never served outside tests. */
export function fixtureDocument(source = "fixture"): string {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const snapshot = buildSnapshot({
    networkId: NETWORK_ID, required: ["price:XLM/USD"],
    observations: [{
      id: "price:XLM/USD", kind: "PRICE", source, contract: TESTNET_USDC, wasmHash: null, unit: "USD", decimals: 14, value: 1n,
      ledger: 1, observedAt: now, feedTime: now, digest: "0".repeat(64), quality: "OK",
    }],
  }, { maxLedgerSpread: 1 });
  return JSON.stringify({ schema: OBSERVATIONS_SCHEMA, developerRun: true, snapshot: serializeSnapshot(snapshot), snapshotHash: snapshot.hash });
}

export async function harness(options: { produce?: () => Promise<string>; limits?: Partial<PurseLimits>; challengePrice?: bigint } = {}) {
  const db = await temporaryDatabase();
  const ledger = await localLedger();
  const buyer = Keypair.random();
  const payTo = Keypair.random().publicKey();
  const facilitator = ledger.facilitator(Keypair.random().secret());
  let origin = "";
  const server = await createPaidService({
    path: "/v1/observations", payTo, asset: TESTNET_USDC, priceAtoms: options.challengePrice ?? PRICE, maxTimeoutSeconds: 60,
    origin: () => origin || "http://127.0.0.1", facilitator: facilitator.client, produce: options.produce ?? (async () => fixtureDocument()),
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  const resource = `${origin}/v1/observations`;
  const grant: ServiceGrant = {
    id: "research-demo", resource, method: "GET", modes: ["X402"], network: "stellar:testnet", asset: TESTNET_USDC,
    recipient: payTo, maxPerCall: PRICE, expiresAt: new Date(Date.now() + 3_600_000), developerRun: true,
  };
  const purse = createResearchPurse({
    id: "test", account: buyer.publicKey(), pool: db.pool, grants: [grant], asset: TESTNET_USDC,
    limits: { perCall: PRICE, perPeriod: 1_000_000n, periodSeconds: 86_400, total: 2_000_000n, ...options.limits },
    readBalance: async () => FUNDS - ledger.balanceMoved(payTo),
  });
  const service: ResearchService = {
    serviceId: grant.id, resource, recipient: payTo, asset: TESTNET_USDC, priceAtoms: PRICE, maxTimeoutSeconds: 60,
    requiredIds: ["price:XLM/USD"],
  };
  const guarded = createGuardedGet({ allowPrivate: [`127.0.0.1:${port}`] });
  const http = { requests: [] as (Record<string, string> | undefined)[] };
  const get: GuardedGet = (url, headers) => { http.requests.push(headers); return guarded(url, headers); };
  const client = (checkpoint?: (p: Checkpoint) => void, services: ResearchService[] = [service]) => createResearchClient({
    purse, services, get, chain: rpcChain(ledger.url), rpcConfig: { url: ledger.url, horizonUrl: ledger.url },
    inspect: (body, type, requiredIds) => inspectContent(body, type, { networkId: NETWORK_ID, requiredIds, kinds: { "price:XLM/USD": "PRICE" }, maxAge: 900n }),
    signer: createEd25519Signer(buyer.secret(), "stellar:testnet"), ...(checkpoint ? { checkpoint } : {}),
  });
  return {
    db, ledger, facilitator, purse, service, grant, client, http, payTo, buyer,
    crashAt: (point: Checkpoint) => client((p) => { if (p === point) throw new Error(`crash ${point}`); }),
    async close() {
      server.closeAllConnections();
      server.close();
      await ledger.close();
      await db.drop();
    },
  };
}
