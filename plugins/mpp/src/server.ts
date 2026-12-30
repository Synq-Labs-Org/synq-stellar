/**
 * The recipient side: a metered HTTP resource paid with channel vouchers.
 * The SDK (published 0.7.1) issues challenges and keeps the cumulative. What it does not do in that version is done
 * here before it is called: verify the signature against locally built bytes (0.7.1 verifies bytes returned by an
 * RPC simulation), refuse once `close_start` is pending (0.7.1 accepts until it takes effect), compare against
 * `deposited` (0.7.1 compares against the remaining balance, which refuses valid vouchers after a `settle`), and
 * keep the signature so that the channel can be closed (0.7.1 stores only the amount).
 */
import { channel as channelMethod } from "@stellar/mpp/channel/server";
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Credential } from "mppx";
import { Mppx } from "mppx/server";
import type { Chain, Sent } from "./chain.ts";
import { LIFETIME_MARGIN_LEDGERS } from "./client.ts";
import { MppRefusal, NETWORK, atomsToDecimal, commitmentBytes, type ServiceQuote } from "./quote.ts";
import type { FileStore } from "./store.ts";
import { assertChannelMatchesQuote } from "./verify.ts";

export interface MeteredServiceOptions {
  readonly quote: ServiceQuote;
  readonly chain: Chain;
  readonly rpcUrl: string;
  readonly store: FileStore;
  /** HMAC key for challenges. */
  readonly challengeSecret: string;
  /** Signs `settle` and `close`; must be the quote recipient. */
  readonly recipient: Keypair;
  /** The metered work itself. */
  readonly produce: (requestId: string) => Promise<unknown>;
  /** A channel this close to archival is closed now. Default: the payer's margin. */
  readonly lifetimeMarginLedgers?: number;
  /** Test hook: throws to simulate a crash after the payment is accepted and before the response exists. */
  readonly checkpoint?: (point: "accepted") => void;
}

interface Claim { requestId: string; signature: string; response?: unknown }
const sessionKey = (channel: string) => `service:session:${channel}`;
const claimKey = (channel: string, amount: bigint) => `service:claim:${channel}:${amount}`;
/** Written by the SDK; read here to know what has been accepted. */
const cumulativeKey = (channel: string) => `stellar:channel:cumulative:${channel}`;

export function createMeteredService(options: MeteredServiceOptions) {
  const { quote, chain, store, recipient } = options;
  if (recipient.publicKey() !== quote.recipient) throw new MppRefusal("RECIPIENT_KEY_MISMATCH");
  const realm = new URL(quote.origin).host;
  type Paywall = (request: Request) => Promise<{ status: 402; challenge: Response } | { status: 200; withReceipt(r: Response): Response }>;
  const methods = new Map<string, Paywall>();

  async function accepted(channel: string): Promise<bigint> {
    const record = await store.get(cumulativeKey(channel));
    return record ? BigInt(record.amount) : 0n;
  }

  function paywall(channel: string, commitmentKey: string) {
    let handler = methods.get(channel);
    if (!handler) {
      const mppx = Mppx.create({
        secretKey: options.challengeSecret,
        realm,
        methods: [channelMethod({
          channel, commitmentKey, store: store as never, network: NETWORK, rpcUrl: options.rpcUrl,
          checkOnChainState: false, // replaced by the stricter check below
        })],
      });
      const route = mppx as unknown as { channel(o: { amount: string }): Paywall };
      handler = (request) => route.channel({ amount: atomsToDecimal(quote.unitPriceAtoms) })(request);
      methods.set(channel, handler);
    }
    return handler;
  }

  async function session(channel: string): Promise<{ commitmentKey: string }> {
    const found = await store.get(sessionKey(channel));
    if (!found) throw new MppRefusal("SESSION_UNKNOWN", { channel });
    return found;
  }

  async function register(channel: string): Promise<void> {
    const state = await chain.channelState(channel);
    assertChannelMatchesQuote(state, quote);
    if (state.closeEffectiveAtLedger !== null) throw new MppRefusal("CHANNEL_CLOSING");
    await store.put(sessionKey(channel), { commitmentKey: state.commitmentKey });
    const all: string[] = (await store.get("service:channels")) ?? [];
    if (!all.includes(channel)) await store.put("service:channels", [...all, channel]);
  }

  /** The highest accepted cumulative and its signature. */
  async function latest(channel: string): Promise<{ amount: bigint; signature: string } | null> {
    const amount = await accepted(channel);
    if (amount === 0n) return null;
    const claim: Claim | null = await store.get(claimKey(channel, amount));
    if (!claim) throw new MppRefusal("COMMITMENT_LOST", { channel, amount: amount.toString() });
    return { amount, signature: claim.signature };
  }

  async function redeem(channel: string, fn: "settle" | "close"): Promise<Sent & { amount: bigint }> {
    const commitment = await latest(channel);
    if (!commitment) throw new MppRefusal("NOTHING_TO_REDEEM", { channel });
    const sent = await chain.invoke(recipient, channel, fn, [
      nativeToScVal(commitment.amount, { type: "i128" }),
      xdr.ScVal.scvBytes(Buffer.from(commitment.signature, "hex")),
    ], async (txHash) => { await store.put(`service:tx:${channel}:${fn}`, { txHash, amount: commitment.amount.toString() }); });
    return { ...sent, amount: commitment.amount };
  }

  /**
   * Call at start-up and periodically: closes every channel whose funder has started to close, before the refund opens,
   * and every channel near the end of its ledger lifetime, which returns the rest to the funder. A channel that cannot
   * be read or closed is skipped and tried again; it does not stop the others.
   */
  async function watch(): Promise<Array<{ channel: string; txHash: string; amount: bigint }>> {
    const closed: Array<{ channel: string; txHash: string; amount: bigint }> = [];
    const margin = options.lifetimeMarginLedgers ?? LIFETIME_MARGIN_LEDGERS;
    for (const channel of ((await store.get("service:channels")) ?? []) as string[]) {
      try {
        const state = await chain.channelState(channel);
        const expiring = state.liveUntilLedger - state.latestLedger <= margin;
        const closing = state.closeEffectiveAtLedger !== null && (await accepted(channel)) > state.withdrawn;
        if (state.balance === 0n || !(expiring || closing) || (await accepted(channel)) === 0n) continue;
        const sent = await redeem(channel, "close");
        closed.push({ channel, txHash: sent.txHash, amount: sent.amount });
      } catch (error) {
        console.error("channel watch failed", channel, (error as Error).message.slice(0, 200));
      }
    }
    return closed;
  }

  async function paid(request: Request, channel: string, requestId: string): Promise<Response> {
    const { commitmentKey } = await session(channel);
    const authorization = request.headers.get("authorization");
    const handler = paywall(channel, commitmentKey);
    if (!authorization) {
      const result = await handler(request);
      return result.status === 402 ? result.challenge : refuse(500, "UNPAID_ACCEPTED");
    }
    const { payload } = Credential.deserialize(authorization) as { payload: { action: string; amount: string; signature: string } };
    if (payload?.action !== "voucher" || !/^\d{1,38}$/.test(payload.amount) || !/^[0-9a-f]{128}$/i.test(payload.signature)) {
      return refuse(400, "CREDENTIAL_INVALID");
    }
    const amount = BigInt(payload.amount);
    const signature = payload.signature.toLowerCase();
    if (!Keypair.fromPublicKey(commitmentKey).verify(commitmentBytes(channel, amount), Buffer.from(signature, "hex"))) {
      return refuse(402, "SIGNATURE_INVALID");
    }
    const key = claimKey(channel, amount);
    const earlier: Claim | null = await store.get(key);
    const soFar = await accepted(channel);
    // Already paid by this request: deliver again, charge nothing (crash or lost response).
    if (earlier && earlier.requestId === requestId && earlier.signature === signature && soFar >= amount) {
      return deliver(key, earlier, channel, amount);
    }
    // A paid amount belongs to one request for good. An unpaid attempt (rejected, or never finished) does not block it.
    if (earlier && earlier.requestId !== requestId && soFar >= amount) return refuse(409, "AMOUNT_ALREADY_CLAIMED");
    // Exactly one price above what was accepted: a lower, repeated or odd amount buys nothing.
    if (amount !== soFar + quote.unitPriceAtoms) return refuse(409, "COMMITMENT_NOT_NEXT", { accepted: soFar.toString() });
    const state = await chain.channelState(channel);
    assertChannelMatchesQuote(state, quote);
    if (state.closeEffectiveAtLedger !== null) return refuse(409, "CHANNEL_CLOSING");
    if (amount > state.deposited) return refuse(402, "CAP_REACHED", { deposited: state.deposited.toString() });
    const claim: Claim = { requestId, signature };
    await store.put(key, claim); // before the SDK commits the amount, so the signature can never be lost
    const result = await handler(request);
    if (result.status === 402) return result.challenge;
    options.checkpoint?.("accepted");
    const response: Response = await deliver(key, claim, channel, amount);
    return result.withReceipt(response);
  }

  async function deliver(key: string, claim: Claim, channel: string, amount: bigint): Promise<Response> {
    if (claim.response === undefined) {
      claim.response = await options.produce(claim.requestId);
      await store.put(key, claim);
    }
    return Response.json({
      service: quote.serviceId, operator: quote.developerRun ? "developer-run (Sync team, testnet)" : "third party",
      channel, requestId: claim.requestId, chargedCumulativeAtoms: amount.toString(), data: claim.response,
    });
  }

  async function fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/sessions") {
        const body = (await request.json()) as { channel?: unknown };
        if (typeof body.channel !== "string") return refuse(400, "CHANNEL_REQUIRED");
        await register(body.channel);
        return Response.json({ registered: body.channel });
      }
      if (request.method !== "GET" || url.pathname !== quote.path) return refuse(404, "NOT_FOUND");
      const channel = request.headers.get("x-channel") ?? "";
      const requestId = request.headers.get("x-request-id") ?? "";
      if (!/^[A-Za-z0-9._:-]{8,128}$/.test(requestId)) return refuse(400, "REQUEST_ID_REQUIRED");
      return await paid(request, channel, requestId);
    } catch (error) {
      if (error instanceof MppRefusal) return refuse(409, error.code);
      throw error;
    }
  }

  return { fetch, register, latest, redeem, watch, accepted };
}

function refuse(status: number, error: string, details: Record<string, string> = {}): Response {
  return Response.json({ error, ...details }, { status });
}
