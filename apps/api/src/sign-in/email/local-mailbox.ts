/**
 * Local in-memory mailbox for trying email sign-in on localhost without a real email provider.
 * Refuses to start in production or on any origin other than http://localhost.
 * Binds strictly to 127.0.0.1.
 */
import { createServer, type Server } from "node:http";
import type { EmailSendInput, TransactionalEmailAdapter } from "./provider.ts";

export interface LocalEmail {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly receivedAt: string;
}

export const DEFAULT_LOCAL_MAILBOX_PORT = 8851;
const DEFAULT_MAX_MESSAGES = 50;

export function assertLocalMailboxAllowed(env: Readonly<Record<string, string | undefined>>): void {
  if (env.NODE_ENV === "production") {
    throw new Error("local mailbox is refused in production");
  }
  const raw = env.PUBLIC_ORIGIN;
  if (!raw) throw new Error("PUBLIC_ORIGIN must be http://localhost for the local mailbox");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("PUBLIC_ORIGIN must be http://localhost for the local mailbox");
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "localhost") {
    throw new Error("PUBLIC_ORIGIN must be http://localhost for the local mailbox");
  }
}

const escapeHtml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function renderPage(items: readonly LocalEmail[]): string {
  const rows = items.length
    ? items.map((m) => [
      '<article style="border:1px solid #d4d4d8;border-radius:8px;padding:12px;margin:12px 0;background:#fff">',
      `<div style="font-size:12px;color:#52525b">${escapeHtml(m.receivedAt)} &middot; to <strong>${escapeHtml(m.to)}</strong></div>`,
      `<h2 style="font-size:15px;margin:6px 0">${escapeHtml(m.subject)}</h2>`,
      `<pre style="white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:13px;margin:8px 0 0">${escapeHtml(m.text)}</pre>`,
      "</article>",
    ].join("")).join("")
    : '<p style="color:#52525b">No messages yet.</p>';
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>Sync local mailbox</title></head>",
    '<body style="font-family:system-ui,sans-serif;max-width:720px;margin:24px auto;padding:0 16px;background:#f4f4f5;color:#18181b">',
    '<h1 style="font-size:20px;margin:0 0 4px">Sync local mailbox</h1>',
    '<p style="font-size:13px;color:#52525b;margin:0 0 16px">Local-only inbox in memory. No real email is sent.</p>',
    rows,
    "</body></html>",
  ].join("");
}

export interface LocalMailboxOptions {
  readonly port?: number;
  readonly maxMessages?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LocalMailbox {
  readonly adapter: TransactionalEmailAdapter;
  messages(): readonly LocalEmail[];
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
}

export function createLocalMailbox(options: LocalMailboxOptions = {}): LocalMailbox {
  const port = options.port ?? DEFAULT_LOCAL_MAILBOX_PORT;
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const stored: LocalEmail[] = [];
  const byKey = new Map<string, LocalEmail>();
  let server: Server | null = null;

  const adapter: TransactionalEmailAdapter = {
    async send(input: EmailSendInput) {
      // Honor idempotency key locally so retries mimic provider deduplication.
      const existing = byKey.get(input.idempotencyKey);
      if (existing) {
        return { state: "ACCEPTED", providerMessageId: `local-${existing.id}` };
      }
      const item: LocalEmail = {
        id: input.operationId,
        idempotencyKey: input.idempotencyKey,
        to: input.recipient,
        subject: input.subject,
        text: input.text,
        html: input.html,
        receivedAt: new Date().toISOString(),
      };
      byKey.set(input.idempotencyKey, item);
      stored.unshift(item);
      while (stored.length > maxMessages) {
        const dropped = stored.pop();
        if (dropped) byKey.delete(dropped.idempotencyKey);
      }
      return { state: "ACCEPTED", providerMessageId: `local-${item.id}` };
    },
  };

  return {
    adapter,
    messages: () => [...stored],
    async start() {
      assertLocalMailboxAllowed(options.env ?? process.env);
      if (server) {
        const addr = server.address();
        return { port: typeof addr === "object" && addr ? addr.port : port };
      }
      server = createServer((req, res) => {
        res.setHeader("cache-control", "no-store");
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("x-frame-options", "DENY");
        res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
        // Another site's name pointed at this computer must not read the codes.
        if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) {
          res.writeHead(403).end();
          return;
        }
        if (req.method === "GET" && req.url === "/messages") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ messages: stored }));
          return;
        }
        if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(renderPage(stored));
          return;
        }
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "not_found" }));
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(port, "127.0.0.1", () => {
          server!.off("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      return { port: typeof addr === "object" && addr ? addr.port : port };
    },
    async stop() {
      if (!server) return;
      const closing = server;
      server = null;
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    },
  };
}
