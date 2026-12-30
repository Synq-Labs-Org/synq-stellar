/**
 * P12-T02 on testnet: two sessions against the developer-run service.
 *   A: open with a cap, meter real calls, settle, meter more, hit the cap, close; the remainder returns.
 *   B: open, meter, the service disappears, close_start, wait, refund.
 * Run from the repository root:  npx tsx services/metered-demo/src/testnet-run.ts
 * Keys and state: MPP_SECRETS (chmod 600). Evidence: evidence/P12/mpp/testnet-run.json. No secret is printed.
 */
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createPool, migrate } from "../../../packages/ledger/src/index.ts";
import { appDatabaseUrl } from "../../../scripts/lib/app-database.ts";
import { createResearchPurse } from "../../../packages/research-purse/src/index.ts";
import {
  Asset, CHANNEL_WASM_HASH, Horizon, Keypair, NETWORK, Operation, TransactionBuilder, createChain,
  createMeteredService, createPayer, fileStore, listen, type ServiceQuote,
} from "../../../plugins/mpp/src/index.ts";
import { SERVICE_ID, SERVICE_PATH, ledgerReport } from "./service.ts";

const RPC = "https://soroban-testnet.stellar.org";
const PASSPHRASE = "Test SDF Network ; September 2015";
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PRICE = 100_000n; // 0.01 USDC
const CAP_A = 650_000n; // 0.065 USDC: six calls and a remainder
const CAP_B = 4n * PRICE;
const WAIT_A = 720; // about one hour
const WAIT_B = 60; // about five minutes

const secrets = process.env.MPP_SECRETS ?? fileURLToPath(new URL("../../../.secrets/mpp", import.meta.url));
const DB_ADMIN = process.env.MPP_DB_ADMIN ?? appDatabaseUrl("postgres");
const DB_NAME = "mpp_p12_live";

function key(name: string): Keypair {
  const path = `${secrets}/${name}.secret`;
  if (!existsSync(path)) writeFileSync(path, Keypair.random().secret(), { mode: 0o600 });
  chmodSync(path, 0o600);
  return Keypair.fromSecret(readFileSync(path, "utf8").trim());
}

mkdirSync(secrets, { recursive: true, mode: 0o700 });
const run = process.env.MPP_RUN ?? new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const evidencePath = "evidence/P12/mpp/testnet-run.json";
const chain = createChain(RPC);
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const purseKey = key("purse");
const recipient = key("service-recipient");
const commitmentKey = key("session-commitment");

const evidence: Record<string, unknown> & { steps: unknown[] } = {
  case: "P12-T02", evidenceClass: "TESTNET_LIVE", network: NETWORK, startedAt: new Date().toISOString(), run,
  service: { id: SERVICE_ID, operator: "developer-run (Sync team); not an independent vendor" },
  channel: {
    source: "https://github.com/stellar-experimental/one-way-channel", commit: "25dea1b303495a7a4184af7605bbb7671ff08da6",
    wasmSha256: CHANNEL_WASM_HASH, audited: false,
  },
  sdk: { "@stellar/mpp": "0.7.1", "@stellar/stellar-sdk": "15.1.0", mppx: "0.6.29" },
  asset: { code: "USDC", issuer: USDC.getIssuer(), sac: USDC_SAC },
  accounts: { purse: purseKey.publicKey(), recipient: recipient.publicKey(), commitmentKey: commitmentKey.publicKey() },
  unitPriceAtoms: PRICE.toString(), steps: [] as unknown[],
};
const save = () => writeFileSync(evidencePath, `${JSON.stringify(evidence, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
function step(name: string, detail: Record<string, unknown>) {
  evidence.steps.push({ at: new Date().toISOString(), step: name, ...detail });
  save();
  console.log(name, JSON.stringify(detail, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}
const check = (ok: boolean, what: string) => { if (!ok) throw new Error(`ASSERTION FAILED: ${what}`); };

async function classic(signer: Keypair, operation: ReturnType<typeof Operation.payment>): Promise<string> {
  const tx = new TransactionBuilder(await chain.server.getAccount(signer.publicKey()), { fee: "100000", networkPassphrase: PASSPHRASE })
    .addOperation(operation).setTimeout(60).build();
  tx.sign(signer);
  const sent = await chain.server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`classic operation ${sent.status} ${sent.hash}`);
  await chain.wait(sent.hash);
  return sent.hash;
}

async function prepareAccounts() {
  for (const kp of [purseKey, recipient]) {
    let account = await horizon.loadAccount(kp.publicKey()).catch(() => null);
    if (!account) {
      const funded = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
      check(funded.ok, `friendbot ${funded.status}`);
      step("friendbot", { account: kp.publicKey(), txHash: ((await funded.json()) as { hash: string }).hash });
      account = await horizon.loadAccount(kp.publicKey());
    }
    if (!account.balances.some((b) => "asset_issuer" in b && b.asset_issuer === USDC.getIssuer())) {
      step("trustline", { account: kp.publicKey(), txHash: await classic(kp, Operation.changeTrust({ asset: USDC })) });
    }
  }
  const have = await chain.tokenBalance(USDC_SAC, purseKey.publicKey());
  if (have < CAP_A + CAP_B) {
    const txHash = await classic(purseKey, Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: "2000", destination: purseKey.publicKey(), destAsset: USDC, destAmount: "0.5", path: [],
    }));
    step("buy-test-usdc", { txHash, note: "testnet XLM swapped for testnet USDC on the testnet DEX", amount: "0.5" });
  }
}

const balances = async () => ({
  purse: await chain.tokenBalance(USDC_SAC, purseKey.publicKey()),
  recipient: await chain.tokenBalance(USDC_SAC, recipient.publicKey()),
});

async function main() {
  await prepareAccounts();

  const admin = createPool(DB_ADMIN);
  const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB_NAME]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  const pool = createPool(DB_ADMIN.replace(/\/postgres$/, `/${DB_NAME}`));
  await migrate(pool);

  const upload = await chain.uploadWasm(purseKey, readFileSync("tests/integration/mpp/fixtures/channel.wasm"));
  check(upload.returnValue!.bytes().toString("hex") === CHANNEL_WASM_HASH, "uploaded wasm hash");
  step("upload-wasm", { txHash: upload.txHash, wasmHash: CHANNEL_WASM_HASH });

  let down = false;
  let service: ReturnType<typeof createMeteredService>;
  const http = await listen((request) => (down ? Promise.resolve(new Response("gone", { status: 503 })) : service.fetch(request)));
  const quote: ServiceQuote = {
    serviceId: SERVICE_ID, origin: http.origin, path: SERVICE_PATH, network: NETWORK, asset: USDC_SAC, recipient: recipient.publicKey(),
    unitPriceAtoms: PRICE, maxSessionCapAtoms: 10n * PRICE, channelWasmHash: CHANNEL_WASM_HASH, minRefundWaitingLedgers: WAIT_B,
    expiresAt: new Date(Date.now() + 2 * 3_600_000), developerRun: true,
  };
  const startService = () => createMeteredService({
    quote, chain, rpcUrl: RPC, store: fileStore(`${secrets}/service-${run}.json`),
    challengeSecret: createHash("sha256").update(`mpp-challenge:${recipient.secret()}`).digest("hex"),
    recipient, produce: ledgerReport(chain),
  });
  service = startService();
  const purse = createResearchPurse({
    id: `mpp-live-${run}`, account: purseKey.publicKey(), pool, asset: USDC_SAC,
    grants: [{
      id: SERVICE_ID, resource: `${quote.origin}${quote.path}`, method: "GET", modes: ["MPP_SESSION"], network: NETWORK,
      asset: USDC_SAC, recipient: quote.recipient, maxPerCall: PRICE, expiresAt: quote.expiresAt, developerRun: true,
      session: { unitPriceAtoms: PRICE, channelWasmHash: CHANNEL_WASM_HASH, minRefundWaitingLedgers: WAIT_B, maxDeposit: 10n * PRICE },
    }],
    limits: { perCall: PRICE, perSession: 10n * PRICE, perPeriod: 30n * PRICE, periodSeconds: 86_400, total: 50n * PRICE },
    readBalance: (asset) => chain.tokenBalance(asset, purseKey.publicKey()),
  });
  let dropNext = false;
  const lossy: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (dropNext && new Headers(init?.headers).has("authorization")) { dropNext = false; await response.arrayBuffer(); throw new Error("response lost (injected)"); }
    return response;
  };
  const payer = () => createPayer({
    quote, chain, purse, funder: purseKey, commitmentKey, store: fileStore(`${secrets}/payer-${run}.json`), fetch: lossy,
  });

  // ---- session A -------------------------------------------------------------------------------------------------
  // Channel lifetime safeguard, run at start so that sessions left by an interrupted run (same MPP_RUN) are ended.
  // A long-lived host runs it periodically: guardChannelLifetime(payer, ...) and service.watch() on a timer.
  const swept = await payer().sweep();
  if (swept.length) step("lifetime-sweep", { swept, watched: await service.watch() });

  const a = `mpp:${run}:a`;
  const before = await balances();
  step("balances-before", before);
  const opened = await payer().open(a, CAP_A, WAIT_A);
  const openedState = await chain.channelState(opened.channel);
  step("A-open", {
    channel: opened.channel, txHash: opened.open.txHash, ledger: opened.open.ledger, capAtoms: CAP_A, waitingLedgers: WAIT_A,
    quoteHash: opened.quoteHash, liveUntilLedger: openedState.liveUntilLedger, latestLedger: openedState.latestLedger,
  });
  const report = async (id: string) => {
    const body = (await payer().call(a, id)) as { chargedCumulativeAtoms: string; operator: string; data: unknown };
    step("A-paid-call", {
      requestId: id, cumulativeAtoms: body.chargedCumulativeAtoms, operator: body.operator, data: body.data,
      contentSha256: createHash("sha256").update(JSON.stringify(body)).digest("hex"),
    });
  };
  for (const i of [1, 2, 3]) await report(`${run}-a-${i}`);
  const settled = await service.redeem(opened.channel, "settle");
  step("A-settle", { txHash: settled.txHash, ledger: settled.ledger, cumulativeAtoms: settled.amount, ...(await balances()) });
  // response lost, then both processes restart from disk: the same call resumes without a second charge
  dropNext = true;
  await payer().call(a, `${run}-a-4`).then(() => check(false, "expected a lost response"), () => {});
  const acceptedBefore = await service.accepted(opened.channel);
  service = startService();
  await report(`${run}-a-4`);
  check((await service.accepted(opened.channel)) === acceptedBefore && acceptedBefore === 4n * PRICE, "resume charged once");
  step("A-resume-no-double-pay", { requestId: `${run}-a-4`, acceptedAtoms: acceptedBefore });
  for (const i of [5, 6]) await report(`${run}-a-${i}`);
  const refused = await payer().call(a, `${run}-a-7`).then(() => "served", (e: Error) => e.message);
  check(refused.startsWith("CAP_REACHED"), "cap stops service");
  step("A-cap-reached", { refused });
  const closed = await service.redeem(opened.channel, "close");
  const reconciled = await payer().reconcile(a, closed.txHash);
  const after = await balances();
  step("A-close", { txHash: closed.txHash, ledger: closed.ledger, ...reconciled, ...after });
  check(after.recipient - before.recipient === reconciled.paidAtoms, "recipient delta equals paid");
  check(before.purse - after.purse === reconciled.paidAtoms, "purse delta equals paid");
  check(reconciled.paidAtoms === 6n * PRICE && reconciled.returnedAtoms === CAP_A - 6n * PRICE, "spend and remainder");
  check((await chain.tokenBalance(USDC_SAC, opened.channel)) === 0n, "channel emptied");
  step("A-purse-receipt", { receipt: await purse.receipt(a) });

  // ---- session B -------------------------------------------------------------------------------------------------
  const b = `mpp:${run}:b`;
  const beforeB = await balances();
  const second = await payer().open(b, CAP_B, WAIT_B);
  step("B-open", { channel: second.channel, txHash: second.open.txHash, capAtoms: CAP_B, waitingLedgers: WAIT_B });
  await payer().call(b, `${run}-b-1`);
  step("B-paid-call", { requestId: `${run}-b-1`, acceptedAtoms: await service.accepted(second.channel) });
  down = true;
  const gone = await payer().call(b, `${run}-b-2`).then(() => "served", (e: Error) => e.message);
  step("B-service-gone", { refused: gone });
  const started = await payer().closeStart(b);
  step("B-close-start", { txHash: started.txHash, ledger: started.ledger, effectiveAtLedger: started.effectiveAtLedger });
  const early = await payer().refund(b).then(() => "refunded", (e: Error) => e.message.split("\n")[0]!);
  check(early.includes("#3"), "early refund refused");
  step("B-early-refund-refused", { error: early.slice(0, 200) });
  while ((await chain.latestLedger()) < started.effectiveAtLedger) await new Promise((r) => setTimeout(r, 5000));
  const refunded = await payer().refund(b);
  const afterB = await balances();
  step("B-refund", { txHash: refunded.txHash, ledger: refunded.ledger, paidAtoms: refunded.paidAtoms, returnedAtoms: refunded.returnedAtoms, ...afterB });
  check(beforeB.purse === afterB.purse && beforeB.recipient === afterB.recipient, "refund returned the whole deposit");
  step("B-purse-receipt", { receipt: await purse.receipt(b) });

  evidence.finishedAt = new Date().toISOString();
  evidence.result = "PASS";
  save();
  await http.close();
  await pool.end();
}

main().catch((error: Error) => {
  evidence.result = "FAIL";
  step("error", { message: error.message.slice(0, 500) });
  process.exit(1);
});
