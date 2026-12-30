/** A throwaway database with every migration, people who are contacts, and a stand-in engine. Test only. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Refusal } from "../../domain/src/index.ts";
import type { Pool } from "pg";
import { acceptRequest, createPool, sendRequest } from "../../conversation/src/index.ts";
import { ASSETS } from "../../registry/src/index.ts";
import { createPaymentRequests, type ConfirmedEffect, type FixedTerms, type IntentStatus, type PaymentPort, type Receiving } from "../src/index.ts";
import { testDatabaseUrl } from "../../ledger/test/url.ts";

const ADMIN = testDatabaseUrl();
export const MIGRATIONS = new URL("../../../infra/migrations/", import.meta.url);
export const NETWORK = "a".repeat(64);
export const [XLM, USDC] = [ASSETS.find((a) => a.symbol === "XLM")!, ASSETS.find((a) => a.symbol === "USDC")!];
export const hex = () => randomBytes(32).toString("hex");
export const sql = (file: string) => readFileSync(new URL(file, MIGRATIONS), "utf8");

export async function emptyDatabase() {
  const name = `sync_requests_${randomBytes(6).toString("hex")}`;
  const admin = createPool(ADMIN, 1);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  const pool = createPool(url.href, 20);
  return {
    pool,
    async drop() {
      await pool.end();
      for (let i = 0; i < 200 && (await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1", [name])).rowCount; i++) {
        await new Promise((done) => setTimeout(done, 20));
      }
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}
export async function createDatabase() {
  const db = await emptyDatabase();
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) await db.pool.query(sql(file));
  return db;
}

let named = 0;
export async function person(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO users (id, display_name, network_id, username) VALUES ($1,'P',$2,$3)", [id, NETWORK, `person${++named}`]);
  return id;
}
export async function befriend(pool: Pool, a: string, b: string): Promise<string> {
  await sendRequest(pool, a, b);
  const { rows } = await pool.query<{ id: string }>("SELECT id FROM contact_requests WHERE sender = $1 AND recipient = $2 AND state = 'PENDING'", [a, b]);
  return (await acceptRequest(pool, b, rows[0]!.id)).chatId;
}

export const addressOf = (userId: string) => `C${createHash("sha256").update(userId).digest("hex").slice(0, 55).toUpperCase()}`;

interface Intent { id: string; owner: string; key: string; terms: FixedTerms; choices: string; status: IntentStatus; effect: ConfirmedEffect | null }

/** Behaves as the engine's port: idempotent by key, closed only when nothing was handed out or the ledger says so. */
export function fakeEngine() {
  const intents = new Map<string, Intent>();
  const byKey = new Map<string, string>();
  const sent: string[] = [];
  let createFails: Error | null = null;
  const of = (payer: string, id: string) => {
    const intent = intents.get(id);
    if (!intent || intent.owner !== payer) throw new Refusal("INTENT_NOT_FOUND");
    return intent;
  };
  const port: PaymentPort = {
    async create(payerId, key, terms, choices) {
      if (createFails) throw createFails;
      const existing = byKey.get(`${payerId}:${key}`);
      if (existing) {
        if (intents.get(existing)!.choices !== JSON.stringify(choices)) throw new Refusal("IDEMPOTENCY_CONFLICT");
        return existing;
      }
      const id = hex();
      byKey.set(`${payerId}:${key}`, id);
      intents.set(id, { id, owner: payerId, key, terms, choices: JSON.stringify(choices), effect: null, status: { state: "DRAFT", reason: null, closed: false } });
      return id;
    },
    async status(payer, id) { return of(payer, id).status; },
    async cancel(payer, id) {
      const intent = of(payer, id);
      const { state } = intent.status;
      if (state === "CANCELLED") return;
      if (!["DRAFT", "QUOTED", "AWAITING_SIGNATURE"].includes(state)) throw new Refusal("INTENT_NOT_CANCELLABLE");
      intent.status = { state: "CANCELLED", reason: "CANCELLED_BY_PAYER", closed: state !== "AWAITING_SIGNATURE" };
    },
    async confirmed(payer, id) { return of(payer, id).effect; },
  };
  return {
    port, intents, sent,
    failCreate(error: Error | null) { createFails = error; },
    set(id: string, state: IntentStatus["state"], closed = false, reason: string | null = null) {
      intents.get(id)!.status = { state, closed, reason };
    },
    /** The ledger shows it paid, as asked unless overridden. */
    confirm(id: string, over: Partial<ConfirmedEffect> = {}): ConfirmedEffect {
      const intent = intents.get(id)!;
      intent.effect = effectOf(intent.owner, id, {
        recipientAddress: intent.terms.recipient.address, assetId: intent.terms.assetId, atoms: intent.terms.amountAtoms,
        reference: intent.terms.reference, ...over,
      });
      intent.status = { state: "CONFIRMED", closed: true, reason: null };
      return intent.effect;
    },
  };
}

export function effectOf(payerId: string, intentId: string, over: Partial<ConfirmedEffect> = {}): ConfirmedEffect {
  return {
    networkId: NETWORK, intentId, txHash: hex(), ledger: 100, landedBy: new Date().toISOString(), payerId, recipientId: null,
    payerAddress: addressOf(payerId), recipientAddress: addressOf("someone"), assetId: XLM.id, atoms: "10000000",
    fee: { assetId: XLM.id, atoms: "500" }, reference: null, ...over,
  };
}

export function service(pool: Pool, engine = fakeEngine(), receiving?: (userId: string) => Receiving | null, enabled = true) {
  const requests = createPaymentRequests({
    pool, networkId: NETWORK, payments: engine.port, flags: { requests: enabled },
    directory: { receiving: async (userId) => receiving ? receiving(userId) : { kind: "CONTRACT_C", address: addressOf(userId), bindingVersion: 1 } },
  });
  return { requests, engine };
}

/** Two contacts, the first asking the second for 1 XLM. */
export async function asked(pool: Pool, s: ReturnType<typeof service>, over: { atoms?: string; assetId?: string; note?: string } = {}) {
  const [alice, bob] = [await person(pool), await person(pool)];
  const chatId = await befriend(pool, alice, bob);
  const request = await s.requests.create(alice, randomUUID(), {
    personId: bob, assetId: over.assetId ?? XLM.id, amountAtoms: over.atoms ?? "10000000", note: over.note ?? "lunch",
  });
  return { alice, bob, chatId, id: request.id, request };
}
export const CHOICES = { source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "1000000" };
