/** Circle Iris sandbox client. Its answers are hints until checked against the source transaction and the chain. */
import { Refusal } from "@sync-stellar/domain";
import { z } from "zod";
import { IRIS_SANDBOX, STELLAR } from "./config.ts";
import type { Hex } from "./hook.ts";

const hex = z.string().regex(/^0x([0-9a-fA-F]{2})+$/).max(2 + 2 * 16_384);
/** Until a message is attested Iris sends `message: null` with `attestation: "PENDING"`. */
const MessageEntry = z.object({
  message: z.string().max(2 + 2 * 16_384).nullable(),
  attestation: z.string().max(2 + 2 * 4_096).nullish(),
  status: z.enum(["pending_confirmations", "complete"]),
  eventNonce: z.string().max(130).nullish(),
  cctpVersion: z.number().int().positive().nullish(),
  decodedMessage: z.record(z.string(), z.unknown()).nullable().optional(),
  delayReason: z.string().max(200).nullable().optional(),
  destinationMintTxHash: z.string().max(130).nullable().optional(),
  /** Circle's Forwarding Service, where the burn asked for it. */
  forwardState: z.string().max(64).nullable().optional(),
  forwardTxHash: z.string().max(130).nullable().optional(),
});
const ResponseBody = z.object({
  messages: z.array(MessageEntry).max(16),
  // Echoed as it was asked: without 0x for Stellar.
  sourceTxHash: z.string().regex(/^(0x)?[0-9a-fA-F]{64}$/).optional(),
});
/** Rate limit: above 40 requests per second Iris answers 429 for five minutes. */
const BLOCK_SECONDS = 300;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 256 * 1024;

export type Attestation =
  | { status: "pending" }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "complete"; messages: { message: Hex; attestation: Hex; forwardTxHash?: Hex; forwardState?: string }[] };

export interface AttestationSource {
  /** One request, never a loop, so a workflow activity can call it. */
  poll(sourceDomain: number, sourceTx: string): Promise<Attestation>;
}

/** Reads at most `maxBytes` from the response stream, ignoring Content-Length, and stops if `signal` aborts. */
async function readBoundedText(response: globalThis.Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      void reader.cancel().catch(() => {});
      reject(signal.reason ?? new Error("aborted"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (signal.aborted) throw signal.reason ?? new Error("aborted");
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Refusal("CCTP_ATTESTATION_TOO_LARGE");
      }
      chunks.push(value);
    }
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function createIrisClient(options: { fetch?: typeof fetch; host?: string; timeoutMs?: number; maxBytes?: number } = {}): AttestationSource {
  const host = options.host ?? IRIS_SANDBOX;
  if (host !== IRIS_SANDBOX) throw new Refusal("CCTP_NOT_SANDBOX");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const get = options.fetch ?? fetch;
  return {
    async poll(sourceDomain, sourceTx) {
      if (!Number.isInteger(sourceDomain) || sourceDomain < 0 || sourceDomain > 0xffffffff) throw new Refusal("CCTP_BAD_DOMAIN");
      if (!/^0x[0-9a-fA-F]{64}$/.test(sourceTx)) throw new Refusal("CCTP_BAD_TX_HASH");
      const url = new URL(`/v2/messages/${sourceDomain}`, IRIS_SANDBOX);
      // A Stellar hash is asked for as that chain writes it, with no 0x: with it Circle finds nothing.
      const asked = sourceDomain === STELLAR.domain ? sourceTx.slice(2) : sourceTx;
      url.searchParams.set("transactionHash", asked);
      if (url.origin !== IRIS_SANDBOX || url.protocol !== "https:") throw new Refusal("CCTP_NOT_SANDBOX");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
      try {
        let response: globalThis.Response;
        try {
          response = await get(url.toString(), { signal: controller.signal, redirect: "error" });
        } catch {
          return { status: "pending" };
        }
        if (response.redirected || (response.status >= 300 && response.status < 400)) throw new Refusal("CCTP_ATTESTATION_REDIRECT");
        if (response.url) {
          let actual: URL;
          try {
            actual = new URL(response.url);
          } catch {
            throw new Refusal("CCTP_ATTESTATION_REDIRECT");
          }
          if (actual.origin !== IRIS_SANDBOX || actual.protocol !== "https:") throw new Refusal("CCTP_ATTESTATION_REDIRECT");
        }
        if (response.status === 429) return { status: "rate_limited", retryAfterSeconds: BLOCK_SECONDS };
        if (response.status === 404 || response.status >= 500) return { status: "pending" };
        if (!response.ok) throw new Refusal("CCTP_ATTESTATION_HTTP", { status: String(response.status) });
        let raw: string;
        try {
          raw = await readBoundedText(response, maxBytes, controller.signal);
        } catch (error) {
          if (error instanceof Refusal) throw error;
          if (controller.signal.aborted) return { status: "pending" };
          throw new Refusal("CCTP_ATTESTATION_MALFORMED");
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          throw new Refusal("CCTP_ATTESTATION_MALFORMED");
        }
        const parsed = ResponseBody.safeParse(body);
        if (!parsed.success) throw new Refusal("CCTP_ATTESTATION_MALFORMED");
        const echoed = parsed.data.sourceTxHash?.toLowerCase().replace(/^0x/, "");
        if (echoed && echoed !== sourceTx.slice(2).toLowerCase()) {
          throw new Refusal("CCTP_ATTESTATION_MALFORMED");
        }
        const messages = parsed.data.messages.flatMap((m) =>
          m.status === "complete" && hex.safeParse(m.message).success && hex.safeParse(m.attestation).success
            ? [{
              message: m.message as Hex, attestation: m.attestation as Hex,
              ...(m.forwardTxHash && /^0x[0-9a-fA-F]{64}$/.test(m.forwardTxHash) ? { forwardTxHash: m.forwardTxHash as Hex } : {}),
              ...(m.forwardState ? { forwardState: m.forwardState } : {}),
            }] : []);
        return messages.length ? { status: "complete", messages } : { status: "pending" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface Backoff { attempts: number; firstMs: number; maxMs: number; sleep?: (ms: number) => Promise<void> }
export const DEFAULT_BACKOFF: Backoff = { attempts: 40, firstMs: 2_000, maxMs: 30_000 };

/** Exponential backoff with a fixed number of attempts. A 429 ends the wait at once. */
export async function waitForAttestation(source: AttestationSource, sourceDomain: number, sourceTx: string, backoff: Backoff = DEFAULT_BACKOFF) {
  const sleep = backoff.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let delay = backoff.firstMs;
  for (let attempt = 1; attempt <= backoff.attempts; attempt++) {
    const result = await source.poll(sourceDomain, sourceTx);
    if (result.status === "complete") return result.messages;
    if (result.status === "rate_limited") throw new Refusal("CCTP_ATTESTATION_RATE_LIMITED", { retryAfterSeconds: String(result.retryAfterSeconds) });
    if (attempt < backoff.attempts) await sleep(delay);
    delay = Math.min(delay * 2, backoff.maxMs);
  }
  throw new Refusal("CCTP_ATTESTATION_TIMEOUT", { attempts: String(backoff.attempts) });
}
