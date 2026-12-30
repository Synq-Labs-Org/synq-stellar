/** A real database and the labelled RPC, router, price and receipt fixtures. Nothing here touches a network. */
import { randomUUID } from "node:crypto";
import { Keypair, scValToNative, xdr } from "@stellar/stellar-sdk";
import { credentialsOf, keypairEnvelopeSigner } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { addressEntry } from "../../chain-stellar/test/fixtures.ts";
import {
  createPaymentEngine, creditBudget, toExpectedAuth,
  type EngineDeps, type Observation, type PaymentEngine, type PaymentIntent, type RoutingFacts, type Terms,
} from "../src/index.ts";
import { clean, facts, feeConfig, fixtureRouter, MEMBER, NETWORK_ID, payment, prices, signatureValue } from "./fixtures.ts";
import { FixtureLedger } from "./ledger.ts";

export const limit = (maxOperations = 1000, maxStroops = 10_000_000_000n) => ({ maxStroops, maxOperations });

export async function harness() {
  const db = await temporaryDatabase();
  const rpc = new FixtureLedger();
  const relayer = keypairEnvelopeSigner(Keypair.random());
  let observed: ((real: Observation) => Observation) | null = null;
  let factsNow: Partial<RoutingFacts> = {};
  let priceList = () => prices(rpc.now);
  /** The history the node keeps events for: without it a receipt names no transaction. */
  let events = true;
  /** What the account check and the wallet link say now: null, or the refusal they end in. */
  let account: string | null = null;
  let wallet: string | null = null;
  const checked: string[] = [];

  async function user(): Promise<string> {
    const id = randomUUID();
    await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'fixture', $2)", [id, NETWORK_ID]);
    return id;
  }

  function engine(over: Partial<EngineDeps> = {}): PaymentEngine {
    const pool = over.pool ?? db.pool;
    return createPaymentEngine({
      pool, client: rpc.client(), epoch: "1", router: fixtureRouter, relayer, reservedSources: [],
      directory: { facts: async () => facts(factsNow) },
      prices: { observe: async () => priceList() },
      receipts: {
        async observe({ txHash, returnValue }) {
          const ran = rpc.ran.get(txHash);
          if (!ran || ran.status !== "SUCCESS") throw new Error("FIXTURE no such successful transaction");
          // The shares come only from the value handed in, as they must from a real transaction.
          const value: unknown = returnValue === null ? null : scValToNative(xdr.ScVal.fromXdr(returnValue, "base64"));
          const real = { transfers: ran.transfers, returnedAtoms: typeof value === "bigint" ? String(value) : null };
          return observed ? observed(real) : real;
        },
        async lookup(intent) {
          const found = rpc.receipts.get(`${intent.terms.payer.address}:${intent.intentId}`);
          return { asOfLedger: rpc.ledger, receipt: found ? { request: found.request, ledger: found.ledger, sharesAtoms: found.sharesAtoms } : null, txHash: events && found ? found.txHash : null };
        },
      },
      accounts: {
        async requireVerified() {
          checked.push("account");
          if (account) throw new Refusal(account);
          return MEMBER;
        },
      },
      wallets: {
        async requireFundingSource() {
          checked.push("wallet");
          if (wallet) throw new Refusal(wallet);
        },
      },
      fees: feeConfig(), budgets: { perPerson: limit(), perRoute: limit(), perDay: limit() },
      flags: { engine: true, relayed: true }, poll: { attempts: 2, intervalMs: 1 }, ...over,
    });
  }

  /** What the simulation will record for this intent. */
  function record(intent: PaymentIntent) {
    rpc.recorded = toExpectedAuth(fixtureRouter.describe(intent)).map((a) => addressEntry(a.address, a.invocation));
  }

  /** Up to the request to sign. */
  async function prepared(e: PaymentEngine, userId: string, terms: Terms = payment(), key = `key-${randomUUID()}`) {
    const draft = await e.create(userId, key, clean(terms));
    const quoted = await e.quote(userId, draft.id);
    record(quoted.intent!);
    const request = await e.requestSignature(userId, draft.id);
    return { id: draft.id, request, signed: request.entries.map((x) => sign(x)) };
  }

  async function authorised(e: PaymentEngine, userId: string, terms?: Terms) {
    const p = await prepared(e, userId, terms);
    await e.authorise(userId, p.id, p.signed);
    return p;
  }

  const history = async (id: string) => (await db.pool.query<{ to_state: string }>(
    "SELECT to_state FROM payment_intent_transitions WHERE intent_id = $1 ORDER BY version", [id])).rows.map((r) => r.to_state);

  await creditBudget(db.pool, NETWORK_ID, 1_000_000_000n, "fixture-seed");
  return {
    db, rpc, relayer, user, engine, record, prepared, authorised, history,
    lie: (change: typeof observed) => { observed = change; },
    facts: (over: Partial<RoutingFacts>) => { factsNow = over; },
    prices: (next: typeof priceList) => { priceList = next; },
    events: (kept: boolean) => { events = kept; },
    account: (refusal: string | null) => { account = refusal; },
    wallet: (refusal: string | null) => { wallet = refusal; },
    checked,
  };
}
export type Harness = Awaited<ReturnType<typeof harness>>;

/** A syntactically valid, meaningless signature over the entry as asked. */
export function sign(entryXdr: string, change: { nonce?: bigint; expiry?: number; root?: xdr.SorobanAuthorizedInvocation } = {}): string {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(entryXdr, "base64");
  const c = credentialsOf(entry)!;
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: c.address, nonce: change.nonce ?? c.nonce, signatureExpirationLedger: change.expiry ?? c.signatureExpirationLedger,
      signature: signatureValue(),
    })),
    rootInvocation: change.root ?? entry.rootInvocation,
  }).toXdr("base64");
}
