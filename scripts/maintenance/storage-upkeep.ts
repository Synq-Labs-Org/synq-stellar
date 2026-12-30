/**
 * Scheduled upkeep for every contract the app depends on. Off by default and a dry run unless both flags are given.
 *
 *   node scripts/maintenance/storage-upkeep.ts --quote 30   read-only cost of adding 30 days (testnet reads/sims)
 *   node scripts/maintenance/storage-upkeep.ts --status --database-url <url>   has it stopped? exit code 2 if so
 *   node scripts/maintenance/storage-upkeep.ts --enable     dry run: inventory, plan and simulated fees only
 *   node scripts/maintenance/storage-upkeep.ts --enable --send --key-file <file> --database-url <url>
 *
 * Testnet only. The paying account is its own (--source or STORAGE_UPKEEP_SOURCE) and is refused if it is the
 * sponsor or a listed exit pool. Nothing is signed or sent unless --enable --send are both present.
 * `--status` judges the worker's own settings (STORAGE_UPKEEP_*) and needs no key and no node, so a scheduler that
 * does not depend on the worker can run it.
 */
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Keypair, StrKey } from "../../packages/identity/test/sdk.ts";
import { createChainClient } from "../../packages/chain-stellar/src/index.ts";
import { createPool } from "../../packages/ledger/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../packages/domain/src/index.ts";
import {
  configFromEnv, contractRef, createPostgresUpkeepStore, createUpkeepRunner, createMemoryUpkeepStore, loadInventoryRows,
  quoteUpkeep, upkeepHealth, type InventoryRows, type UpkeepConfig,
} from "../../packages/storage-lifecycle/src/index.ts";
import { upkeepTransport } from "./extend-contract-lifetime.ts";

const ROOT = new URL("../../", import.meta.url);

interface Deployment { readonly sponsor?: string; readonly [key: string]: unknown }

function deployment(): Deployment {
  const file = new URL("tests/fixtures/recorded/payment-router-deployment.json", ROOT);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Deployment : {};
}

function keypairFile(path: string): Keypair {
  try {
    return Keypair.fromSecret(readFileSync(path, "utf8").trim());
  } catch {
    throw new Error("the key file could not be read as a secret seed");
  }
}

const EMPTY_ROWS: InventoryRows = { groups: [], totalGroups: 0, receivers: [], totalReceivers: 0, accounts: [], totalAccounts: 0 };

async function main(): Promise<void> {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    enable: { type: "boolean", default: false },
    send: { type: "boolean", default: false },
    quote: { type: "string" },
    source: { type: "string" },
    "key-file": { type: "string" },
    rpc: { type: "string" },
    "database-url": { type: "string" },
    extra: { type: "string" },
    "extra-contract": { type: "string" },
    "exit-pool": { type: "string" },
    forbidden: { type: "string" },
    static: { type: "boolean", default: false },
    status: { type: "boolean", default: false },
    "extend-below-days": { type: "string" },
    "extend-to-days": { type: "string" },
    "daily-stroops": { type: "string" },
    "monthly-stroops": { type: "string" },
    "min-reserve-stroops": { type: "string" },
    "max-transactions": { type: "string" },
    "max-groups": { type: "string" },
    "max-receivers": { type: "string" },
    "max-accounts": { type: "string" },
    "no-accounts": { type: "boolean", default: false },
    "no-receivers": { type: "boolean", default: false },
    "no-groups": { type: "boolean", default: false },
  } });
  if (values.send && !values.enable) throw new Error("--send also needs --enable; off by default");
  if (values.status) {
    const url = values["database-url"] ?? process.env.DATABASE_URL;
    if (!url) throw new Error("--status needs --database-url or DATABASE_URL");
    const pool = createPool(url);
    try {
      const health = upkeepHealth(await createPostgresUpkeepStore(pool).health(), configFromEnv(process.env), new Date());
      console.log(health.ok ? "storage upkeep: ok" : health.problems.map((p) => `STORAGE UPKEEP ALARM: ${p}`).join("\n"));
      if (!health.ok) process.exitCode = 2;
    } finally {
      await pool.end();
    }
    return;
  }
  const dep = deployment();
  const env: Record<string, string | undefined> = { ...process.env };
  if (values.rpc) env.STORAGE_UPKEEP_RPC_URL = values.rpc;
  if (values["extend-below-days"]) env.STORAGE_UPKEEP_EXTEND_BELOW_DAYS = values["extend-below-days"];
  if (values["extend-to-days"]) env.STORAGE_UPKEEP_EXTEND_TO_DAYS = values["extend-to-days"];
  if (values["daily-stroops"]) env.STORAGE_UPKEEP_DAILY_STROOPS = values["daily-stroops"];
  if (values["monthly-stroops"]) env.STORAGE_UPKEEP_MONTHLY_STROOPS = values["monthly-stroops"];
  if (values["min-reserve-stroops"]) env.STORAGE_UPKEEP_MIN_RESERVE_STROOPS = values["min-reserve-stroops"];
  if (values["max-transactions"]) env.STORAGE_UPKEEP_MAX_TRANSACTIONS = values["max-transactions"];
  if (values["max-groups"]) env.STORAGE_UPKEEP_MAX_GROUPS = values["max-groups"];
  if (values["max-receivers"]) env.STORAGE_UPKEEP_MAX_RECEIVERS = values["max-receivers"];
  if (values["max-accounts"]) env.STORAGE_UPKEEP_MAX_ACCOUNTS = values["max-accounts"];
  if (values.source) env.STORAGE_UPKEEP_SOURCE = values.source;

  const extras = [values.extra, values["extra-contract"]].filter((x): x is string => Boolean(x))
    .flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean).map((part) => {
      const at = part.indexOf("=");
      if (at <= 0 || at === part.length - 1) throw new Error("--extra must be name=address");
      return contractRef(part.slice(0, at).trim(), part.slice(at + 1).trim());
    });
  const forbidden = [
    ...(dep.sponsor ? [dep.sponsor] : []),
    ...(values["exit-pool"] ?? "").split(","),
    ...(values.forbidden ?? "").split(","),
  ].map((x) => x.trim()).filter(Boolean);
  const base = configFromEnv(env);
  const overrides: Partial<UpkeepConfig> = {
    enabled: values.enable || values.quote !== undefined,
    send: values.send,
    networkPassphrase: TESTNET_PASSPHRASE,
    ...(extras.length ? { extraContracts: [...base.extraContracts, ...extras] } : {}),
    ...(forbidden.length ? { forbiddenSources: [...new Set([...base.forbiddenSources, ...forbidden])] } : {}),
    ...(values["no-accounts"] ? { includeAccounts: false } : {}),
    ...(values["no-receivers"] ? { includeReceivers: false } : {}),
    ...(values["no-groups"] ? { includeGroups: false } : {}),
  };
  const config = {
    ...base, ...overrides,
    ...(forbidden.length ? { forbiddenSources: [...new Set([...base.forbiddenSources, ...forbidden])] } : {}),
  } as UpkeepConfig;

  if (!values.enable && values.quote === undefined) {
    console.log(JSON.stringify({ status: "OFF", enabled: false, send: false }));
    return;
  }

  if (values.quote !== undefined) {
    if (!/^[0-9]{1,4}$/.test(values.quote) || Number(values.quote) < 1) throw new Error("--quote takes whole days");
    if (!StrKey.isValidEd25519PublicKey(config.source)) throw new Error("--quote needs --source or STORAGE_UPKEEP_SOURCE");
    const client = createChainClient({ rpcUrl: config.rpcUrl, passphrase: TESTNET_PASSPHRASE });
    const server = await client.rpc();
    // With a database the quote covers every group and account in it; without, the configured contracts only.
    const url = values.static ? undefined : (values["database-url"] ?? process.env.DATABASE_URL);
    const pool = url ? createPool(url) : null;
    let rows = EMPTY_ROWS;
    try {
      if (pool) rows = await loadInventoryRows(pool, config);
    } finally {
      await pool?.end();
    }
    const quoted = await quoteUpkeep(server, config, rows, Number(values.quote));
    for (const e of quoted.entries) {
      console.log(`${e.label}: ${e.state}${e.remaining === null ? "" : `, ${(e.remaining / 17_280).toFixed(1)} days left`}`);
    }
    for (const q of quoted.quotes) {
      console.log(q.stroops === null ? `+${q.days} days: ${q.error ?? "failed"}`
        : `+${q.days} days: ${q.stroops} stroops (${(Number(q.stroops) / 10_000_000).toFixed(4)} XLM)`);
    }
    return;
  }

  const databaseUrl = values["database-url"] ?? process.env.DATABASE_URL;
  const staticOnly = values.static || values["no-groups"] && values["no-receivers"] && values["no-accounts"];
  if (!staticOnly && !databaseUrl && values.quote === undefined) {
    throw new Error("a full run needs --database-url or DATABASE_URL (use --static for only the configured contracts)");
  }
  const pool = databaseUrl && !staticOnly ? createPool(databaseUrl) : null;
  const signer = values["key-file"] ? keypairFile(values["key-file"]) : undefined;
  const runner = createUpkeepRunner(pool as unknown as Parameters<typeof createUpkeepRunner>[0], {
    env: { ...env, STORAGE_UPKEEP_ENABLED: "true", STORAGE_UPKEEP_SEND: values.send ? "true" : "false" },
    overrides,
    transport: upkeepTransport,
    ...(signer ? { signer } : {}),
    ...(pool ? {} : { store: createMemoryUpkeepStore() }),
    ...(staticOnly ? { inventoryRows: async () => EMPTY_ROWS } : {}),
    log: (line) => console.log(line),
  });
  try {
    const result = await runner.runNow();
    const printed = {
      status: result.status, alarms: result.alarms, detail: result.detail, latestLedger: result.latestLedger,
      entries: result.entries, planned: result.planned.map((p) => ({ kind: p.kind, count: p.labels.length })),
      built: result.built.map((b) => ({ kind: b.kind, entries: b.labels.length, feeStroops: b.feeStroops, error: b.error })),
      sent: result.sent, deferredEntries: result.deferredEntries.length, plannedStroops: result.plannedStroops.toString(), spentStroops: result.spentStroops.toString(),
      deferred: result.deferred,
    };
    console.log(JSON.stringify(printed, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 1));
    if (result.status === "ALARM") process.exitCode = 2;
  } finally {
    if (pool) await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "upkeep failed");
    process.exitCode = 1;
  });
}
