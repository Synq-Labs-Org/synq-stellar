/**
 * The friends' own API: the real routes on 127.0.0.1 only, taking software passkeys, beside the app's API on the same
 * database. The app's API takes none and is left as it is. This one has its own fee accounts, so no sequence number is
 * shared, and runs nothing in the background: no recovery timer, no invoice watch, no email. It never migrates.
 */
import { keypairEnvelopeSigner } from "../../packages/chain-stellar/src/index.ts";
import { createPool, parseWasmPins, prepareSignedBytes } from "../../packages/ledger/src/index.ts";
import { assetGroupOptions } from "../../apps/api/src/asset-groups.ts";
import { composePorts } from "../../apps/api/src/compose.ts";
import { paymentsFromEnv, verifiedPayments } from "../../apps/api/src/payments/config.ts";
import { buildServer } from "../../apps/api/src/server.ts";
import { client, databaseUrl, funded, MAIN, ORIGIN, ownKey, PORT, testnetOnly } from "./friends-env.ts";

export async function serve() {
  await testnetOnly();
  // The key that encrypts signed bytes and the agent's public key are the app's, read by its own loaders.
  const { localSignedBytesKeys } = await import(`${MAIN}/scripts/dev/signed-bytes-key.mjs`) as { localSignedBytesKeys: () => string };
  process.env.SIGNED_BYTES_KEYS = localSignedBytesKeys();
  const app_ = await import(`${MAIN}/scripts/try/common.ts`) as typeof import("./common.ts");
  const agent = app_.key("agent").publicKey();
  const sponsorKey = ownKey("sponsor"), relayerKey = ownKey("relayer");
  await funded(sponsorKey);
  await funded(relayerKey);
  const pool = createPool(databaseUrl());
  pool.on("error", () => {});
  await prepareSignedBytes(pool, (line) => console.log(line));
  const sponsor = keypairEnvelopeSigner(sponsorKey);
  const payments = await verifiedPayments(client, paymentsFromEnv({
    RELAYER_SECRET_KEY: relayerKey.secret(), PAYMENTS_ENABLED: "1", PAYMENTS_RELAYED: "1", PAYMENTS_ACTIVATION: "1", PAYMENT_REQUESTS: "1",
  }, [sponsor.publicKey, agent]), (line) => console.log(line));
  if (!payments) throw new Error("payments did not start; see the line above");
  const { ports, deployment } = composePorts({
    pool, client, publicOrigin: ORIGIN, sponsor, allowEmulator: true, payments, assetGroups: assetGroupOptions({ ASSET_GROUPS: "1" }),
    groups: { agent, pins: parseWasmPins(undefined) }, poll: { attempts: 40, intervalMs: 1000 },
  });
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool, logger: false, ports, ...(deployment ? { deployment } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  await app.listen({ host: "127.0.0.1", port: PORT });
  console.log(`friends' API on 127.0.0.1:${PORT}, testnet`);
  return async () => {
    app.server.closeAllConnections();
    await app.close();
    await pool.end();
  };
}
