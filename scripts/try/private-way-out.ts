/**
 * Sends the finished call the app's "Leave without Sync" screen gives. The call pays only the address written inside it,
 * so any funded testnet account may send it: no passkey, no Sync server, no database. Testnet only. Dry unless `--send`.
 *
 *   FEE_PAYER_SECRET=S.. node scripts/try/private-way-out.ts --in call.json [--send]
 *
 * The pool knows its last 128 states only. A call signed longer ago than that is refused and has to be signed again.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createChainClient } from "../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../packages/domain/src/index.ts";
import { Keypair, Operation, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "../../packages/identity/test/sdk.ts";

export interface WayOut { contract: string; fn: "open_exit"; args: xdr.ScVal[]; asset: number; atoms: bigint; to: string }

/** Only `open_exit`, and what it says is read from the arguments that are sent, not from anything beside them. */
export function readCall(text: string): WayOut {
  const call = JSON.parse(text) as { contract?: unknown; fn?: unknown; args?: unknown };
  if (typeof call.contract !== "string" || !StrKey.isValidContract(call.contract)) throw new Error("the file names no contract");
  if (call.fn !== "open_exit") throw new Error("only the way out of the private pool (open_exit) is sent");
  if (!Array.isArray(call.args) || call.args.length !== 10 || !call.args.every((a) => typeof a === "string")) throw new Error("the call's arguments are not those of open_exit");
  const args = (call.args as string[]).map((a) => xdr.ScVal.fromXdr(a, "base64"));
  return { contract: call.contract, fn: "open_exit", args, asset: Number(scValToNative(args[0]!)), atoms: BigInt(scValToNative(args[1]!) as bigint), to: String(scValToNative(args[8]!)) };
}

const amount = (atoms: bigint) => `${atoms / 10_000_000n}.${String(atoms % 10_000_000n).padStart(7, "0")}`;

async function main() {
  const { values } = parseArgs({ options: { in: { type: "string" }, send: { type: "boolean" }, rpc: { type: "string", default: "https://soroban-testnet.stellar.org" } } });
  if (!values.in) throw new Error("--in is needed: the file holding what the screen copied");
  const call = readCall(readFileSync(values.in, "utf8"));
  const secret = process.env.FEE_PAYER_SECRET;
  if (!secret) throw new Error("FEE_PAYER_SECRET is needed: a funded testnet account that pays the fee");
  const payer = Keypair.fromSecret(secret);
  console.log(`pool ${call.contract}\npays ${amount(call.atoms)} ${call.asset === 1 ? "XLM" : "test dollar"} to ${call.to}\nfee from ${payer.publicKey()}`);

  const server = await createChainClient({ rpcUrl: values.rpc, passphrase: TESTNET_PASSPHRASE }).rpc() as unknown as rpc.Server;
  const built = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: "1000", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.fn, args: call.args })).setTimeout(120).build();
  const simulation = await server.simulateTransaction(built);
  if (rpc.Api.isSimulationError(simulation)) {
    const stale = /Error\(Contract, #4\)/.test(simulation.error) ? " The pool has moved on since this was signed: sign again." : "";
    throw new Error(`the pool would refuse it, nothing was sent.${stale}\n${simulation.error}`);
  }
  if (rpc.Api.isSimulationRestore(simulation)) throw new Error("an archived entry must be restored first; nothing was sent");
  const tx = rpc.assembleTransaction(built, simulation).build();
  console.log(`fee at most ${amount(BigInt(tx.fee))} XLM`);
  if (!values.send) return console.log("dry run: nothing was sent. Add --send to send it.");
  tx.sign(payer);
  const hash = Buffer.from(tx.hash()).toString("hex");
  console.log(`sending ${hash}`);
  const answer = await server.sendTransaction(tx);
  if (answer.status === "ERROR") throw new Error(`the node refused it; look up ${hash} before trying again`);
  for (let i = 0; i < 30; i++) {
    const found = await server.getTransaction(hash);
    if (found.status !== "NOT_FOUND") return console.log(found.status);
    await new Promise((done) => setTimeout(done, 1000));
  }
  // The same money cannot be paid twice, so running this again is safe: the pool refuses a call it has already paid.
  console.log(`no answer yet; look up ${hash}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
