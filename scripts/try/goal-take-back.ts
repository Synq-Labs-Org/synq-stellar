/**
 * Money out of a goal without Sync: no server, no database, no sponsor. A public testnet node, any funded testnet account
 * to pay the fee and, for `take_back` only, the member's passkey. `pay` and `send_back` need nobody's signature. Testnet
 * only. Steps: docs/EXITS.md.
 *
 *   node scripts/try/goal-take-back.ts show --goal <hex id> [--member C..]
 *   FEE_PAYER_SECRET=S.. node scripts/try/goal-take-back.ts send-back --goal <hex id> --member C..
 *   FEE_PAYER_SECRET=S.. node scripts/try/goal-take-back.ts pay --goal <hex id>
 *   node scripts/try/goal-take-back.ts prepare --goal <hex id> --member C.. --fee-payer G.. --origin <app origin> --out take.json [<atoms>|all]
 *   FEE_PAYER_SECRET=S.. node scripts/try/goal-take-back.ts submit --in take.json --assertion assertion.json --origin <app origin>
 *
 * A second `submit` of the same file never sends again: it looks the first transaction up by its hash.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { assertExactAuth, createChainClient, readContract, readContractIdentity, toWire, type ChainClient, type Invocation } from "../../packages/chain-stellar/src/index.ts";
import { TESTNET_PASSPHRASE } from "../../packages/domain/src/index.ts";
import { TESTNET_GOALS } from "../../packages/goals/src/terms.ts";
import { authDigest, authPayload, readRules, verifyAssertion, withSignature, type Assertion } from "../../packages/identity/src/index.ts";
import { Account, Address, Keypair, nativeToScVal, Operation, rpc, Transaction, TransactionBuilder, xdr } from "../../packages/identity/test/sdk.ts";
import { consoleSnippet, fileRecord, freeOutput, reconcile, type PreparedExit, type Sent, type SentRecord } from "./exit-own-fee-payer.ts";

/** About half an hour to sign and send. */
const SIGNING_LEDGERS = 360;
const bytes = (hex: string) => {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("a goal id is 64 lower-case hex characters");
  return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
};
const address = (value: string) => Address.fromString(value).toScVal();
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });
const amount = (atoms: bigint) => `${atoms / 10_000_000n}.${String(atoms % 10_000_000n).padStart(7, "0")}`;

export interface Target { readonly contract: string; readonly wasmHash: string }

async function checked(client: ChainClient, target: Target): Promise<void> {
  if (client.network.passphrase !== TESTNET_PASSPHRASE) throw new Error("testnet only");
  const { wasmHash } = await readContractIdentity(client, target.contract);
  if (wasmHash !== target.wasmHash) throw new Error(`${target.contract} does not run the goal code this script knows. Nothing was done.`);
}

export async function showGoal(client: ChainClient, goal: string, member?: string, target: Target = TESTNET_GOALS) {
  await checked(client, target);
  const { value } = await readContract(client, target.contract, "goal", [bytes(goal)]);
  if (!value) throw new Error("the contract has no goal of that id");
  const found = value as { state: number; raised: bigint; full_at: bigint; terms: { target: bigint; deadline: bigint; payee: string; token: string; members: string[] } };
  const mine = member ? (await readContract(client, target.contract, "given", [bytes(goal), address(member)])).value as bigint : null;
  return {
    state: ["open", "paid", "cancelled"][Number(found.state)]!, raised: found.raised, fullAt: found.full_at, mine, ...found.terms,
    lines: [
      `goal:     ${goal}`,
      `state:    ${["open", "paid", "cancelled"][Number(found.state)]}; ${amount(found.raised)} of ${amount(found.terms.target)} of ${found.terms.token}`,
      `by:       ${new Date(Number(found.terms.deadline) * 1000).toISOString()}`,
      `pays:     ${found.terms.payee}`,
      `people:   ${found.terms.members.join(" ")}`,
      ...(mine === null ? [] : [`of ${member}: ${amount(mine)}`]),
    ],
  };
}

async function simulate(client: ChainClient, source: string, call: Invocation) {
  const server = await client.rpc();
  const probe = new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.fn, args: [...call.args] })).setTimeout(60).build();
  const found = await server.simulateTransaction(probe, undefined, "record");
  // Errors 1901 to 1918 are listed in contracts/goal-vault/src/lib.rs.
  if (rpc.Api.isSimulationError(found)) throw new Error(`the goal refuses this call: ${found.error}`);
  if (rpc.Api.isSimulationRestore(found)) throw new Error("an archived ledger entry must be restored before this call; see docs/EXITS.md");
  return { auth: found.result?.auth ?? [], ledger: found.latestLedger };
}

export interface PreparedTake extends Omit<PreparedExit, "fn"> { readonly goal: string; readonly fn: "take_back" }

/** Records what the member must sign to take their own back. Sends nothing. */
export async function prepareTake(client: ChainClient, input: {
  goal: string; member: string; feePayer: string; amount?: string; passkey?: string;
}, target: Target = TESTNET_GOALS): Promise<PreparedTake> {
  const goal = await showGoal(client, input.goal, input.member, target);
  const mine = goal.mine!;
  const atoms = !input.amount || input.amount === "all" ? mine : BigInt(input.amount);
  if (atoms <= 0n || atoms > mine) throw new Error(`cannot take back ${atoms}: ${input.member} has ${mine} atoms in this goal`);
  const rules = (await readRules(client, input.member, 0, true)).filter((r) => r.ownerShaped && r.keyData && r.verifier).sort((a, b) => a.id - b.id);
  const rule = input.passkey ? rules.find((r) => String(r.id) === input.passkey || r.name === input.passkey) : rules[0];
  if (!rule?.keyData || !rule.verifier) throw new Error("the account has no such passkey rule");
  const credentialId = rule.keyData.subarray(65).toString("base64url");
  const call: Invocation = { contract: target.contract, fn: "take_back", args: [address(input.member), bytes(input.goal), i128(atoms)], sub: [] };
  const final = await simulate(client, input.feePayer, call);
  assertExactAuth(final.auth, [{ address: input.member, invocation: toWire(call) }], input.feePayer);
  const expiration = final.ledger + SIGNING_LEDGERS;
  const unsigned = withSignature(final.auth[0]!, expiration, xdr.ScVal.scvVoid());
  return {
    goal: input.goal, kind: "COIN", account: input.member, contract: target.contract, fn: "take_back", args: call.args.map((a) => a.toXdr("base64")),
    feePayer: input.feePayer, ruleId: rule.id, verifier: rule.verifier, credentialId, publicKey: rule.keyData.subarray(0, 65).toString("hex"),
    unsignedEntry: unsigned.toXdr("base64"), signatureExpirationLedger: expiration,
    challenge: authDigest(unsigned, [rule.id], TESTNET_PASSPHRASE).toString("base64url"),
    shown: [
      ...goal.lines, `call:     take_back ${amount(atoms)} to ${input.member}`, `paid by:  ${input.feePayer} pays the network fee`,
      `passkey:  rule ${rule.id} (${rule.name}), credential ${credentialId.slice(0, 12)}...`, `sign by:  about 30 minutes from now (ledger ${expiration})`,
    ],
  };
}

/** Signs as the fee payer and sends once. The record is written before the send, so a lost answer is only looked up. */
async function sendOnce(client: ChainClient, build: (source: Account) => Transaction, feePayer: Keypair, challenge: string,
  record: SentRecord | undefined, log: (line: string) => void): Promise<{ hash: string; status: string }> {
  const server = await client.rpc();
  const built = build(await server.getAccount(feePayer.publicKey()));
  const simulation = await server.simulateTransaction(built, undefined, "enforce");
  if (rpc.Api.isSimulationError(simulation)) throw new Error(`refused before sending: ${simulation.error}`);
  if (rpc.Api.isSimulationRestore(simulation)) throw new Error("refused before sending: an archived entry must be restored first");
  const tx: Transaction = rpc.assembleTransaction(built, simulation).build();
  tx.sign(feePayer);
  const hash = Buffer.from(tx.hash()).toString("hex");
  const sent: Sent = { challenge, hash, maxTime: Number(tx.timeBounds!.maxTime), sentAt: Number((await server.getLatestLedger()).closeTime) };
  record?.begin(sent);
  log(`sending ${hash}`);
  await server.sendTransaction(tx).catch(() => log("no reply to the send; checking by hash"));
  for (let i = 0; i < 30; i++) {
    const found = await server.getTransaction(hash).catch(() => null);
    if (found && found.status !== "NOT_FOUND") {
      record?.end(found.status === "SUCCESS" ? "SUCCESS" : "FAILED");
      return { hash, status: found.status };
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  return { hash, status: "UNKNOWN" };
}

const invoke = (source: Account, contract: string, fn: string, args: xdr.ScVal[], auth?: xdr.SorobanAuthorizationEntry[]) =>
  new TransactionBuilder(source, { fee: "1000", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args, ...(auth ? { auth } : {}) })).setTimeout(120).build();

export async function submitTake(client: ChainClient, prepared: PreparedTake, assertion: Assertion, feePayer: Keypair, origin: string,
  options: { record?: SentRecord; log?: (line: string) => void; target?: Target } = {}) {
  const target = options.target ?? TESTNET_GOALS;
  await checked(client, target);
  if (options.record?.read()) return reconcile(client, prepared as unknown as PreparedExit, options.record.read()!, options);
  const args = prepared.args.map((a) => xdr.ScVal.fromXdr(a, "base64"));
  const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(prepared.unsignedEntry, "base64");
  // The call in the file is the call the passkey signs: a file edited later is not sent.
  assertExactAuth([unsigned], [{ address: prepared.account, invocation: toWire({ contract: target.contract, fn: "take_back", args }) }], prepared.feePayer);
  const publicKey = Buffer.from(prepared.publicKey, "hex");
  const verified = await verifyAssertion(assertion, prepared.challenge, publicKey, { rpId: new URL(origin).hostname, rpName: "Sync", origins: [origin] });
  const signed = withSignature(unsigned, prepared.signatureExpirationLedger,
    authPayload(prepared.verifier, { credentialId: prepared.credentialId, publicKey }, [prepared.ruleId], verified));
  return sendOnce(client, (source) => invoke(source, target.contract, "take_back", args, [signed]), feePayer, prepared.challenge, options.record,
    options.log ?? (() => {}));
}

/** `pay` or `send_back`: nobody signs for these, and the money can only go where the contract says. */
export async function sendOpen(client: ChainClient, fn: "pay" | "send_back", goal: string, member: string | null, feePayer: Keypair,
  log: (line: string) => void = () => {}, target: Target = TESTNET_GOALS) {
  await checked(client, target);
  const args = [bytes(goal), ...(fn === "send_back" ? [address(member!)] : [])];
  await simulate(client, feePayer.publicKey(), { contract: target.contract, fn, args, sub: [] });
  return sendOnce(client, (source) => invoke(source, target.contract, fn, args), feePayer, goal, undefined, log);
}

function secret(): Keypair {
  const text = process.env.FEE_PAYER_SECRET;
  delete process.env.FEE_PAYER_SECRET;
  if (!text) throw new Error("FEE_PAYER_SECRET is needed");
  try {
    return Keypair.fromSecret(text);
  } catch {
    // The library's message can echo the input.
    throw new Error("FEE_PAYER_SECRET is not a Stellar secret key");
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      goal: { type: "string" }, member: { type: "string" }, "fee-payer": { type: "string" }, passkey: { type: "string" }, out: { type: "string" },
      in: { type: "string" }, assertion: { type: "string" }, origin: { type: "string" },
      rpc: { type: "string", default: "https://soroban-testnet.stellar.org" },
    },
  });
  const need = (name: keyof typeof values) => {
    const value = values[name];
    if (!value) throw new Error(`--${name} is needed`);
    return value;
  };
  const client = createChainClient({ rpcUrl: need("rpc"), passphrase: TESTNET_PASSPHRASE });
  const log = (line: string) => console.log(line);
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as unknown;
  const [step, value] = positionals;
  if (step === "show") return log((await showGoal(client, need("goal"), values.member)).lines.join("\n"));
  if (step === "send-back" || step === "pay") {
    const done = await sendOpen(client, step === "pay" ? "pay" : "send_back", need("goal"), step === "pay" ? null : need("member"), secret(), log);
    return log(`${done.status} ${done.hash}`);
  }
  if (step === "prepare") {
    const out = need("out");
    freeOutput(out);
    const rpId = new URL(need("origin")).hostname;
    const prepared = await prepareTake(client, {
      goal: need("goal"), member: need("member"), feePayer: need("fee-payer"), ...(value ? { amount: value } : {}), ...(values.passkey ? { passkey: values.passkey } : {}),
    });
    writeFileSync(out, JSON.stringify(prepared, null, 2));
    return log(`${prepared.shown.join("\n")}\n\nRead the lines above. If they are what you want, open a page of the app's site (${rpId}), run this in the browser console, and save the line it prints as assertion.json:\n\n${consoleSnippet(prepared as unknown as PreparedExit, rpId)}`);
  }
  if (step === "submit") {
    const input = need("in");
    const prepared = read(input) as PreparedTake;
    const record = fileRecord(input);
    const earlier = record.read();
    // Looking a sent file up needs no key and no signature.
    const done = earlier ? await reconcile(client, prepared as unknown as PreparedExit, earlier, { log, record })
      : await submitTake(client, prepared, read(need("assertion")) as Assertion, secret(), need("origin"), { record, log });
    log(`${done.status} ${done.hash}`);
    if (done.status !== "SUCCESS") process.exitCode = 1;
    return;
  }
  throw new Error("expected show, send-back, pay, prepare or submit; see the top of this file");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "failed");
    process.exitCode = 1;
  });
}
