/** Stand-ins for the ports, over a throwaway database. Test only: none of this is evidence of a ledger or a passkey. */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Refusal } from "../../domain/src/index.ts";
import { recordStepUp, stepTarget } from "../../identity/src/index.ts";
import { signedBytesCipher, withTransaction } from "../../ledger/src/index.ts";
import { businessReceivingStepTarget, businessRolesStepTarget } from "../../schemas/src/index.ts";
import type { Pool } from "pg";
import { addressOf, befriend, fakeEngine, hex, NETWORK, person, USDC, XLM } from "../../requests/test/fixtures.ts";
import {
  createInvoices, type GuestPort, type IssueAssertion, type IssuerPort, type LedgerPort, type LedgerTransaction, type PaymentPort, type Receiving,
  type VerifiedTransfer,
} from "../src/index.ts";

export { addressOf, befriend, fakeEngine, hex, NETWORK, person, USDC, XLM };
export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const G = (seed: string) => `G${sha256(seed).slice(0, 55).toUpperCase().replace(/[0189]/g, "A")}`;
export const receivingAddress = (userId: string) => `C${sha256(userId).slice(0, 55).toUpperCase().replace(/[0189]/g, "A")}`;
export const token43 = () => randomBytes(32).toString("base64url");

/** A keyed digest in place of the passkey: only the holder of `userId`'s key makes a proof that checks. */
export const issuerKey = randomBytes(32);
const sign = (userId: string, digest: string) => createHmac("sha256", issuerKey).update(`${userId}\n${digest}`).digest("base64url");
export const assertionFor = (userId: string, digest: string): IssueAssertion =>
  ({ credentialId: "cred", authenticatorData: "data", clientDataJSON: "client", signature: sign(userId, digest) });
export const issuer: IssuerPort = {
  async verify(userId, digest, assertion) {
    if (assertion.signature !== sign(userId, digest)) throw new Error("bad signature");
    return { signature: assertion.signature };
  },
  async check(userId, digest, proof) { return proof.signature === sign(userId, digest); },
  publish: (proof) => ({ publicKey: "A".repeat(87), authenticatorData: "A".repeat(50), clientDataJSON: "AAAA", signature: proof.signature!, tie: "SERVER_ASSERTED" }),
};

export function fakeChain() {
  const known = new Map<string, LedgerTransaction>();
  const built: { from: string; to: string; atoms: string; reference: string; validUntil: string; txHash: string }[] = [];
  const sent: string[] = [];
  let down = false;
  let closed = false;
  const ledger: LedgerPort = {
    async lookup(txHash) {
      if (down) throw new Error("node down");
      return known.get(txHash) ?? { state: "NOT_FOUND", closed };
    },
  };
  const guests: GuestPort = {
    async build(terms) {
      const txHash = hex();
      built.push({ ...terms, txHash });
      return { xdr: `unsigned:${txHash}`, txHash };
    },
    isPrepared: (_network, signedXdr, txHash) => signedXdr === `signed:${txHash}`,
    async send(signedXdr) {
      sent.push(signedXdr);
      if (down) throw new Error("node down");
    },
  };
  return {
    ledger, guests, known, built, sent,
    outage(value: boolean) { down = value; },
    /** The node's history has passed every time bound. */
    close(value = true) { closed = value; },
    transfer(to: string, atoms: string, over: Partial<VerifiedTransfer> = {}): VerifiedTransfer {
      const t: VerifiedTransfer = {
        networkId: NETWORK, txHash: hex(), opIndex: 0, ledger: 200, closedAt: new Date().toISOString(), from: G("sender"), to,
        assetId: XLM.id, atoms, memoHash: null, ...over,
      };
      known.set(t.txHash, { state: "CONFIRMED", transfers: [t] });
      return t;
    },
  };
}

export interface Setup {
  invoicesOn?: boolean; guestsOn?: boolean;
  /** As SIGNED_BYTES_KEYS. By default the run's own; null for none. */
  keys?: string | null;
}
export function service(pool: Pool, over: Setup = {}) {
  const engine = fakeEngine();
  // The shared stand-in picks its own IDs; an invoice names the one it wants.
  const port: PaymentPort = {
    ...engine.port,
    // Looked up at each call, so that a test can make the engine's own answer fail.
    status: (...asked) => engine.port.status(...asked),
    async create(payerId, key, fixed, choices, intentId) {
      const had = engine.intents.get(intentId);
      if (had) {
        if (had.owner !== payerId || had.key !== key) throw new Refusal("IDEMPOTENCY_CONFLICT");
        return intentId;
      }
      const made = await engine.port.create(payerId, key, fixed, choices);
      const intent = engine.intents.get(made)!;
      engine.intents.delete(made);
      engine.intents.set(intentId, Object.assign(intent, { id: intentId }));
      return intentId;
    },
  };
  const chain = fakeChain();
  const moved = new Map<string, Receiving | null>();
  let offset = 0;
  const invoices = createInvoices({
    pool, networkId: NETWORK, payments: port, issuer, ledger: chain.ledger, guests: chain.guests,
    directory: {
      receiving: async (userId) => moved.has(userId) ? moved.get(userId)! : { kind: "CONTRACT_C", address: receivingAddress(userId), bindingVersion: 1 },
    },
    flags: { invoices: over.invoicesOn ?? true, guestCheckout: over.guestsOn ?? true },
    now: () => Date.now() + offset,
    ...(over.keys === undefined ? {} : { cipher: over.keys === null ? null : signedBytesCipher(over.keys) }),
  });
  return { invoices, engine, chain, moved, advance(seconds: number) { offset += seconds * 1000; } };
}
export type Service = ReturnType<typeof service>;

export const TEST_SESSION_HASH = (userId: string) => sha256(`test-session:${userId}`);
/** Records a fresh PASSKEY confirmation for a business change in direct service tests. */
export async function confirmRoles(pool: Pool, userId: string, businessId: string, personId: string, roles: readonly string[], sessionHash = TEST_SESSION_HASH(userId)) {
  await withTransaction(pool, async (client) => {
    await ensurePasskey(client, userId);
    await recordStepUp(client, userId, sessionHash, { action: "BUSINESS_ROLES", target: stepTarget("BUSINESS_ROLES", businessRolesStepTarget(businessId, personId, roles)) }, "PASSKEY");
  });
  return sessionHash;
}
export async function confirmReceiving(pool: Pool, userId: string, businessId: string, kind: "CLASSIC_G" | "CONTRACT_C", address: string, sessionHash = TEST_SESSION_HASH(userId)) {
  await withTransaction(pool, async (client) => {
    await ensurePasskey(client, userId);
    await recordStepUp(client, userId, sessionHash, { action: "BUSINESS_RECEIVING", target: stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(businessId, kind, address)) }, "PASSKEY");
  });
  return sessionHash;
}
async function ensurePasskey(client: { query: Pool["query"] }, userId: string) {
  const has = await client.query("SELECT 1 FROM credentials WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1", [userId]);
  if (!has.rowCount) {
    await client.query("INSERT INTO credentials (credential_id, user_id, public_key, authenticator_kind, role) VALUES ($1,$2,'\\x04','EMULATOR','OWNER')",
      [`cred-${randomUUID()}`, userId]);
  }
}

/** A business with its receiving address set, and one issued invoice with a checkout link. */
export async function issued(pool: Pool, s: Service, over: { atoms?: string; assetId?: string; title?: string } = {}) {
  const owner = await person(pool);
  const business = await s.invoices.businesses.create(owner, randomUUID(), { name: "Corner Shop" });
  const hash = await confirmReceiving(pool, owner, business.id, "CONTRACT_C", receivingAddress(owner));
  await s.invoices.businesses.setReceiving(owner, hash, business.id);
  const draft = await s.invoices.create(owner, business.id, randomUUID(), {
    title: over.title ?? "Order 1", assetId: over.assetId ?? XLM.id, amountAtoms: over.atoms ?? "10000000",
  });
  const payload = await s.invoices.prepareIssue(owner, draft.id);
  const invoice = await s.invoices.issue(owner, draft.id, { digest: payload.digest, assertion: assertionFor(owner, payload.digest) });
  const { token, linkId } = await s.invoices.createLink(owner, invoice.id);
  return { owner, businessId: business.id, id: invoice.id, invoice, token, linkId, address: invoice.descriptor!.recipient.address, reference: invoice.reference! };
}

/** A contact of the owner with these roles. */
export async function colleague(pool: Pool, s: Service, owner: string, businessId: string, roles: ("OWNER" | "BILLING" | "VIEWER" | "WALLET")[]) {
  const id = await person(pool);
  await befriend(pool, owner, id);
  const hash = await confirmRoles(pool, owner, businessId, id, roles);
  await s.invoices.businesses.setRoles(owner, hash, businessId, { personId: id, roles });
  return id;
}
export const CHOICES = { source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "1000000" };
export const code = async (promise: Promise<unknown>) =>
  promise.then(() => "OK", (e: unknown) => (e instanceof Refusal ? e.code : (e as Error).message));
