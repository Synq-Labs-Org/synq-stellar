/**
 * Recovery of a bridge deposit at LOCAL_UPSTREAM: the release mandate, vault and receiver with Circle's deployed
 * Stellar CCTP contracts (forwarder, token messenger minter, message transmitter) and the USDC asset contract, forked
 * from testnet into a local host. Real Postgres, real Temporal, real processes killed with SIGKILL.
 *
 * Not real: Circle's attester set is replaced by a test key in the local host; the burn on the source chain, its
 * receipt and the attestation service are fixtures; the chain has no transactions, so the funding service's pipeline
 * is replaced by direct calls. Nothing is sent to any network; testnet is only read.
 *
 * `SYNC_CIRCLE_CCTP=1`, release WASM in `SYNC_WASM_DIR`; about 16 minutes, most of it Temporal's retry timeouts.
 * `SYNC_CCTP_CACHE` keeps what was read from testnet (delete it to read again).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFunding, registerIntentArgs, type Action, type FundingPorts, type IntentFields } from "../../../packages/funding/src/index.ts";
import { generatePrivateKey, keccak256, xdr } from "../../../packages/funding/test/deps.ts";
import { isNonceUsedCall, mintAndForwardCall, STELLAR, type Hex } from "../../../plugins/cctp/src/index.ts";
import { connectClient, startFunding } from "../../../workers/workflow/src/client.ts";
import { address, bytes32, CircleHost } from "./circle-host.ts";
import { database } from "./support.ts";

const enabled = process.env.SYNC_CIRCLE_CCTP === "1";
const WASM_DIR = process.env.SYNC_WASM_DIR ?? fileURLToPath(new URL("../../../contracts/target/wasm32v1-none/release", import.meta.url));
const HARNESS = fileURLToPath(new URL("./harness", import.meta.url));
const TARGET = process.env.SYNC_HARNESS_TARGET_DIR ?? `${HARNESS}/target`;
const CARGO = process.env.CARGO ?? (existsSync(`${homedir()}/.cargo/bin/cargo`) ? `${homedir()}/.cargo/bin/cargo` : "cargo");
const CACHE = process.env.SYNC_CCTP_CACHE ?? `${TARGET}/cctp-testnet-snapshot.txt`;
const TEMPORAL = process.env.SYNC_TEST_TEMPORAL_ADDRESS ?? "127.0.0.1:57239";
const AMOUNT = 10_000_000n; // 1 USDC, 7 decimals

interface Funded { db: Awaited<ReturnType<typeof database>>; host: CircleHost; intent: Awaited<ReturnType<ReturnType<typeof createFunding>["createDeposit"]>>["intent"] }

const worlds: Funded[] = [];
const children: ChildProcess[] = [];
const started: string[] = [];
let temporal: Awaited<ReturnType<typeof connectClient>> | undefined;

/** A fork of testnet with the local attester, one registered CCTP intent and its own database. */
async function world(replace = true): Promise<Funded & { attesters: { old: string[]; threshold: number } | null }> {
  const db = await database();
  const host = new CircleHost(`${TARGET}/debug/sync-funding-harness`, WASM_DIR, CACHE);
  await host.start();
  const attesters = replace ? await host.replaceAttesters() : null;
  const { info } = host;
  const receiver = await host.newAddress();
  const f: IntentFields = {
    route: "CCTP", networkId: "11".repeat(32), groupId: db.groupId, userId: db.userId, member: info.member, vault: info.vault, receiver,
    asset: info.asset, amount: AMOUNT, mandateHash: info.mandateHash, minShares: 9_000_000n, expiresAt: host.now + 86_400, recovery: info.recovery,
    maxFee: 0n, clientKey: randomBytes(8).toString("hex"),
  };
  const funding = createFunding(db.pool, host.ports());
  const { intent } = await funding.createDeposit(f);
  await host.deploy(receiver, intent.id);
  expect((await host.invoke(info.vault, "register_intent", registerIntentArgs(intent))).ok).toBe(true);
  await funding.markReady(intent.id);
  host.expectBurn(intent);
  const made = { db, host, intent };
  worlds.push(made);
  return { ...made, attesters };
}

/** Serves the parent's chain to a child process and reports the lines it writes. */
function launch(w: Funded, args: string[], env: Record<string, string> = {}) {
  const ports: FundingPorts = w.host.ports();
  const s = ports.stellar;
  const serve: Record<string, (...a: never[]) => unknown> = {
    facts: () => ({ receiverWasmHash: ports.receiverWasmHash, now: w.host.now }),
    route: ports.route, poll: ports.attestations.poll, receipt: ports.source.receipt, broadcast: ports.source.broadcast,
    isNonceUsed: s.isNonceUsed, receiverConfig: s.receiverConfig, vaultIntent: s.vaultIntent, intentLive: s.intentLive,
    balance: s.balance, deposited: s.deposited, events: s.events, confirmedTx: s.confirmedTx!,
    execute: ((a: Action & { args: unknown[] }) => s.execute({ ...a, args: (a.args as string[]).map((x) => xdr.ScVal.fromXdr(x, "base64")) })) as never,
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL("./circle-worker.ts", import.meta.url)), ...args], {
    stdio: ["ignore", "pipe", "inherit", "ipc"], serialization: "advanced", env: { ...process.env, ...env },
  });
  children.push(child);
  child.on("message", (m: { id: number; method: string; args: never[] }) => {
    void (async () => serve[m.method]!(...m.args))().then(
      (value) => { if (child.connected) child.send({ id: m.id, value }, () => {}); },
      (error: Error) => { if (child.connected) child.send({ id: m.id, error: error.message }, () => {}); });
  });
  const lines: string[] = [];
  const reader = createInterface({ input: child.stdout! });
  reader.on("line", (line) => lines.push(line));
  const until = async (prefix: string, ms: number): Promise<string> => {
    const end = Date.now() + ms;
    for (;;) {
      const found = lines.find((l) => l.startsWith(prefix));
      if (found) return found;
      if (child.exitCode !== null) throw new Error(`the process exited ${child.exitCode} before "${prefix}": ${lines.join(" | ")}`);
      if (Date.now() > end) throw new Error(`no "${prefix}" within ${ms} ms: ${lines.join(" | ")}`);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  /** Waits for the process to stand at the checkpoint, then kills it outright. */
  const killAt = async (point: string, ms: number) => {
    await until(`AT ${point}`, ms);
    const gone = once(child, "exit");
    child.kill("SIGKILL");
    const [, signal] = await gone;
    expect(signal).toBe("SIGKILL");
  };
  return { child, lines, until, killAt };
}

const row = async (w: Funded) => createFunding(w.db.pool, w.host.ports()).store.get(w.intent.id);
const messages = async (w: Funded) => (await w.db.pool.query("SELECT nonce FROM bridge_messages WHERE intent_id = $1", [w.intent.id])).rows;
const holdings = async (w: Funded) => ({
  shares: (await w.host.read(w.intent.vault, "shares", [address(w.intent.member)])) as bigint,
  receiver: (await w.host.read(w.intent.asset, "balance", [address(w.intent.receiver!)])) as bigint,
});
const mint = (w: Funded, message: string, attestation: string) => {
  const call = mintAndForwardCall(message, attestation);
  return w.host.invoke(call.contract, call.fn, call.args, true);
};

describe.skipIf(!enabled)("bridge recovery with Circle's deployed Stellar contracts, forked from testnet", () => {
  beforeAll(async () => {
    const build = spawnSync(CARGO, ["build", "--locked", "-j", "2", "--target-dir", TARGET], { cwd: HARNESS, encoding: "utf8" });
    if (build.status !== 0) throw new Error(`harness build failed:\n${build.stderr.slice(-3000)}`);
  }, 900_000);

  afterAll(async () => {
    for (const child of children) child.kill("SIGKILL");
    if (temporal) {
      for (const workflowId of started) {
        await temporal.client.workflow.getHandle(workflowId).terminate("test cleanup").catch(() => {});
        await temporal.client.workflowService.deleteWorkflowExecution({ namespace: "default", workflowExecution: { workflowId } }).catch(() => {});
      }
      await temporal.close();
    }
    for (const w of worlds) { w.host.stop(); await w.db.drop(); }
  });

  it("Circle's contracts verify the signatures, the caller and the nonce, and one attestation mints once", { timeout: 600_000 }, async () => {
    const w = await world(false);
    const pins = await w.host.pins();
    console.log(`fork at testnet ledger ${pins.ledger}: ${pins.wasm.join(" ")}`);
    const landed = await w.host.land("0x01");
    // With testnet's own attesters, the test key's signature mints nothing.
    const early = await mint(w, landed.message, landed.attestation);
    expect(early.ok).toBe(false);
    const attesters = await w.host.replaceAttesters();
    console.log(`testnet attesters ${attesters.old.join(",")} threshold ${attesters.threshold}; local refusal before the swap: error ${!early.ok && early.error}`);
    expect(attesters).toMatchObject({ threshold: 2 });
    expect(attesters.old).toHaveLength(2);
    const stranger = await mint(w, landed.message, await w.host.attest(landed.message, generatePrivateKey()));
    expect(stranger.ok).toBe(false);
    // The transmitter itself refuses anybody but the forwarder the message names, even with that caller's authorization.
    const direct = await w.host.invoke(STELLAR.messageTransmitter, "receive_message",
      [address(await w.host.newAddress()), bytes32(landed.message), bytes32(landed.attestation)]);
    expect(direct).toEqual({ ok: false, error: "6906" });
    expect(await w.host.isNonceUsed(landed.nonce)).toBe(false);
    expect(await holdings(w)).toEqual({ shares: 0n, receiver: 0n });

    const first = await mint(w, landed.message, landed.attestation);
    expect(first.ok).toBe(true);
    const nonceCall = isNonceUsedCall(landed.nonce);
    expect(await w.host.read(nonceCall.contract, nonceCall.fn, nonceCall.args)).toBe(true);
    expect(await holdings(w)).toEqual({ shares: 0n, receiver: AMOUNT });
    // The same attestation relayed again: Circle's used-nonce record refuses it.
    const again = await mint(w, landed.message, landed.attestation);
    expect(again).toEqual({ ok: false, error: "6908" });
    expect(await holdings(w)).toEqual({ shares: 0n, receiver: AMOUNT });
    console.log(`refusals: stranger's signature ${!stranger.ok && stranger.error}, direct receive_message ${!direct.ok && direct.error}, repeat ${!again.ok && again.error}`);
  });

  it("a duplicate attestation gives one bridge row and one credit, also after somebody else relayed it", { timeout: 600_000 }, async () => {
    const w = await world();
    const sent = await w.host.land("0x02");
    const ports = w.host.ports();
    const sourceTx = keccak256("0x02" as Hex);
    // The service answers the same attestation twice in one reply, and is polled twice at once.
    const twice: FundingPorts = { ...ports, attestations: { poll: async () => ({ status: "complete", messages: [{ message: sent.message, attestation: sent.attestation }, { message: sent.message, attestation: sent.attestation }] }) } };
    const funding = createFunding(w.db.pool, twice);
    await funding.recordSourceTx(w.intent.id, sourceTx);
    await funding.confirmSource(w.intent.id);
    // A third party relays first.
    expect((await mint(w, sent.message, sent.attestation)).ok).toBe(true);
    await Promise.all([funding.pollAttestation(w.intent.id), funding.pollAttestation(w.intent.id)]);
    expect(await messages(w)).toEqual([{ nonce: sent.nonce }]);
    await Promise.all([funding.relayMint(w.intent.id), funding.relayMint(w.intent.id)]);
    expect((await row(w)).state).toBe("DEST_CONFIRMED");
    expect(w.host.executed).toEqual([]);
    await Promise.all([funding.finalize(w.intent.id), funding.finalize(w.intent.id)]);
    await funding.pollAttestation(w.intent.id);
    await funding.relayMint(w.intent.id);
    const done = await funding.finalize(w.intent.id);
    expect(done).toMatchObject({ state: "CREDITED", credit: { atoms: AMOUNT, shares: AMOUNT }, progress: { nonce: sent.nonce } });
    expect(w.host.executed.filter((e) => e.fn === "mint_and_forward")).toEqual([]);
    expect(w.host.executed.filter((e) => e.fn === "finalize" && e.ok)).toHaveLength(1);
    expect(await messages(w)).toEqual([{ nonce: sent.nonce }]);
    expect(await holdings(w)).toEqual({ shares: AMOUNT, receiver: 0n });
    expect(await mint(w, sent.message, sent.attestation)).toEqual({ ok: false, error: "6908" });
    expect((await w.host.invoke(w.intent.receiver!, "finalize", [], true))).toEqual({ ok: false, error: "401" });
  });

  it("killed after the burn, the attestation, the mint and the finalize, each restart continues the same nonce to one credit", { timeout: 1_800_000 }, async () => {
    const w = await world();
    const { id } = w.intent;
    const env = { BURN_KEY: generatePrivateKey() };
    const burn = (killAt: string) => launch(w, ["burn", w.db.url, id, killAt], env);
    const signed = (p: ReturnType<typeof launch>) => p.lines.filter((l) => l === "SIGNED").length;
    const mark = (text: string) => console.log(`${new Date().toISOString()} ${text}`);

    // The signed burn is stored, the process dies before anything is broadcast.
    const a = burn("after_burn_persisted");
    await a.killAt("after_burn_persisted", 60_000);
    const stored = await row(w);
    expect([stored.state, signed(a), w.host.broadcasts.length]).toEqual(["SOURCE_SUBMITTED", 1, 0]);
    mark(`killed after_burn_persisted: state ${stored.state}, nothing broadcast`);
    // Restarted: the stored bytes go out, and it dies again right after the broadcast.
    const b = burn("after_broadcast");
    await b.killAt("after_broadcast", 60_000);
    expect([signed(b), w.host.broadcasts.length]).toEqual([0, 1]);
    const c = burn("none");
    await c.until("DONE", 60_000);
    expect([signed(c), new Set(w.host.broadcasts).size, w.host.broadcasts[0] === stored.progress.signedBurn]).toEqual([0, 1, true]);
    expect((await row(w)).progress.sourceTx).toBe(stored.progress.sourceTx);
    const nonce = (await w.host.land(w.host.broadcasts[0]!)).nonce;
    mark(`burn resumed: one signature, one set of bytes, source tx ${stored.progress.sourceTx}`);

    temporal = await connectClient(TEMPORAL);
    const queue = `sync-test-${randomUUID()}`;
    const worker = (killAt: string) => launch(w, ["worker", w.db.url, id, killAt, TEMPORAL, queue]);
    started.push(`funding:${id}`);
    const first = worker("after_attestation_claimed");
    await first.until("READY", 120_000);
    const handle = await startFunding(temporal.client, id, queue);
    await first.killAt("after_attestation_claimed", 120_000);
    let d = await row(w);
    expect([d.state, d.progress.attestation, await messages(w)]).toEqual(["ATTESTING", undefined, [{ nonce }]]);
    expect(await w.host.isNonceUsed(nonce)).toBe(false);
    mark(`killed after_attestation_claimed: state ${d.state}, nonce ${nonce} claimed`);

    const second = worker("after_mint_sent");
    await second.killAt("after_mint_sent", 480_000);
    d = await row(w);
    expect([d.state, d.progress.nonce, d.progress.destinationTx]).toEqual(["ATTESTED", nonce, undefined]);
    expect(await w.host.isNonceUsed(nonce)).toBe(true);
    expect(await holdings(w)).toEqual({ shares: 0n, receiver: AMOUNT });
    mark(`killed after_mint_sent: state ${d.state}, Circle reports the nonce used, receiver holds ${AMOUNT}`);

    const third = worker("after_finalize_sent");
    await third.killAt("after_finalize_sent", 480_000);
    d = await row(w);
    expect([d.state, d.credit]).toEqual(["DEST_CONFIRMED", null]);
    expect(await holdings(w)).toEqual({ shares: AMOUNT, receiver: 0n });
    mark(`killed after_finalize_sent: state ${d.state}, shares already minted`);

    const last = worker("none");
    await last.until("READY", 120_000);
    expect(await handle.result()).toEqual({ outcome: "CREDITED", state: "CREDITED" });
    d = await row(w);
    expect(d).toMatchObject({ state: "CREDITED", credit: { atoms: AMOUNT, shares: AMOUNT }, progress: { nonce, sourceTx: stored.progress.sourceTx } });
    expect(await messages(w)).toEqual([{ nonce }]);
    expect(w.host.executed.map((e) => [e.fn, e.ok])).toEqual([["mint_and_forward", true], ["finalize", true]]);
    expect(await holdings(w)).toEqual({ shares: AMOUNT, receiver: 0n });
    const { rows } = await w.db.pool.query<{ destination: string | null }>("SELECT destination_tx AS destination FROM bridge_messages WHERE intent_id = $1", [id]);
    // The hash of the mint sent before the kill is still linked as the destination proof.
    expect(d.progress.destinationTx).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.destination).toBe(d.progress.destinationTx);
    mark(`credited: one mint, one finalize, shares ${AMOUNT}; destination tx linked`);
  });
});
