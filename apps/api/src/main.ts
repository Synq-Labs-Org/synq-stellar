/**
 * Entry point. Migrations are applied beforehand. The only keys this process may hold are fee sponsors'
 * (SPONSOR_SECRET_KEY and optionally EXIT_SPONSOR_SECRET_KEY, testnet): they pay fees and cannot authorize for a member.
 * It never holds the agent key.
 */
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { REVIEWED_POOLS } from "@sync-stellar/asset-groups";
import { createChainClient, keypairEnvelopeSigner } from "@sync-stellar/chain-stellar";
import { createPool } from "@sync-stellar/conversation";
import { configured, parseWasmPins, prepareSignedBytes } from "@sync-stellar/ledger";
import { arrivalGate } from "@sync-stellar/plugin-cctp";
import { loadManifest } from "@sync-stellar/registry";
import { assistantSettings, memoryKeys, wishesOn } from "./assistant/config.ts";
import { createAssistant } from "./assistant/index.ts";
import { composeTools } from "./assistant/tools/compose.ts";
import { createMemory } from "./assistant/memory.ts";
import { alertKeysFromEnv, createAlerts } from "./alerts/index.ts";
import { composePorts, DEFAULT_LIMITS } from "./compose.ts";
import { describeError } from "./errors.ts";
import { healthPort } from "./health.ts";
import { composeInvoices } from "./invoices/index.ts";
import { composeSplits } from "./splits/index.ts";
import { paymentsFromEnv, verifiedPayments } from "./payments/config.ts";
import { checkSwapsAtStart, swapsFromEnv } from "./swaps/config.ts";
import { loadVenues } from "./recurring-venue.ts";
import { privateFromEnv } from "./private/config.ts";
import { buildServer } from "./server.ts";
import { emailConfigFromEnv } from "./sign-in/email/config.ts";
import { createLocalMailbox } from "./sign-in/email/local-mailbox.ts";
import { createEmailOutboxWorker } from "./sign-in/email/outbox.ts";
import { onlyToAdapter, resendAdapter } from "./sign-in/email/provider.ts";
import { createWatch, rpcWatchChain } from "./watch/index.ts";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const pool = createPool(required("DATABASE_URL"));
// What Sync remembers can be seen and erased also with the AI off.
const remembered = memoryKeys(process.env);
// Null, the default, leaves the AI off. Its secrets leave the environment either way.
const aiSettings = assistantSettings(process.env, required("DATABASE_URL"));
// An idle client error must not kill the process.
pool.on("error", () => {});
const publicOrigin = required("PUBLIC_ORIGIN");
const rpcUrl = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const allowEmulator = process.env.ALLOW_EMULATOR_PASSKEYS === "1";
if (allowEmulator && process.env.NODE_ENV === "production") throw new Error("ALLOW_EMULATOR_PASSKEYS is refused in production");
/** The signer for a key named in the environment, which is then removed from it. */
function feePayer(name: "SPONSOR_SECRET_KEY" | "EXIT_SPONSOR_SECRET_KEY") {
  const secret = process.env[name];
  if (!secret) return undefined;
  let signer;
  try {
    signer = keypairEnvelopeSigner(Keypair.fromSecret(secret));
  } catch {
    // The library's message can echo the input.
    throw new Error(`${name} is not a Stellar secret key`);
  }
  delete process.env[name];
  return signer;
}
const sponsor = feePayer("SPONSOR_SECRET_KEY");
/** Optional: pays for exits instead, on its own sequence lane. It must be another funded account. */
const exitSponsor = feePayer("EXIT_SPONSOR_SECRET_KEY");
const client = createChainClient({ rpcUrl });
// Routes from other chains: none unless named here. A wrong name stops the server before it serves anything.
const routes = arrivalGate(process.env.ARRIVAL_ROUTES, process.env.STELLAR_NETWORK_PASSPHRASE || client.network.passphrase);
const agent = process.env.AGENT_PUBLIC_KEY;
if (agent && !StrKey.isValidEd25519PublicKey(agent)) throw new Error("AGENT_PUBLIC_KEY is not a Stellar public key");
const manifestPath = process.env.REGISTRY_MANIFEST_PATH;
const manifest = manifestPath ? loadManifest(manifestPath) : undefined;
// Null without RELAYER_SECRET_KEY, or if the chain does not hold the release contracts. The relayer pays for payments
// only and is none of the other accounts.
const payments = await verifiedPayments(client, paymentsFromEnv(process.env, [...(sponsor ? [sponsor.publicKey] : []), ...(agent ? [agent] : [])]), (line) => console.log(line));
const swaps = swapsFromEnv(process.env);
if (payments) await checkSwapsAtStart(client, swaps, payments.deployment.feeRecipient, (line) => console.log(line));
// Null unless PRIVATE_PREVIEW=1. Its relayer is none of the other accounts.
const privateSettings = privateFromEnv(process.env, [
  ...(sponsor ? [sponsor.publicKey] : []), ...(exitSponsor ? [exitSponsor.publicKey] : []), ...(agent ? [agent] : []),
  ...(payments ? [payments.relayer.publicKey] : []),
]);
// Only a process holding a fee-paying key sends.
if (sponsor || payments || privateSettings) await prepareSignedBytes(pool, (line) => console.log(line));
const venuesFile = process.env.RECURRING_VENUES_FILE;
const recurring = venuesFile ? { venues: loadVenues(venuesFile) } : undefined;
const emailConfig = emailConfigFromEnv(process.env);
const registrationsPerIpPerDay = configured("REGISTRATION_LIMITS", { perIpPerDay: 20 }).perIpPerDay;
const localMailbox = emailConfig?.mode === "local" ? createLocalMailbox({ port: emailConfig.localPort }) : null;
if (localMailbox) await localMailbox.start();
// Off unless asked for. Its rehearsals use two connections of their own, so a withdrawal never waits for one of theirs.
const exitCheckOn = process.env.EXIT_CHECK === "1";
const exitCheckPool = exitCheckOn ? createPool(required("DATABASE_URL"), 2) : null;
const composed = composePorts({
  ...(exitCheckPool ? { exitCheck: { enabled: true, work: exitCheckPool } } : {}),
  privateMembers: { enabled: process.env.PRIVATE_PREVIEW === "1" },
  pool, client, publicOrigin, allowEmulator, payments, swaps, externalWallets: process.env.WALLETS_EXTERNAL === "1", walletLogin: process.env.WALLET_LOGIN === "1", closing: process.env.ACCOUNT_CLOSING === "1", arrivalGate: routes, departureRoutes: process.env.DEPARTURE_ROUTES, limits: configured("SPONSOR_LIMITS", DEFAULT_LIMITS), registrationsPerIpPerDay,
  ...(emailConfig ? { email: { keys: emailConfig.keys } } : {}),
  ...(sponsor ? { sponsor } : {}), ...(exitSponsor ? { exitSponsor } : {}),
  log: (line) => console.log(line),
  // Without the agent's public key no mandate can name it, so the group services stay unavailable.
  ...(agent ? { groups: { agent, pins: parseWasmPins(process.env.GROUP_WASM_HASHES), ...(manifest ? { manifest } : {}), ...(recurring ? { recurring } : {}) } } : {}),
});
// Before the server and the first pass over payments, which tells invoices what was confirmed.
const invoicing = composeInvoices({ pool, client, publicOrigin, composed, env: process.env });
composeSplits({ pool, client, composed, env: process.env });
const privacy = privateSettings ? await composed.startPrivate!(privateSettings) : null;
const assistant = aiSettings ? createAssistant({ settings: aiSettings, tools: composeTools(pool, composed, client), report: (code, turnId) => console.log(`assistant: ${code}${turnId ? ` ${turnId}` : ""}`) }) : undefined;
const memory = createMemory({ databaseUrl: required("DATABASE_URL"), ...remembered, wishes: wishesOn(process.env), reading: aiSettings !== null, drafts: aiSettings?.lookups?.drafts?.rules === true, report: (code) => console.log(`assistant: ${code}`) });
// Alerts are off without the sending keys of scripts/alerts/keys.ts. They only tell; a failure here stops nothing else.
const alertKeys = alertKeysFromEnv(process.env);
const alerts = alertKeys ? createAlerts(pool, alertKeys, (line) => console.log(line)) : null;
const app = await buildServer({
  assistant,
  memory,
  publicOrigin,
  pool,
  registrationsPerIpPerDay,
  trustedProxies: (process.env.TRUSTED_PROXIES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  health: healthPort(pool, { temporalAddress: process.env.TEMPORAL_ADDRESS, rpcUrl }),
  ports: { ...composed.ports, ...(alerts ? { alerts: alerts.port } : {}) },
  ...(emailConfig?.mode === "resend" && emailConfig.webhookSecret ? { emailWebhook: { secret: emailConfig.webhookSecret } } : {}),
  ...(composed.deployment ? { deployment: composed.deployment } : {}),
});
const resend = emailConfig?.mode === "resend" ? resendAdapter({ apiKey: emailConfig.apiKey, from: emailConfig.from }) : null;
const emailWorker = emailConfig ? createEmailOutboxWorker({
  pool,
  keys: emailConfig.keys,
  adapter: emailConfig.mode === "local" ? localMailbox!.adapter : emailConfig.onlyTo ? onlyToAdapter(resend!, emailConfig.onlyTo) : resend!,
  log: (line) => console.log(line),
}) : null;
emailWorker?.start();
// Finds out what became of open payments, after a restart and then on a timer. One pass at a time.
let pass: Promise<void> | undefined;
const recover = () => {
  pass ??= composed.payments!.tick()
    .then((problems) => { for (const problem of problems) app.log.warn({ problem }, "payment recovery"); })
    .catch((error: unknown) => app.log.error({ failure: describeError(error) }, "payment recovery failed"))
    .finally(() => { pass = undefined; });
};
// Reminds and closes the accounts whose week is over. One pass at a time; does nothing while closing is switched off.
let closingPass: Promise<void> | undefined;
const closingTimer = setInterval(() => {
  closingPass ??= composed.ports.closing!.tick()
    .then(async (problems) => [...problems, ...await composed.privateMembers?.tick() ?? [], ...await composed.accountSends?.tick() ?? []])
    .then((problems) => { for (const problem of problems) app.log.warn({ problem }, "account closing"); })
    .catch((error: unknown) => app.log.error({ failure: describeError(error) }, "account closing failed"))
    .finally(() => { closingPass = undefined; });
}, 60_000);
// Tells groups when something needs them. It only reads and writes chat lines, and says nothing until switched on.
const watch = createWatch({ pool, chain: rpcWatchChain(client, REVIEWED_POOLS), log: (line) => app.log.warn({ line }, "watch") });
watch.start();
composed.exitCheck?.start();
alerts?.worker.start();
const stopWatch = invoicing.watch(15_000, (problem) => app.log.warn({ problem }, "invoice watch"));
const timer = composed.payments ? setInterval(recover, 15_000) : undefined;
let privatePass: Promise<void> | undefined;
const privateTimer = privacy ? setInterval(() => {
  privatePass ??= privacy.tick()
    .then((problems) => { for (const problem of problems) app.log.warn({ problem }, "private payments"); })
    .catch((error: unknown) => app.log.error({ failure: describeError(error) }, "private payments failed"))
    .finally(() => { privatePass = undefined; });
}, 15_000) : undefined;
if (composed.payments) recover();
// Ctrl-C signals the whole process group and the start script then sends SIGTERM: stop once.
let stopped: Promise<void> | undefined;
const stop = (): Promise<void> => {
  clearInterval(timer);
  clearInterval(closingTimer);
  clearInterval(privateTimer);
  return (stopped ??= Promise.resolve()
    .then(() => emailWorker?.stop())
    .then(() => localMailbox?.stop())
    .then(() => app.close())
    .then(() => assistant?.stop())
    .then(() => memory.stop())
    .then(() => pass)
    .then(() => closingPass)
    .then(() => privatePass)
    .then(() => privacy?.close())
    .then(stopWatch)
    .then(() => watch.stop())
    .then(() => alerts?.worker.stop())
    .then(() => composed.exitCheck?.stop())
    .then(() => exitCheckPool?.end())
    .then(() => pool.end()));
};
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
assistant?.start();
memory.start();
await app.listen({ host: process.env.HOST ?? "127.0.0.1", port: Number(process.env.PORT ?? 8787) });
