/**
 * TESTNET and Arc testnet. One real CCTP deposit whose process is SIGKILLed after the burn is stored, after it is
 * broadcast, after the attestation is claimed, after the mint and after the credit is sent. Each new process continues
 * the same burn and nonce. SYNC_UPSTREAM_SEND=yes, after setup.ts cctp, with SYNC_ARC_KEY_FILE and an intent label in
 * SYNC_CRASH_RUN. The first run stops before the burn until the verified call is written down.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type * as Viem from "../../../packages/funding/node_modules/viem/_types/index.js";
import type * as ViemAccounts from "../../../packages/funding/node_modules/viem/_types/accounts/index.js";
import { readContractIdentity } from "../../../packages/chain-stellar/src/index.ts";
import { createArcSource, createFunding, registerIntentArgs, type IntentFields } from "../../../packages/funding/src/index.ts";
import { contractIdFor } from "../../../packages/identity/src/index.ts";
import { Address, Operation, rpc, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";
import { ARC, checkRoute, createEvmReader, mintAndForwardCall, type Hex } from "../../../plugins/cctp/src/index.ts";
import {
  addr, bytes32, direct, facts, group, GROUP_UUID, hasGroup, keptDatabase, key, node, operate, PASSPHRASE, read, readState, ROOT, SEND, seedRows,
  sha256, UNIT, USER_UUID, writeEvidence, writePrivate, type Group,
} from "./lib.ts";
import { memberInvoke } from "./member.ts";
import { rpcProxy } from "./proxy.ts";

const AMOUNT = UNIT;
const RUN = process.env.SYNC_CRASH_RUN;
const DATABASE = "sync_upstream_crash";
const VERIFIED = `burn-verified-${RUN}.json`;
const POINTS = ["after_burn_persisted", "after_broadcast", "after_attestation_claimed", "after_mint_sent", "after_finalize_sent"] as const;

describe.skipIf(!SEND || !process.env.SYNC_ARC_KEY_FILE || !RUN || !hasGroup("cctp"))("a bridge deposit whose process keeps dying", () => {
  let g: Group;
  let pool: Pool;
  let proxy: Awaited<ReturnType<typeof rpcProxy>>;
  beforeAll(async () => {
    g = group("cctp");
    pool = (await keptDatabase(DATABASE)).pool;
    await seedRows(pool, g);
    proxy = await rpcProxy();
  }, 60_000);
  afterAll(async () => { await proxy.close(); await pool.end(); });

  /** Runs one process until it stands at `killAt` and kills it, or until it ends when `killAt` is "none". */
  async function life(intentId: string, killAt: string) {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./burn-crash-child.ts", import.meta.url)), intentId, killAt, proxy.url, DATABASE, VERIFIED],
      { stdio: ["ignore", "pipe", "inherit"], env: process.env });
    const lines: string[] = [];
    const exited = once(child, "exit") as Promise<[number | null, string | null]>;
    createInterface({ input: child.stdout }).on("line", (line) => {
      lines.push(line);
      if (line === `AT ${killAt}`) child.kill("SIGKILL");
    });
    const limit = setTimeout(() => child.kill("SIGTERM"), 700_000);
    const [code, signal] = await exited;
    clearTimeout(limit);
    const signed = lines.filter((l) => l.startsWith("SIGNED ")).map((l) => l.slice(7));
    return { killAt, code, signal, signed, lines };
  }

  it("continues the same burn and nonce after every kill and credits once", async () => {
    const founder = key("founder");
    const evm = createEvmReader();
    const unused = async (): Promise<never> => { throw new Error("the parent sends nothing for the deposit"); };
    // The parent only prepares the deposit and reads the stored record.
    const funding = createFunding(pool, {
      stellar: { intentLive: async (vault: string, id: string) => (await read<boolean>(vault, "intent_live", [bytes32(id)])),
        receiverConfig: unused, vaultIntent: unused, isNonceUsed: unused, balance: unused, deposited: unused, events: unused, execute: unused } as never,
      source: createArcSource(), attestations: { poll: unused }, route: () => checkRoute(evm, direct), receiverWasmHash: g.release.receiver,
      now: () => Math.floor(Date.now() / 1000),
    });
    const label = `burn-crash:${g.contracts.vault}:${RUN}`;
    const salt = sha256(`sync-upstream:${label}`);
    const receiver = contractIdFor(PASSPHRASE, founder.publicKey(), salt);
    const active = await read<{ hash: Uint8Array }>(g.contracts.mandate, "active");
    const saved = readState<{ expiresAt: number } | null>(`burn-crash-${RUN}.json`, null) ?? { expiresAt: Math.floor(Date.now() / 1000) + 6 * 3600 };
    writePrivate(`burn-crash-${RUN}.json`, JSON.stringify(saved));
    const fields: IntentFields = {
      route: "CCTP", networkId: direct.network.networkId, groupId: GROUP_UUID, userId: USER_UUID, member: g.founder, vault: g.contracts.vault, receiver,
      asset: g.asset, amount: AMOUNT, mandateHash: Buffer.from(active.hash).toString("hex"), minShares: (AMOUNT * 995n) / 1000n,
      expiresAt: saved.expiresAt, recovery: g.founder, maxFee: 0n, clientKey: label,
    };
    const { intent } = await funding.createDeposit(fields);
    if (!(await readContractIdentity(direct, receiver).catch(() => null))) {
      await operate(`${label}:deploy`, founder, () => Operation.createCustomContract({
        address: Address.fromString(founder.publicKey()), wasmHash: Buffer.from(g.release.receiver, "hex"), salt,
        constructorArgs: [addr(g.contracts.vault), addr(g.asset), bytes32(intent.id), addr(g.founder), addr(g.founder)],
      }));
    }
    await memberInvoke(`${label}:register`, founder, g.contracts.vault, "register_intent", registerIntentArgs(intent));
    console.log(`deposit ${intent.id} receiver ${receiver}`);
    const verified = readState<{ sender: Hex; approve: { to: Hex; data: Hex }; burn: { to: Hex; data: Hex } } | null>(VERIFIED, null);
    if (!verified) throw new Error(`write ${VERIFIED} for this deposit first; nothing was burned`);

    // ---- the approval, its bytes kept before they are sent
    const viem = (await import(new URL("packages/funding/node_modules/viem/_esm/index.js", ROOT).href)) as typeof Viem;
    const accounts = (await import(new URL("packages/funding/node_modules/viem/_esm/accounts/index.js", ROOT).href)) as typeof ViemAccounts;
    const secret = readFileSync(process.env.SYNC_ARC_KEY_FILE!, "utf8").trim() as Hex;
    const account = accounts.privateKeyToAccount(secret.startsWith("0x") ? secret : `0x${secret}`);
    expect(account.address).toBe(verified.sender);
    const arc = viem.createPublicClient({ transport: viem.http(ARC.rpcUrl) });
    const arcNonce = () => arc.getTransactionCount({ address: account.address, blockTag: "latest" });
    const markReady = await funding.store.get(intent.id);
    if (markReady.state === "CREATED") {
      const abi = viem.parseAbi(["function allowance(address,address) view returns (uint256)"]);
      const allowance = () => arc.readContract({ address: ARC.usdc, abi, functionName: "allowance", args: [account.address, ARC.tokenMessenger] });
      if ((await allowance()) < AMOUNT / 10n) {
        const name = `burn-crash-approve-${RUN}.json`;
        const kept = readState<{ raw: Hex } | null>(name, null) ?? { raw: await account.signTransaction({
          chainId: ARC.chainId, type: "eip1559", to: verified.approve.to, data: verified.approve.data, value: 0n, maxFeePerGas: 60_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n,
          gas: 100_000n, nonce: await arcNonce(),
        }) };
        writePrivate(name, JSON.stringify(kept));
        const hash = viem.keccak256(kept.raw);
        await arc.sendRawTransaction({ serializedTransaction: kept.raw }).catch(() => {});
        expect((await arc.waitForTransactionReceipt({ hash, timeout: 120_000 })).status).toBe("success");
      }
      // The service's own check that the receiver and the vault carry this intent, against testnet.
      const { createStellarPort } = await import("../../../packages/funding/src/index.ts");
      const stellar = createStellarPort({ client: direct, pipeline: null as never, source: founder.publicKey(), maxFeeStroops: 0n, db: pool });
      await createFunding(pool, { stellar, source: createArcSource(), attestations: { poll: unused }, route: () => checkRoute(evm, direct),
        receiverWasmHash: g.release.receiver, now: () => Math.floor(Date.now() / 1000) }).markReady(intent.id);
    }

    // ---- five lives that end in SIGKILL, one that finishes, one that finds nothing to do
    const shares = () => read<bigint>(g.contracts.vault, "shares", [addr(g.founder)]);
    const before = { arcNonce: await arcNonce(), shares: await shares() };
    const seen: Record<string, unknown>[] = [];
    const signed: string[] = [];
    const nonces = new Set<string>();
    for (const point of [...POINTS, "none", "none"]) {
      const l = await life(intent.id, point);
      signed.push(...l.signed);
      if (point === "none") expect([l.code, l.lines.at(-1)]).toEqual([0, "DONE CREDITED"]);
      else expect([point, l.signal, l.lines.at(-1)]).toEqual([point, "SIGKILL", `AT ${point}`]);
      const d = await funding.store.get(intent.id);
      const rows = (await pool.query<{ nonce: string }>("SELECT nonce FROM bridge_messages WHERE intent_id = $1", [intent.id])).rows;
      for (const r of rows) nonces.add(r.nonce);
      seen.push({
        killedAt: point, state: d.state, flags: d.flags, sourceTx: d.progress.sourceTx, messageRows: rows.length, burnsSigned: signed.length,
        stellarSends: new Set(proxy.sends()).size, credited: d.credit !== null,
      });
    }
    const done = await funding.store.get(intent.id);
    const sends = proxy.sends();
    const burn = done.progress.sourceTx as Hex;
    expect(signed).toEqual([burn]);
    expect((await arc.getTransactionReceipt({ hash: burn })).status).toBe("success");
    // The account sent exactly one transaction since the approval: the burn.
    expect(await arcNonce()).toBe(before.arcNonce + 1);
    expect(seen.map((s) => [s.killedAt, s.messageRows, s.stellarSends])).toEqual([
      ["after_burn_persisted", 0, 0], ["after_broadcast", 0, 0], ["after_attestation_claimed", 1, 0], ["after_mint_sent", 1, 1],
      ["after_finalize_sent", 1, 2], ["none", 1, 2], ["none", 1, 2],
    ]);
    expect([nonces.size, sends.length, done.credit?.atoms]).toEqual([1, 2, AMOUNT]);
    expect(await shares()).toBe(before.shares + done.credit!.shares);

    // ---- the same attestation once more: Circle's deployed contract refuses it (simulated, not sent)
    const again = mintAndForwardCall(done.progress.message!, done.progress.attestation!);
    const tx = new TransactionBuilder(await node.getAccount(founder.publicKey()), { fee: "100", networkPassphrase: PASSPHRASE })
      .addOperation(Operation.invokeContractFunction({ contract: again.contract, function: again.fn, args: [...again.args] })).setTimeout(60).build();
    const refused = await node.simulateTransaction(tx);
    if (!rpc.Api.isSimulationError(refused)) throw new Error("the used attestation was accepted again");
    expect(refused.error).toContain("Error(Contract, #6908)");

    writeEvidence("P05", "burn-crash", {
      case: "P05-T05", faults: "the process holding the deposit is killed with SIGKILL at five points; nothing else is injected",
      contracts: { ...g.contracts, receiver }, wasmHashes: g.release, members: "one smart account signed by an EMULATOR passkey", intentId: intent.id,
      arc: { account: account.address, burn, burnsSigned: signed.length, transactionsSinceApproval: 1 }, cctpNonce: [...nonces][0], lives: seen, credit: done.credit,
      duplicateAttestation: "simulated against Circle's testnet contract after the credit: Error(Contract, #6908), nonce already used",
      limits: ["The funding service is driven step by step by a test process, not by the workflow worker.", "The burn is signed by an operator test key, not a member's wallet."],
      transactions: await Promise.all(sends.map((hash, i) => facts(i ? "finalize" : "mint", hash))),
    });
  }, 1_800_000);
});
