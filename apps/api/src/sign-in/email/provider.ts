/**
 * Transactional email transport. Fixed HTTPS host (api.resend.com), no redirects, bounded timeout and response.
 * Never logs the API key, recipient address, verification code, or raw provider response.
 */
import { parseEmail } from "@sync-stellar/identity";
import type { OutboxTemplate } from "./templates.ts";

/** A picture carried inside the email, which its HTML shows as `cid:<contentId>`. */
export interface InlineImage {
  readonly contentId: string;
  readonly filename: string;
  readonly content: Buffer;
}

export interface EmailSendInput {
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly template: OutboxTemplate;
  readonly recipient: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly images?: readonly InlineImage[];
  readonly expiresAt: string;
}

export type EmailSendResult =
  | { readonly state: "ACCEPTED"; readonly providerMessageId: string }
  | { readonly state: "UNKNOWN"; readonly retryAfterSeconds?: number }
  | { readonly state: "RETRYABLE"; readonly retryAfterSeconds?: number }
  | { readonly state: "TERMINAL"; readonly reasonCode: string };

export interface TransactionalEmailAdapter {
  send(input: EmailSendInput): Promise<EmailSendResult>;
}

/** Passes on only what goes to one of these addresses, as `parseEmail` writes them. The rest is dropped and never leaves. */
export function onlyToAdapter(adapter: TransactionalEmailAdapter, addresses: readonly string[]): TransactionalEmailAdapter {
  const allowed = new Set(addresses);
  return {
    async send(input) {
      let to: string;
      try { to = parseEmail(input.recipient).canonical; } catch { return { state: "TERMINAL", reasonCode: "NOT_ALLOWED" }; }
      return allowed.has(to) ? adapter.send(input) : { state: "TERMINAL", reasonCode: "NOT_ALLOWED" };
    },
  };
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_RETRY_AFTER_SECONDS = 300;
const MAX_PROVIDER_ID_LENGTH = 128;

export interface ResendAdapterOptions {
  readonly apiKey: string;
  readonly from: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  /** For tests only. The endpoint host is always api.resend.com. */
  readonly fetchImpl?: typeof fetch;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Number(trimmed)));
  }
  return undefined;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function resendAdapter(options: ResendAdapterOptions): TransactionalEmailAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const apiKey = options.apiKey;
  const from = options.from;

  return {
    async send(input) {
      let response: Response;
      try {
        response = await fetchImpl(RESEND_ENDPOINT, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "idempotency-key": input.idempotencyKey,
          },
          body: JSON.stringify({
            from,
            to: [input.recipient],
            subject: input.subject,
            text: input.text,
            html: input.html,
            ...(input.images?.length
              ? { attachments: input.images.map((i) => ({ filename: i.filename, content: i.content.toString("base64"), content_id: i.contentId, content_type: "image/png" })) }
              : {}),
          }),
        });
      } catch {
        // Timeout, abort, redirect refusal or transport drop: provider may have accepted it.
        return { state: "UNKNOWN" };
      }

      const raw = await readBoundedText(response, maxResponseBytes);
      const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"));

      if (response.ok) {
        if (raw === null) return { state: "UNKNOWN" };
        try {
          const parsed = JSON.parse(raw) as { id?: unknown };
          if (typeof parsed.id === "string" && parsed.id.length > 0 && parsed.id.length <= MAX_PROVIDER_ID_LENGTH && !/[\r\n\0]/.test(parsed.id)) {
            return { state: "ACCEPTED", providerMessageId: parsed.id };
          }
        } catch {
          return { state: "UNKNOWN" };
        }
        return { state: "UNKNOWN" };
      }

      if (response.status === 429 || response.status >= 500) {
        return retryAfterSeconds !== undefined
          ? { state: "RETRYABLE", retryAfterSeconds }
          : { state: "RETRYABLE" };
      }

      if (response.status === 409) {
        // Only a concurrent in-flight request with the same key is retryable; unequal payload is a terminal bug.
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw) as { name?: unknown };
            if (typeof parsed.name === "string" && parsed.name.includes("concurrent")) {
              return { state: "RETRYABLE", retryAfterSeconds: 2 };
            }
          } catch {
            // Fall through to terminal.
          }
        }
        return { state: "TERMINAL", reasonCode: "HTTP_409" };
      }

      return { state: "TERMINAL", reasonCode: `HTTP_${response.status}` };
    },
  };
}
