import { get } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { emailConfigFromEnv } from "../src/sign-in/email/config.ts";
import { assertLocalMailboxAllowed, createLocalMailbox } from "../src/sign-in/email/local-mailbox.ts";
import { onlyToAdapter, resendAdapter } from "../src/sign-in/email/provider.ts";
import { renderEmail } from "../src/sign-in/email/templates.ts";
import { verifySvixSignature } from "../src/sign-in/email/webhook.ts";

const b64Key = () => randomBytes(32).toString("base64");
const svixSecret = () => `whsec_${randomBytes(24).toString("base64")}`;

function signSvix(secret: string, id: string, ts: number, raw: Buffer): string {
  const secretBytes = Buffer.from(secret.slice("whsec_".length), "base64");
  const digest = createHmac("sha256", secretBytes)
    .update(Buffer.from(`${id}.${ts}.`, "utf8"))
    .update(raw)
    .digest("base64");
  return `v1,${digest}`;
}

describe("emailConfigFromEnv", () => {
  it("stays off when EMAIL_LOGIN is unset and no email provider variable is set", () => {
    expect(emailConfigFromEnv({ PUBLIC_ORIGIN: "http://localhost:5250" })).toBeNull();
  });

  it("refuses half-set configs with ENV_INVALID naming the variable and deletes secrets", () => {
    const base = {
      EMAIL_LOGIN: "1",
      EMAIL_LOOKUP_KEY: b64Key(),
      EMAIL_KEYS: `k1:${b64Key()}`,
      RESEND_API_KEY: "re_test_secret",
      EMAIL_FROM: "Sync <login@example.com>",
      RESEND_WEBHOOK_SECRET: svixSecret(),
    };

    const drop = (k: keyof typeof base) => {
      const env: NodeJS.ProcessEnv = { ...base };
      delete env[k];
      return env;
    };

    for (const key of ["EMAIL_LOOKUP_KEY", "RESEND_API_KEY", "EMAIL_FROM", "RESEND_WEBHOOK_SECRET"] as const) {
      const env = drop(key);
      expect(() => emailConfigFromEnv(env)).toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: key } }));
      expect(env.RESEND_API_KEY).toBeUndefined();
      expect(env.RESEND_WEBHOOK_SECRET).toBeUndefined();
      expect(env.EMAIL_LOOKUP_KEY).toBeUndefined();
      expect(env.EMAIL_KEYS).toBeUndefined();
    }

    const badSecret: NodeJS.ProcessEnv = { ...base, RESEND_WEBHOOK_SECRET: "not-a-whsec" };
    expect(() => emailConfigFromEnv(badSecret)).toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: "RESEND_WEBHOOK_SECRET" } }));

    const badFrom: NodeJS.ProcessEnv = { ...base, EMAIL_FROM: "Sync\nBcc: evil@example.com" };
    expect(() => emailConfigFromEnv(badFrom)).toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: "EMAIL_FROM" } }));

    const offWithResend: NodeJS.ProcessEnv = { RESEND_API_KEY: "re_x" };
    expect(() => emailConfigFromEnv(offWithResend)).toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: "EMAIL_LOGIN" } }));
    expect(offWithResend.RESEND_API_KEY).toBeUndefined();

    const both: NodeJS.ProcessEnv = { ...base, EMAIL_LOCAL_MAILBOX: "1", PUBLIC_ORIGIN: "http://localhost:5250" };
    expect(() => emailConfigFromEnv(both)).toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: "EMAIL_LOCAL_MAILBOX" } }));
  });

  it("reads Resend config and removes secrets from env", () => {
    const env: NodeJS.ProcessEnv = {
      EMAIL_LOGIN: "1",
      EMAIL_LOOKUP_KEY: b64Key(),
      EMAIL_KEYS: `k1:${b64Key()}`,
      RESEND_API_KEY: "re_secret_123",
      EMAIL_FROM: "Sync <login@auth.example.com>",
      RESEND_WEBHOOK_SECRET: svixSecret(),
    };
    const cfg = emailConfigFromEnv(env);
    expect(cfg).toMatchObject({ mode: "resend", from: "Sync <login@auth.example.com>" });
    expect(env.EMAIL_LOOKUP_KEY).toBeUndefined();
    expect(env.EMAIL_KEYS).toBeUndefined();
    expect(env.RESEND_API_KEY).toBeUndefined();
    expect(env.RESEND_WEBHOOK_SECRET).toBeUndefined();
  });

  it("needs no delivery reports on localhost, but then only sends to named inboxes", () => {
    const base = {
      EMAIL_LOGIN: "1", EMAIL_LOOKUP_KEY: b64Key(), EMAIL_KEYS: `k1:${b64Key()}`, RESEND_API_KEY: "re_x", EMAIL_FROM: "Sync <login@auth.example.com>",
    };
    const refused = (env: NodeJS.ProcessEnv, invalid: string) =>
      expect(() => emailConfigFromEnv({ ...base, ...env })).toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid } }));
    const here = { PUBLIC_ORIGIN: "http://localhost:5250" };
    const cfg = emailConfigFromEnv({ ...base, ...here, EMAIL_ONLY_TO: "One@Example.com, two@example.org" });
    expect(cfg).toMatchObject({ mode: "resend", onlyTo: ["one@example.com", "two@example.org"] });
    expect(cfg).not.toHaveProperty("webhookSecret");
    refused(here, "EMAIL_ONLY_TO");
    refused({ ...here, EMAIL_ONLY_TO: "one@example.com, nonsense" }, "EMAIL_ONLY_TO");
    // Sending to anyone has to be said, never left out by accident, and not mixed with a list.
    const open = emailConfigFromEnv({ ...base, ...here, EMAIL_ONLY_TO: "*" });
    expect(open).toMatchObject({ mode: "resend" });
    expect(open).not.toHaveProperty("onlyTo");
    refused({ ...here, EMAIL_ONLY_TO: "one@example.com, *" }, "EMAIL_ONLY_TO");
    refused({ PUBLIC_ORIGIN: "https://sync.example", EMAIL_ONLY_TO: "*" }, "RESEND_WEBHOOK_SECRET");
    refused({ PUBLIC_ORIGIN: "https://sync.example", EMAIL_ONLY_TO: "one@example.com" }, "RESEND_WEBHOOK_SECRET");
    refused({ ...here, NODE_ENV: "production", EMAIL_ONLY_TO: "one@example.com" }, "RESEND_WEBHOOK_SECRET");
  });

  it("refuses local mailbox in production or on a non-localhost origin", () => {
    const base = {
      EMAIL_LOGIN: "1",
      EMAIL_LOOKUP_KEY: b64Key(),
      EMAIL_KEYS: `k1:${b64Key()}`,
      EMAIL_LOCAL_MAILBOX: "1",
    };
    expect(() => emailConfigFromEnv({ ...base, NODE_ENV: "production", PUBLIC_ORIGIN: "http://localhost:5250" }))
      .toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: "NODE_ENV" } }));
    for (const origin of ["https://localhost:5250", "http://127.0.0.1:5250", "https://sync.example", ""]) {
      expect(() => emailConfigFromEnv({ ...base, PUBLIC_ORIGIN: origin }))
        .toThrow(expect.objectContaining({ code: "ENV_INVALID", detail: { invalid: "PUBLIC_ORIGIN" } }));
    }
    const ok = emailConfigFromEnv({ ...base, PUBLIC_ORIGIN: "http://localhost:5250" });
    expect(ok).toMatchObject({ mode: "local", localPort: 8851 });
  });
});

describe("templates", () => {
  it("renders OTP email with exact subject, leading zeros, no links and no tracking", async () => {
    const mail = await renderEmail("CODE", "000123");
    expect(mail.subject).toBe("Your Sync verification code");
    expect(mail.text).toContain("000123");
    expect(mail.text.split(".")[0]).not.toContain("000123");
    expect(mail.html).toContain("000123");
    expect(mail.html.split("000123")).toHaveLength(2);
    // Not in the title, the preview line or the picture's words.
    expect(mail.html.split("<table")[0]).not.toContain("000123");
    expect(mail.html).not.toMatch(/(alt|cid:)[^>]*000123/);
    expect(mail.text).not.toMatch(/https?:\/\//i);
    expect(mail.html).not.toMatch(/<a\b|<script\b|url\(|https?:\/\/|src="(?!cid:)/i);
    expect(mail.html.match(/<img\b/g)).toHaveLength(1);
  });

  it("puts nothing but the six digits in their cell, so that selecting them copies the code", async () => {
    for (const code of ["482913", "000000", "111111"]) {
      const { html } = await renderEmail("CODE", code);
      const cell = /<td align="center" style="padding:6px 28px;text-align:center;">(.*?)<\/td>/s.exec(html)![1]!;
      // No space, line break, zero-width mark or other element stands beside them.
      expect(cell).toMatch(new RegExp(`^<div class="gs"><div class="gd"><p [^<>]*>${code}</p></div></div>$`));
      expect(cell).toContain("user-select:all;");
      expect(html.match(/user-select:all;/g)).toHaveLength(2); // the prefixed and the plain form, on the digits only
      // The picture and the words around the cell stay out of a selection.
      expect(html).toMatch(/<img [^>]*draggable="false" style="-webkit-user-select:none;user-select:none;/);
    }
  });

  it("renders notice templates without links", async () => {
    for (const tpl of ["METHOD_ADDED", "METHOD_REMOVED", "EMAIL_CHANGED"] as const) {
      const mail = await renderEmail(tpl);
      expect(mail.subject.length).toBeGreaterThan(5);
      expect(mail.html).not.toMatch(/<a\b|<script\b|url\(|https?:\/\/|src="(?!cid:)/i);
      expect(mail.html).toContain("cid:sync-orb-still");
      expect(mail.text).not.toMatch(/https?:\/\/|[0-9]{6}/i);
      expect(mail.text).toContain("No money moves.");
    }
  });
});

describe("resendAdapter", () => {
  const sample = {
    operationId: "op-1",
    idempotencyKey: "otp/op-1",
    template: "CODE" as const,
    recipient: "user@example.com",
    subject: "Your Sync verification code",
    text: "000123",
    html: "<p>000123</p>",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };

  it("posts to fixed api.resend.com with redirect error and idempotency key", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ id: "re_msg_1" }), { status: 200 }));
    const adapter = resendAdapter({ apiKey: "re_key", from: "Sync <login@auth.example.com>", fetchImpl });
    expect(await adapter.send(sample)).toEqual({ state: "ACCEPTED", providerMessageId: "re_msg_1" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.redirect).toBe("error");
    expect((init?.headers as Record<string, string>)["idempotency-key"]).toBe("otp/op-1");
  });

  it("classifies retryable, concurrent 409, terminal, timeout, and oversized responses", async () => {
    const make = (fn: typeof fetch) => resendAdapter({ apiKey: "re_key", from: "a@b.co", fetchImpl: fn, maxResponseBytes: 64 });

    expect(await make(async () => new Response("{}", { status: 429, headers: { "retry-after": "7" } })).send(sample))
      .toEqual({ state: "RETRYABLE", retryAfterSeconds: 7 });
    expect(await make(async () => new Response("{}", { status: 503 })).send(sample))
      .toEqual({ state: "RETRYABLE" });
    expect(await make(async () => new Response(JSON.stringify({ name: "concurrent_idempotent_requests" }), { status: 409 })).send(sample))
      .toEqual({ state: "RETRYABLE", retryAfterSeconds: 2 });
    expect(await make(async () => new Response(JSON.stringify({ name: "invalid_idempotency_key" }), { status: 409 })).send(sample))
      .toEqual({ state: "TERMINAL", reasonCode: "HTTP_409" });
    expect(await make(async () => new Response("bad", { status: 422 })).send(sample))
      .toEqual({ state: "TERMINAL", reasonCode: "HTTP_422" });
    expect(await make(async () => { throw new Error("timeout"); }).send(sample))
      .toEqual({ state: "UNKNOWN" });
    expect(await make(async () => new Response("x".repeat(200), { status: 200 })).send(sample))
      .toEqual({ state: "UNKNOWN" });
  });
});

describe("onlyToAdapter", () => {
  it("sends to a named inbox whatever its case, and never hands on anything else", async () => {
    const sent: string[] = [];
    const adapter = onlyToAdapter({ send: async (input) => { sent.push(input.recipient); return { state: "ACCEPTED", providerMessageId: "m1" }; } }, ["one@example.com"]);
    const mail = (recipient: string) => adapter.send({
      operationId: "o", idempotencyKey: "k", template: "CODE", recipient, subject: "s", text: "t", html: "h", expiresAt: new Date().toISOString(),
    });
    expect(await mail("One@Example.com")).toMatchObject({ state: "ACCEPTED" });
    for (const other of ["two@example.com", "one+tag@example.com", "one@example.com, two@example.com", ""]) {
      expect(await mail(other)).toEqual({ state: "TERMINAL", reasonCode: "NOT_ALLOWED" });
    }
    expect(sent).toEqual(["One@Example.com"]);
  });
});

describe("verifySvixSignature", () => {
  const secret = svixSecret();
  const secretBytes = Buffer.from(secret.slice("whsec_".length), "base64");
  const raw = Buffer.from('{\n  "type": "email.delivered",\n  "data": { "email_id": "m1" }\n}', "utf8");
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  it("accepts exact raw bytes within 5 minutes and supports rotated signatures", () => {
    const sig = signSvix(secret, "msg_1", nowSec - 299, raw);
    expect(verifySvixSignature(secretBytes, raw, { id: "msg_1", timestamp: String(nowSec - 299), signature: `v1,AAAA ${sig}` }, nowMs))
      .toEqual({ ok: true, eventId: "msg_1" });
  });

  it("rejects modified bytes, stale timestamps, future timestamps, and wrong secrets", () => {
    const sig = signSvix(secret, "msg_1", nowSec, raw);
    const repacked = Buffer.from(JSON.stringify(JSON.parse(raw.toString("utf8"))), "utf8");
    expect(verifySvixSignature(secretBytes, repacked, { id: "msg_1", timestamp: String(nowSec), signature: sig }, nowMs)).toEqual({ ok: false });
    expect(verifySvixSignature(secretBytes, raw, { id: "msg_1", timestamp: String(nowSec - 301), signature: signSvix(secret, "msg_1", nowSec - 301, raw) }, nowMs)).toEqual({ ok: false });
    expect(verifySvixSignature(secretBytes, raw, { id: "msg_1", timestamp: String(nowSec + 301), signature: signSvix(secret, "msg_1", nowSec + 301, raw) }, nowMs)).toEqual({ ok: false });
    expect(verifySvixSignature(randomBytes(24), raw, { id: "msg_1", timestamp: String(nowSec), signature: sig }, nowMs)).toEqual({ ok: false });
    expect(verifySvixSignature(secretBytes, raw, { id: ["a", "b"], timestamp: String(nowSec), signature: sig }, nowMs)).toEqual({ ok: false });
  });
});

describe("local mailbox", () => {
  it("refuses production and non-localhost origins", () => {
    expect(() => assertLocalMailboxAllowed({ NODE_ENV: "production", PUBLIC_ORIGIN: "http://localhost:5250" })).toThrow();
    expect(() => assertLocalMailboxAllowed({ PUBLIC_ORIGIN: "https://localhost:5250" })).toThrow();
    expect(() => assertLocalMailboxAllowed({ PUBLIC_ORIGIN: "http://example.com" })).toThrow();
    expect(() => assertLocalMailboxAllowed({ PUBLIC_ORIGIN: "http://localhost:5250" })).not.toThrow();
  });

  it("serves recent messages on 127.0.0.1, escapes HTML, and deduplicates by idempotency key", async () => {
    const box = createLocalMailbox({ port: 0, maxMessages: 2, env: { PUBLIC_ORIGIN: "http://localhost:5250" } });
    const { port } = await box.start();
    try {
      const a = await box.adapter.send({
        operationId: "1", idempotencyKey: "otp/1", template: "CODE", recipient: "a@example.com",
        subject: "<b>Hi</b>", text: "<script>alert(1)</script>", html: "", expiresAt: new Date().toISOString(),
      });
      const dup = await box.adapter.send({
        operationId: "1", idempotencyKey: "otp/1", template: "CODE", recipient: "a@example.com",
        subject: "<b>Hi</b>", text: "<script>alert(1)</script>", html: "", expiresAt: new Date().toISOString(),
      });
      expect(dup).toEqual(a);
      await box.adapter.send({
        operationId: "2", idempotencyKey: "otp/2", template: "CODE", recipient: "b@example.com",
        subject: "S2", text: "111111", html: "", expiresAt: new Date().toISOString(),
      });
      await box.adapter.send({
        operationId: "3", idempotencyKey: "otp/3", template: "CODE", recipient: "c@example.com",
        subject: "S3", text: "222222", html: "", expiresAt: new Date().toISOString(),
      });
      expect(box.messages()).toHaveLength(2);
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      expect(html).not.toContain("<script>");
      expect(html).toContain("222222");
      expect(html).toContain("111111");
      const json = await (await fetch(`http://127.0.0.1:${port}/messages`)).json() as { messages: unknown[] };
      expect(json.messages).toHaveLength(2);
      const asked = (host: string) => new Promise<number>((done, failed) => {
        get({ host: "127.0.0.1", port, path: "/messages", headers: { host } }, (res) => { res.resume(); done(res.statusCode!); }).on("error", failed);
      });
      expect(await asked(`localhost:${port}`)).toBe(200);
      expect(await asked(`mail.example.com:${port}`)).toBe(403);
    } finally {
      await box.stop();
    }
  });
});

describe("the notices about passkeys", () => {
  const subjects = {
    PASSKEY_FIRST: "A passkey was made for your Sync account",
    PASSKEY_ADDED: "A passkey was added to your Sync account",
    PASSKEY_THIRD: "A passkey is being replaced on your Sync account",
    PASSKEY_REMOVED: "A passkey was removed from your Sync account",
  } as const;

  it("carry no address, amount, name, link or number, and say what to do", async () => {
    for (const [template, subject] of Object.entries(subjects) as [keyof typeof subjects, string][]) {
      const mail = await renderEmail(template);
      expect(mail.subject).toBe(subject);
      expect(mail.text).toContain("Not you? ");
      expect(mail.text.endsWith("This change moved no money.\n")).toBe(true);
      expect(mail.text).not.toMatch(/[0-9]|@|https?:|\b[GC][A-Z2-7]{55}\b/);
      expect(mail.html).not.toMatch(/<a[\s>]|href=|https?:\/\/|src="(?!cid:)/);
    }
  });

  it("tells whoever may only hold a stranger's passkey not to receive or add money", async () => {
    for (const template of ["PASSKEY_FIRST", "PASSKEY_ADDED", "PASSKEY_REMOVED"] as const) expect((await renderEmail(template)).text).toContain("receive or add money");
    expect((await renderEmail("PASSKEY_THIRD")).text).toContain("do not receive or add more");
  });
});
