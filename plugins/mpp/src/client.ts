/**
 * The payer side. One session = one channel = one purse reservation of the whole cap, bound to one allowlisted quote.
 * Everything that would be needed after a crash is written before the step that needs it.
 */
import { channel as channelMethod } from "@stellar/mpp/channel/client";
import { Keypair } from "@stellar/stellar-sdk";
import { Challenge } from "mppx";
import { Mppx } from "mppx/client";
import type { Chain, ChannelState, Sent } from "./chain.ts";
import { MppRefusal, NETWORK, assertQuote, resourceOf, sessionQuoteHash, type ServiceQuote } from "./quote.ts";
import type { FileStore } from "./store.ts";
import { assertChannelMatchesQuote } from "./verify.ts";

/**
 * The part of `@sync-stellar/research-purse` this package uses. Declared here because that package is built on
 * another stellar-sdk major; only strings and bigints cross.
 */
export interface SessionPurse {
  readonly account: string;
  reserve(request: {
    requestKey: string; mode: "MPP_SESSION";
    quote: {
      resource: string; method: "GET"; network: string; asset: string; recipient: string; amount: bigint; expiresAt: Date;
      session: { unitPriceAtoms: bigint; channelWasmHash: string; refundWaitingLedgers: number };
    };
  }): Promise<{ state: string }>;
  funded(requestKey: string, proof: { txHash: string; ledger: number }): Promise<unknown>;
  begin(requestKey: string, attempt: { payment: Record<string, string>; txHash?: string; validUntilLedger?: number }): Promise<unknown>;
  settle(requestKey: string, proof: { paidAtoms: bigint; txHash: string; ledger: number; contentHash?: string }): Promise<unknown>;
  release(requestKey: string, proof: { kind: "NOT_SENT" } | { kind: "FAILED_ON_CHAIN"; txHash: string }): Promise<unknown>;
}

export interface SessionRecord {
  readonly sessionKey: string;
  readonly channel: string;
  readonly capAtoms: string;
  readonly quoteHash: string;
  openTxHash: string | null;
  /** Kept before a refund is sent, so that a crash after it can still be settled by this hash. */
  refundTxHash?: string;
  /** The purse reservation reached its end: settled or released. */
  done?: boolean;
  paidAtoms: string;
  pending: { requestId: string; target: string } | null;
  responses: Record<string, unknown>;
}

export interface PayerOptions {
  readonly quote: ServiceQuote;
  readonly chain: Chain;
  readonly purse: SessionPurse;
  /** The purse account's key: funds the channel, starts a close, takes the refund. */
  readonly funder: Keypair;
  /** Signs vouchers only. It can move at most the channel deposit, to the fixed recipient. */
  readonly commitmentKey: Keypair;
  readonly store: FileStore;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  /** How long before the channel would be archived (beyond its waiting period) sweep() starts closing it. */
  readonly lifetimeMarginLedgers?: number;
}

/** Testnet's minimum persistent entry lifetime: what a new channel gets. The channel never extends it. */
export const CHANNEL_LIFETIME_LEDGERS = 120_960;
/** About one day. */
export const LIFETIME_MARGIN_LEDGERS = 17_280;
const SESSIONS = "payer:sessions";

export interface SweptSession {
  readonly sessionKey: string;
  /** CLOSED_BY_SERVICE needs reconcile(sessionKey, closeTxHash). ERROR is retried by the next sweep. */
  readonly action: "NONE" | "CLOSE_STARTED" | "WAITING" | "REFUNDED" | "CLOSED_BY_SERVICE" | "ERROR";
  readonly error?: string;
}

export function createPayer(options: PayerOptions) {
  const { quote, chain, purse, funder, commitmentKey, store } = options;
  const http = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const margin = options.lifetimeMarginLedgers ?? LIFETIME_MARGIN_LEDGERS;
  if (purse.account !== funder.publicKey()) throw new MppRefusal("PURSE_KEY_MISMATCH");
  const recordKey = (sessionKey: string) => `payer:session:${sessionKey}`;

  async function load(sessionKey: string): Promise<SessionRecord> {
    const record = await store.get(recordKey(sessionKey));
    if (!record) throw new MppRefusal("SESSION_UNKNOWN", { sessionKey });
    if (record.quoteHash !== sessionQuoteHash(quote, BigInt(record.capAtoms))) throw new MppRefusal("QUOTE_CHANGED", { sessionKey });
    return record;
  }
  const save = (record: SessionRecord) => store.put(recordKey(record.sessionKey), record);

  async function register(channel: string): Promise<void> {
    const response = await http(`${quote.origin}/sessions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel }), redirect: "error",
    });
    if (!response.ok) throw new MppRefusal("REGISTER_REFUSED", { status: String(response.status), body: (await response.text()).slice(0, 200) });
  }

  async function open(sessionKey: string, capAtoms: bigint, waitingLedgers: number): Promise<SessionRecord & { open: Sent }> {
    assertQuote(quote, capAtoms, now());
    if (waitingLedgers < quote.minRefundWaitingLedgers) throw new MppRefusal("WAITING_PERIOD_TOO_SHORT");
    if (waitingLedgers + margin >= CHANNEL_LIFETIME_LEDGERS) throw new MppRefusal("WAITING_PERIOD_TOO_LONG");
    if (await store.get(recordKey(sessionKey))) throw new MppRefusal("SESSION_EXISTS", { sessionKey });
    await purse.reserve({
      requestKey: sessionKey, mode: "MPP_SESSION",
      quote: {
        resource: resourceOf(quote), method: "GET", network: quote.network, asset: quote.asset, recipient: quote.recipient,
        amount: capAtoms, expiresAt: quote.expiresAt,
        session: {
          unitPriceAtoms: quote.unitPriceAtoms, channelWasmHash: quote.channelWasmHash, refundWaitingLedgers: waitingLedgers,
        },
      },
    });
    const plan = chain.planChannel(funder.publicKey());
    const record: SessionRecord = {
      sessionKey, channel: plan.channel, capAtoms: capAtoms.toString(), quoteHash: sessionQuoteHash(quote, capAtoms),
      openTxHash: null, paidAtoms: "0", pending: null, responses: {},
    };
    await save(record);
    // Indexed before anything is sent, so that sweep() finds the channel after a restart.
    await store.update(SESSIONS, (all) => ({ op: "set", value: [...(all ?? []), sessionKey], result: null }));
    const deploy = () => chain.deployChannel(funder, {
      salt: plan.salt, wasmHash: quote.channelWasmHash, token: quote.asset, commitmentKey: commitmentKey.publicKey(),
      to: quote.recipient, capAtoms, waitingLedgers,
    }, async (txHash, validUntilLedger) => {
      record.openTxHash = txHash;
      await save(record);
      await purse.begin(sessionKey, { payment: { channel: plan.channel }, txHash, validUntilLedger });
    });
    // Release the hold only when the deposit provably did not happen; an unconfirmed send stays held.
    const sent = await deploy().catch(async (error: unknown) => {
      // Without a stored hash nothing was sent: the hold is released and there is no channel to watch.
      if (!record.openTxHash) await purse.release(sessionKey, { kind: "NOT_SENT" });
      else if (error instanceof MppRefusal && error.code === "TX_FAILED") {
        await purse.release(sessionKey, { kind: "FAILED_ON_CHAIN", txHash: record.openTxHash });
      } else throw error;
      await save({ ...record, done: true });
      throw error;
    });
    await purse.funded(sessionKey, { txHash: sent.txHash, ledger: sent.ledger });
    await check(record);
    await register(record.channel);
    return { ...record, open: sent };
  }

  /** After a crash or a refused registration during `open`: the deposit is not sent again. */
  async function resumeOpen(sessionKey: string): Promise<SessionRecord> {
    const record = await load(sessionKey);
    if (!record.openTxHash) throw new MppRefusal("OPEN_NOT_SENT", { sessionKey });
    await confirmFunded(record);
    await check(record);
    await register(record.channel);
    return record;
  }

  async function confirmFunded(record: SessionRecord): Promise<void> {
    const { ledger } = await chain.wait(record.openTxHash!);
    await purse.funded(record.sessionKey, { txHash: record.openTxHash!, ledger });
  }

  async function finish(record: SessionRecord, paidAtoms: bigint, txHash: string, ledger: number): Promise<void> {
    await purse.settle(record.sessionKey, { paidAtoms, txHash, ledger });
    await save({ ...record, done: true });
  }

  /** The channel on chain is exactly the one this session agreed to. */
  async function check(record: SessionRecord): Promise<ChannelState> {
    const state = await chain.channelState(record.channel);
    assertChannelMatchesQuote(state, quote);
    if (state.from !== funder.publicKey()) throw new MppRefusal("CHANNEL_MISMATCH", { field: "from" });
    if (state.commitmentKey !== commitmentKey.publicKey()) throw new MppRefusal("CHANNEL_MISMATCH", { field: "commitmentKey" });
    return state;
  }

  /**
   * One metered call. Calling again with the same requestId after any failure is safe: it signs the same cumulative
   * amount, so it cannot pay twice. A different requestId is refused while one is unresolved.
   */
  async function call(sessionKey: string, requestId: string): Promise<unknown> {
    const record = await load(sessionKey);
    if (Object.hasOwn(record.responses, requestId)) return record.responses[requestId];
    if (record.pending && record.pending.requestId !== requestId) {
      throw new MppRefusal("UNRESOLVED_CALL", { requestId: record.pending.requestId });
    }
    if (!record.pending) {
      const target = BigInt(record.paidAtoms) + quote.unitPriceAtoms;
      // Refused before any request leaves this process.
      if (target > BigInt(record.capAtoms)) throw new MppRefusal("CAP_REACHED", { cap: record.capAtoms, paid: record.paidAtoms });
      record.pending = { requestId, target: target.toString() };
      await save(record);
    }
    const headers = { "x-channel": record.channel, "x-request-id": requestId };
    const first = await http(resourceOf(quote), { headers, redirect: "error" });
    if (first.status !== 402) throw new MppRefusal("NO_CHALLENGE", { status: String(first.status) });
    const challenge = Challenge.fromResponse(first) as {
      realm: string; method: string; intent: string; request: { amount?: string; channel?: string; methodDetails?: { network?: string } };
    };
    const terms = challenge.request;
    const bad = (field: string) => new MppRefusal("CHALLENGE_MISMATCH", { field });
    if (challenge.realm !== new URL(quote.origin).host) throw bad("realm");
    if (challenge.method !== "stellar" || challenge.intent !== "channel") throw bad("method");
    if (terms.amount !== quote.unitPriceAtoms.toString()) throw bad("amount");
    if (terms.channel !== record.channel) throw bad("channel");
    if (terms.methodDetails?.network !== NETWORK) throw bad("network");
    const method = channelMethod({
      commitmentKey, store: store as never, allowedChannels: [record.channel], network: NETWORK, rpcUrl: chain.server.serverURL.toString(),
    });
    const mppx = Mppx.create({ methods: [method], polyfill: false });
    const authorization = await mppx.createCredential(first, { cumulativeAmount: record.pending.target });
    const second = await http(resourceOf(quote), { headers: { ...headers, authorization }, redirect: "error" });
    const text = await second.text();
    if (second.status !== 200) throw new MppRefusal("PAYMENT_REFUSED", { status: String(second.status), body: text.slice(0, 200) });
    if (text.length > 65_536) throw new MppRefusal("RESPONSE_TOO_LARGE");
    // Purchased output is untrusted data: it is stored, never interpreted as an instruction.
    const body = JSON.parse(text) as unknown;
    record.responses[requestId] = body;
    record.paidAtoms = record.pending.target;
    record.pending = null;
    await save(record);
    return body;
  }

  /** After the service closed the channel: record what it really took. */
  async function reconcile(sessionKey: string, txHash: string): Promise<{ paidAtoms: bigint; returnedAtoms: bigint }> {
    const record = await load(sessionKey);
    const { ledger } = await chain.wait(txHash);
    const state = await check(record);
    if (state.balance !== 0n) throw new MppRefusal("CHANNEL_STILL_FUNDED", { balance: state.balance.toString() });
    await finish(record, state.withdrawn, txHash, ledger);
    return { paidAtoms: state.withdrawn, returnedAtoms: BigInt(record.capAtoms) - state.withdrawn };
  }

  /** The service is gone: start the waiting period. */
  async function closeStart(sessionKey: string): Promise<Sent & { effectiveAtLedger: number }> {
    const record = await load(sessionKey);
    const sent = await chain.invoke(funder, record.channel, "close_start", []);
    const state = await chain.channelState(record.channel);
    return { ...sent, effectiveAtLedger: state.closeEffectiveAtLedger! };
  }

  /** After the waiting period: take back everything left. */
  const refund = async (sessionKey: string) => refundRecord(await load(sessionKey));

  async function refundRecord(record: SessionRecord): Promise<Sent & { paidAtoms: bigint; returnedAtoms: bigint }> {
    const before = await chain.channelState(record.channel);
    // An emptied channel with a refund already sent: settle by that hash, send nothing.
    const sent = record.refundTxHash && before.balance === 0n
      ? await chain.wait(record.refundTxHash)
      : await chain.invoke(funder, record.channel, "refund", [], async (txHash) => {
        record.refundTxHash = txHash;
        await save(record);
      });
    const state = await chain.channelState(record.channel);
    await finish(record, state.withdrawn, sent.txHash, sent.ledger);
    return { ...sent, paidAtoms: state.withdrawn, returnedAtoms: BigInt(record.capAtoms) - state.withdrawn };
  }

  async function sweepOne(sessionKey: string): Promise<SweptSession["action"] | null> {
    // Not load(): a channel must be closed even if the service's quote has changed since it was opened.
    const record: SessionRecord | null = await store.get(recordKey(sessionKey));
    if (!record || record.done || !record.openTxHash) return null;
    const state = await chain.channelState(record.channel);
    // The channel exists, so its deposit has left the account. The open transaction may be past RPC retention.
    await purse.funded(sessionKey, { txHash: record.openTxHash, ledger: state.latestLedger });
    const effectiveAt = state.closeEffectiveAtLedger;
    if (effectiveAt !== null && state.latestLedger >= effectiveAt) {
      if (state.balance === 0n && !record.refundTxHash) return "CLOSED_BY_SERVICE";
      await refundRecord(record);
      return "REFUNDED";
    }
    // Never sent twice: a second close_start would push the refund further out.
    if (effectiveAt !== null) return "WAITING";
    if (state.liveUntilLedger - state.latestLedger > state.refundWaitingPeriod + margin) return "NONE";
    await chain.invoke(funder, record.channel, "close_start", []);
    return "CLOSE_STARTED";
  }

  /**
   * Run at start-up and then periodically (see guardChannelLifetime): a channel close to archival is closed, and
   * refunded once its waiting period has passed. Reads only what is on disk and on chain, so a restart changes nothing.
   */
  async function sweep(): Promise<SweptSession[]> {
    const swept: SweptSession[] = [];
    for (const sessionKey of ((await store.get(SESSIONS)) ?? []) as string[]) {
      try {
        const action = await sweepOne(sessionKey);
        if (action) swept.push({ sessionKey, action });
      } catch (error) {
        swept.push({ sessionKey, action: "ERROR", error: (error as Error).message.slice(0, 200) });
      }
    }
    return swept;
  }

  return { open, resumeOpen, call, check, reconcile, closeStart, refund, sweep, session: load };
}

/**
 * Sweeps now and then every `intervalMs` (default one hour). Whoever hosts a payer must run this, on the same payer it
 * makes calls with: a FileStore has one owner. Returns stop().
 */
export function guardChannelLifetime(
  payer: { sweep(): Promise<SweptSession[]> }, onSweep: (swept: SweptSession[]) => void, intervalMs = 3_600_000,
): () => void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void payer.sweep().then(onSweep, (error: Error) => onSweep([{ sessionKey: "*", action: "ERROR", error: error.message.slice(0, 200) }]))
      .finally(() => { running = false; });
  };
  run();
  const timer = setInterval(run, intervalMs);
  return () => clearInterval(timer);
}
