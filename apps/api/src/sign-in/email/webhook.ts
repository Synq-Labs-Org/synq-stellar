/**
 * Resend webhook receiver at POST /v1/webhooks/resend, registered outside the route table like well-known.ts.
 * Verifies the Svix signature over the exact raw request bytes with a 5 minute timestamp window,
 * deduplicates by event id, bounds body size, and only updates `email_outbox.delivery`.
 * A delivery webhook never signs anyone in and never marks an email address verified.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { withTransaction, type Pool } from "@sync-stellar/ledger";
import { decodeSvixSecret } from "./config.ts";

export const RESEND_WEBHOOK_PATH = "/v1/webhooks/resend";
const MAX_WEBHOOK_BYTES = 64 * 1024;
const TIMESTAMP_WINDOW_SECONDS = 300;
const MAX_ID_LENGTH = 128;

const DELIVERY_EVENTS = {
  "email.delivered": "DELIVERED",
  "email.delivery_delayed": "DELAYED",
  "email.bounced": "BOUNCED",
  "email.complained": "COMPLAINED",
} as const;

type DeliveryState = (typeof DELIVERY_EVENTS)[keyof typeof DELIVERY_EVENTS];

export interface SvixHeaders {
  readonly id: string | string[] | undefined;
  readonly timestamp: string | string[] | undefined;
  readonly signature: string | string[] | undefined;
}

const single = (value: string | string[] | undefined): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

export function verifySvixSignature(
  secretBytes: Buffer,
  rawBody: Buffer,
  headers: SvixHeaders,
  nowMs: number = Date.now(),
): { ok: true; eventId: string } | { ok: false } {
  const id = single(headers.id);
  const timestamp = single(headers.timestamp);
  const signatureHeader = single(headers.signature);
  if (!id || id.length > MAX_ID_LENGTH || /\s/.test(id)) return { ok: false };
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return { ok: false };
  if (!signatureHeader || signatureHeader.length > 1024) return { ok: false };

  const tsSeconds = Number(timestamp);
  const nowSeconds = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > TIMESTAMP_WINDOW_SECONDS) {
    return { ok: false };
  }

  const prefix = Buffer.from(`${id}.${timestamp}.`, "utf8");
  const expected = createHmac("sha256", secretBytes)
    .update(prefix)
    .update(rawBody)
    .digest();

  for (const entry of signatureHeader.trim().split(/\s+/)) {
    const comma = entry.indexOf(",");
    if (comma < 0) continue;
    const version = entry.slice(0, comma);
    const sigBase64 = entry.slice(comma + 1);
    if (version !== "v1" || !sigBase64) continue;
    const candidate = Buffer.from(sigBase64, "base64");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return { ok: true, eventId: id };
    }
  }
  return { ok: false };
}

export interface ResendWebhookOptions {
  readonly secret: string;
  readonly now?: () => number;
}

export function resendWebhook(app: FastifyInstance, pool: Pool, options: ResendWebhookOptions): void {
  const secretBytes = decodeSvixSecret(options.secret);
  const now = options.now ?? Date.now;

  // Encapsulated scope so raw-body JSON parsing applies only to this webhook route.
  app.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: MAX_WEBHOOK_BYTES }, (_req, body, done) => {
      done(null, body);
    });

    scope.post(RESEND_WEBHOOK_PATH, { bodyLimit: MAX_WEBHOOK_BYTES }, async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) {
        return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", requestId: request.id } });
      }
      const rawBody = request.body;
      const verified = verifySvixSignature(
        secretBytes,
        rawBody,
        {
          id: request.headers["svix-id"],
          timestamp: request.headers["svix-timestamp"],
          signature: request.headers["svix-signature"],
        },
        now(),
      );
      if (!verified.ok) {
        return reply.code(401).send({ error: { code: "SIGNATURE_INVALID", requestId: request.id } });
      }

      let payload: { type?: unknown; data?: { email_id?: unknown } };
      try {
        payload = JSON.parse(rawBody.toString("utf8")) as { type?: unknown; data?: { email_id?: unknown } };
      } catch {
        return reply.code(400).send({ error: { code: "REQUEST_INVALID", requestId: request.id } });
      }

      const type = typeof payload?.type === "string" ? payload.type : "";
      const delivery: DeliveryState | undefined = Object.hasOwn(DELIVERY_EVENTS, type)
        ? DELIVERY_EVENTS[type as keyof typeof DELIVERY_EVENTS]
        : undefined;
      const emailId = typeof payload?.data?.email_id === "string" && payload.data.email_id.length > 0 && payload.data.email_id.length <= MAX_ID_LENGTH
        ? payload.data.email_id
        : null;

      await withTransaction(pool, async (db) => {
        const seen = await db.query(
          "INSERT INTO email_webhook_events (id) VALUES ($1) ON CONFLICT (id) DO NOTHING RETURNING id",
          [verified.eventId],
        );
        if (!seen.rowCount || !delivery || !emailId) return;
        // Preserve terminal delivery outcomes; never regress a final or delivered state.
        await db.query(
          `UPDATE email_outbox SET delivery = $2
            WHERE provider_id = $1 AND (
              delivery IS NULL
              OR (delivery = 'DELAYED' AND $2 IN ('DELIVERED','BOUNCED','COMPLAINED'))
              OR (delivery = 'DELIVERED' AND $2 IN ('BOUNCED','COMPLAINED'))
            )`,
          [emailId, delivery],
        );
      });

      return reply.code(200).send({ ok: true });
    });
  });
}
