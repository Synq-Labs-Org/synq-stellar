/** A lock connection that stops answering, through a local proxy that can swallow what passes. */
import { connect, createServer, type Server, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withAdvisoryLockIfFree, type Pool } from "../src/index.ts";
import { temporaryDatabase } from "./db.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let proxy: Server;
let pool: Pool;
/** What still gets through: all, nothing, or the startup and nothing after the first statement. */
let pass: "ALL" | "NOTHING" | "UNTIL_QUERY" = "ALL";
const sockets: Socket[] = [];
const TIMEOUT = 400;

beforeAll(async () => {
  db = await temporaryDatabase();
  const target = new URL(db.url);
  proxy = createServer({ allowHalfOpen: true }, (client) => {
    const server = connect({ host: target.hostname, port: Number(target.port), allowHalfOpen: true });
    sockets.push(client, server);
    let silent = false;
    client.on("data", (data) => {
      // "Q" is a simple query and "P" the parse step of a statement with parameters.
      if (pass === "UNTIL_QUERY" && (data[0] === 0x51 || data[0] === 0x50)) silent = true;
      if (pass !== "NOTHING" && !silent) server.write(data);
    });
    server.on("data", (data) => { if (pass !== "NOTHING" && !silent) client.write(data); });
    client.on("error", () => {});
    server.on("error", () => {});
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const url = new URL(db.url);
  url.hostname = "127.0.0.1";
  url.port = String((proxy.address() as { port: number }).port);
  pool = createPool(url.href);
}, 60_000);
afterAll(async () => {
  await pool.end();
  for (const socket of sockets) socket.destroy();
  proxy.close();
  await db.drop();
}, 60_000);

const take = <T>(name: string, fn: () => Promise<T>) => withAdvisoryLockIfFree(pool, name, fn, TIMEOUT);
const freeAgain = async (name: string) => {
  pass = "ALL";
  expect(await take(name, async () => "again")).toEqual({ free: true, value: "again" });
};

describe("a lock connection that stops answering", () => {
  it.each(["NOTHING", "UNTIL_QUERY"] as const)("gives up in time and frees the slot when the proxy passes %s", async (mode) => {
    pass = mode;
    let ran = false;
    expect(await take(mode, async () => { ran = true; })).toEqual({ free: false, reason: "SERVER" });
    expect(ran).toBe(false);
    // The server may still hold a lock it granted to a session nobody heard from: end those as its keepalive would.
    for (const socket of sockets.splice(0)) socket.destroy();
    await new Promise((done) => setTimeout(done, 100));
    await freeAgain(mode);
  });

  it("returns what was done when letting go gets no answer, and frees the slot", async () => {
    expect(await take("unlock", async () => { pass = "NOTHING"; return "done"; })).toEqual({ free: true, value: "done" });
    for (const socket of sockets.splice(0)) socket.destroy();
    await new Promise((done) => setTimeout(done, 100));
    await freeAgain("unlock");
  });

  it("never cuts the work short or lets the lock go while it runs, however long it takes", async () => {
    const elsewhere = () => db.pool.query<{ free: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended('slow', 0)) AS free");
    const result = await take("slow", async () => {
      await new Promise((done) => setTimeout(done, TIMEOUT * 3));
      expect((await elsewhere()).rows[0]!.free).toBe(false);
      return "finished";
    });
    expect(result).toEqual({ free: true, value: "finished" });
  });
});
