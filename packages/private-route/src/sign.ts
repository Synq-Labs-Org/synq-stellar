/**
 * The one-time address signs authorization entries only, and a relayer account is the transaction's source and pays.
 * Signer and relayer both check the entry against the one listed call, whatever the node or the other side recorded.
 */
import { Account, Address, authorizeEntry, buildAuthorizationEntryPreimage, hash, Keypair, Operation, rpc, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { assertExactAuth, credentialsOf, ledgerMs, toWire, widenSimulation, type ChainClient, type WireAuth } from "@sync-stellar/chain-stellar";
import { DEFAULT_LEDGER_MS, ledgersFor } from "@sync-stellar/domain";
import { invocationOf, type Prepared } from "./calls.ts";
import { refuse } from "./refuse.ts";

/** About five minutes to send what was signed, and ten at the very most. */
const SIGNATURE_SECONDS = 5 * 60;
/** Never fewer ledgers than ten minutes at five seconds: a signer and a relayer that read another close time still agree. */
const longest = (ms: number) => Math.max(120, ledgersFor(2 * SIGNATURE_SECONDS, ms));
const MAX_FEE_STROOPS = 50_000_000n;

/** Everything about a call that a signature is checked against. */
export type Signable = Omit<Prepared, "kind">;

const expected = (p: Signable): WireAuth[] => (p.signer ? [{ address: p.signer, invocation: toWire(invocationOf(p)) }] : []);

/** `ledgerMs`: the network's target close time, five seconds where it is not given. */
interface Seen { relayer: string; latestLedger: number; passphrase: string; ledgerMs?: number }

/** `recorded` is what a simulation says must be signed: anything but the listed call, exactly, is refused. */
export async function signCall(p: Signable, key: Keypair, recorded: readonly xdr.SorobanAuthorizationEntry[], seen: Seen): Promise<xdr.SorobanAuthorizationEntry[]> {
  if (p.signer !== null && key.publicKey() !== p.signer) refuse("key");
  if (seen.relayer === p.signer) refuse("relayer", "the address may not pay its own fee");
  assertExactAuth(recorded, expected(p), seen.relayer);
  const until = seen.latestLedger + ledgersFor(SIGNATURE_SECONDS, seen.ledgerMs ?? DEFAULT_LEDGER_MS);
  const signed: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of recorded) signed.push(await authorizeEntry(entry, key, until, seen.passphrase));
  return signed;
}

/** What a relayer checks before it pays for a signature somebody else made. */
export function checkSigned(entries: readonly xdr.SorobanAuthorizationEntry[], p: Signable, seen: Seen): void {
  // The relayer's address stands for source-account credentials, so none of those passes here.
  if (seen.relayer === p.signer) refuse("relayer");
  assertExactAuth(entries, expected(p), seen.relayer);
  for (const entry of entries) {
    const credentials = credentialsOf(entry) ?? refuse("credentials");
    const until = credentials.signatureExpirationLedger;
    if (until <= seen.latestLedger) refuse("expiry", "the signature has expired");
    if (until > seen.latestLedger + longest(seen.ledgerMs ?? DEFAULT_LEDGER_MS)) refuse("expiry", "the signature lasts too long");
    const signature = credentials.signature;
    const one = signature.type === "scvVec" && signature.vec?.length === 1 ? signature.vec[0]! : refuse("signature");
    const fields = new Map((one.type === "scvMap" ? one.map ?? [] : []).map((e) =>
      [e.key.type === "scvSymbol" ? e.key.sym.toString() : "", e.val.type === "scvBytes" ? Buffer.from(e.val.bytes.toBytes()) : Buffer.alloc(0)]));
    const signer = Keypair.fromPublicKey(p.signer!);
    const payload = hash(buildAuthorizationEntryPreimage(entry, until, seen.passphrase).toXdr());
    const bytes = fields.get("signature");
    if (fields.size !== 2 || !fields.get("public_key")?.equals(Buffer.from(signer.rawPublicKey())) || !bytes || !signer.verify(payload, bytes)) refuse("signature");
  }
}

/** The whole transaction a relayer is about to sign: its own source, one host function, the listed call and no other. */
export function checkTransaction(tx: Transaction, p: Signable, seen: Seen): void {
  const [op, ...more] = tx.operations;
  if (tx.source !== seen.relayer || more.length || op?.type !== "invokeHostFunction" || (op.source && op.source !== seen.relayer)) refuse("transaction");
  const fn = op.func;
  if (fn.type !== "hostFunctionTypeInvokeContract") refuse("transaction");
  const call = fn.invokeContract;
  const same = Address.fromScAddress(call.contractAddress).toString() === p.contract && call.functionName.toString() === p.fn
    && call.args.length === p.args.length && call.args.every((a, i) => a.toXdr("base64") === p.args[i]!.val.toXdr("base64"));
  if (!same) refuse("transaction", "another call");
  if (BigInt(tx.fee) > MAX_FEE_STROOPS || !Number(tx.timeBounds?.maxTime)) refuse("transaction", "fee or expiry");
  checkSigned(op.auth ?? [], p, seen);
}

const invoking = (p: Signable, at: { relayer: string; sequence: string; minTime: number; maxTime: number; passphrase: string }) =>
  (auth: xdr.SorobanAuthorizationEntry[]) =>
    new TransactionBuilder(new Account(at.relayer, at.sequence), { fee: "1000", networkPassphrase: at.passphrase, timebounds: { minTime: at.minTime, maxTime: at.maxTime } })
      .addOperation(Operation.invokeContractFunction({ contract: p.contract, function: p.fn, args: p.args.map((a) => a.val), auth })).build();

async function simulated(server: rpc.Server, tx: Transaction, mode: "record" | "enforce") {
  const found = await server.simulateTransaction(tx, undefined, mode);
  if (rpc.Api.isSimulationError(found)) refuse("simulation", found.error.slice(0, 300));
  if (rpc.Api.isSimulationRestore(found)) refuse("simulation", "an archived entry must be restored first");
  return found;
}

/** Simulates the call with the entries already signed and returns the transaction for the relayer to sign. Nothing is sent. */
export async function assembleRouteTransaction(
  client: ChainClient, p: Signable, auth: xdr.SorobanAuthorizationEntry[],
  at: { relayer: string; sequence: bigint; minTime: number; maxTime: number },
): Promise<Transaction> {
  const server = await client.rpc() as rpc.Server;
  const passphrase = client.network.passphrase;
  const build = invoking(p, { ...at, sequence: at.sequence.toString(), passphrase });
  const enforced = await simulated(server, build(auth), "enforce");
  const tx = rpc.assembleTransaction(build(auth), await widenSimulation(server, enforced)).build();
  checkTransaction(tx, p, { relayer: at.relayer, latestLedger: enforced.latestLedger, passphrase });
  return tx;
}

/** The unsigned entries a node says the call needs. They are signed only if they are exactly the listed call. */
export async function recordRoute(client: ChainClient, p: Signable, relayer: string): Promise<{ entries: xdr.SorobanAuthorizationEntry[]; latestLedger: number }> {
  const server = await client.rpc() as rpc.Server;
  const latest = await server.getLatestLedger();
  const tx = invoking(p, { relayer, sequence: "0", minTime: 0, maxTime: Number(latest.closeTime) + 120, passphrase: client.network.passphrase })([]);
  const found = await simulated(server, tx, "record");
  const entries = found.result?.auth ?? [];
  assertExactAuth(entries, expected(p), relayer);
  return { entries, latestLedger: found.latestLedger };
}

/**
 * Simulates, has the one-time address sign, simulates again with the signature and returns the transaction for the
 * relayer to sign. Nothing is sent. `key` may be null only for a call anybody may send.
 */
export async function buildRouteTransaction(client: ChainClient, p: Signable, key: Keypair | null, relayer: string): Promise<Transaction> {
  const server = await client.rpc();
  const account = await server.getAccount(relayer);
  const { entries, latestLedger } = await recordRoute(client, p, relayer);
  if (p.signer && !key) refuse("key");
  const auth = p.signer ? await signCall(p, key!, entries, { relayer, latestLedger, passphrase: client.network.passphrase, ledgerMs: await ledgerMs(client) }) : [];
  const maxTime = Number((await server.getLatestLedger()).closeTime) + 120;
  return assembleRouteTransaction(client, p, auth, { relayer, sequence: BigInt(account.sequenceNumber()), minTime: 0, maxTime });
}
