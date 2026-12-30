/**
 * Sends test USDC from the script-held testnet wallet to a member's account, and prints the transaction hash.
 *
 *   node scripts/try/send-usdc.ts <account address C…> [amount, 20 unless given, at most 100]
 *
 * Testnet only. Every transaction is written down before it is sent. A run that finds one unsettled looks it up by its
 * hash first and sends nothing new until that one is known. See docs/TRY_IT.md.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { readBalances } from "../../packages/chain-stellar/src/index.ts";
import { Address, Asset, Operation, rpc, TransactionBuilder, xdr } from "../../packages/identity/test/sdk.ts";
import { CIRCLE_USDC } from "../../plugins/blend/src/index.ts";
import { client, key, PASSPHRASE, testnetOnly, work } from "./common.ts";

const USDC_ASSET = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const DEFAULT_AMOUNT = "20";
const MOST_ATOMS = 1_000_000_000n; // 100 test USDC a run

export function parseArguments(args: readonly string[]): { to: string; atoms: bigint } {
  const [to, amount = DEFAULT_AMOUNT, ...rest] = args;
  if (!to || rest.length) throw new Error("usage: node scripts/try/send-usdc.ts <account address C…> [amount]");
  let account = false;
  try {
    account = to.startsWith("C") && Address.fromString(to).toString() === to;
  } catch { /* not an address at all */ }
  if (!account) throw new Error("that is not an account address: copy it from the Account page (it starts with C)");
  const match = /^([0-9]{1,3})(?:\.([0-9]{1,7}))?$/.exec(amount);
  const atoms = match ? BigInt(match[1]!) * 10_000_000n + BigInt((match[2] ?? "").padEnd(7, "0")) : 0n;
  if (atoms <= 0n || atoms > MOST_ATOMS) throw new Error("the amount has to be more than 0 and at most 100, with at most 7 decimals");
  return { to, atoms };
}

export interface Sent { what: string; hash: string; xdr: string; maxTime: number; settled: boolean }
export type Found = { status: "SUCCESS" | "FAILED" | "NOT_FOUND"; latestLedgerCloseTime: number | string; oldestLedgerCloseTime: number | string };

/**
 * What an earlier transaction came to. EXPIRED means it can no longer get in: its time is over and the server's history
 * reaches back to before it was made, so it would have been seen. WAIT means it is not known yet.
 */
export function verdict(sent: Pick<Sent, "maxTime">, found: Found): "SUCCESS" | "FAILED" | "EXPIRED" | "WAIT" {
  if (found.status !== "NOT_FOUND") return found.status;
  if (Number(found.latestLedgerCloseTime) <= sent.maxTime) return "WAIT";
  if (Number(found.oldestLedgerCloseTime) > sent.maxTime - 300) throw new Error("the server no longer reaches back far enough to say; look the hash up on a testnet explorer");
  return "EXPIRED";
}

const units = (atoms: bigint) => `${atoms / 10_000_000n}.${String(atoms % 10_000_000n).padStart(7, "0")}`;

async function main(): Promise<void> {
  const { to, atoms } = parseArguments(process.argv.slice(2));
  await testnetOnly();
  const wallet = key("wallet");
  const server = (await client.rpc()) as rpc.Server;
  const file = new URL("sends.json", work());
  const log: Sent[] = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Sent[]) : [];
  const save = () => {
    writeFileSync(new URL("sends.json.tmp", work()), `${JSON.stringify(log, null, 1)}\n`, { mode: 0o600 });
    renameSync(new URL("sends.json.tmp", work()), file);
  };

  /** Follows one stored transaction by its hash until it is in, failed or can no longer get in. */
  const follow = async (sent: Sent): Promise<"SUCCESS" | "FAILED" | "EXPIRED"> => {
    for (let i = 0; i < 90; i++) {
      const state = verdict(sent, await server.getTransaction(sent.hash));
      if (state !== "WAIT") {
        sent.settled = true;
        save();
        return state;
      }
      // The same signed bytes, so it cannot happen twice.
      await server.sendTransaction(TransactionBuilder.fromXdr(sent.xdr, PASSPHRASE) as never);
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`${sent.hash} is not settled yet; run this again to look it up before anything is sent`);
  };
  const send = async (what: string, operation: xdr.Operation): Promise<string> => {
    let tx = new TransactionBuilder(await server.getAccount(wallet.publicKey()), { fee: "2000000", networkPassphrase: PASSPHRASE }).addOperation(operation).setTimeout(90).build();
    if (operation.body.type === "invokeHostFunction") tx = (await server.prepareTransaction(tx)) as typeof tx;
    tx.sign(wallet);
    const sent: Sent = { what, hash: Buffer.from(tx.hash()).toString("hex"), xdr: tx.toXdr(), maxTime: Number(tx.timeBounds!.maxTime), settled: false };
    log.push(sent);
    save();
    await server.sendTransaction(tx);
    const state = await follow(sent);
    if (state !== "SUCCESS") throw new Error(`${what} ${state === "FAILED" ? "failed" : "was never included"}: ${sent.hash}`);
    return sent.hash;
  };

  const what = `send ${units(atoms)} USDC to ${to}`;
  for (const earlier of log.filter((s) => !s.settled)) {
    console.log(`looking up an earlier transaction (${earlier.what}) ${earlier.hash}`);
    const state = await follow(earlier);
    console.log(`  it ${state === "SUCCESS" ? "succeeded" : state === "FAILED" ? "failed" : "was never included"}`);
    if (state === "SUCCESS" && earlier.what === what) {
      console.log(`that was this send, so nothing new was sent\n${earlier.hash}\nRun again to send another.`);
      return;
    }
  }

  const held = await readBalances(client, [{ token: CIRCLE_USDC, holder: wallet.publicKey() }]).then((b) => b[0]!.atoms, () => null);
  if (held === null) await send("trust test USDC", Operation.changeTrust({ asset: USDC_ASSET }));
  if ((held ?? 0n) < atoms) {
    const need = atoms - (held ?? 0n);
    const found = (await (await fetch(`https://horizon-testnet.stellar.org/paths/strict-receive?source_assets=native&destination_asset_type=credit_alphanum4&destination_asset_code=USDC&destination_asset_issuer=${USDC_ASSET.getIssuer()}&destination_amount=${units(need)}`)).json()) as
      { _embedded: { records: { source_amount: string; path: { asset_type: string; asset_code?: string; asset_issuer?: string }[] }[] } };
    const best = found._embedded.records.sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
    if (!best) throw new Error("no path from testnet XLM to test USDC just now");
    await send(`buy ${units(need)} test USDC`, Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(), sendMax: (Number(best.source_amount) * 1.05).toFixed(7), destination: wallet.publicKey(), destAsset: USDC_ASSET,
      destAmount: units(need), path: best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!))),
    }));
  }
  const hash = await send(what, Operation.invokeContractFunction({
    contract: CIRCLE_USDC, function: "transfer",
    args: [Address.fromString(wallet.publicKey()).toScVal(), Address.fromString(to).toScVal(), xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: 0n, lo: atoms }))],
  }));
  console.log(`sent ${units(atoms)} test USDC on testnet\n${hash}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
