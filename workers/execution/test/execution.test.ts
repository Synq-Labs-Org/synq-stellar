/** LOCAL_UNIT: fixture ids and real XDR and signatures; no database, no network. */
import { describe, expect, it } from "vitest";
import { Account, Contract, TransactionBuilder } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { ticketFor } from "@sync-stellar/kernel";
import { parseManifest } from "@sync-stellar/registry";
import { addressEntry } from "../../../packages/chain-stellar/test/fixtures.ts";
import { loadDeployment } from "../src/deployment.ts";
import { loadExecutionEnv } from "../src/env.ts";
import { guardedSigners } from "../src/guard.ts";
import { enqueue, ticketFromJson, toJson } from "../src/outbox.ts";
import { decodeTicketArgs, ticketScVal } from "../src/ticket-call.ts";
import { allowed, CONTRACTS, fixtureContract, hex, Keypair, NETWORK_ID } from "./fixtures.ts";

const agent = Keypair.random();
const source = Keypair.random();
const { plan, inputs } = allowed(agent.publicKey(), 2_000_000_000);
const ticket = ticketFor(plan);
const signers = () => guardedSigners({ agent, source, networkId: NETWORK_ID, passphrase: TESTNET_PASSPHRASE, vault: CONTRACTS.vault, admitted: { ticket, plan } });
const call = { contract: CONTRACTS.vault, fn: "execute", args: [ticketScVal(ticket)] };
const envelope = (contract: string, fn: string, args = call.args) =>
  new TransactionBuilder(new Account(source.publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build().toXdr();
const sign = (entry: ReturnType<typeof addressEntry>) => signers().auth.signAuthEntry(entry.toXdr("base64"), 100, TESTNET_PASSPHRASE);

describe("guarded signers", () => {
  it("sign exactly the admitted ticket's vault.execute", async () => {
    await expect(sign(addressEntry(agent.publicKey(), call))).resolves.toEqual(expect.any(String));
    await expect(signers().envelope.signEnvelope(envelope(CONTRACTS.vault, "execute"), TESTNET_PASSPHRASE)).resolves.toHaveLength(64);
  });

  it("refuse any other call, nested authorization, changed ticket or network", async () => {
    const other = ticketScVal({ ...ticket, amount: 61n });
    const bad = [
      addressEntry(agent.publicKey(), { ...call, contract: fixtureContract("token"), fn: "transfer" }),
      addressEntry(agent.publicKey(), { ...call, fn: "sweep" }),
      addressEntry(agent.publicKey(), { ...call, sub: [call] }),
      addressEntry(agent.publicKey(), { ...call, args: [other] }),
    ];
    for (const entry of bad) await expect(sign(entry)).rejects.toMatchObject({ code: expect.stringMatching(/SIGN_REFUSED|TICKET_MISMATCH/) });
    await expect(signers().envelope.signEnvelope(envelope(CONTRACTS.vault, "execute", [other]), TESTNET_PASSPHRASE)).rejects.toMatchObject({ code: "TICKET_MISMATCH" });
    await expect(signers().envelope.signEnvelope(envelope(CONTRACTS.mandate, "execute"), TESTNET_PASSPHRASE)).rejects.toMatchObject({ code: "SIGN_REFUSED" });
    await expect(signers().envelope.signEnvelope(envelope(CONTRACTS.vault, "execute"), "Public Global Stellar Network ; September 2015")).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
  });
});

describe("ticket encoding", () => {
  it("encodes a sorted symbol map that decodes to the same fields", () => {
    const args = decodeTicketArgs(ticketScVal(ticket));
    expect(args.map((a) => a.name)).toEqual([...args.map((a) => a.name)].sort());
    expect(args).toHaveLength(13);
    expect(Object.fromEntries(args.map((a) => [a.name, a.value]))).toMatchObject({ amount: 60n, min_effect: 59n, nonce: hex("7"), agent: agent.publicKey(), epoch: 1 });
  });

  it("round-trips the queued JSON and refuses non-canonical numbers", () => {
    expect(ticketFromJson(JSON.parse(toJson(ticket)))).toEqual(ticket);
    for (const amount of ["060", "-1", 60]) expect(() => ticketFromJson({ ...JSON.parse(toJson(ticket)), amount })).toThrow("TICKET_MISMATCH");
  });

  it("queues nothing without a kernel ALLOW for exactly this plan", async () => {
    const pool = {} as never;
    const groupId = "00000000-0000-4000-8000-000000000000";
    await expect(enqueue(pool, { inputs, groupId, plan, decision: { verdict: "DENY", reasons: ["MANDATE_PAUSED"] } })).rejects.toMatchObject({ code: "NOT_KERNEL_ALLOWED" });
    await expect(enqueue(pool, { inputs, groupId, plan: { ...plan, amount: 61n }, decision: { verdict: "ALLOW", ticket } })).rejects.toMatchObject({ code: "TICKET_MISMATCH" });
  });
});

describe("configuration", () => {
  const network = { passphrase: TESTNET_PASSPHRASE, networkId: NETWORK_ID };
  const contract = (role: string, status: string) => ({ role, address: CONTRACTS.vault, wasmHash: hex("a"), asset: null, status, source: "https://fixture.invalid" });

  it("refuses while the vault is not deployed", () => {
    for (const contracts of [undefined, [contract("vault", "NOT_RUN")], [contract("vault", "PINNED")]]) {
      const manifest = parseManifest({ schemaVersion: 1, network, plugins: contracts ? [{ pluginId: "sync-vault", contracts }] : [] });
      expect(() => loadDeployment(manifest)).toThrow("VAULT_NOT_DEPLOYED");
    }
  });

  it("never echoes a key in an environment refusal", () => {
    const bad = `S${"A".repeat(55)}`;
    const env = {
      STELLAR_RPC_URL: "https://fixture.invalid", STELLAR_NETWORK_PASSPHRASE: TESTNET_PASSPHRASE, DATABASE_URL: "postgres://x@localhost/x",
      REGISTRY_MANIFEST_PATH: "m.json", AGENT_SECRET_KEY: bad, EXECUTION_SOURCE_SECRET_KEY: source.secret(),
    };
    for (const broken of [env, { ...env, AGENT_SECRET_KEY: "Snotakey" }]) {
      try {
        loadExecutionEnv(broken);
        throw new Error("accepted");
      } catch (error) {
        const text = `${String(error)} ${JSON.stringify(error)}`;
        expect(text).toContain("AGENT_SECRET_KEY");
        expect(text).not.toContain(broken.AGENT_SECRET_KEY);
        expect(text).not.toContain(source.secret());
      }
    }
  });
});
