/**
 * Runs and films Sync's full hackathon show in a real headless Chromium browser against the real Stellar TEST network.
 *
 *   # Prepare once into a temp folder outside the repo (mode 700, DB kept for filming/resuming):
 *   node apps/web/test/browser/show-run.ts --prepare /tmp/sync-show-stage --out <folder>/show-pretend
 *
 *   # Film from a prepared stage (or resume an interrupted preparation):
 *   node apps/web/test/browser/show-run.ts --from /tmp/sync-show-stage --claude pretend --out <folder>/show-pretend
 *   node apps/web/test/browser/show-run.ts --from /tmp/sync-show-stage --only 3,4 --claude pretend --out <folder>/show-practice
 *   ANTHROPIC_API_KEY=... node apps/web/test/browser/show-run.ts --from /tmp/sync-show-stage --claude real --out <folder>/show-real
 *
 *   # Or prepare and film in one go (ephemeral DB dropped and temp files deleted at end):
 *   node apps/web/test/browser/show-run.ts --claude pretend --out <folder>/show-pretend
 *
 * Defaults: --claude pretend, WEB_PORT=5413, API_PORT=5414, MAILBOX_PORT=5415, a throwaway database on the server SYNC_TEST_DATABASE_URL names (port 55440).
 * Never opens `.secrets`, never touches the running app (5250, 8850, 8851, 8862) or database 55439, never sends email.
 * With `--claude real`, ANTHROPIC_API_KEY is read ONLY from the environment, passed ONLY to the API child process, and
 * never printed.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright";
import {
  parseShowOptions,
  ShowConfigError,
  type SavedMember,
  type SentTxRecord,
  type ShowStepId,
  type ShowStepRecord,
  type StageState,
} from "./show-helpers.ts";

// Validate CLI options and ANTHROPIC_API_KEY BEFORE loading heavy modules, opening DBs, or starting anything.
const rawAnthropicKey = process.env.ANTHROPIC_API_KEY ?? "";
let opts: ReturnType<typeof parseShowOptions>;
try {
  opts = parseShowOptions(process.argv.slice(2), process.env);
} catch (error) {
  if (error instanceof ShowConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
// Remove from the coordinator process immediately so no non-API child process can inherit it.
delete process.env.ANTHROPIC_API_KEY;

const {
  ALL_LOOKUPS,
  buyTestUsdc,
  createShowChain,
  fundWithFriendbot,
  isPortFree,
  loadStage,
  lookupTransaction,
  nativeStroops,
  readMandateActiveParams,
  readVaultBook,
  realApiEnv,
  roundSec,
  sanitizeSecretText,
  saveStage,
  sendRefusedCall,
  sleep,
  startShowPretendClaude,
  submitOnce,
  TESTNET_BLEND_POOL,
  tokenBalance,
  transferToken,
  UNIT,
  until,
  writeRunJson,
  writeStoppedDiagnostics,
} = await import("./show-helpers.ts");

const ROOT = path.resolve(new URL("../../../..", import.meta.url).pathname);
const WEB = path.resolve(ROOT, "apps/web");
const ORIGIN = `http://localhost:${opts.webPort}`;
const API_URL = `http://127.0.0.1:${opts.apiPort}`;
const PAUSE_MS = 1_500;
const require = createRequire(path.join(WEB, "package.json"));
const { chromium } = require("playwright") as typeof import("playwright");

const { Address, Keypair, nativeToScVal, Operation, xdr } = await import("../../../../packages/identity/test/sdk.ts");
const { createPool, migrate, parseWasmPins, prepareSignedBytes } = await import("../../../../packages/ledger/src/index.ts");
const { migrateSupervisor } = await import("../../../../packages/supervisor/src/postgres/index.ts");
const { keypairEnvelopeSigner, readContract } = await import("../../../../packages/chain-stellar/src/index.ts");
const { NOTICE } = await import("../../../api/src/assistant/notice.ts");
const { assetGroupOptions } = await import("../../../api/src/asset-groups.ts");
const { scramVerifier } = await import("../../../../scripts/try/assistant.ts");

const log = (msg: string) => console.log(`[show] ${msg}`);
const findings: string[] = [];
const finding = (msg: string) => {
  findings.push(msg);
  console.log(`[FINDING] ${msg}`);
};

const ADA_VIEWPORT = { width: 1440, height: 900 };
const BEN_VIEWPORT = { width: 390, height: 844 };

async function run(): Promise<void> {
  for (const [label, port] of [["WEB_PORT", opts.webPort], ["API_PORT", opts.apiPort], ["MAILBOX_PORT", opts.mailboxPort]] as const) {
    if (!(await isPortFree(port))) {
      throw new Error(`${label}=${port} is already in use.`);
    }
  }

  // Ensure the caged research worker bundle exists.
  const workerBundle = path.join(ROOT, "workers/research/dist/worker.mjs");
  if (!existsSync(workerBundle)) {
    log("building research worker bundle");
    execFileSync(process.execPath, [path.join(ROOT, "workers/research/build.ts")], { cwd: ROOT, stdio: "inherit" });
  }

  const stageDir = opts.prepareDir ?? opts.fromDir;
  const keepStage = stageDir !== null;
  const resuming = opts.fromDir !== null;

  // Ephemeral workspace for built web app and raw Playwright videos (always deleted on exit).
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "sync-show-"));
  const webDist = path.join(tmpDir, "web-dist");
  const videoDir = path.join(tmpDir, "videos");
  mkdirSync(videoDir, { recursive: true });
  mkdirSync(opts.outDir, { recursive: true });

  // Load or initialize stage state (secrets stay outside repo with mode 700/600).
  const stage: StageState = resuming
    ? loadStage(opts.fromDir!)
    : {
      dbName: `sync_show_${randomBytes(5).toString("hex")}`,
      signedBytesKeys: `show1:${randomBytes(32).toString("base64")}`,
      aiTextKeys: `show1:${randomBytes(32).toString("base64")}`,
      aiDbPassword: randomBytes(24).toString("hex"),
      keys: {
        sponsor: Keypair.random().secret(),
        agent: Keypair.random().secret(),
        payments: Keypair.random().secret(),
        wallet: Keypair.random().secret(),
      },
      startingXlmTotal: "0",
      tries: 0,
      done: {},
      ada: null,
      ben: null,
      groupId: null,
      contracts: null,
      initialRulesHash: null,
      txsSent: [],
      filmedSteps: [],
    };
  stage.tries += 1;
  const persistStage = () => {
    if (stageDir) saveStage(stageDir, stage);
  };

  const sponsorKey = Keypair.fromSecret(stage.keys.sponsor);
  const agentKey = Keypair.fromSecret(stage.keys.agent);
  const relayerKey = Keypair.fromSecret(stage.keys.payments);
  const walletKey = Keypair.fromSecret(stage.keys.wallet);
  const serviceAccounts = [
    ["sponsor", sponsorKey],
    ["agent", agentKey],
    ["payments", relayerKey],
    ["wallet", walletKey],
  ] as const;

  const adminDb = async (sql: string) => {
    const adminPool = createPool(opts.databaseUrl);
    try { await adminPool.query(sql); } finally { await adminPool.end(); }
  };
  const dbCheck = createPool(opts.databaseUrl);
  const dbExists = (await dbCheck.query("SELECT 1 FROM pg_database WHERE datname = $1", [stage.dbName])).rowCount ?? 0;
  await dbCheck.end();
  if (!dbExists) {
    if (resuming && Object.keys(stage.done).length > 0) {
      throw new Error(`Stage database ${stage.dbName} does not exist on port 55440.`);
    }
    await adminDb(`CREATE DATABASE ${stage.dbName}`);
  }
  const dbUrlObj = new URL(opts.databaseUrl);
  dbUrlObj.pathname = `/${stage.dbName}`;
  const dbUrl = dbUrlObj.href;
  const pool = createPool(dbUrl);
  pool.on("error", () => {});

  const pins = parseWasmPins(undefined);
  const groupWasmHashes = Object.entries(pins).map((e) => e.join("=")).join(",");
  const chain = createShowChain();
  const apiLines: string[] = [];
  const pushApi = (line: string) => {
    const safe = sanitizeSecretText(line.trim());
    if (!safe) return;
    apiLines.push(safe);
    if (apiLines.length > 200) apiLines.shift();
  };
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  /** Every answer of 400 and above that a page got: never a body, so no key or signature. */
  const refusals: { who: string; method: string; path: string; status: number; code: string | null; field: string | null; at: string }[] = [];
  const steps: ShowStepRecord[] = [];
  const startedAt = new Date().toISOString();
  let filmStart: number | null = null;
  let benFilmStartsAtSec = 0;
  let endingXlmTotal = 0n;
  /** Known only once everything has been sent: before that the balances say nothing. */
  let xlmSpent: number | null = null;

  const computeXlmSpent = async (): Promise<number> => {
    let now = 0n;
    for (const [, kp] of serviceAccounts) {
      now += await nativeStroops(kp.publicKey()).catch(() => 0n);
    }
    endingXlmTotal = now;
    const start = BigInt(stage.startingXlmTotal);
    return start > 0n ? Number(start - now) / 1e7 : 0;
  };

  const buildRunRecord = (status: "running" | "stopped" | "done", extra: Record<string, unknown> = {}) => ({
    status,
    mode: opts.prepareDir ? "prepare" : opts.onlySteps ? `only:${opts.onlySteps.join(",")}` : "film",
    claude: opts.claude,
    network: chain.passphrase,
    startedAt,
    updatedAt: new Date().toISOString(),
    durationSec: filmStart !== null ? roundSec(Date.now() - filmStart) : null,
    tries: stage.tries,
    groupId: stage.groupId,
    contracts: stage.contracts,
    ada: stage.ada ? { username: stage.ada.username, smartAccount: stage.ada.smartAccount } : null,
    ben: stage.ben ? { username: stage.ben.username, smartAccount: stage.ben.smartAccount } : null,
    startingXlmTotalStroops: stage.startingXlmTotal,
    endingXlmTotalStroops: status === "running" ? null : endingXlmTotal.toString(),
    faucetXlmSpent: status === "running" ? null : xlmSpent,
    txsSent: stage.txsSent,
    videos: opts.prepareDir ? null : { ada: { file: "ada.webm", startsAtSec: 0 }, ben: { file: "ben.webm", startsAtSec: benFilmStartsAtSec } },
    steps,
    findings,
    pageErrors,
    consoleErrors,
    httpRefusals: refusals,
    ...extra,
  });

  const recordTx = (rec: SentTxRecord) => {
    const idx = stage.txsSent.findIndex((t) => t.hash === rec.hash);
    if (idx >= 0) stage.txsSent[idx] = rec;
    else stage.txsSent.push(rec);
    persistStage();
    writeRunJson(opts.outDir, buildRunRecord("running"));
  };
  /** Writes one hash down with what the ledger itself says of it. */
  const recordLedger = async (label: string, hash: string) => {
    const fact = await lookupTransaction(chain, hash);
    recordTx({
      label, hash, ledger: fact.ledger, status: fact.status, feeCharged: fact.feeCharged,
      ...(fact.contractErrors.length ? { contractErrors: fact.contractErrors } : {}), at: new Date().toISOString(),
    });
    return fact;
  };
  /** Every hash the app holds and every one written down without its ledger is looked up, so that none is left out. */
  const completeTxs = async () => {
    const { rows } = await pool.query<{ label: string; tx_hash: string }>(
      "SELECT kind AS label, tx_hash FROM executions WHERE tx_hash IS NOT NULL UNION SELECT 'payment', tx_hash FROM payment_intents WHERE tx_hash IS NOT NULL",
    );
    const known = new Set(stage.txsSent.map((t) => t.hash));
    for (const row of rows) if (!known.has(row.tx_hash)) await recordLedger(row.label, row.tx_hash).catch(() => {});
    for (const tx of stage.txsSent) if (tx.ledger === null) await recordLedger(tx.label, tx.hash).catch(() => {});
  };

  let apiStop: (() => Promise<void>) | undefined;
  let webProc: ChildProcess | undefined;
  let pretendClaude: Awaited<ReturnType<typeof startShowPretendClaude>> | undefined;
  let browser: Browser | undefined;
  let adaCtx: BrowserContext | undefined;
  let benCtx: BrowserContext | undefined;
  let adaPageForDiag: Page | undefined;
  let benPageForDiag: Page | undefined;
  let runStatus: "running" | "stopped" | "done" = "running";

  try {
    persistStage();
    writeRunJson(opts.outDir, buildRunRecord("running"));

    // 1. Check testnet RPC passphrase.
    const rpcNet = await (await chain.node()).getNetwork();
    assert.equal(rpcNet.passphrase, "Test SDF Network ; September 2015", "RPC endpoint is not Stellar testnet");

    // 2. Migrate database and configure sync_ai login.
    await migrate(pool);
    await migrateSupervisor(pool);
    await pool.query(`ALTER ROLE sync_ai PASSWORD '${scramVerifier(stage.aiDbPassword)}'`);
    if (!resuming) await pool.query("DELETE FROM registration_usage");
    log(`${resuming ? "resumed" : "created"} database ${stage.dbName} on port ${dbUrlObj.port} (try ${stage.tries})`);

    // 3. Fund ephemeral accounts with free faucet XLM if not already funded on-chain.
    if (!stage.done.accounts) {
      log("funding ephemeral testnet accounts via friendbot");
      await Promise.all(serviceAccounts.map(([, kp]) => fundWithFriendbot(kp)));
      let total = 0n;
      for (const [, kp] of serviceAccounts) total += await nativeStroops(kp.publicKey());
      stage.startingXlmTotal = total.toString();
      stage.done.accounts = true;
      persistStage();
      writeRunJson(opts.outDir, buildRunRecord("running"));
    } else {
      log("accounts already funded (reusing stage accounts)");
    }

    // 4. Build web app into temp folder with the stage agent public key.
    log("building web app");
    const viteBin = path.join(WEB, "node_modules/vite/bin/vite.js");
    execFileSync(process.execPath, [viteBin, "build", "--outDir", webDist, "--emptyOutDir", "--logLevel", "error"], {
      cwd: WEB,
      stdio: "inherit",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", VITE_AGENT_PUBLIC_KEY: agentKey.publicKey() },
    });

    // 5. Start API server: real child process in --claude real, in-process with pretendClaude in --claude pretend.
    if (opts.claude === "real") {
      log("starting API child process with real Claude (key passed to API process only)");
      const apiChild = spawn(process.execPath, [path.join(ROOT, "apps/api/src/main.ts")], {
        cwd: ROOT,
        env: realApiEnv({
          databaseUrl: dbUrl,
          origin: ORIGIN,
          apiPort: opts.apiPort,
          signedBytesKeys: stage.signedBytesKeys,
          aiTextKeys: stage.aiTextKeys,
          aiDatabasePassword: stage.aiDbPassword,
          sponsorSecret: sponsorKey.secret(),
          agentPublicKey: agentKey.publicKey(),
          relayerSecret: relayerKey.secret(),
          groupWasmHashes,
          anthropicApiKey: rawAnthropicKey,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      apiChild.stdout?.on("data", (buf: Buffer) => { for (const line of buf.toString("utf8").split("\n")) pushApi(line); });
      apiChild.stderr?.on("data", (buf: Buffer) => { for (const line of buf.toString("utf8").split("\n")) pushApi(`ERR ${line}`); });
      apiStop = async () => {
        if (apiChild.exitCode === null) {
          const exited = new Promise<void>((resolve) => apiChild.once("exit", () => resolve()));
          apiChild.kill("SIGTERM");
          await Promise.race([exited, sleep(5_000)]);
          if (apiChild.exitCode === null) apiChild.kill("SIGKILL");
        }
      };
    } else {
      log("starting API in-process with pretend Claude (zero Anthropic requests)");
      process.env.SIGNED_BYTES_KEYS = stage.signedBytesKeys;
      const { assistantSettings, memoryKeys } = await import("../../../api/src/assistant/config.ts");
      const { createAssistant } = await import("../../../api/src/assistant/index.ts");
      const { createMemory } = await import("../../../api/src/assistant/memory.ts");
      const { composeTools } = await import("../../../api/src/assistant/tools/compose.ts");
      const { composePorts, DEFAULT_LIMITS } = await import("../../../api/src/compose.ts");
      const { paymentsFromEnv, verifiedPayments } = await import("../../../api/src/payments/config.ts");
      const { buildServer } = await import("../../../api/src/server.ts");
      const { healthPort } = await import("../../../api/src/health.ts");

      pretendClaude = await startShowPretendClaude();
      const paymentsOpts = await verifiedPayments(
        chain.client,
        paymentsFromEnv({
          RELAYER_SECRET_KEY: relayerKey.secret(),
          PAYMENTS_ENABLED: "1",
          PAYMENTS_RELAYED: "1",
          PAYMENTS_ACTIVATION: "1",
          PAYMENT_REQUESTS: "1",
        }, [sponsorKey.publicKey(), agentKey.publicKey()]),
        (line) => { pushApi(line); log(line); },
      );
      await prepareSignedBytes(pool, () => {});
      const composed = composePorts({
        pool,
        client: chain.client,
        publicOrigin: ORIGIN,
        allowEmulator: true,
        payments: paymentsOpts,
        externalWallets: true,
        walletLogin: false,
        limits: DEFAULT_LIMITS,
        sponsor: keypairEnvelopeSigner(sponsorKey),
        groups: { agent: agentKey.publicKey(), pins },
        assetGroups: assetGroupOptions({ ASSET_GROUPS: "1" }),
      });
      const aiEnv: NodeJS.ProcessEnv = {
        AI_ENABLED: "1",
        AI_LOOKUPS: ALL_LOOKUPS,
        ANTHROPIC_API_KEY: "sk-ant-pretend-000000",
        AI_DATABASE_PASSWORD: stage.aiDbPassword,
        AI_TEXT_KEYS: stage.aiTextKeys,
        AI_OWNER: "api-show",
      };
      const remembered = memoryKeys(aiEnv);
      const settings = assistantSettings(aiEnv, dbUrl, pretendClaude.transport)!;
      const assistant = createAssistant({
        settings,
        tools: composeTools(pool, composed, chain.client),
        report: (code, turnId) => pushApi(`assistant: ${code}${turnId ? ` ${turnId}` : ""}`),
      });
      const memory = createMemory({ databaseUrl: dbUrl, ...remembered, report: (code) => pushApi(`assistant: ${code}`) });
      const app = await buildServer({
        publicOrigin: ORIGIN,
        pool,
        assistant,
        memory,
        ports: composed.ports,
        health: healthPort(pool, { rpcUrl: "https://soroban-testnet.stellar.org" }),
        ...(composed.deployment ? { deployment: composed.deployment } : {}),
        logger: { level: "warn", stream: { write: (line: string) => pushApi(line.slice(0, 600)) } },
      });
      // The server is already booted, so no hook can be added: its refusals are read off the raw server instead.
      app.server.on("request", (request, response) => {
        response.once("finish", () => {
          if (response.statusCode >= 400) pushApi(`${request.method} ${request.url} -> ${response.statusCode}`);
        });
      });
      assistant.start();
      memory.start();
      await app.listen({ host: "127.0.0.1", port: opts.apiPort });
      apiStop = async () => {
        app.server.closeAllConnections();
        await app.close();
        await assistant.stop();
        await memory.stop();
      };
    }

    // 6. Start Vite preview server on WEB_PORT proxying /v1 to API_PORT.
    webProc = spawn(process.execPath, [viteBin, "preview", "--outDir", webDist, "--strictPort", "--bypass-lock"], {
      cwd: WEB,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", WEB_PORT: String(opts.webPort), API_URL },
      stdio: "ignore",
    });
    await until("the app server", () => fetch(`${ORIGIN}/healthz`).then((r) => r.ok, () => false), 60);
    log(`app ready at ${ORIGIN}`);

    // 7. Launch headless Chromium.
    browser = await chromium.launch();

    interface Member {
      name: string;
      username: string;
      userId: string;
      smartAccount: string;
      ctx: BrowserContext;
      page: Page;
      cdp: CDPSession;
      authenticatorId: string;
      /** When the page was opened, which is where its film begins. */
      openedAt: number;
      call: <T>(method: string, path: string, body?: unknown) => Promise<T>;
    }

    const bindCall = (page: Page) => <T>(method: string, urlPath: string, body?: unknown): Promise<T> =>
      page.evaluate(([m, p, b]) => fetch(p!, {
        method: m!,
        headers: m === "GET" ? {} : { ...(b === null ? {} : { "content-type": "application/json" }), "idempotency-key": crypto.randomUUID() },
        ...(b === null ? {} : { body: b! }),
      }).then((r) => r.json()), [method, urlPath, body === undefined ? null : JSON.stringify(body)] as const) as Promise<T>;

    const openContext = async (
      name: string,
      viewport: { width: number; height: number },
      storageState?: Awaited<ReturnType<BrowserContext["storageState"]>>,
      credentials?: unknown[],
      recordVideo = false,
    ) => {
      const ctx = await browser!.newContext({
        viewport,
        ...(storageState ? { storageState } : {}),
        ...(recordVideo ? { recordVideo: { dir: videoDir, size: viewport } } : {}),
      });
      const openedAt = Date.now();
      const page = await ctx.newPage();
      page.setDefaultTimeout(30_000);
      page.on("pageerror", (err) => pageErrors.push(`${name}: ${err.message}`));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(`${name}: ${msg.text()}`);
      });
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (response.status() < 400 || url.origin !== ORIGIN) return;
        const seen = { who: name, method: response.request().method(), path: url.pathname, status: response.status(), at: new Date().toISOString() };
        void response.json().then((b: { error?: { code?: string; field?: string } }) => b.error, () => undefined)
          .then((error) => refusals.push({ ...seen, code: error?.code ?? null, field: error?.field ?? null }));
      });
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
      }) as { authenticatorId: string };
      if (credentials) {
        for (const credential of credentials) {
          await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: credential as never });
        }
      }
      // A real passkey's counter never goes back, so what a resumed stage restores must be the latest one: the server
      // refuses a signature whose counter did not grow.
      cdp.on("WebAuthn.credentialAsserted", ({ credential }) => {
        const saved = name === "Ada" ? stage.ada : stage.ben;
        if (!saved) return;
        saved.credentials = (saved.credentials as { credentialId: string; signCount: number }[]).map((c) =>
          c.credentialId === credential.credentialId ? { ...c, signCount: credential.signCount } : c);
        persistStage();
      });
      if (name === "Ada") adaPageForDiag = page;
      if (name === "Ben") benPageForDiag = page;
      return { ctx, page, cdp, authenticatorId, openedAt };
    };

    const snapshotMember = async (m: Member): Promise<SavedMember> => {
      const storageState = await m.ctx.storageState();
      const { credentials } = await m.cdp.send("WebAuthn.getCredentials", { authenticatorId: m.authenticatorId }) as { credentials: unknown[] };
      return { name: m.name, username: m.username, userId: m.userId, smartAccount: m.smartAccount, storageState, credentials };
    };

    const restoreMember = async (saved: SavedMember, viewport: { width: number; height: number }, recordVideo = false): Promise<Member> => {
      const opened = await openContext(saved.name, viewport, saved.storageState as Awaited<ReturnType<BrowserContext["storageState"]>>, saved.credentials, recordVideo);
      await opened.page.goto(`${ORIGIN}/#/`);
      const call = bindCall(opened.page);
      const session = await until(`${saved.name} session`, async () => (await call<{ user?: { id?: string } }>("GET", "/v1/auth/session")).user?.id, 30);
      assert.equal(session, saved.userId, `${saved.name} session mismatch after restore`);
      return { name: saved.name, username: saved.username, userId: saved.userId, smartAccount: saved.smartAccount, ...opened, call };
    };

    const signUpMember = async (name: string, username: string, viewport: { width: number; height: number }, inviteLink?: string): Promise<Member> => {
      const opened = await openContext(name, viewport);
      await opened.page.goto(inviteLink ?? ORIGIN);
      await opened.page.getByLabel("Username").fill(username);
      await opened.page.getByText(`@${username} is available.`).waitFor();
      await opened.page.getByRole("button", { name: "Continue" }).click();
      await opened.page.getByLabel("Display name").fill(name);
      await opened.page.getByRole("button", { name: "Create passkey" }).click();
      const call = bindCall(opened.page);
      const userId = await until(`${name} session`, async () => (await call<{ user?: { id?: string } }>("GET", "/v1/auth/session")).user?.id);
      const smartAccount = (await call<{ address: string }>("GET", "/v1/me/receive")).address;
      return { name, username, userId, smartAccount, ...opened, call };
    };

    // Track confirmed executions in DB so we record every tx hash immediately.
    const seenExecs = new Set<string>(
      (await pool.query<{ tx_hash: string }>("SELECT tx_hash FROM executions WHERE tx_hash IS NOT NULL")).rows.map((r) => r.tx_hash),
    );
    const waitConfirmed = async (what: string, groupId?: string): Promise<string[]> => {
      return until(what, async () => {
        const { rows } = await pool.query<{ tx_hash: string | null; state: string; kind: string; group_id: string | null }>(
          "SELECT tx_hash, state, kind, group_id FROM executions WHERE tx_hash IS NULL OR NOT (tx_hash = ANY($1::text[]))",
          [[...seenExecs]],
        );
        const mine = groupId ? rows.filter((r) => r.group_id === groupId || r.group_id === null) : rows;
        const failed = mine.find((r) => r.state === "FAILED");
        if (failed) {
          if (failed.tx_hash) await recordLedger(`${what} (${failed.kind})`, failed.tx_hash);
          throw new Error(`${what}: execution ${failed.kind} failed (${failed.tx_hash})`);
        }
        const done = mine.filter((r) => r.tx_hash && (r.state === "CONFIRMED" || r.state === "RECONCILED"));
        if (!done.length || mine.some((r) => r.state === "SUBMITTED" || r.state === "SIGNED_PERSISTED" || r.state === "UNKNOWN")) return null;
        for (const r of done) {
          seenExecs.add(r.tx_hash!);
          await recordLedger(`${what} (${r.kind})`, r.tx_hash!);
        }
        return done.map((r) => r.tx_hash!);
      }, 240);
    };

    /** The one execution with this condition, once the ledger has it. Null while there is none or it is on its way. */
    const execution = async (where: string, value: string) => {
      const row = (await pool.query<{ tx_hash: string | null; state: string; kind: string }>(
        `SELECT tx_hash, state, kind FROM executions WHERE ${where} ORDER BY updated_at DESC LIMIT 1`, [value],
      )).rows[0];
      if (!row) return null;
      if (row.state === "FAILED" || row.state === "REJECTED") {
        if (row.tx_hash) await recordLedger(`${row.kind} failed`, row.tx_hash);
        throw new Error(`execution ${row.kind} ended as ${row.state} (${row.tx_hash})`);
      }
      return row.tx_hash && (row.state === "CONFIRMED" || row.state === "RECONCILED") ? { hash: row.tx_hash, kind: row.kind } : null;
    };

    /** Saves the passkey and the page's storage as they now stand. */
    const keep = async (m: Member) => {
      const saved = await snapshotMember(m);
      if (m.name === "Ada") stage.ada = saved;
      else stage.ben = saved;
      persistStage();
    };

    const approveSheet = async (m: Member, what: string, pauseBeforeSign = false, shotName?: string): Promise<{ txHashes: string[]; pictures: string[] }> => {
      const btn = m.page.getByRole("button", { name: "Approve with passkey" });
      await btn.waitFor();
      await until(`${what} signing ready`, () => btn.isEnabled(), 60);
      assert.equal(await m.page.getByText("Signing is blocked").count(), 0, `${what}: signing is blocked`);
      const pics: string[] = [];
      if (pauseBeforeSign) {
        // On new rules the cash that stays is what the member has to read, so it is brought into view first.
        const change = m.page.getByRole("dialog").last().getByText(/Kept as cash/).first();
        if (await change.count()) await change.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "smooth" }));
        await sleep(PAUSE_MS);
        if (shotName) {
          await m.page.screenshot({ path: path.join(opts.outDir, shotName) });
          pics.push(shotName);
        }
      }
      const answered = m.page.waitForResponse((r) => r.request().method() === "POST" && /\/v1\/operations\/[^/]+\/signature$/.test(new URL(r.url()).pathname), { timeout: 90_000 });
      await btn.click();
      const response = await answered;
      await keep(m);
      const body = await response.json().catch(() => ({})) as { executionId?: string; error?: { code?: string; field?: string } };
      if (!response.ok() || !body.executionId) {
        throw new Error(`${what}: the server refused the signature with ${response.status()} ${body.error?.code ?? ""} ${body.error?.field ?? ""}`);
      }
      const done = await until(`${what} on the ledger`, () => execution("id = $1", body.executionId!), 240);
      seenExecs.add(done.hash);
      await recordLedger(`${what} (${done.kind})`, done.hash);
      // The sheet reads the result for itself a few seconds later. Closed before that, it would count as unfinished.
      const dialog = m.page.getByRole("dialog").last();
      const close = dialog.getByRole("button", { name: "Done" });
      await close.waitFor({ timeout: 45_000 });
      await sleep(PAUSE_MS);
      // The ledger already has the result. A sheet that has closed itself in the meantime is not a failure.
      if (await close.isVisible()) await close.click();
      return { txHashes: [done.hash], pictures: pics };
    };

    /**
     * The last signature starts the rules by itself. The button is pressed only if nothing was sent by itself after a
     * good while, so that the start is never sent twice.
     */
    const rulesStarted = async (mandate: string, version: number, pages: readonly Member[]) => {
      const inForce = async () => {
        const read = await readMandateActiveParams(chain, mandate);
        return read.version === version ? read : null;
      };
      let byItself = true;
      const soon = await until(`rules version ${version}`, inForce, 90).catch(() => null);
      if (!soon) {
        const sent = (await pool.query("SELECT 1 FROM executions WHERE action_key LIKE '%:activate-%' AND state NOT IN ('CONFIRMED', 'RECONCILED', 'FAILED', 'REJECTED')")).rowCount;
        if (!sent) {
          byItself = false;
          finding(`rules version ${version} did not start by themselves within 90 s; the start button was pressed`);
          const m = pages[0]!;
          await m.page.reload();
          await m.page.getByRole("button", { name: /^(Finish opening|Start the new rules)$/ }).first().click();
        }
      }
      const read = soon ?? await until(`rules version ${version}`, inForce, 180);
      const done = await until("the start of the rules in the records", () => execution("action_key LIKE '%:activate-' || $1 || '-%'", read.hash!), 120);
      seenExecs.add(done.hash);
      const fact = await recordLedger(`rules version ${version} start`, done.hash);
      return { read, fact, byItself };
    };

    /* ── Preparation (resumable, saved after each part) ── */
    let ada: Member;
    let ben: Member;

    if (stage.ada && stage.ben) {
      log("restoring Ada and Ben from stage");
      ada = await restoreMember(stage.ada, ADA_VIEWPORT);
      ben = await restoreMember(stage.ben, BEN_VIEWPORT);
    } else {
      log("signing up Ada and Ben with virtual passkeys");
      ada = await signUpMember("Ada", "ada", ADA_VIEWPORT);
      await ada.page.goto(`${ORIGIN}/#/people`);
      await ada.page.getByRole("button", { name: "Add friend" }).click();
      await ada.page.getByRole("button", { name: "Invite link" }).click();
      const createLinkBtn = ada.page.getByRole("button", { name: /Create invite link|Make a new link/ });
      await createLinkBtn.waitFor();
      await createLinkBtn.click();
      const inviteLink = await until("invite link", () =>
        ada.page.evaluate(() => {
          const labels = [...document.querySelectorAll("label")];
          const l = labels.find((x) => x.textContent?.trim() === "Your invite link");
          return (l?.control as HTMLInputElement | null)?.value ?? null;
        }),
      );
      ben = await signUpMember("Ben", "ben", BEN_VIEWPORT, inviteLink);
      stage.ada = await snapshotMember(ada);
      stage.ben = await snapshotMember(ben);
      stage.done.people = true;
      persistStage();
    }
    adaCtx = ada.ctx;
    benCtx = ben.ctx;

    if (!stage.done.contacts) {
      const peopleView = await ada.call<{ contacts: { username?: string }[] }>("GET", "/v1/people");
      if (!peopleView.contacts.some((c) => c.username === "ben")) {
        await ada.page.goto(`${ORIGIN}/#/people`);
        await ada.page.reload();
        await ada.page.getByRole("button", { name: "Accept @ben" }).click();
        await ada.page.getByText("are now contacts").waitFor();
      }
      stage.done.contacts = true;
      persistStage();
    }

    if (!stage.done.wallets) {
      log("creating smart accounts for Ada and Ben");
      for (const m of [ada, ben]) {
        const acct = await m.call<{ smartAccount?: string | null }>("GET", "/v1/account");
        if (!acct.smartAccount) {
          await m.page.goto(`${ORIGIN}/#/setup`);
          await m.page.reload();
          await m.page.getByRole("button", { name: "Create wallet" }).click();
          await waitConfirmed(`${m.name}'s account`);
        }
        m.smartAccount = (await m.call<{ address: string }>("GET", "/v1/me/receive")).address;
      }
      stage.ada = await snapshotMember(ada);
      stage.ben = await snapshotMember(ben);
      stage.done.wallets = true;
      persistStage();
    }

    if (!stage.done.group) {
      log("creating group Show fund (USDC + XLM) and joining Ben");
      const existing = (await pool.query<{ id: string }>("SELECT id FROM groups WHERE name = 'Show fund' ORDER BY created_at DESC LIMIT 1")).rows[0]?.id;
      if (existing) {
        stage.groupId = existing;
      } else {
        await ada.page.goto(`${ORIGIN}/#/`);
        await ada.page.getByLabel("Name a new group").fill("Show fund");
        await ada.page.getByRole("button", { name: "Continue" }).click();
        await ada.page.getByRole("radio", { name: /^USDC \+ XLM/ }).click();
        await ada.page.getByRole("button", { name: "Create group" }).click();
        await ada.page.getByText("Show fund is created.").waitFor();
        stage.groupId = await until("group id", async () => (await pool.query<{ id: string }>("SELECT id FROM groups WHERE name = 'Show fund'")).rows[0]?.id);
        await until("Ben on add screen", async () => {
          const btn = ada.page.locator(".new-face", { hasText: "@ben" }).first();
          if (await btn.isVisible().catch(() => false)) { await btn.click(); return true; }
          return false;
        });
        await ada.page.getByRole("button", { name: "Invite" }).click();
        await until("group chat opened", () => ada.page.url().endsWith("/chat"));
      }
      const membersNow = (await ada.call<{ members?: { userId: string }[] }>("GET", `/v1/groups/${stage.groupId}`)).members ?? [];
      if (!membersNow.some((x) => x.userId === ben.userId)) {
        await ben.page.goto(`${ORIGIN}/#/people`);
        await ben.page.reload();
        await ben.page.getByRole("button", { name: "Join Show fund" }).click();
        await ben.page.getByText("You joined Show fund.").waitFor();
      }
      stage.done.group = true;
      persistStage();
    }
    const groupId = stage.groupId!;

    if (!stage.done.contracts) {
      log("setting up group contracts on testnet");
      // Verify the API exposes stored coins and asset-vault status before driving the UI.
      const gDetail = await ada.call<{ group?: { holds?: string | null } }>("GET", `/v1/groups/${groupId}`);
      assert.equal(gDetail.group?.holds, "MIXED", `Expected group.holds=MIXED, got ${JSON.stringify(gDetail.group)}`);
      const vStatus = await ada.call<{ status: string; contracts?: { role: string; address: string }[] }>("GET", `/v1/groups/${groupId}/asset-vault`);
      if (vStatus.status !== "READY") {
        assert.equal(vStatus.status, "NOT_STARTED", `Unexpected asset-vault status: ${JSON.stringify(vStatus)}`);
        await ada.page.goto(`${ORIGIN}/#/g/${groupId}/vault`);
        await ada.page.reload();
        await ada.page.getByRole("button", { name: "Set up the group" }).click();
        await until("both founders listed", async () => {
          const text = await ada.page.locator('ul[aria-label="Founders"]').textContent().catch(() => "");
          return text?.includes("Ben") ?? false;
        });
        await ada.page.getByRole("button", { name: "Yes, that's everyone" }).click();
        await ada.page.getByRole("button", { name: "Set up", exact: true }).click();
      }
      const vaultView = await until("group contracts ready", async () => {
        const read = await ada.call<{ status: string; contracts: { role: string; address: string }[] }>("GET", `/v1/groups/${groupId}/asset-vault`);
        return read.status === "READY" ? read : null;
      }, 240);
      await waitConfirmed("group setup").catch(() => [] as string[]);
      stage.contracts = {
        vault: vaultView.contracts.find((c) => c.role === "vault")!.address,
        mandate: vaultView.contracts.find((c) => c.role === "mandate")!.address,
        authority: vaultView.contracts.find((c) => c.role === "authority")!.address,
      };
      stage.done.contracts = true;
      persistStage();
    }
    const { vault: vaultAddress, mandate: mandateAddress, authority: authorityAddress } = stage.contracts!;

    if (!stage.done.funded) {
      log("funding Ada and Ben with testnet USDC (bought on DEX) and XLM");
      const adaUsdc = await tokenBalance(chain, chain.usdc, ada.smartAccount);
      const adaXlm = await tokenBalance(chain, chain.xlm, ada.smartAccount);
      const benUsdc = await tokenBalance(chain, chain.usdc, ben.smartAccount);
      const benXlm = await tokenBalance(chain, chain.xlm, ben.smartAccount);
      const needUsdc = (adaUsdc < 8n * UNIT ? 8n * UNIT - adaUsdc : 0n) + (benUsdc < 2n * UNIT ? 2n * UNIT - benUsdc : 0n);
      if (needUsdc > 0n) {
        const hashes = await buyTestUsdc(chain, walletKey, needUsdc + 2n * UNIT);
        for (const h of hashes) await recordLedger("buy-usdc", h);
      }
      const sendIfShort = async (label: string, token: string, to: string, have: bigint, want: bigint) => {
        if (have >= want) return;
        const fact = await transferToken(chain, label, token, walletKey, to, want - have);
        recordTx({ label, hash: fact.hash, ledger: fact.ledger, status: fact.status, feeCharged: fact.feeCharged, at: new Date().toISOString() });
      };
      await sendIfShort("fund-ada-usdc", chain.usdc, ada.smartAccount, adaUsdc, 8n * UNIT);
      await sendIfShort("fund-ada-xlm", chain.xlm, ada.smartAccount, adaXlm, 8n * UNIT);
      await sendIfShort("fund-ben-usdc", chain.usdc, ben.smartAccount, benUsdc, 2n * UNIT);
      await sendIfShort("fund-ben-xlm", chain.xlm, ben.smartAccount, benXlm, 2n * UNIT);
      stage.done.funded = true;
      persistStage();
    }

    if (!stage.done.rules_v1) {
      log("signing initial rules (version 1: 10% cash floor, 50% USDC Blend pool cap)");
      const onChainNow = await readMandateActiveParams(chain, mandateAddress);
      if (onChainNow.version === null) {
        const termsNow = await ada.call<{ proposal?: { members: { address: string; approved: boolean }[] } | null }>("GET", `/v1/groups/${groupId}/asset-vault/terms`);
        if (!termsNow.proposal) {
          const openRuleRow = async (page: Page, coin: "USDC" | "XLM", rowLabel: string, inputLabel: string, value: string) => {
            const coinBtn = page.locator(".rules-coins button", { hasText: coin });
            if (await coinBtn.isVisible().catch(() => false)) await coinBtn.click();
            const row = page.locator(`ul[aria-label="What the agent may do with ${coin}"] li.rule-row`, { hasText: rowLabel });
            await row.getByRole("button").first().click();
            await row.getByRole("textbox", { name: inputLabel, exact: true }).fill(value);
          };
          await ada.page.goto(`${ORIGIN}/#/g/${groupId}/mandate`);
          await ada.page.reload();
          await ada.page.getByRole("button", { name: /Choose the rules|Choose what the agent may do/ }).click();
          const customChoice = ada.page.locator(".start-choices label", { hasText: "Let me set it" });
          if (await customChoice.waitFor({ timeout: 10_000 }).then(() => true, () => false)) {
            await customChoice.click();
            await ada.page.getByRole("button", { name: "Continue" }).click();
          }
          for (const coin of ["USDC", "XLM"] as const) {
            await openRuleRow(ada.page, coin, "At once", `Most in one action, ${coin}`, "10");
            await openRuleRow(ada.page, coin, "In a day", `Most spent in one period, ${coin}`, "50");
            await openRuleRow(ada.page, coin, "In total", `Most spent while the rules last, ${coin}`, "50");
            await openRuleRow(ada.page, coin, "Always keep in cash", `${coin} kept as cash, at least %`, "10");
          }
          await ada.page.getByRole("button", { name: "Add a lending pool" }).click();
          await ada.page.getByRole("textbox", { name: "Contract address of pool 1", exact: true }).fill(TESTNET_BLEND_POOL);
          await ada.page.getByLabel(/Coin lent to pool 1/).selectOption("USDC");
          await ada.page.getByRole("textbox", { name: "Most lent to pool 1, % of the group's coin", exact: true }).fill("50");
          await ada.page.getByRole("button", { name: "Review" }).click();
          const proposeAndSign = ada.page.getByRole("button", { name: "Propose and sign" });
          if (await proposeAndSign.waitFor({ timeout: 10_000 }).then(() => true, () => false)) {
            await proposeAndSign.click();
          }
          await approveSheet(ada, "propose v1 rules");
        }
        // Ben signs last, so the rules start from Ben's page; it stays open until they have.
        for (const m of [ada, ben]) {
          await m.page.goto(`${ORIGIN}/#/g/${groupId}/mandate`);
          await m.page.reload();
          const t = await m.call<{ active?: { version?: number } | null; proposal?: { members: { address: string; approved: boolean }[] } | null }>("GET", `/v1/groups/${groupId}/asset-vault/terms`);
          if (t.active) break;
          if (!t.proposal?.members.some((x) => x.address === m.smartAccount && !x.approved)) continue;
          await m.page.getByRole("button", { name: /^(Sign|Sign these rules)$/ }).waitFor();
          await m.page.getByRole("button", { name: /^(Sign|Sign these rules)$/ }).click();
          await approveSheet(m, `${m.name} signs v1 rules`);
        }
        await rulesStarted(mandateAddress, 1, [ben, ada]);
      }
      const r1 = await readMandateActiveParams(chain, mandateAddress);
      assert.equal(r1.minLiquidBpsUsdc, 1000, "initial USDC cash floor should be 10%");
      assert.equal(r1.poolExposureUsdc, 5000, "initial USDC pool cap should be 50%");
      stage.initialRulesHash = r1.hash;
      stage.done.rules_v1 = true;
      persistStage();
    }

    if (!stage.done.deposited) {
      log("depositing USDC and XLM into the group vault");
      const vUsdc = await tokenBalance(chain, chain.usdc, vaultAddress);
      if (vUsdc < 5n * UNIT) {
        const deposits: [Member, string, bigint][] = vUsdc === 0n
          ? [[ada, "4", 0n], [ben, "1", 4n * UNIT]]
          : vUsdc < 5n * UNIT ? [[ben, "1", 4n * UNIT]] : [];
        for (const [m, amt] of deposits) {
          await m.page.goto(`${ORIGIN}/#/g/${groupId}/funding`);
          await m.page.reload();
          await m.page.getByLabel("USDC, at most").fill(amt);
          await m.page.getByLabel("XLM, at most").fill(amt);
          const contBtn = m.page.getByRole("button", { name: "Continue" });
          await until(`${m.name} deposit quote ready`, () => contBtn.isEnabled(), 60);
          await contBtn.click();
          const check = m.page.getByLabel("I own a share of everything, not my own coins");
          await check.waitFor();
          await until(`${m.name} worked example ready`, () => check.isEnabled(), 60);
          await check.check();
          await m.page.getByRole("button", { name: "Review" }).click();
          await approveSheet(m, `${m.name} deposit`);
        }
      }
      stage.done.deposited = true;
      persistStage();
    }

    if (!stage.done.assistant_ready) {
      log("enabling Sync assistant and recording consent for both members");
      const { operate } = await import("../../../api/src/assistant/operator.ts");
      await operate({ pool }, ["on"]);
      await operate({ pool }, ["allow", groupId]);
      await pool.query(
        "INSERT INTO ai_switches (scope, scope_id, is_on, reason) VALUES ('GROUP', $1, true, 'MEMBER') ON CONFLICT DO NOTHING",
        [groupId],
      );
      for (const m of [ada, ben]) {
        const consent = await m.call<{ status?: string }>("PUT", `/v1/groups/${groupId}/assistant/consent`, { noticeVersion: NOTICE.version, messageId: null });
        assert.notEqual(consent.status, "NOT_TAKEN", `${m.name} consent failed`);
      }
      stage.done.assistant_ready = true;
      persistStage();
    }

    // A new database lets no payment pay its fee until an operator allows it (docs/HANDOFF.md): the operator's own
    // command, not a row written by hand.
    if (!stage.done.fees_allowed) {
      log("allowing payment fees, as an operator does on a new database");
      execFileSync(process.execPath, [path.join(ROOT, "apps/api/src/payments/operator.ts"), "credit", "50000000", "show-fees"], {
        cwd: ROOT,
        stdio: ["ignore", "ignore", "inherit"],
        env: {
          PATH: process.env.PATH ?? "", DATABASE_URL: dbUrl, PUBLIC_ORIGIN: ORIGIN, RELAYER_SECRET_KEY: relayerKey.secret(),
          PAYMENTS_ENABLED: "1", PAYMENTS_RELAYED: "1", PAYMENTS_ACTIVATION: "1", PAYMENT_REQUESTS: "1",
        },
      });
      stage.done.fees_allowed = true;
      persistStage();
    }

    await computeXlmSpent();
    log(`stage ready: group ${groupId}, vault ${vaultAddress}, mandate ${mandateAddress}`);

    if (opts.prepareDir) {
      await completeTxs();
      xlmSpent = await computeXlmSpent();
      runStatus = "done";
      writeRunJson(opts.outDir, buildRunRecord("done"));
      log(`preparation saved to ${opts.prepareDir} (database ${stage.dbName} kept).`);
      return;
    }

    // For a full filmed run, require a fresh stage whose steps 2-4 have not been played yet.
    if (!opts.onlySteps) {
      const rulesNow = await readMandateActiveParams(chain, mandateAddress);
      assert.equal(rulesNow.version, 1, `Full filming needs a fresh stage with rules v1 active (found v${rulesNow.version}).`);
      const played = stage.filmedSteps.filter((id) => id !== "ask-options");
      assert.equal(played.length, 0, `Full filming needs a stage whose steps 2 to 4 have not been played (found ${played.join(", ")}).`);
    }

    // Snapshot fresh auth state before opening filmed contexts.
    stage.ada = await snapshotMember(ada);
    stage.ben = await snapshotMember(ben);
    persistStage();
    await ada.ctx.close();
    await ben.ctx.close();
    adaCtx = undefined;
    benCtx = undefined;

    /* ── Start filming both pages ── */
    ada = await restoreMember(stage.ada, ADA_VIEWPORT, true);
    adaCtx = ada.ctx;
    ben = await restoreMember(stage.ben, BEN_VIEWPORT, true);
    benCtx = ben.ctx;
    // Every second in run.json counts from the start of Ada's film; Ben's film begins that much later.
    filmStart = ada.openedAt;
    benFilmStartsAtSec = roundSec(ben.openedAt - ada.openedAt);
    await ada.page.goto(`${ORIGIN}/#/g/${groupId}/chat`);
    await ada.page.getByRole("button", { name: "Ask Sync" }).waitFor();
    await ben.page.goto(`${ORIGIN}/#/g/${groupId}/chat`);
    await ben.page.getByRole("textbox", { name: "Message" }).waitFor();
    await sleep(PAUSE_MS);

    const shot = async (m: Member, filename: string): Promise<string> => {
      await m.page.screenshot({ path: path.join(opts.outDir, filename) });
      return filename;
    };
    const sendChat = async (m: Member, text: string) => {
      const box = m.page.getByRole("textbox", { name: "Message" });
      await box.fill(text);
      await box.press("Enter");
    };
    /**
     * Sends a question and waits for the answer to this asking of it: a resumed stage already holds the same words with
     * an answer of their own, and its card only says that a newer one exists.
     */
    const ask = async (m: Member, question: string): Promise<string> => {
      const turns = async () => (await pool.query<{ id: string; state: string; reason: string | null }>(
        "SELECT t.id, t.state, t.reason FROM ai_turns t JOIN chat_events e ON e.id = t.question_event WHERE t.group_id = $1 AND e.payload->>'text' = $2 ORDER BY t.created_at DESC",
        [groupId, question],
      )).rows;
      const earlier = new Set((await turns()).map((t) => t.id));
      await sendChat(m, question);
      return until(`assistant turn for "${question}"`, async () => {
        const row = (await turns()).find((t) => !earlier.has(t.id));
        if (!row || row.state === "QUEUED" || row.state === "RUNNING") return null;
        if (row.state !== "DONE") throw new Error(`Turn failed for "${question}": ${row.state} ${row.reason ?? ""}`);
        return row.id;
      }, 90);
    };

    /** Ben's wallet, once it shows the USDC the ledger says Ben holds. */
    const walletShows = async (usdcAtoms: bigint) => {
      await ben.page.goto(`${ORIGIN}/#/wallet`);
      await ben.page.reload();
      await ben.page.getByText(String(Number(usdcAtoms) / Number(UNIT)), { exact: true }).first().waitFor();
      await sleep(PAUSE_MS);
    };

    const shouldRun = (id: ShowStepId) => !opts.onlySteps || opts.onlySteps.includes(id);

    /* ── Step 1: Ask what could be done ── */
    if (shouldRun("ask-options")) {
      const startSec = roundSec(Date.now() - filmStart);
      const question = "@Sync what could we do with our USDC?";
      const pics: string[] = [];
      log("Step 1: asking what could be done with USDC");
      const askForOptions = async () => {
        const turnId = await ask(ada, question);
        const found = ada.page.locator(`li[data-turn="${turnId}"] .opt-card`);
        await found.waitFor();
        return found;
      };
      let card = await askForOptions();
      // A live read of the test network can fail, and the card then says so instead of offering choices. Nothing is sent
      // by asking, so it is asked once more; the film keeps both cards.
      const unread = () => card.getByText("Sync cannot read everything it needs").count();
      if (await unread()) {
        finding("the options card could not read the test network the first time, so it was asked again");
        card = await askForOptions();
        assert.equal(await unread(), 0, "the options card cannot read the test network; nothing was sent in this step");
      }
      await card.scrollIntoViewIfNeeded();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "01-options-card.png"));

      await card.getByRole("radio", { name: /90%/ }).click();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "01-options-90.png"));

      await card.getByRole("radio", { name: /70%/ }).click();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "01-options-70.png"));

      await card.getByRole("link", { name: "Fill the form" }).click();
      await ada.page.locator(".rules-form .rules-option-head").waitFor();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "01-options-form.png"));

      await ada.page.getByRole("button", { name: "Cancel" }).click();
      await ada.page.getByText("Rules in force, version 1").waitFor();
      await sleep(PAUSE_MS);

      const rulesAfter = await readMandateActiveParams(chain, mandateAddress);
      assert.equal(rulesAfter.hash, stage.initialRulesHash, "Step 1 must not change active rules");
      const proposalOnChain = (await readContract(chain.client, mandateAddress, "proposal", [])).value;
      assert.equal(proposalOnChain, null, "Step 1 must not create any on-chain proposal");
      const proposalCount = (await pool.query("SELECT 1 FROM asset_terms WHERE group_id = $1 AND version > 1", [groupId])).rowCount ?? 0;
      assert.equal(proposalCount, 0, "Step 1 must not store any new proposal");

      steps.push({
        id: "ask-options",
        title: "Ask what could be done",
        startSec,
        endSec: roundSec(Date.now() - filmStart),
        question,
        txHash: null,
        txHashes: [],
        ledger: null,
        ledgerRead: {
          activeRulesHash: rulesAfter.hash,
          minLiquidBpsUsdc: rulesAfter.minLiquidBpsUsdc,
          proposalsCreated: 0,
        },
        claude: opts.claude,
        pictures: pics,
      });
      stage.filmedSteps.push("ask-options");
      persistStage();
      writeRunJson(opts.outDir, buildRunRecord("running"));
    }

    /* ── Step 2: Rules by asking ── */
    if (shouldRun("rules-by-asking")) {
      const startSec = roundSec(Date.now() - filmStart);
      const question = "@Sync write the rules: keep 45% of our USDC in cash";
      const pics: string[] = [];
      log("Step 2: rules by asking");

      await sendChat(ben, "let's keep at least 45% in cash");
      await ben.page.getByText("let's keep at least 45% in cash").first().waitFor();
      await sleep(PAUSE_MS);

      await ada.page.goto(`${ORIGIN}/#/g/${groupId}/chat`);
      await ada.page.getByRole("button", { name: "Ask Sync" }).waitFor();
      const turnId = await ask(ada, question);
      const card = ada.page.locator(`li[data-turn="${turnId}"] .sync-draft`);
      await card.waitFor();
      await card.scrollIntoViewIfNeeded();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "02-rules-card.png"));

      await card.getByRole("link", { name: "Open the form" }).click();
      const submitBtn = ada.page.locator('.rules-actions button[type="submit"]');
      await submitBtn.waitFor();
      await until("the rules form to be filled", async () => /^1 change$/.test((await submitBtn.innerText()).trim()), 30);
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "02-rules-form.png"));
      await submitBtn.click();
      const proposeRes = await approveSheet(ada, "propose v2 rules", true, "02-rules-propose-review.png");
      pics.push(...proposeRes.pictures);

      await ada.page.goto(`${ORIGIN}/#/g/${groupId}/mandate`);
      await ada.page.reload();
      await ada.page.getByRole("button", { name: "Sign these rules" }).waitFor();
      await ada.page.getByRole("button", { name: "Sign these rules" }).click();
      const adaSignRes = await approveSheet(ada, "Ada signs v2 rules", true, "02-ada-rules-sign-review.png");
      pics.push(...adaSignRes.pictures);

      await ben.page.goto(`${ORIGIN}/#/g/${groupId}/mandate`);
      await ben.page.reload();
      await ben.page.getByRole("button", { name: "Sign these rules" }).waitFor();
      await sleep(PAUSE_MS);
      pics.push(await shot(ben, "02-ben-rules-proposal.png"));

      await ben.page.getByRole("button", { name: "Sign these rules" }).click();
      const benSignRes = await approveSheet(ben, "Ben signs v2 rules", true, "02-ben-rules-review.png");
      pics.push(...benSignRes.pictures);

      // Rules start by themselves after the last signature.
      const started = await rulesStarted(mandateAddress, 2, [ben, ada]);
      const autoStarted = started.read;
      const allHashes = [...proposeRes.txHashes, ...adaSignRes.txHashes, ...benSignRes.txHashes, started.fact.hash];
      const finalHash = started.fact.hash;
      const finalFact = started.fact;

      // The page shows "Not known" for every rule until it has read them: the pictures wait for the new ones.
      for (const [m, file] of [[ada, "02-rules-active.png"], [ben, "02-ben-rules-active.png"]] as const) {
        await m.page.reload();
        await m.page.getByText("Rules in force, version 2").waitFor();
        await m.page.locator(".decide-agreed").getByText(/45%/).first().waitFor();
        await sleep(PAUSE_MS);
        pics.push(await shot(m, file));
      }

      assert.equal(autoStarted.minLiquidBpsUsdc, 4500, "USDC cash floor must be 45% (4500 bps) on-chain");
      assert.equal(autoStarted.minLiquidBpsXlm, 1000, "XLM cash floor must remain 10% (1000 bps) on-chain");
      assert.equal(autoStarted.poolExposureUsdc, 5000, "USDC pool exposure must remain 50% (5000 bps) on-chain");

      steps.push({
        id: "rules-by-asking",
        title: "Rules by asking",
        startSec,
        endSec: roundSec(Date.now() - filmStart),
        question,
        txHash: finalHash,
        txHashes: allHashes,
        ledger: finalFact.ledger,
        ledgerRead: {
          mandateContract: mandateAddress,
          version: autoStarted.version,
          hash: autoStarted.hash,
          minLiquidBpsUsdc: autoStarted.minLiquidBpsUsdc,
          minLiquidBpsXlm: autoStarted.minLiquidBpsXlm,
          poolExposureUsdc: autoStarted.poolExposureUsdc,
          startedByItself: started.byItself,
        },
        claude: opts.claude,
        pictures: pics,
      });
      stage.filmedSteps.push("rules-by-asking");
      persistStage();
      writeRunJson(opts.outDir, buildRunRecord("running"));
    }

    /* ── Step 3: A payment by asking ── */
    if (shouldRun("payment-by-asking")) {
      const startSec = roundSec(Date.now() - filmStart);
      const question = "@Sync send 2 USDC to @ben";
      const pics: string[] = [];
      log("Step 3: payment by asking (2 USDC to @ben)");

      const benUsdcBefore = await tokenBalance(chain, chain.usdc, ben.smartAccount);
      const adaUsdcBefore = await tokenBalance(chain, chain.usdc, ada.smartAccount);

      await ada.page.goto(`${ORIGIN}/#/g/${groupId}/chat`);
      await ada.page.getByRole("button", { name: "Ask Sync" }).waitFor();
      const turnId = await ask(ada, question);
      const card = ada.page.locator(`li[data-turn="${turnId}"] .sync-draft`);
      await card.waitFor();
      await card.scrollIntoViewIfNeeded();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "03-payment-card.png"));

      await card.getByRole("link", { name: "Open the form" }).click();
      await ada.page.getByRole("button", { name: "Review" }).waitFor();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "03-payment-form.png"));

      const before = refusals.length;
      /** A refused payment request ends the step at once, with the server's own code. */
      const notRefused = () => {
        const refused = refusals.slice(before).find((r) => r.who === "Ada" && r.path.startsWith("/v1/payment") && r.method === "POST");
        if (refused) throw new Error(`the payment was refused: ${refused.status} ${refused.code ?? ""} ${refused.field ?? ""} at ${refused.path}`);
      };
      await ada.page.getByRole("button", { name: "Review" }).click();
      const approveBtn = ada.page.getByRole("button", { name: "Approve with passkey" });
      await approveBtn.waitFor();
      await until("payment signing ready", async () => { notRefused(); return approveBtn.isEnabled(); }, 60);
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "03-payment-review.png"));

      await approveBtn.click();
      await until("the payment's receipt", async () => { notRefused(); return ada.page.getByRole("heading", { name: "Receipt" }).isVisible(); }, 180);
      await keep(ada);
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "03-payment-receipt.png"));

      const payId = ada.page.url().split("/").pop()!;
      const payRow = (await pool.query<{ tx_hash: string | null }>("SELECT tx_hash FROM payment_intents WHERE id = $1", [payId])).rows[0];
      const payHash = payRow?.tx_hash ?? null;
      assert(payHash, "confirmed payment should have a transaction hash");
      const payFact = await recordLedger("payment-2-usdc", payHash);
      assert.equal(payFact.successful, true, "payment transaction must be successful on-chain");

      const benUsdcAfter = await tokenBalance(chain, chain.usdc, ben.smartAccount);
      const adaUsdcAfter = await tokenBalance(chain, chain.usdc, ada.smartAccount);
      const receivedAtoms = benUsdcAfter - benUsdcBefore;
      assert.equal(receivedAtoms, 2n * UNIT, `Ben should receive exactly 20000000 USDC atoms, got ${receivedAtoms}`);

      await walletShows(benUsdcAfter);
      pics.push(await shot(ben, "03-ben-received.png"));

      steps.push({
        id: "payment-by-asking",
        title: "A payment by asking",
        startSec,
        endSec: roundSec(Date.now() - filmStart),
        question,
        txHash: payHash,
        txHashes: [payHash],
        ledger: payFact.ledger,
        ledgerRead: {
          sender: ada.smartAccount,
          receiver: ben.smartAccount,
          coin: "USDC",
          tokenContract: chain.usdc,
          amountAtoms: receivedAtoms.toString(),
          senderDeltaAtoms: (adaUsdcAfter - adaUsdcBefore).toString(),
          usdcFeePaidBySenderAtoms: (adaUsdcBefore - adaUsdcAfter - receivedAtoms).toString(),
          successful: payFact.successful,
        },
        claude: opts.claude,
        pictures: pics,
      });
      stage.filmedSteps.push("payment-by-asking");
      persistStage();
      writeRunJson(opts.outDir, buildRunRecord("running"));
    }

    /* ── Step 4: The limit holds, then Ben takes his share out ── */
    if (shouldRun("limit-holds-and-exit")) {
      const startSec = roundSec(Date.now() - filmStart);
      const pics: string[] = [];
      log("Step 4a: agent tries to lend more than the signed rules allow");

      const vaultUsdcBefore = await tokenBalance(chain, chain.usdc, vaultAddress);
      const vaultXlmBefore = await tokenBalance(chain, chain.xlm, vaultAddress);
      const vaultBookBefore = await readVaultBook(chain, vaultAddress);
      const rulesNow = await readMandateActiveParams(chain, mandateAddress);
      const epoch = rulesNow.epoch ?? 1;

      const readRoot = async () => (await readContract(chain.client, authorityAddress, "root", [nativeToScVal(epoch, { type: "u32" }), nativeToScVal(0, { type: "u32" })])).value;
      let rootLease: bigint;
      const existingLease = await readRoot();
      if (existingLease !== null && existingLease !== undefined) {
        rootLease = BigInt(existingLease as bigint);
      } else {
        const rootFact = await submitOnce(chain, "open-root-usdc", agentKey, Operation.invokeContractFunction({
          contract: authorityAddress,
          function: "open_root",
          args: [Address.fromString(agentKey.publicKey()).toScVal(), nativeToScVal(0, { type: "u32" })],
        }), { contract: true });
        await recordLedger("open-root-usdc", rootFact.hash);
        rootLease = BigInt(await until("the agent's lease", readRoot, 60) as bigint);
      }

      const tooMuch = (vaultUsdcBefore * 80n) / 100n;
      const smallValid = vaultUsdcBefore / 10n > 0n ? vaultUsdcBefore / 10n : 1n;
      const sharedNonce = randomBytes(32);
      const sharedPlan = randomBytes(32);
      const sharedSnapshot = randomBytes(32);
      const sharedDeadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const makeTicket = (amountAtoms: bigint) => {
        const fields: [string, ReturnType<typeof nativeToScVal>][] = [
          ["action", nativeToScVal(1, { type: "u32" })],
          ["agent", Address.fromString(agentKey.publicKey()).toScVal()],
          ["amount", nativeToScVal(amountAtoms, { type: "i128" })],
          ["asset", Address.fromString(chain.usdc).toScVal()],
          ["deadline", nativeToScVal(sharedDeadline, { type: "u64" })],
          ["epoch", nativeToScVal(epoch, { type: "u32" })],
          ["lease", nativeToScVal(rootLease, { type: "u64" })],
          ["mandate_hash", xdr.ScVal.scvBytes(Buffer.from(rulesNow.hash!, "hex"))],
          ["min_effect", nativeToScVal(0n, { type: "i128" })],
          ["nonce", xdr.ScVal.scvBytes(sharedNonce)],
          ["plan_hash", xdr.ScVal.scvBytes(sharedPlan)],
          ["pool", Address.fromString(TESTNET_BLEND_POOL).toScVal()],
          ["snapshot_hash", xdr.ScVal.scvBytes(sharedSnapshot)],
        ];
        return xdr.ScVal.scvMap(fields.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })));
      };
      // 841 is the vault's "the group's cash would fall below what the signed rules keep".
      const refusedFact = await sendRefusedCall(chain, "agent-over-limit-supply", agentKey, vaultAddress, "execute", {
        args: [makeTicket(tooMuch)], allowed: [makeTicket(smallValid)], expected: "Error(Contract, #841)",
      });
      recordTx({
        label: "agent-over-limit-supply",
        hash: refusedFact.hash,
        ledger: refusedFact.ledger,
        status: refusedFact.status,
        feeCharged: refusedFact.feeCharged,
        contractErrors: refusedFact.contractErrors,
        at: new Date().toISOString(),
      });
      assert.equal(refusedFact.status, "FAILED", "SECURITY: over-limit agent call was accepted!");

      const vaultUsdcAfter = await tokenBalance(chain, chain.usdc, vaultAddress);
      const vaultXlmAfter = await tokenBalance(chain, chain.xlm, vaultAddress);
      const vaultBookAfter = await readVaultBook(chain, vaultAddress);
      assert.equal(vaultUsdcAfter, vaultUsdcBefore, "vault USDC moved on refused call!");
      assert.equal(vaultXlmAfter, vaultXlmBefore, "vault XLM moved on refused call!");
      assert.equal(vaultBookAfter, vaultBookBefore, "vault book changed on refused call!");

      await ada.page.goto(`${ORIGIN}/#/g/${groupId}/vault`);
      await ada.page.reload();
      await ada.page.getByText("Leaving now: about").waitFor();
      await sleep(PAUSE_MS);
      pics.push(await shot(ada, "04-vault-after-refused.png"));

      log("Step 4b: Ben takes his share out and has the money");
      const benUsdcBeforeExit = await tokenBalance(chain, chain.usdc, ben.smartAccount);
      const benXlmBeforeExit = await tokenBalance(chain, chain.xlm, ben.smartAccount);

      await ben.page.goto(`${ORIGIN}/#/g/${groupId}/vault?leave`);
      await ben.page.reload();
      await ben.page.getByRole("radio", { name: "All" }).click();
      await sleep(PAUSE_MS);
      pics.push(await shot(ben, "04-ben-leave-form.png"));

      const reviewLeave = ben.page.getByRole("button", { name: "Review" });
      await until("leave preview ready", () => reviewLeave.isEnabled(), 60);
      await reviewLeave.click();
      const exitRes = await approveSheet(ben, "Ben leaves group", true, "04-ben-leave-review.png");
      pics.push(...exitRes.pictures);

      const exitHash = exitRes.txHashes.at(-1)!;
      const exitFact = await recordLedger("ben-exit", exitHash);
      assert.equal(exitFact.successful, true, "Ben exit tx must succeed on-chain");

      const benUsdcAfterExit = await tokenBalance(chain, chain.usdc, ben.smartAccount);
      const benXlmAfterExit = await tokenBalance(chain, chain.xlm, ben.smartAccount);
      const usdcOut = benUsdcAfterExit - benUsdcBeforeExit;
      const xlmOut = benXlmAfterExit - benXlmBeforeExit;
      assert(usdcOut > 0n && xlmOut > 0n, `Ben should receive both coins on exit (got USDC=${usdcOut}, XLM=${xlmOut})`);

      await walletShows(benUsdcAfterExit);
      pics.push(await shot(ben, "04-ben-wallet-after.png"));

      steps.push({
        id: "limit-holds-and-exit",
        title: "The limit holds, and Ben takes his share out",
        startSec,
        endSec: roundSec(Date.now() - filmStart),
        question: null,
        txHash: refusedFact.hash,
        txHashes: [refusedFact.hash, exitHash],
        ledger: exitFact.ledger,
        ledgerRead: {
          refusedAttempt: {
            txHash: refusedFact.hash,
            ledger: refusedFact.ledger,
            status: refusedFact.status,
            contractErrors: refusedFact.contractErrors,
            attemptedUsdcAtoms: tooMuch.toString(),
            vaultUsdcBeforeAtoms: vaultUsdcBefore.toString(),
            vaultUsdcAfterAtoms: vaultUsdcAfter.toString(),
            vaultXlmBeforeAtoms: vaultXlmBefore.toString(),
            vaultXlmAfterAtoms: vaultXlmAfter.toString(),
          },
          benExit: {
            txHash: exitHash,
            ledger: exitFact.ledger,
            sender: vaultAddress,
            receiver: ben.smartAccount,
            usdcReceivedAtoms: usdcOut.toString(),
            xlmReceivedAtoms: xlmOut.toString(),
          },
        },
        claude: opts.claude,
        pictures: pics,
      });
      stage.filmedSteps.push("limit-holds-and-exit");
      persistStage();
      writeRunJson(opts.outDir, buildRunRecord("running"));
    }

    await sleep(2 * PAUSE_MS);

    // Grab video paths and close filmed contexts so WebM files flush completely.
    const adaVid = ada.page.video();
    const benVid = ben.page.video();
    await adaCtx.close();
    adaCtx = undefined;
    await benCtx.close();
    benCtx = undefined;
    const adaVideoPath = adaVid ? await adaVid.path() : null;
    const benVideoPath = benVid ? await benVid.path() : null;
    if (adaVideoPath) copyFileSync(adaVideoPath, path.join(opts.outDir, "ada.webm"));
    if (benVideoPath) copyFileSync(benVideoPath, path.join(opts.outDir, "ben.webm"));

    await completeTxs();
    xlmSpent = await computeXlmSpent();
    runStatus = "done";
    writeRunJson(opts.outDir, buildRunRecord("done"));
    log(`ALL DONE. Output saved to ${opts.outDir}`);
    log(`Faucet XLM spent (net across service accounts): ${xlmSpent.toFixed(4)} XLM`);
    for (const s of steps) log(`  ${s.id}: ${s.startSec}s-${s.endSec}s hash=${s.txHash ?? "none"}`);
    if (pageErrors.length > 0) finding(`Page errors observed: ${pageErrors.join(" | ")}`);
  } catch (err: unknown) {
    runStatus = "stopped";
    const message = (err as Error).message ?? String(err);
    await completeTxs().catch(() => {});
    xlmSpent = await computeXlmSpent().catch(() => null);
    const diagDir = await writeStoppedDiagnostics({
      outDir: opts.outDir,
      adaPage: adaPageForDiag,
      benPage: benPageForDiag,
      consoleErrors,
      pageErrors,
      apiLines,
      refusals,
      errorMessage: message,
    }).catch(() => "");
    writeRunJson(opts.outDir, buildRunRecord("stopped", { stoppedReason: sanitizeSecretText(message), diagnosticsDir: diagDir }));
    if (diagDir) console.error(`[show] Diagnostics saved to ${diagDir}`);
    throw err;
  } finally {
    await adaCtx?.close().catch(() => {});
    await benCtx?.close().catch(() => {});
    await browser?.close().catch(() => {});
    webProc?.kill("SIGTERM");
    await apiStop?.().catch(() => {});
    await pretendClaude?.close().catch(() => {});
    if (!keepStage || runStatus === "done" && !opts.prepareDir && !opts.fromDir) {
      await pool.query("ALTER ROLE sync_ai PASSWORD NULL").catch(() => {});
      await pool.end().catch(() => {});
      await adminDb(`DROP DATABASE IF EXISTS ${stage.dbName} WITH (FORCE)`).catch(() => {});
    } else {
      await pool.end().catch(() => {});
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err: unknown) => {
  console.error(sanitizeSecretText((err as Error).stack ?? String(err)));
  process.exit(1);
});
