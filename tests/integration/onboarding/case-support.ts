/** TEST ONLY. A browser with a cookie jar over the server's own request handling, and the mail double's outbox. */
import { randomBytes, randomUUID } from "node:crypto";
import { expect } from "vitest";
import { ORIGIN, type testServer } from "../../../apps/api/test/support.ts";
import { emailKeys, outboxUse, type EmailKeys } from "../../../packages/identity/src/index.ts";
import type { Pool } from "../../../packages/ledger/src/index.ts";

type Server = Awaited<ReturnType<typeof testServer>>;

export const testEmailKeys = (): EmailKeys => emailKeys({
  EMAIL_LOOKUP_KEY: randomBytes(32).toString("base64"), EMAIL_KEYS: `k1:${randomBytes(32).toString("base64")}`,
})!;

/** The mail double: the code is read from the sealed outbox row that would have been sent. */
export async function mailedCode(pool: Pool, keys: EmailKeys, challengeId: string): Promise<string> {
  const { rows } = await pool.query<{ id: string; sealed: string }>(
    "SELECT id, sealed FROM email_outbox WHERE challenge_id = $1 AND template = 'CODE' ORDER BY generation DESC LIMIT 1", [challengeId]);
  return (JSON.parse(keys.open(rows[0]!.sealed, outboxUse(rows[0]!.id))) as { code: string }).code;
}
export const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");

export function browser(app: () => Server, ip = "203.0.113.5") {
  const jar = new Map<string, string>();
  const send = async (method: "GET" | "POST" | "DELETE" | "OPTIONS", url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await app().inject({
      method, url, remoteAddress: ip,
      headers: {
        ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
        ...(method === "GET" || method === "OPTIONS" ? {} : { origin: ORIGIN, "idempotency-key": randomUUID() }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    for (const line of [response.headers["set-cookie"] ?? []].flat()) {
      const pair = String(line).split(";")[0]!;
      const at = pair.indexOf("=");
      if (pair.slice(at + 1)) jar.set(pair.slice(0, at), pair.slice(at + 1));
      else jar.delete(pair.slice(0, at));
    }
    return response;
  };
  return { jar, send };
}
export type Browser = ReturnType<typeof browser>;

/** Asks for a code and gives the right one, as a member would. */
export async function emailSignIn(it: Browser, pool: Pool, keys: EmailKeys, email: string): Promise<string> {
  await it.send("GET", "/v1/auth/options");
  const started = await it.send("POST", "/v1/auth/email/start", { purpose: "SIGN_IN", email });
  expect([started.statusCode, started.json().error]).toEqual([200, undefined]);
  const { challengeId } = started.json() as { challengeId: string };
  const done = await it.send("POST", "/v1/auth/email/verify", { challengeId, code: await mailedCode(pool, keys, challengeId) });
  expect(done.json()).toMatchObject({ result: "SIGNED_IN" });
  return done.json().session.user.id as string;
}
