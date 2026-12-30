/**
 * Shared helpers for `show-run.ts`: argument validation, testnet ledger reads, unknown-outcome lookup,
 * pretend Claude router, and run record formatting. Keeps zero secrets on disk and never echoes keys.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import { createServer } from "node:http";
import path from "node:path";
import { Account, Address, Asset, Keypair, nativeToScVal, Operation, rpc, type Transaction, TransactionBuilder, xdr } from "../../../../packages/identity/test/sdk.ts";
import { createChainClient, readBalances, readContract } from "../../../../packages/chain-stellar/src/index.ts";
import { json, pretendClaude, USAGE, type Asked, type Behaviour } from "../../../../tests/integration/ai-turns/claude.ts";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const TESTNET_HORIZON_URL = "https://horizon-testnet.stellar.org";
export const TESTNET_FRIENDBOT_URL = "https://friendbot.stellar.org";
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const TESTNET_BLEND_POOL = "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW";
export const TESTNET_USDC_ASSET = new Asset("USDC", TESTNET_USDC_ISSUER);

export const WEB_PORT = 5413;
export const API_PORT = 5414;
export const MAILBOX_PORT = 5415;
export const FORBIDDEN_PORTS = new Set([5250, 8850, 8851, 8862]);
export const FORBIDDEN_DB_PORT = "55439";
export const ALL_LOOKUPS = "money_options,coin_market,coin_facts,mood,look_back,draft_rules,draft_actions";
export const UNIT = 10_000_000n;

export type ClaudeMode = "pretend" | "real";
export type ShowStepId = "ask-options" | "rules-by-asking" | "payment-by-asking" | "limit-holds-and-exit";
export const SHOW_STEP_IDS: readonly ShowStepId[] = ["ask-options", "rules-by-asking", "payment-by-asking", "limit-holds-and-exit"];

const STEP_ALIASES: Readonly<Record<string, ShowStepId>> = {
  "1": "ask-options",
  "ask-options": "ask-options",
  "2": "rules-by-asking",
  "rules-by-asking": "rules-by-asking",
  "3": "payment-by-asking",
  "payment-by-asking": "payment-by-asking",
  "4": "limit-holds-and-exit",
  "limit-holds-and-exit": "limit-holds-and-exit",
};

export interface ShowOptions {
  readonly claude: ClaudeMode;
  readonly outDir: string;
  readonly databaseUrl: string;
  readonly webPort: number;
  readonly apiPort: number;
  readonly mailboxPort: number;
  readonly prepareDir: string | null;
  readonly fromDir: string | null;
  readonly onlySteps: readonly ShowStepId[] | null;
}

export class ShowConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShowConfigError";
  }
}

export function sanitizeSecretText(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED_KEY]")
    .replace(/\bS[A-Z2-7]{55}\b/g, "[REDACTED_SECRET]")
    .replace(/postgres:\/\/[^:\s/]+:[^@\s/]+@/g, "postgres://[REDACTED]@");
}

function isInsideRepo(folder: string, repoRoot: string): boolean {
  const rel = path.relative(path.resolve(repoRoot), path.resolve(folder));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function parseShowOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  repoRoot = path.resolve(new URL("../../../..", import.meta.url).pathname),
): ShowOptions {
  let claudeRaw = "pretend";
  let outDir = "";
  let prepareDir: string | null = null;
  let fromDir: string | null = null;
  let onlyRaw: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--claude") {
      claudeRaw = argv[++i] ?? "";
    } else if (arg.startsWith("--claude=")) {
      claudeRaw = arg.slice("--claude=".length);
    } else if (arg === "--out") {
      outDir = argv[++i] ?? "";
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (arg === "--prepare") {
      prepareDir = argv[++i] ?? "";
    } else if (arg.startsWith("--prepare=")) {
      prepareDir = arg.slice("--prepare=".length);
    } else if (arg === "--from") {
      fromDir = argv[++i] ?? "";
    } else if (arg.startsWith("--from=")) {
      fromDir = arg.slice("--from=".length);
    } else if (arg === "--only") {
      onlyRaw = argv[++i] ?? "";
    } else if (arg.startsWith("--only=")) {
      onlyRaw = arg.slice("--only=".length);
    } else {
      throw new ShowConfigError(`Unknown option: ${arg}`);
    }
  }
  if (claudeRaw !== "pretend" && claudeRaw !== "real") {
    throw new ShowConfigError(`--claude must be "pretend" or "real", got "${claudeRaw}".`);
  }
  if (!outDir.trim()) {
    throw new ShowConfigError("--out requires a folder path.");
  }
  if (prepareDir !== null && !prepareDir.trim()) {
    throw new ShowConfigError("--prepare requires a folder path.");
  }
  if (fromDir !== null && !fromDir.trim()) {
    throw new ShowConfigError("--from requires a folder path.");
  }
  if (prepareDir && fromDir) {
    throw new ShowConfigError("Use either --prepare or --from, not both.");
  }
  if (prepareDir && isInsideRepo(prepareDir, repoRoot)) {
    throw new ShowConfigError("--prepare folder must be outside the repository.");
  }
  if (fromDir && isInsideRepo(fromDir, repoRoot)) {
    throw new ShowConfigError("--from folder must be outside the repository.");
  }
  let onlySteps: ShowStepId[] | null = null;
  if (onlyRaw !== null) {
    if (!fromDir) {
      throw new ShowConfigError("--only requires --from <stage-folder>.");
    }
    onlySteps = onlyRaw.split(",").map((name) => {
      const step = STEP_ALIASES[name.trim()];
      if (!step) throw new ShowConfigError(`--only takes 1..4 or ${SHOW_STEP_IDS.join(", ")}, several with commas.`);
      return step;
    });
  }
  // Never start anything when --claude real is requested without the key.
  if (claudeRaw === "real" && (!env.ANTHROPIC_API_KEY || !env.ANTHROPIC_API_KEY.trim())) {
    throw new ShowConfigError("Claude is set to real, but ANTHROPIC_API_KEY is not set. Set ANTHROPIC_API_KEY and try again.");
  }
  const webPort = Number(env.WEB_PORT ?? WEB_PORT);
  const apiPort = Number(env.API_PORT ?? API_PORT);
  const mailboxPort = Number(env.MAILBOX_PORT ?? MAILBOX_PORT);
  for (const [label, port] of [["WEB_PORT", webPort], ["API_PORT", apiPort], ["MAILBOX_PORT", mailboxPort]] as const) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new ShowConfigError(`${label} must be a valid port number.`);
    }
    if (FORBIDDEN_PORTS.has(port)) {
      throw new ShowConfigError(`${label}=${port} belongs to the running app and must not be used.`);
    }
  }
  if (!outDir) throw new ShowConfigError("Say with --out where the films and pictures go.");
  const databaseUrl = env.SYNC_TEST_DATABASE_URL ?? "";
  if (!databaseUrl) throw new ShowConfigError("SYNC_TEST_DATABASE_URL is not set. It names the throwaway test server.");
  let parsedDb: URL;
  try {
    parsedDb = new URL(databaseUrl);
  } catch {
    throw new ShowConfigError("SYNC_TEST_DATABASE_URL is not a valid database URL.");
  }
  if (parsedDb.port === FORBIDDEN_DB_PORT || !parsedDb.port) {
    throw new ShowConfigError(`Database port ${parsedDb.port || "(default)"} is not allowed. Use port 55440.`);
  }
  return {
    claude: claudeRaw,
    outDir,
    databaseUrl,
    webPort,
    apiPort,
    mailboxPort,
    prepareDir: prepareDir ? path.resolve(prepareDir) : null,
    fromDir: fromDir ? path.resolve(fromDir) : null,
    onlySteps,
  };
}

/** Build the minimal child environment for the real API process. ANTHROPIC_API_KEY goes only here. */
export function realApiEnv(base: {
  databaseUrl: string;
  origin: string;
  apiPort: number;
  signedBytesKeys: string;
  aiTextKeys: string;
  aiDatabasePassword: string;
  sponsorSecret: string;
  agentPublicKey: string;
  relayerSecret: string;
  groupWasmHashes: string;
  anthropicApiKey: string;
  path?: string;
}): NodeJS.ProcessEnv {
  if (!base.anthropicApiKey.trim()) {
    throw new ShowConfigError("Claude is set to real, but ANTHROPIC_API_KEY is not set. Set ANTHROPIC_API_KEY and try again.");
  }
  return {
    PATH: base.path ?? process.env.PATH ?? "",
    DATABASE_URL: base.databaseUrl,
    PUBLIC_ORIGIN: base.origin,
    PORT: String(base.apiPort),
    ALLOW_EMULATOR_PASSKEYS: "1",
    WALLETS_EXTERNAL: "1",
    PAYMENTS_ENABLED: "1",
    PAYMENTS_RELAYED: "1",
    PAYMENTS_ACTIVATION: "1",
    PAYMENT_REQUESTS: "1",
    ASSET_GROUPS: "1",
    SIGNED_BYTES_KEYS: base.signedBytesKeys,
    STELLAR_RPC_URL: TESTNET_RPC_URL,
    STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    GROUP_WASM_HASHES: base.groupWasmHashes,
    SPONSOR_SECRET_KEY: base.sponsorSecret,
    AGENT_PUBLIC_KEY: base.agentPublicKey,
    RELAYER_SECRET_KEY: base.relayerSecret,
    AI_ENABLED: "1",
    AI_LOOKUPS: ALL_LOOKUPS,
    AI_DATABASE_PASSWORD: base.aiDatabasePassword,
    AI_TEXT_KEYS: base.aiTextKeys,
    AI_OWNER: "api-show",
    ANTHROPIC_API_KEY: base.anthropicApiKey,
  };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, probe: () => T | Promise<T>, seconds = 60): Promise<NonNullable<Awaited<T>>> {
  const end = Date.now() + seconds * 1000;
  for (; Date.now() < end; await sleep(200)) {
    const found = await probe();
    if (found) return found as NonNullable<Awaited<T>>;
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const isPortFree = (port: number, host = "127.0.0.1") => new Promise<boolean>((resolve) => {
  const server = createServer();
  server.once("error", () => resolve(false));
  server.listen(port, host, () => server.close(() => resolve(true)));
});

export const canConnect = (port: number, host = "127.0.0.1") => new Promise<boolean>((resolve) => {
  const socket = net.connect({ host, port, timeout: 1500 });
  const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
  socket.once("connect", () => done(true)).once("error", () => done(false)).once("timeout", () => done(false));
});

/** Stand-in Claude that routes the show's three questions to the exact tools without any external call. */
export async function startShowPretendClaude() {
  const claude = await pretendClaude();
  const questionOf = (asked: Asked): string => asked.body.messages[0]!.content[0]!.text ?? "";
  const lookedUp = (asked: Asked) => asked.body.messages.slice(3).flatMap((m) =>
    m.content.filter((b) => b.type === "tool_result").map((b) => JSON.parse(b.content ?? "{}") as { ok?: boolean; cards?: unknown[] }),
  );
  const reply = (content: unknown[], stop_reason: string): Behaviour => (response, asked) => json(response, 200, {
    id: "msg_show_pretend", type: "message", role: "assistant", model: asked.body.model, content, stop_reason, stop_sequence: null, usage: USAGE,
  });
  const cardAnswer = reply([{ type: "text", text: JSON.stringify({ outcome: "ANSWER", ask: "NOTHING", blocks: [], unknown: [], buttons: [] }) }], "end_turn");
  const callOne = (name: string, input: Record<string, unknown>) =>
    reply([{ type: "tool_use", id: `toolu_${randomBytes(4).toString("hex")}`, name, input, caller: { type: "direct" } }], "tool_use");

  const router: Behaviour = (response, asked) => {
    const words = questionOf(asked).toLowerCase();
    if (lookedUp(asked).length > 0) return cardAnswer(response, asked);
    if (words.includes("write the rules") || words.includes("draft the rules") || words.includes("keep 45%")) {
      return callOne("draft", { kind: "RULES" })(response, asked);
    }
    if (words.includes("send ") || words.includes("pay ")) {
      return callOne("draft", { kind: "PAYMENT" })(response, asked);
    }
    if (words.includes("could we do") || words.includes("options")) {
      return callOne("money_options", { coin: "USDC", days: "NONE", cash: "NONE" })(response, asked);
    }
    return cardAnswer(response, asked);
  };
  claude.script([], router);
  return claude;
}

/* ── Testnet ledger helpers ── */

export function createShowChain() {
  const client = createChainClient({ rpcUrl: TESTNET_RPC_URL });
  const passphrase = client.network.passphrase;
  const usdc = TESTNET_USDC_ASSET.contractId(passphrase);
  const xlm = Asset.native().contractId(passphrase);
  const node = async () => (await client.rpc()) as rpc.Server;
  return { client, passphrase, usdc, xlm, node };
}
export type ShowChain = ReturnType<typeof createShowChain>;

export async function fundWithFriendbot(pair: Keypair): Promise<void> {
  const exists = await fetch(`${TESTNET_HORIZON_URL}/accounts/${pair.publicKey()}`);
  if (exists.ok) return;
  const res = await fetch(`${TESTNET_FRIENDBOT_URL}/?addr=${pair.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot refused ${pair.publicKey()}: ${res.status}`);
  await until(`friendbot account ${pair.publicKey().slice(0, 6)}`, async () => (await fetch(`${TESTNET_HORIZON_URL}/accounts/${pair.publicKey()}`)).ok, 30);
}

export async function nativeStroops(publicKey: string): Promise<bigint> {
  const res = await fetch(`${TESTNET_HORIZON_URL}/accounts/${publicKey}`);
  if (!res.ok) return 0n;
  const body = await res.json() as { balances: { asset_type: string; balance: string }[] };
  const native = body.balances.find((b) => b.asset_type === "native");
  if (!native) return 0n;
  const [whole, frac = ""] = native.balance.split(".");
  return BigInt(whole!) * UNIT + BigInt(frac.padEnd(7, "0").slice(0, 7));
}

export async function tokenBalance(chain: ShowChain, token: string, holder: string): Promise<bigint> {
  return (await readBalances(chain.client, [{ token, holder }]))[0]!.atoms;
}

export interface LedgerTxFact {
  readonly hash: string;
  readonly successful: boolean;
  readonly ledger: number;
  readonly feeCharged: string;
  readonly contractErrors: string[];
  readonly status: "SUCCESS" | "FAILED";
}

type HorizonTx = { successful: boolean; ledger: number; fee_charged: string };

/** Horizon can be a few seconds behind the RPC node, so it is asked for a while. Null when it never has it. */
async function horizonTransaction(hash: string, seconds: number): Promise<HorizonTx | null> {
  for (const end = Date.now() + seconds * 1000; ; await sleep(1000)) {
    const res = await fetch(`${TESTNET_HORIZON_URL}/transactions/${hash}`);
    if (res.ok) return await res.json() as HorizonTx;
    if (Date.now() > end) return null;
  }
}

/** The contract error numbers named in a transaction's diagnostic events. */
export function contractErrorsOf(events: readonly xdr.DiagnosticEvent[]): string[] {
  const found: string[] = [];
  for (const { event } of events) {
    if (event.body.type !== "v0") continue;
    for (const value of [...event.body.v0.topics, event.body.v0.data]) {
      if (value.type === "scvError" && value.error.type === "sceContract") found.push(`Error(Contract, #${value.error.contractCode})`);
    }
  }
  return [...new Set(found)];
}

/** Look up a transaction hash on Soroban RPC / Horizon; never resends. Ledger and fee are what the ledger says. */
export async function lookupTransaction(chain: ShowChain, hash: string, maxAttempts = 60): Promise<LedgerTxFact> {
  const server = await chain.node();
  let result = await server.getTransaction(hash);
  for (let i = 1; i < maxAttempts && result.status === rpc.Api.GetTransactionStatus.NOT_FOUND; i++) {
    await sleep(1000);
    result = await server.getTransaction(hash);
  }
  // Horizon is the second source, both for an outcome the node no longer keeps and for the fee.
  const horizon = await horizonTransaction(hash, 30);
  if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    if (!horizon) throw new Error(`Transaction outcome unknown for ${hash}; look it up before sending anything again.`);
    return {
      hash, successful: horizon.successful, ledger: horizon.ledger, feeCharged: horizon.fee_charged, contractErrors: [],
      status: horizon.successful ? "SUCCESS" : "FAILED",
    };
  }
  const successful = result.status === rpc.Api.GetTransactionStatus.SUCCESS;
  return {
    hash,
    successful,
    ledger: horizon?.ledger ?? result.ledger,
    feeCharged: horizon?.fee_charged ?? result.resultXdr.feeCharged.toString(),
    contractErrors: successful ? [] : contractErrorsOf(result.diagnosticEventsXdr ?? []),
    status: successful ? "SUCCESS" : "FAILED",
  };
}

/** Sends one signed transaction once; if the answer is unclear, the hash is looked up instead of sending again. */
async function sendOnce(chain: ShowChain, label: string, by: Keypair, tx: Transaction): Promise<LedgerTxFact> {
  const server = await chain.node();
  tx.sign(by);
  const hash = Buffer.from(tx.hash()).toString("hex");
  console.log(`        ${label} ${hash}`);
  try {
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new Error(`the node did not take it (${sent.errorResult?.result.type ?? "no reason given"})`);
  } catch (err) {
    console.log(`        ${label}: ${(err as Error).message}; looking up ${hash} instead of sending again`);
  }
  return lookupTransaction(chain, hash);
}

/** Submit one signed transaction once and insist that it succeeded. */
export async function submitOnce(
  chain: ShowChain,
  label: string,
  by: Keypair,
  operation: xdr.Operation,
  options: { contract?: boolean } = {},
): Promise<LedgerTxFact> {
  const server = await chain.node();
  const built = new TransactionBuilder(await server.getAccount(by.publicKey()), { fee: "10000", networkPassphrase: chain.passphrase })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const fact = await sendOnce(chain, label, by, options.contract ? await server.prepareTransaction(built) : built);
  if (!fact.successful) throw new Error(`${label} ${fact.hash} failed on ledger ${fact.ledger}: ${fact.contractErrors.join(", ")}`);
  return fact;
}

/** A contract call with the caller's own authorisation for exactly these arguments. */
export function ownCall(contract: string, fn: string, args: xdr.ScVal[]): xdr.Operation {
  return Operation.invokeContractFunction({
    contract,
    function: fn,
    args,
    auth: [new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args,
        })),
        subInvocations: [],
      }),
    })],
  });
}

/**
 * Has the ledger itself refuse a call. A node will not prepare a call that fails, so what it may read and write is taken
 * from the same call with `allowed` arguments. Before anything is sent the real call is simulated, and it goes out only
 * if the contract refuses it for `expected`, so that a refusal for some other reason is never shown as the limit.
 */
export async function sendRefusedCall(
  chain: ShowChain,
  label: string,
  by: Keypair,
  contract: string,
  fn: string,
  call: { args: xdr.ScVal[]; allowed: xdr.ScVal[]; expected: string },
): Promise<LedgerTxFact> {
  const server = await chain.node();
  const account = await server.getAccount(by.publicKey());
  const build = (args: xdr.ScVal[], data?: xdr.SorobanTransactionData) => {
    // A fresh copy each time: building a transaction moves the account's sequence on.
    const builder = new TransactionBuilder(new Account(account.accountId(), account.sequenceNumber()), { fee: "200000", networkPassphrase: chain.passphrase })
      .addOperation(ownCall(contract, fn, args))
      .setTimeout(120);
    if (data) builder.setSorobanData(data);
    return builder.build();
  };
  const tried = await server.simulateTransaction(build(call.args));
  assert(rpc.Api.isSimulationError(tried), `${label}: the simulation did not refuse the call, so it is not sent`);
  assert(tried.error.includes(call.expected), `${label}: expected ${call.expected}, the simulation said: ${tried.error.slice(0, 300)}`);
  const room = await server.simulateTransaction(build(call.allowed));
  assert(rpc.Api.isSimulationSuccess(room), `${label}: the allowed call does not simulate either`);
  return sendOnce(chain, label, by, build(call.args, room.transactionData.build()));
}

/** Buy test USDC on the Stellar testnet DEX using faucet XLM from the ephemeral wallet. */
export async function buyTestUsdc(chain: ShowChain, wallet: Keypair, atoms: bigint): Promise<string[]> {
  const hashes: string[] = [];
  const res = await fetch(`${TESTNET_HORIZON_URL}/accounts/${wallet.publicKey()}`);
  assert(res.ok, `wallet account ${wallet.publicKey()} not funded`);
  const account = await res.json() as { balances: { asset_code?: string; asset_issuer?: string; balance: string }[] };
  const line = account.balances.find((b) => b.asset_code === "USDC" && b.asset_issuer === TESTNET_USDC_ISSUER);
  if (!line) {
    const f = await submitOnce(chain, "trustline", wallet, Operation.changeTrust({ asset: TESTNET_USDC_ASSET }));
    hashes.push(f.hash);
  }
  const currentAtoms = line ? BigInt(line.balance.replace(".", "")) : 0n;
  const missing = atoms - currentAtoms;
  if (missing <= 0n) return hashes;
  const want = `${missing / UNIT}.${String(missing % UNIT).padStart(7, "0")}`;
  const pathUrl = `${TESTNET_HORIZON_URL}/paths/strict-receive?source_assets=native&destination_asset_type=credit_alphanum4&destination_asset_code=USDC&destination_asset_issuer=${TESTNET_USDC_ISSUER}&destination_amount=${want}`;
  const paths = await (await fetch(pathUrl)).json() as {
    _embedded: { records: { source_amount: string; path: { asset_type: string; asset_code?: string; asset_issuer?: string }[] }[] };
  };
  const best = paths._embedded.records.sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
  if (!best || Number(best.source_amount) > 25) {
    throw new Error(`no testnet DEX path to ${want} USDC for 25 XLM or less`);
  }
  const f = await submitOnce(chain, "buy-usdc", wallet, Operation.pathPaymentStrictReceive({
    sendAsset: Asset.native(),
    sendMax: (Number(best.source_amount) * 1.1).toFixed(7),
    destination: wallet.publicKey(),
    destAsset: TESTNET_USDC_ASSET,
    destAmount: want,
    path: best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!))),
  }));
  hashes.push(f.hash);
  return hashes;
}

export const transferToken = (chain: ShowChain, label: string, token: string, from: Keypair, to: string, atoms: bigint) =>
  submitOnce(chain, label, from, Operation.invokeContractFunction({
    contract: token,
    function: "transfer",
    args: [Address.fromString(from.publicKey()).toScVal(), Address.fromString(to).toScVal(), nativeToScVal(atoms, { type: "i128" })],
  }), { contract: true });

export interface ShowStepRecord {
  readonly id: string;
  readonly title: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly question: string | null;
  readonly txHash: string | null;
  readonly txHashes: string[];
  readonly ledger: number | null;
  readonly ledgerRead: Record<string, unknown>;
  readonly claude: ClaudeMode;
  readonly pictures: string[];
}

export function roundSec(ms: number): number {
  return Math.round(ms / 100) / 10;
}

export async function readVaultBook(chain: ShowChain, vault: string): Promise<string> {
  const res = await readContract(chain.client, vault, "book", []);
  return JSON.stringify(res.value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

export async function readMandateActiveParams(chain: ShowChain, mandate: string): Promise<{ hash: string | null; version: number | null; epoch: number | null; minLiquidBpsUsdc: number | null; minLiquidBpsXlm: number | null; poolExposureUsdc: number | null }> {
  const active = await readContract(chain.client, mandate, "active", []);
  const val = active.value as { hash?: Uint8Array; epoch?: number; params?: { version?: number; assets?: { min_liquid_bps?: number }[]; pools?: { asset?: number; max_exposure_bps?: number }[] } } | null;
  if (!val) return { hash: null, version: null, epoch: null, minLiquidBpsUsdc: null, minLiquidBpsXlm: null, poolExposureUsdc: null };
  return {
    hash: val.hash ? Buffer.from(val.hash).toString("hex") : null,
    version: val.params?.version ?? null,
    epoch: val.epoch ?? null,
    minLiquidBpsUsdc: val.params?.assets?.[0]?.min_liquid_bps ?? null,
    minLiquidBpsXlm: val.params?.assets?.[1]?.min_liquid_bps ?? null,
    poolExposureUsdc: val.params?.pools?.find((p) => p.asset === 0)?.max_exposure_bps ?? null,
  };
}

/* ── Resumable stage state & diagnostics ── */

export interface SavedMember {
  name: string;
  username: string;
  userId: string;
  smartAccount: string;
  storageState: unknown;
  credentials: unknown[];
}

export interface SentTxRecord {
  label: string;
  hash: string;
  ledger: number | null;
  status: "SUCCESS" | "FAILED" | "SUBMITTED";
  feeCharged: string | null;
  contractErrors?: string[];
  at: string;
}

export interface StageState {
  dbName: string;
  signedBytesKeys: string;
  aiTextKeys: string;
  aiDbPassword: string;
  keys: { sponsor: string; agent: string; payments: string; wallet: string };
  startingXlmTotal: string;
  tries: number;
  done: Record<string, boolean>;
  ada: SavedMember | null;
  ben: SavedMember | null;
  groupId: string | null;
  contracts: { vault: string; mandate: string; authority: string } | null;
  initialRulesHash: string | null;
  txsSent: SentTxRecord[];
  filmedSteps: ShowStepId[];
}

export function loadStage(folder: string): StageState {
  const file = path.join(folder, "stage.json");
  if (!existsSync(file)) {
    throw new ShowConfigError(`Stage file not found: ${file}`);
  }
  return JSON.parse(readFileSync(file, "utf8")) as StageState;
}

export function saveStage(folder: string, state: StageState): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  const target = path.join(folder, "stage.json");
  const tmp = path.join(folder, `stage.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

export function writeRunJson(outDir: string, record: unknown): void {
  mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, "run.json");
  const tmp = path.join(outDir, `run.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, target);
}

export async function writeStoppedDiagnostics(opts: {
  outDir: string;
  adaPage?: { url(): string; screenshot(o: { path: string }): Promise<unknown>; locator(s: string): { innerText(): Promise<string> } } | undefined;
  benPage?: { url(): string; screenshot(o: { path: string }): Promise<unknown>; locator(s: string): { innerText(): Promise<string> } } | undefined;
  consoleErrors: readonly string[];
  pageErrors: readonly string[];
  apiLines: readonly string[];
  refusals: readonly unknown[];
  errorMessage: string;
}): Promise<string> {
  const dir = path.join(opts.outDir, "stopped");
  mkdirSync(dir, { recursive: true });
  for (const [label, page] of [["ada", opts.adaPage], ["ben", opts.benPage]] as const) {
    if (!page) continue;
    await page.screenshot({ path: path.join(dir, `${label}.png`) }).catch(() => {});
    const url = (() => { try { return page.url(); } catch { return "(closed)"; } })();
    const body = await page.locator("body").innerText().catch(() => "(unreadable)");
    writeFileSync(path.join(dir, `${label}.txt`), `URL: ${url}\n\n${sanitizeSecretText(body)}\n`);
  }
  writeFileSync(
    path.join(dir, "console-errors.txt"),
    sanitizeSecretText([
      `ERROR: ${opts.errorMessage}`,
      "",
      "--- page errors ---",
      ...opts.pageErrors,
      "",
      "--- console errors ---",
      ...opts.consoleErrors,
    ].join("\n")) + "\n",
  );
  writeFileSync(path.join(dir, "refused-requests.json"), sanitizeSecretText(JSON.stringify(opts.refusals, null, 2)) + "\n");
  writeFileSync(
    path.join(dir, "api-tail.txt"),
    sanitizeSecretText(opts.apiLines.slice(-120).join("\n")) + "\n",
  );
  return dir;
}
