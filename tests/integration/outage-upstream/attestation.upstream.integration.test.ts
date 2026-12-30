/**
 * TESTNET and Arc testnet. A real CCTP burn delivered to the released receiver and vault while the attestation service,
 * then the RPC, is out. SYNC_UPSTREAM_SEND=yes, after setup.ts cctp, with SYNC_ARC_KEY_FILE naming the Arc test key.
 * The burn and every step are kept in the database sync_upstream_cctp, so a run that stops can be run again.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type * as Viem from "../../../packages/funding/node_modules/viem/_types/index.js";
import type * as ViemAccounts from "../../../packages/funding/node_modules/viem/_types/accounts/index.js";
import { createPipeline, keypairEnvelopeSigner, readContractIdentity } from "../../../packages/chain-stellar/src/index.ts";
import { createArcSource, createFunding, createStellarPort, registerIntentArgs, type IntentFields } from "../../../packages/funding/src/index.ts";
import { contractIdFor } from "../../../packages/identity/src/index.ts";
import { Address, Operation } from "../../../packages/identity/test/sdk.ts";
import { createExecutionStore, type Pool } from "../../../packages/ledger/src/index.ts";
import { ARC, checkRoute, createEvmReader, createIrisClient, type Hex } from "../../../plugins/cctp/src/index.ts";
import { IRIS_SANDBOX } from "../../../plugins/cctp/src/config.ts";
import { standInFetch } from "../../adversarial/outage/fault-attestation.ts";
import { faultServer, type Fault } from "../../adversarial/outage/fault-server.ts";
import {
  addr, bytes32, direct, facts, group, GROUP_UUID, hasGroup, keptDatabase, key, lookup, operate, PASSPHRASE, read, readState, ROOT, SEND, seedRows,
  sha256, sleep, UNIT, USER_UUID, writeEvidence, writePrivate, type Group,
} from "./lib.ts";
import { memberInvoke } from "./member.ts";
import { rpcProxy } from "./proxy.ts";

const AMOUNT = UNIT;
const keyFile = process.env.SYNC_ARC_KEY_FILE;

describe.skipIf(!SEND || !keyFile || !hasGroup("cctp"))("attestation outage in front of the real contracts", () => {
  let g: Group;
  let pool: Pool;
  let proxy: Awaited<ReturnType<typeof rpcProxy>>;
  let iris: Awaited<ReturnType<typeof faultServer>>;
  const attestation: { fault?: Fault; requests: number } = { requests: 0 };
  const now = () => Math.floor(Date.now() / 1000);

  beforeAll(async () => {
    g = group("cctp");
    pool = (await keptDatabase("sync_upstream_cctp")).pool;
    await seedRows(pool, g);
    proxy = await rpcProxy();
    iris = await faultServer(async (req) => {
      const response = await fetch(`${IRIS_SANDBOX}${req.url!}`, { signal: AbortSignal.timeout(10_000) });
      return { status: response.status, body: await response.text() };
    }, () => { attestation.requests++; return attestation.fault; });
  }, 60_000);
  afterAll(async () => { await proxy.close(); await iris.close(); await pool.end(); });

  it("keeps the deposit open and unclaimed, then credits it once", async () => {
    const founder = key("founder");
    const source = key("source-cctp");
    const client = proxy.client();
    const evm = createEvmReader();
    const arcSource = createArcSource();
    const funding = createFunding(pool, {
      stellar: createStellarPort({
        client, pipeline: createPipeline({ client, store: createExecutionStore(pool), envelopeSigner: keypairEnvelopeSigner(source) }),
        source: source.publicKey(), maxFeeStroops: 30_000_000n, db: pool,
      }),
      source: arcSource,
      attestations: createIrisClient({ fetch: standInFetch(iris.url), timeoutMs: 2_000 }),
      route: () => checkRoute(evm, direct), receiverWasmHash: g.release.receiver, now,
    });

    // ---- intent, receiver, registration
    const salt = sha256(`sync-upstream:cctp:${g.contracts.vault}`);
    const receiver = contractIdFor(PASSPHRASE, founder.publicKey(), salt);
    const active = await read<{ hash: Uint8Array }>(g.contracts.mandate, "active");
    const saved = readState<{ expiresAt: number } | null>("cctp-intent.json", null) ?? { expiresAt: now() + 6 * 3600 };
    writePrivate("cctp-intent.json", JSON.stringify(saved));
    const fields: IntentFields = {
      route: "CCTP", networkId: direct.network.networkId, groupId: GROUP_UUID, userId: USER_UUID, member: g.founder, vault: g.contracts.vault, receiver,
      asset: g.asset, amount: AMOUNT, mandateHash: Buffer.from(active.hash).toString("hex"), minShares: (AMOUNT * 995n) / 1000n,
      expiresAt: saved.expiresAt, recovery: g.founder, maxFee: 0n, clientKey: `upstream:${g.contracts.vault}`,
    };
    const { intent } = await funding.createDeposit(fields);
    if (!(await readContractIdentity(direct, receiver).catch(() => null))) {
      await operate(`cctp:${receiver}:deploy`, founder, () => Operation.createCustomContract({
        address: Address.fromString(founder.publicKey()), wasmHash: Buffer.from(g.release.receiver, "hex"), salt,
        constructorArgs: [addr(g.contracts.vault), addr(g.asset), bytes32(intent.id), addr(g.founder), addr(g.founder)],
      }));
    }
    await memberInvoke(`cctp:${receiver}:register`, founder, g.contracts.vault, "register_intent", registerIntentArgs(intent));
    await funding.markReady(intent.id);

    // ---- one approval and one burn on Arc; the approval's bytes are kept before they are sent
    const viem = (await import(new URL("packages/funding/node_modules/viem/_esm/index.js", ROOT).href)) as typeof Viem;
    const accounts = (await import(new URL("packages/funding/node_modules/viem/_esm/accounts/index.js", ROOT).href)) as typeof ViemAccounts;
    const secret = readFileSync(keyFile!, "utf8").trim() as Hex;
    const account = accounts.privateKeyToAccount(secret.startsWith("0x") ? secret : `0x${secret}`);
    const arc = viem.createPublicClient({ transport: viem.http(ARC.rpcUrl) });
    const sign = async (call: { to: Hex; data: Hex; value: bigint }): Promise<Hex> => {
      expect([ARC.usdc, ARC.tokenMessenger]).toContain(call.to);
      const verified = readState<{ sender: string; approve: { to: string; data: string }; burn: { to: string; data: string } }>("cctp-verified.json", null as never);
      expect(account.address).toBe(verified.sender);
      expect({ to: call.to, data: call.data }).toEqual(call.to === ARC.usdc ? verified.approve : verified.burn);
      const fees = await arc.estimateFeesPerGas();
      const floor = 25_000_000_000n;
      const maxFeePerGas = fees.maxFeePerGas > floor ? fees.maxFeePerGas : floor;
      return account.signTransaction({
        chainId: ARC.chainId, type: "eip1559", to: call.to, data: call.data, value: 0n, maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas < maxFeePerGas ? fees.maxPriorityFeePerGas : maxFeePerGas,
        gas: (await arc.estimateGas({ account, to: call.to, data: call.data }) * 12n) / 10n,
        nonce: await arc.getTransactionCount({ address: account.address, blockTag: "pending" }),
      });
    };
    if (!(await funding.store.get(intent.id)).progress.signedBurn) {
      const approval = readState<{ raw: Hex } | null>(`arc-approve-${intent.id}.json`, null) ?? { raw: await sign(await funding.approveCall(intent.id)) };
      writePrivate(`arc-approve-${intent.id}.json`, JSON.stringify(approval));
      const hash = viem.keccak256(approval.raw);
      if (!(await arcSource.receipt(hash))) await arcSource.broadcast(approval.raw);
      expect((await arc.waitForTransactionReceipt({ hash, timeout: 120_000 })).status).toBe("success");
    }

    // ---- the attestation service goes out as the burn lands
    attestation.fault = "500";
    const burned = await funding.submitBurn(intent.id, sign);
    const burnHash = burned.progress.sourceTx as Hex;
    expect((await arc.waitForTransactionReceipt({ hash: burnHash, timeout: 120_000 })).status).toBe("success");
    // The test polls the real service directly from the moment of the burn, keeps every raw reply, and runs the
    // product's parser on each. It ends with a published attestation, so the faults below hide a real one.
    interface Reply { at: string; http: number; body: string; parsed: unknown }
    const replies = readState<Reply[]>(`iris-replies-${intent.id}.json`, []);
    let complete = false;
    for (let i = 0; i < 900 && !complete; i++) {
      let http = 0;
      let body = "";
      const parser = createIrisClient({ fetch: async () => {
        const response = await fetch(`${IRIS_SANDBOX}/v2/messages/${ARC.domain}?transactionHash=${burnHash}`, { signal: AbortSignal.timeout(10_000) });
        http = response.status;
        body = await response.text();
        return new Response(body, { status: http });
      } });
      const parsed = await parser.poll(ARC.domain, burnHash).then((r) => r.status, (e: { code?: string }) => e.code ?? String(e));
      replies.push({ at: new Date().toISOString(), http, body, parsed });
      writePrivate(`iris-replies-${intent.id}.json`, JSON.stringify(replies, null, 2));
      complete = parsed === "complete";
      if (!complete) await sleep(1_000);
    }
    expect(complete).toBe(true);
    await funding.confirmSource(intent.id);
    expect((await funding.store.get(intent.id)).progress.sourceMessage).toBeDefined();
    const stellarSendsBefore = proxy.sends().length;
    const during: unknown[] = [];
    for (const fault of ["500", "429", "garbage", "hang", "reset-after"] as const) {
      attestation.fault = fault;
      const served = attestation.requests;
      // A reply that is not an attestation is refused, which leaves the deposit where it was.
      await funding.pollAttestation(intent.id).catch(() => {});
      await funding.relayMint(intent.id);
      await funding.finalize(intent.id).catch(() => {});
      expect(attestation.requests).toBeGreaterThan(served);
      const d = await funding.store.get(intent.id);
      during.push({ fault, requestsHit: attestation.requests - served, state: d.state, flags: d.flags });
      expect([d.state, d.progress.attestation, d.credit]).toEqual(["ATTESTING", undefined, null]);
    }
    expect(proxy.sends().length).toBe(stellarSendsBefore);
    expect((await pool.query("SELECT 1 FROM bridge_messages")).rowCount).toBe(0);

    // ---- attested, but the RPC is out
    delete attestation.fault;
    for (let i = 0; i < 100 && !(await funding.store.get(intent.id)).progress.attestation; i++) {
      await funding.pollAttestation(intent.id);
      await sleep(6_000);
    }
    proxy.state.fault = () => "500";
    await expect(funding.relayMint(intent.id)).rejects.toThrow();
    expect(proxy.sends().length).toBe(stellarSendsBefore);
    // The mint's answer is lost after the network has it.
    proxy.state.fault = (c) => (c.method === "sendTransaction" ? "hang-after" : c.method === "getTransaction" ? "429" : undefined);
    await funding.relayMint(intent.id).catch(() => {});
    const lost = await funding.store.get(intent.id);
    // The fault happened: exactly one send left, the network has it, and the worker's side shows no credit.
    expect(proxy.sends().length).toBe(stellarSendsBefore + 1);
    expect(lost.credit).toBeNull();
    expect((await lookup(proxy.sends().at(-1)!))?.status).toBe("SUCCESS");
    proxy.heal();
    for (let i = 0; i < 40 && !(await funding.store.get(intent.id)).credit; i++) {
      await funding.relayMint(intent.id).catch(() => {});
      await funding.finalize(intent.id).catch(() => {});
      await sleep(5_000);
    }
    const done = await funding.store.get(intent.id);
    expect(done.credit?.atoms).toBe(AMOUNT);
    const sends = proxy.sends();
    expect(new Set(sends).size).toBe(sends.length);
    expect(sends.length).toBe(stellarSendsBefore + 2);
    await funding.relayMint(intent.id);
    await funding.finalize(intent.id);
    expect(proxy.sends().length).toBe(sends.length);

    writeEvidence("P15", "attestation-outage", {
      faults: "injected by local proxies in front of the public RPC and the Circle attestation sandbox; local Postgres",
      covers: "attestation outage, and an RPC outage and a lost answer around the mint",
      open: [
        "P15-T05: divergence between two RPC providers is not part of this record (see divergence.json)",
        "P15-T05: a killed worker process is not part of this record (see worker-kill.json)",
      ],
      case: "P15-T05", contracts: { ...g.contracts, receiver }, wasmHashes: g.release,
      member: { account: g.founder, authenticator: "EMULATOR (software passkey)" }, members: "one smart account signed by an EMULATOR passkey",
      arc: { account: account.address, burn: burnHash }, attestationRequests: attestation.requests, irisReplies: replies,
      expected: "nothing is claimed or minted while the attestation or the RPC is out; one mint and one credit afterwards",
      observed: { whileOut: during, afterLostAnswer: { state: lost.state, flags: lost.flags }, credit: done.credit },
      transactions: await Promise.all(sends.slice(stellarSendsBefore).map((hash, i) => facts(i ? "finalize" : "mint", hash))),
    });
  }, 900_000);
});
