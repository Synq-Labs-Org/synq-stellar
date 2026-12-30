/**
 * LOCAL_UNIT. The invoice routes through the real server, services and database, with real P-256 passkey signatures from
 * the software authenticator. The chain is a fixture: nothing here is evidence of anything on a network.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIdentityService, listCredentials, recordStepUp, stepTarget, TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { withTransaction } from "../../../packages/ledger/src/index.ts";
import { businessReceivingStepTarget, businessRolesStepTarget } from "../../../packages/schemas/src/index.ts";
import { createHash } from "node:crypto";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { INVOICE_ROUTES, keyFingerprint, verifyIssue, type InvoiceRouteName } from "../../../packages/invoices/src/wire.ts";
import { routes, type RouteDef } from "../../../packages/schemas/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { walletPort } from "../src/adapters/wallets.ts";
import type { Composed } from "../src/compose.ts";
import { composeInvoices } from "../src/invoices/index.ts";
import { call, createSession, ORIGIN, testServer, type Actor } from "./support.ts";
import { PaymentLedger } from "./payments-ledger.ts";

const SITE = { rpId: "localhost", origin: ORIGIN };
const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [ORIGIN] };

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const ledger = new PaymentLedger();
const client = ledger.client();
let app: FastifyInstance;
let logs = "";
const many = { capacity: 1000, refillPerSecond: 100 };

interface Member extends Actor { device: SoftwareAuthenticator; credentialId: string }
let owner: Member;
let stranger: Member;

async function register(name: string, account: string): Promise<Member> {
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator(ORIGIN, "localhost");
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: name }, ORIGIN);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...device.register(publicKey) } }, ORIGIN);
  const id = session.user.id;
  await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [id, account]);
  const credential = (await listCredentials(db.pool, id))[0]!;
  return { id, token: (await createSession(db.pool, id)).token, device, credentialId: credential.credentialId };
}
const contract = () => StrKey.encodeContract(Keypair.random().rawPublicKey());

beforeAll(async () => {
  process.env.SIGNED_BYTES_KEYS ??= `test:${"11".repeat(32)}`;
  db = await temporaryDatabase();
  const identity = createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const composed: Composed = {
    ports: { identity, wallets: walletPort({ pool: db.pool, client, pins: TESTNET_SMART_ACCOUNT, origin: ORIGIN, external: false }) },
  };
  composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed, env: { INVOICES: "1", CHECKOUT_GUEST: "1" } });
  app = await testServer(db.pool, {
    ports: composed.ports, logger: { level: "info", stream: { write: (line) => { logs += line; } } },
    rateLimits: { anonymous: { capacity: 200, refillPerSecond: 1 }, guestPay: { capacity: 40, refillPerSecond: 0.001 }, session: many, account: many, sessionReads: many, accountReads: many, ip: many },
  });
  owner = await register("Owner", contract());
  stranger = await register("Stranger", contract());
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const answered = async (sent: ReturnType<typeof call>) => { const r = await sent; return { status: r.statusCode, body: r.json() }; };
const post = (actor: Actor | null, url: string, body: unknown = {}) => answered(call(app, actor, "POST", url, body));
const get = (actor: Actor | null, url: string) => answered(call(app, actor, "GET", url));

const confirmReceiving = async (member: Member, businessId: string) => {
  const addr = (await db.pool.query<{ smart_account: string }>("SELECT smart_account FROM users WHERE id = $1", [member.id])).rows[0]!.smart_account;
  await withTransaction(db.pool, (c) => recordStepUp(c, member.id, createHash("sha256").update(member.token).digest("hex"),
    { action: "BUSINESS_RECEIVING", target: stepTarget("BUSINESS_RECEIVING", businessReceivingStepTarget(businessId, "CONTRACT_C", addr)) }, "PASSKEY"));
};
const confirmRoles = (member: Member, businessId: string, personId: string, roles: readonly string[]) =>
  withTransaction(db.pool, (c) => recordStepUp(c, member.id, createHash("sha256").update(member.token).digest("hex"),
    { action: "BUSINESS_ROLES", target: stepTarget("BUSINESS_ROLES", businessRolesStepTarget(businessId, personId, roles)) }, "PASSKEY"));

const tokens: string[] = [];
let shop: { id: string } | undefined;
/** A business, one issued invoice and a link, all over HTTP. */
async function invoiced(amountAtoms = "10000000") {
  // One business for all: a member may have only a few.
  shop ??= (await post(owner, "/v1/businesses", { name: "Corner Shop" })).body;
  const business = shop!;
  await confirmReceiving(owner, business.id);
  await post(owner, `/v1/businesses/${business.id}/receiving`);
  const { XLM } = await import("../../../packages/registry/src/index.ts");
  const draft = (await post(owner, `/v1/businesses/${business.id}/invoices`, { title: "Order 7", assetId: XLM.id, amountAtoms })).body;
  const payload = (await post(owner, `/v1/invoices/${draft.id}/signing-payload`)).body;
  const assertion = owner.device.get(owner.credentialId, Buffer.from(payload.digest, "hex").toString("base64url"));
  const issued = await post(owner, `/v1/invoices/${draft.id}/issue`, { digest: payload.digest, assertion: assertionBody(assertion) });
  const link = (await post(owner, `/v1/invoices/${draft.id}/links`)).body;
  tokens.push(link.token as string);
  return { business, draft, payload, issued, id: draft.id as string, token: link.token as string };
}
const assertionBody = (a: { credentialId: string; authenticatorData: string; clientDataJSON: string; signature: string }) =>
  ({ credentialId: a.credentialId, authenticatorData: a.authenticatorData, clientDataJSON: a.clientDataJSON, signature: a.signature });

describe("invoices over HTTP", () => {
  it("issues under the owner's passkey, and a payer's browser can check it", async () => {
    const t = await invoiced();
    expect(t.draft).toMatchObject({ status: "DRAFT", expiresInSeconds: 604800, expiresAt: null });
    expect(t.issued.body).toMatchObject({ status: "ISSUED" });
    const checkout = await post(null, "/v1/checkout", { checkoutToken: t.token });
    expect(checkout.status).toBe(200);
    const seen = checkout.body;
    expect(seen).toMatchObject({ amountAtoms: "10000000", title: "Order 7", heldUntil: null, receipt: null, verified: false, issue: { tie: "SERVER_ASSERTED" } });
    expect(await verifyIssue(seen.descriptor, seen.issue, SITE)).toBe(true);
    expect(await verifyIssue({ ...seen.descriptor, amountAtoms: "1" }, seen.issue, SITE)).toBe(false);
    expect(await verifyIssue(seen.descriptor, seen.issue, { rpId: "localhost", origin: "https://evil.example" })).toBe(false);
    expect(await verifyIssue(seen.descriptor, seen.issue, { rpId: "evil.example", origin: ORIGIN })).toBe(false);
    expect(await keyFingerprint(seen.issue.publicKey)).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(seen)).not.toContain(owner.id);
  });

  it("refuses to issue with a passkey that was removed, and leaves the draft", async () => {
    const business = (await post(owner, "/v1/businesses", { name: "Second Shop" })).body;
    await confirmReceiving(owner, business.id);
    await post(owner, `/v1/businesses/${business.id}/receiving`);
    const { XLM } = await import("../../../packages/registry/src/index.ts");
    const draft = (await post(owner, `/v1/businesses/${business.id}/invoices`, { title: "A", assetId: XLM.id, amountAtoms: "5" })).body;
    const payload = (await post(owner, `/v1/invoices/${draft.id}/signing-payload`)).body;
    const gone = await register("Removed", contract());
    await confirmRoles(owner, business.id, gone.id, ["BILLING"]);
    await post(owner, `/v1/businesses/${business.id}/roles`, { personId: gone.id, roles: ["BILLING"] });
    // Their own passkey, removed after they were shown the invoice: as the billing role, or as the owner with theirs.
    await db.pool.query("UPDATE credentials SET revoked_at = now(), removed_at = now() WHERE user_id = $1", [owner.id]);
    try {
      const assertion = assertionBody(owner.device.get(owner.credentialId, Buffer.from(payload.digest, "hex").toString("base64url")));
      const refused = await post(owner, `/v1/invoices/${draft.id}/issue`, { digest: payload.digest, assertion });
      expect([refused.status, refused.body.error.code]).toEqual([403, "ISSUE_PROOF_REFUSED"]);
      expect((await get(owner, `/v1/invoices/${draft.id}`)).body.status).toBe("DRAFT");
    } finally {
      await db.pool.query("UPDATE credentials SET revoked_at = NULL, removed_at = NULL WHERE user_id = $1", [owner.id]);
    }
  });

  it("asks for a session, the origin and a known body, and shows a stranger nothing", async () => {
    const t = await invoiced();
    expect((await get(null, `/v1/invoices/${t.id}`)).status).toBe(401);
    expect((await get(stranger, `/v1/invoices/${t.id}`)).status).toBe(404);
    expect((await get(stranger, `/v1/businesses/${t.business.id}/invoices/export`)).status).toBe(404);
    const crossed = await app.inject({ method: "POST", url: "/v1/checkout", payload: { checkoutToken: t.token }, headers: { origin: "https://evil.example", "idempotency-key": randomUUID() } });
    expect(crossed.json().error.code).toBe("ORIGIN_REFUSED");
    expect((await post(null, "/v1/checkout", { checkoutToken: t.token, amount: "1" })).status).toBe(400);
    expect((await post(null, "/v1/checkout", { checkoutToken: "A".repeat(43) })).status).toBe(404);
  });

  it("serves the export as a file and says it is on", async () => {
    const t = await invoiced();
    const file = await app.inject({ method: "GET", url: `/v1/businesses/${t.business.id}/invoices/export`, headers: { cookie: `sync_session=${owner.token}` } });
    expect(file.headers["content-type"]).toContain("text/csv");
    expect(file.body).toContain("Order 7");
    const capabilities = (await get(owner, "/v1/capabilities")).body;
    expect(JSON.stringify(capabilities)).toContain('{"capability":"invoices","status":"ENABLED"');
    expect(JSON.stringify(capabilities)).toContain('{"capability":"checkout.guest","status":"ENABLED"}');
  });

  it("holds the invoice without saying for whom, and lets no member pay without the payment engine", async () => {
    const t = await invoiced();
    const refused = await post(stranger, "/v1/checkout/pay", { checkoutToken: t.token, source: { type: "ACCOUNT" }, feeMode: "XLM", maxFeeAtoms: "1000000" });
    expect([refused.status, refused.body.error.code]).toEqual([503, "CAPABILITY_UNAVAILABLE"]);
    expect((await post(null, "/v1/checkout", { checkoutToken: t.token })).body.status).toBe("ISSUED");
  });

  it("never wrote a checkout token or a title to the log", async () => {
    const t = await invoiced();
    await post(null, "/v1/checkout", { checkoutToken: t.token });
    await post(null, "/v1/checkout", { checkoutToken: t.token, extra: true });
    expect(logs).toContain("/v1/checkout");
    expect(logs).not.toContain(t.token);
    expect(logs).not.toContain("Order 7");
  });
});

/** Every invoice route as the server's table has it. */
const table = (Object.keys(INVOICE_ROUTES) as InvoiceRouteName[]).map((name) => ({ name, ...(routes[name] as RouteDef) }));
const urlOf = (path: string) => path.replace(/:[A-Za-z]+/g, () => randomUUID());
const raw = (method: "GET" | "POST", url: string, headers: Record<string, string>, payload?: string) =>
  app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });

describe("the invoice routes pass the guards every route does", () => {
  const changes = table.filter((r) => r.method === "POST");
  const json = () => ({ "content-type": "application/json", origin: ORIGIN, "idempotency-key": randomUUID(), cookie: `sync_session=${owner.token}` });

  it("refuses every change from another origin, or from none", async () => {
    expect(changes.length).toBeGreaterThan(18);
    for (const route of changes) {
      for (const origin of ["https://evil.example", undefined]) {
        const headers: Record<string, string> = json();
        delete headers.origin;
        const answer = await raw("POST", urlOf(route.path), { ...headers, ...(origin ? { origin } : {}) }, "{}");
        expect([route.name, answer.json().error.code]).toEqual([route.name, "ORIGIN_REFUSED"]);
      }
    }
  });

  it("asks every change for an idempotency key, and takes no unknown field and no large body", async () => {
    const good = json();
    for (const route of changes) {
      const extra = await raw("POST", urlOf(route.path), { ...good, "idempotency-key": randomUUID() }, JSON.stringify({ email: "a@example.com", taxId: "TAX-99-1234567" }));
      expect([route.name, extra.statusCode, extra.json().error.code]).toEqual([route.name, 400, "REQUEST_INVALID"]);
      const large = await raw("POST", urlOf(route.path), { ...good, "idempotency-key": randomUUID() }, JSON.stringify({ checkoutToken: "A".repeat(40_000) }));
      expect([route.name, large.statusCode, large.json().error.code]).toEqual([route.name, 413, "BODY_TOO_LARGE"]);
      const broken = await raw("POST", urlOf(route.path), { ...good, "idempotency-key": randomUUID() }, "{\"token\":");
      expect([route.name, broken.statusCode]).toEqual([route.name, 400]);
      expect(Object.keys(broken.json().error).sort()).toEqual(["code", "requestId"]);
    }
    // With a body the route takes, so that only the key is wrong.
    const noKey: Record<string, string> = { ...good };
    delete noKey["idempotency-key"];
    const answer = await raw("POST", "/v1/checkout", noKey, JSON.stringify({ checkoutToken: "A".repeat(43) }));
    expect(answer.json().error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });

  it("answers a repeated key with the same thing for the same request, refuses it for another, and stores no reply", async () => {
    const t = await invoiced();
    const key = { "idempotency-key": `draft-${randomUUID()}` };
    const { XLM } = await import("../../../packages/registry/src/index.ts");
    const body = { title: "Keyed secret title", assetId: XLM.id, amountAtoms: "3" };
    const send = async (b: unknown, k = key) => answered(call(app, owner, "POST", `/v1/businesses/${t.business.id}/invoices`, b, k));
    const first = await send(body);
    expect((await send(body)).body.id).toBe(first.body.id);
    expect((await send({ ...body, amountAtoms: "4" })).body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    // A link's answer holds its token: the key cannot be used twice, and nothing holds the token.
    const linkKey = { "idempotency-key": `link-${randomUUID()}` };
    const link = await answered(call(app, owner, "POST", `/v1/invoices/${t.id}/links`, {}, linkKey));
    const again = await answered(call(app, owner, "POST", `/v1/invoices/${t.id}/links`, {}, linkKey));
    expect(again.status).toBeGreaterThanOrEqual(400);
    const stored = JSON.stringify((await db.pool.query("SELECT * FROM api_idempotency")).rows);
    expect(stored).not.toContain(link.body.token);
    expect(stored).not.toContain("Keyed secret title");
  });

  it("shows nothing of one business to a member of another", async () => {
    const t = await invoiced();
    expect((await post(stranger, "/v1/businesses", { name: "Their Own" })).status).toBe(200);
    for (const route of table.filter((r) => r.auth === "session" && r.path.includes(":id"))) {
      const url = route.path.replace(":id", route.path.startsWith("/v1/businesses") ? t.business.id : t.id)
        .replace(":linkId", randomUUID()).replace(":paymentId", randomUUID());
      const bodies: Partial<Record<InvoiceRouteName, unknown>> = {
        setBusinessRoles: { personId: stranger.id, roles: ["OWNER"] }, createInvoice: { title: "x", assetId: "a", amountAtoms: "1" },
        reviseInvoice: { title: "x", assetId: "a", amountAtoms: "1" }, issueInvoice: { digest: "ab".repeat(32), assertion: { credentialId: "a", authenticatorData: "a", clientDataJSON: "a", signature: "a" } },
        attachInvoicePayment: { txHash: "ab".repeat(32) }, resolveInvoicePayment: { action: "KEEP" },
      };
      const answer = await (route.method === "GET" ? get(stranger, url) : post(stranger, url, bodies[route.name] ?? {}));
      expect([route.name, answer.status, answer.body.error.code]).toEqual([route.name, 404, "RESOURCE_NOT_FOUND"]);
    }
  });

  it("counts each caller by address and each member by session", async () => {
    const small = { capacity: 3, refillPerSecond: 0.001 };
    const composed: Composed = { ports: {} };
    composeInvoices({ pool: db.pool, client, publicOrigin: ORIGIN, composed: Object.assign(composed, { ports: { identity: createIdentityService({ pool: db.pool, client, ...TESTNET_SMART_ACCOUNT, relyingParty }) } }), env: { INVOICES: "1", CHECKOUT_GUEST: "1" } });
    const counted = async (rateLimits: Record<string, typeof small>, send: (server: FastifyInstance) => ReturnType<typeof call>) => {
      const server = await testServer(db.pool, { ports: composed.ports, rateLimits: { ip: many, anonymous: many, session: many, account: many, sessionReads: many, accountReads: many, guestPay: many, ...rateLimits } });
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await send(server)).statusCode);
      await server.close();
      return codes.filter((c) => c === 429).length;
    };
    const guess = (url: string, more: object = {}) => (server: FastifyInstance) =>
      call(server, null, "POST", url, { checkoutToken: randomBytes(32).toString("base64url"), ...more });
    const attemptKey = "B".repeat(43);
    expect(await counted({ anonymous: small }, guess("/v1/checkout"))).toBe(2);
    expect(await counted({ anonymous: small }, guess("/v1/checkout/guest/status", { attemptKey }))).toBe(2);
    expect(await counted({ guestPay: small }, guess("/v1/checkout/guest", { attemptKey, from: Keypair.random().publicKey() }))).toBe(2);
    expect(await counted({ guestPay: small }, guess("/v1/checkout/guest/submit", { attemptKey, signedXdr: "AAAA" }))).toBe(2);
    expect(await counted({ sessionReads: small }, (server) => call(server, owner, "GET", "/v1/businesses"))).toBe(2);
    expect(await counted({ account: small }, (server) => call(server, owner, "POST", "/v1/businesses/none/receiving", {}))).toBe(2);
  });

  it("answers a failure of its own without its details", async () => {
    const t = await invoiced();
    await db.pool.query("ALTER TABLE invoice_access_log RENAME TO invoice_access_log_gone");
    try {
      const answer = await get(owner, `/v1/invoices/${t.id}`);
      expect([answer.status, Object.keys(answer.body.error).sort(), answer.body.error.code]).toEqual([500, ["code", "requestId"], "INTERNAL"]);
    } finally {
      await db.pool.query("ALTER TABLE invoice_access_log_gone RENAME TO invoice_access_log");
    }
  });

  it("logged no checkout token, title, email or tax ID", () => {
    expect(logs).toContain("/v1/checkout");
    for (const secret of [...tokens, "Order 7", "Keyed secret title", "a@example.com", "TAX-99-1234567"]) expect(logs).not.toContain(secret);
  });
});
