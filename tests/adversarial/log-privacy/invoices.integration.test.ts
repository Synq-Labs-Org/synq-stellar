/**
 * LOCAL_UNIT with FAULT INJECTION. The invoice service with every port it is given failing while echoing the planted
 * values, and its CSV export. What is searched is what the server would make of a
 * failure: its log record and its public error, with the console. Stand-in ports; no passkey and no network.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeError, publicError } from "../../../apps/api/src/errors.ts";
import { CSV_HEADER } from "../../../packages/invoices/src/invoices.ts";
import { assertionFor, CHOICES, code, G, issued, issuer, person, service, token43 } from "../../../packages/invoices/test/fixtures.ts";
import { createDatabase } from "../../../packages/requests/test/fixtures.ts";
import { capture, leaked, marker } from "./capture.ts";

const planted = new Map<string, string>();
const plant = (name: string, value: string) => { planted.set(planted.has(name) ? `${name}#${planted.size}` : name, value); return value; };
const clean = (where: string, text: string) => expect(leaked(text, planted), where).toEqual([]);

let db: Awaited<ReturnType<typeof createDatabase>>;
let out: ReturnType<typeof capture>;
beforeAll(async () => { out = capture(); db = await createDatabase(); }, 120_000);
afterAll(async () => { await db.drop(); out.restore(); }, 120_000);

const TITLE = marker("private invoice title");
const NOTE = plant("resolution note", marker("resolution note"));
const PORT_TEXT = plant("port error text", marker("port error text"));

/** Everything the server would write down or answer for the failures seen. */
const seen: string[] = [];
const fired = new Set<string>();

/** Runs `call` while `port[method]` throws an error that carries every planted value. */
async function failing<P extends object>(name: string, port: P, method: keyof P, call: () => Promise<unknown>) {
  const real = port[method];
  port[method] = (() => {
    fired.add(name);
    const secrets = [...planted.values()].join(" ");
    const error = Object.assign(new Error(`${PORT_TEXT} ${secrets}`, { cause: new Error(secrets) }), { detail: secrets });
    if (method === "get") throw error;
    return Promise.reject(error);
  }) as P[keyof P];
  try {
    const result = await call().then((value) => value, (error: unknown) => {
      seen.push(JSON.stringify({ log: describeError(error), answer: publicError(error) }));
      return undefined;
    });
    // Whatever a sweep or a status says instead of throwing is written down too.
    if (Array.isArray(result)) seen.push(JSON.stringify(result));
  } finally {
    port[method] = real;
  }
  expect(fired, `${name} was not reached`).toContain(name);
}

describe("a failing invoice port", () => {
  it("puts no token, key, signed transaction or note into what the server would log or answer", async () => {
    const s = service(db.pool);
    const a = await issued(db.pool, s, { title: TITLE });
    const b = await issued(db.pool, s);
    plant("checkout token", a.token);
    plant("checkout token", b.token);
    const key = plant("guest attempt key", token43());

    s.moved.set(a.owner, null);
    await failing("receiving address", s.moved, "get", () => s.invoices.businesses.setReceiving(a.owner, "0".repeat(64), a.businessId));
    s.moved.delete(a.owner);
    const draft = await s.invoices.create(a.owner, a.businessId, randomUUID(), { title: "draft", assetId: a.invoice.assetId, amountAtoms: "5" });
    const payload = await s.invoices.prepareIssue(a.owner, draft.id);
    await failing("passkey check of an issue", issuer, "verify",
      () => s.invoices.issue(a.owner, draft.id, { digest: payload.digest, assertion: assertionFor(a.owner, payload.digest) }));
    await failing("passkey check of a checkout", issuer, "check", () => s.invoices.checkout(a.token));
    await failing("guest transaction build", s.chain.guests, "build", () => s.invoices.guestPay(a.token, { from: G("guest"), attemptKey: key }, "c"));

    const tx = await s.invoices.guestPay(a.token, { from: G("guest"), attemptKey: key }, "c");
    const signedXdr = plant("signed guest transaction", `signed:${tx.txHash}`);
    await failing("guest send", s.chain.guests, "send", () => s.invoices.guestSubmit(a.token, { attemptKey: key, signedXdr }));
    await failing("ledger read for a guest", s.chain.ledger, "lookup", () => s.invoices.guestStatus(a.token, key));
    await failing("ledger read in the sweep", s.chain.ledger, "lookup", () => s.invoices.sweep());
    await failing("ledger read for an attached payment", s.chain.ledger, "lookup", () => s.invoices.attach(a.owner, a.id, { txHash: "1".repeat(64) }));

    const payer = await person(db.pool);
    await failing("payment creation", s.engine.port, "create", () => s.invoices.pay(payer, b.token, { checkoutToken: b.token, ...CHOICES }));
    await failing("payment status", s.engine.port, "status", () => s.invoices.refresh(b.owner, b.id));

    expect(seen.length).toBeGreaterThan(5);
    clean("server log and answers", seen.join("\n"));
    clean("console", out.text());
  }, 120_000);
});

describe("the invoice export", () => {
  it("holds the business's own lines without a token, key or note, and writes nothing to the log", async () => {
    const s = service(db.pool);
    const t = await issued(db.pool, s, { title: TITLE });
    plant("checkout token", t.token);
    const paid = s.chain.transfer(t.address, "1", { from: G("sender") });
    await s.invoices.attach(t.owner, t.id, { txHash: paid.txHash });
    const invoice = await s.invoices.get(t.owner, t.id);
    await s.invoices.resolve(t.owner, t.id, invoice.payments[0]!.id, { action: "KEEP", note: NOTE });

    const before = out.lines.length;
    const csv = await s.invoices.exportCsv(t.owner, t.businessId);
    const stranger = await person(db.pool);
    expect(await code(s.invoices.exportCsv(stranger, t.businessId))).not.toBe("OK");
    expect(out.lines.length).toBe(before);

    const [header, ...lines] = csv.trimEnd().split("\r\n");
    expect(header).toBe(CSV_HEADER);
    expect(lines).toHaveLength(1);
    expect(csv).toContain(TITLE);
    expect(csv).toContain(paid.txHash);
    clean("export", csv);
    // The record that it was exported says who, not what.
    const { rows } = await db.pool.query<{ row: string }>("SELECT row_to_json(a)::text AS row FROM invoice_access_log a WHERE action = 'EXPORT'");
    expect(rows.length).toBeGreaterThan(0);
    for (const { row } of rows) for (const value of [TITLE, NOTE, t.token, paid.txHash]) expect(row).not.toContain(value);
  }, 120_000);
});
