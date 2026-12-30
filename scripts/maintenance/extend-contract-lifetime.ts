/**
 * Keeps the payment router and the account factory alive. Each extends its own instance and code by 90 days inside
 * a member's payment or account creation once under 30 days remain, at a rent no sponsored call may carry; this
 * command extends them earlier, as its own transaction.
 *
 *   node scripts/maintenance/extend-contract-lifetime.ts                     dry run: what is left and what it would cost
 *   node scripts/maintenance/extend-contract-lifetime.ts --quote 7,15,30,60  what adding that many days costs now
 *   node scripts/maintenance/extend-contract-lifetime.ts --send --max-stroops N --key-file <file holding an S… seed>
 *
 * Other options: --warn-days 60, --extend-below-days 45, --extend-to-days 90, --source G…, --rpc <url>.
 * Testnet only. Dry run unless --send. Exit code 2 when something is at or under the warning threshold.
 * Every envelope is written down before it is sent and an unsettled one is looked up before anything new is sent.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Keypair, Transaction, TransactionBuilder } from "../../packages/identity/test/sdk.ts";
import { createChainClient, type RpcPort } from "../../packages/chain-stellar/src/index.ts";
import { code, instance } from "../../packages/storage-lifecycle/src/keys.ts";
import { instanceOf, readEntries, type Observed } from "../../packages/storage-lifecycle/src/entries.ts";
import { buildPlan, buildTransactions, DAY_LEDGERS, readLimits, type Limits } from "../../packages/storage-lifecycle/src/plan.ts";

const ROOT = new URL("../../", import.meta.url);

/** The one submission primitive; the scheduled upkeep calls it too so testnet refusal stays at this listed path. */
export const upkeepTransport = {
  send: (server: RpcPort, tx: Transaction): Promise<Awaited<ReturnType<RpcPort["sendTransaction"]>>> => server.sendTransaction(tx),
};

export interface Options {
  readonly contracts: Readonly<Record<string, string>>;
  readonly source: string;
  readonly warnDays: number;
  readonly extendBelowDays: number;
  readonly extendToDays: number;
  readonly send: boolean;
  /** Most this run may bid in all, in stroops. Required to send. */
  readonly maxStroops: bigint | null;
}

export interface Pending { hash: string; xdr: string; maxTime: number }

export interface Deps {
  readonly server: RpcPort;
  readonly passphrase: string;
  readonly limits?: Limits;
  readonly pending: { read(): Pending | null; write(p: Pending | null): void };
  readonly signer?: () => Keypair;
  readonly print: (line: string) => void;
  readonly wait?: () => Promise<void>;
}

const days = (ledgers: number) => (ledgers / DAY_LEDGERS).toFixed(1);
const xlm = (stroops: bigint) => `${stroops / 10_000_000n}.${String(stroops % 10_000_000n).padStart(7, "0")} XLM`;

/** The instance and code entry of each contract. A contract or code that cannot be seen is an error, never "fine". */
export async function lifetimes(server: RpcPort, contracts: Options["contracts"]): Promise<Observed[]> {
  const instances = Object.entries(contracts).map(([name, id]) => instance(id, name, { required: true }));
  const first = await readEntries(server, instances);
  const codes = first.entries.map((e) => {
    const hash = instanceOf(e)?.wasmHash;
    if (!hash) throw new Error(`${e.label}: not found, so its code cannot be read`);
    return code(hash, e.label.replace(/ instance$/, ""), { required: true });
  });
  const entries = [...first.entries, ...(await readEntries(server, codes)).entries];
  for (const e of entries) if (e.state !== "live" && e.state !== "archived") throw new Error(`${e.label}: ${e.state}`);
  return entries;
}

/** Looks the last envelope up. Returns only when it is settled or can no longer get in. */
async function reconcile(deps: Deps): Promise<void> {
  const sent = deps.pending.read();
  if (!sent) return;
  const found = await deps.server.getTransaction(sent.hash);
  if (found.status === "NOT_FOUND") {
    const gone = Number(found.latestLedgerCloseTime) > sent.maxTime && Number(found.oldestLedgerCloseTime) <= sent.maxTime - 600;
    if (!gone) throw new Error(`UNKNOWN: ${sent.hash} is not settled. Nothing new is sent until it is; run this again later or look the hash up.`);
  }
  deps.print(`previous transaction ${sent.hash}: ${found.status === "NOT_FOUND" ? "expired without being included" : found.status}`);
  deps.pending.write(null);
}

export async function run(options: Options, deps: Deps): Promise<{ warnings: number; sent: string[] }> {
  if (!(options.extendBelowDays > 30 && options.warnDays >= options.extendBelowDays && options.extendToDays > options.extendBelowDays)) {
    throw new Error("need 30 < extend-below <= warn and extend-below < extend-to: at 30 days a member's call starts paying");
  }
  if (options.send && (options.maxStroops === null || options.maxStroops <= 0n || !deps.signer)) {
    throw new Error("sending needs --max-stroops and --key-file");
  }
  await reconcile(deps);
  const entries = await lifetimes(deps.server, options.contracts);
  let warnings = 0;
  for (const e of entries) {
    const low = e.state === "archived" || e.remaining! < options.warnDays * DAY_LEDGERS;
    if (low) warnings += 1;
    deps.print(`${low ? "WARNING " : ""}${e.label}: ${e.state === "archived" ? "ARCHIVED" : `${days(e.remaining!)} days left (until ledger ${e.liveUntil})`}, ${e.size} bytes`);
  }
  const limits = deps.limits ?? (await readLimits(deps.server));
  const plan = buildPlan(entries, { limits, warnBelow: options.extendBelowDays * DAY_LEDGERS, extendTo: options.extendToDays * DAY_LEDGERS });
  if (plan.oversize.length) throw new Error(`no transaction can carry: ${plan.oversize.map((e) => e.label).join(", ")}`);
  if (!plan.batches.length) {
    deps.print(`nothing to extend: everything has at least ${options.extendBelowDays} days`);
    return { warnings, sent: [] };
  }
  const built = await buildTransactions(deps.server, plan, { source: options.source, networkPassphrase: deps.passphrase });
  for (const t of built) {
    if (t.xdr === null) throw new Error(`simulation failed for ${t.labels.join(", ")}: ${t.error}`);
    deps.print(`${t.kind} ${t.labels.join(", ")}${t.kind === "extend" ? ` to ${options.extendToDays} days` : ""}: bid ${xlm(t.feeStroops!)}`);
  }
  const total = built.reduce((sum, t) => sum + t.feeStroops!, 0n);
  deps.print(`total bid ${xlm(total)} (${total} stroops)`);
  if (!options.send) {
    deps.print("dry run: nothing was signed or sent");
    return { warnings, sent: [] };
  }
  if (total > options.maxStroops!) throw new Error(`${total} stroops is over the ceiling of ${options.maxStroops}; nothing was sent`);
  const key = deps.signer!();
  if (key.publicKey() !== options.source) throw new Error("the key file is not the key of --source");
  const sent: string[] = [];
  for (const t of built) {
    const tx = TransactionBuilder.fromXdr(t.xdr!, deps.passphrase) as Transaction;
    tx.sign(key);
    const hash = Buffer.from(tx.hash()).toString("hex");
    deps.pending.write({ hash, xdr: tx.toXdr(), maxTime: Number(tx.timeBounds!.maxTime) });
    const answer = await deps.server.sendTransaction(tx);
    let status: string = answer.status === "ERROR" ? "NOT_ACCEPTED" : "NOT_FOUND";
    for (let i = 0; i < 30 && status === "NOT_FOUND"; i++) {
      await (deps.wait ?? (() => new Promise<void>((done) => setTimeout(done, 2000))))();
      status = (await deps.server.getTransaction(hash)).status;
    }
    // A refused submission is not proof either: the record stays until the hash is settled or its time is over.
    if (status !== "SUCCESS" && status !== "FAILED") throw new Error(`UNKNOWN: ${hash} (${status}). Run again to reconcile it; do not resend by hand.`);
    deps.pending.write(null);
    if (status === "FAILED") throw new Error(`${hash} FAILED; nothing further was sent`);
    deps.print(`${t.kind} confirmed: ${hash}`);
    sent.push(hash);
  }
  if (built.some((t) => t.kind === "restore")) deps.print("restored entries have only the minimum lifetime: run again to extend them");
  return { warnings, sent };
}

/** What adding each number of days to the current lifetime of all entries would bid now. Read only. */
export async function quote(options: Options, deps: Deps, steps: readonly number[]): Promise<void> {
  const entries = await lifetimes(deps.server, options.contracts);
  const limits = deps.limits ?? (await readLimits(deps.server));
  for (const [name] of Object.entries(options.contracts)) {
    const own = entries.filter((e) => e.label.startsWith(`${name} `));
    const longest = Math.max(...own.map((e) => e.remaining ?? 0));
    for (const step of steps) {
      const extendTo = longest + step * DAY_LEDGERS;
      if (extendTo > limits.maxExtendTo) { deps.print(`${name} +${step} days: over the network's longest lifetime`); continue; }
      const plan = buildPlan(own, { limits, warnBelow: extendTo, extendTo });
      const built = await buildTransactions(deps.server, plan, { source: options.source, networkPassphrase: deps.passphrase });
      const failed = built.find((t) => t.xdr === null);
      if (failed) throw new Error(`simulation failed: ${failed.error}`);
      deps.print(`${name} +${step} days (to ${days(extendTo)} from ${days(longest)}): bid ${xlm(built.reduce((s, t) => s + t.feeStroops!, 0n))}`);
    }
  }
}

function whole(text: string, what: string): number {
  if (!/^[0-9]{1,6}$/.test(text)) throw new Error(`${what} must be a whole number`);
  return Number(text);
}

export function parseOptions(argv: readonly string[], deployment: Readonly<Record<string, string>>) {
  const { values } = parseArgs({ args: [...argv], options: {
    send: { type: "boolean", default: false }, "max-stroops": { type: "string" }, "key-file": { type: "string" }, source: { type: "string" },
    "warn-days": { type: "string", default: "60" }, "extend-below-days": { type: "string", default: "45" }, "extend-to-days": { type: "string", default: "90" },
    quote: { type: "string" }, rpc: { type: "string", default: "https://soroban-testnet.stellar.org" },
  } });
  const max = values["max-stroops"];
  const options: Options = {
    contracts: { router: deployment.router!, factory: deployment.factory! },
    source: values.source ?? deployment.sponsor!,
    warnDays: whole(values["warn-days"], "--warn-days"),
    extendBelowDays: whole(values["extend-below-days"], "--extend-below-days"),
    extendToDays: whole(values["extend-to-days"], "--extend-to-days"),
    send: values.send,
    maxStroops: max === undefined ? null : BigInt(whole(max.replace(/_/g, ""), "--max-stroops")),
  };
  return { options, rpcUrl: values.rpc, keyFile: values["key-file"] ?? null, steps: values.quote?.split(",").map((s) => whole(s, "--quote")) ?? null };
}

async function main(): Promise<void> {
  const deployment = JSON.parse(readFileSync(new URL("tests/fixtures/recorded/payment-router-deployment.json", ROOT), "utf8")) as Record<string, string>;
  const { options, rpcUrl, keyFile, steps } = parseOptions(process.argv.slice(2), deployment);
  // Refuses any network but testnet, by the passphrase the endpoint reports, before anything is read or signed.
  const client = createChainClient({ rpcUrl });
  const directory = new URL(".secrets/maintenance/", ROOT);
  const file = new URL("pending.json", directory);
  const deps: Deps = {
    server: await client.rpc(),
    passphrase: client.network.passphrase,
    print: (line) => console.log(line),
    pending: {
      read: () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Pending | null) : null),
      write: (p) => {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(new URL("pending.json.tmp", directory), `${JSON.stringify(p)}\n`, { mode: 0o600 });
        renameSync(new URL("pending.json.tmp", directory), fileURLToPath(file));
      },
    },
    ...(keyFile ? { signer: () => {
      // The seed is never repeated in an error.
      try { return Keypair.fromSecret(readFileSync(keyFile, "utf8").trim()); } catch { throw new Error("the key file could not be read as a secret seed"); }
    } } : {}),
  };
  if (steps) return quote(options, deps, steps);
  const { warnings } = await run(options, deps);
  if (warnings) process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
