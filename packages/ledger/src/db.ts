import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

export type Pool = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient | pg.Client;

export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  // A dropped connection is emitted as an event, idle or checked out, and unheard it ends the process.
  // The query that meets it fails on its own, so there is nothing more to do here.
  pool.on("error", () => {});
  pool.on("connect", (client) => client.on("error", () => {}));
  return pool;
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { broken = true; });
    throw error;
  } finally {
    client.release(broken);
  }
}

const queues = new Map<string, Promise<unknown>>();

interface Lock { readonly client: pg.Client; lost: boolean }
const locks = new AsyncLocalStorage<readonly Lock[]>();

/** Not a Refusal: the row stays as it is for whoever holds the lock next. */
export class LockLostError extends Error {
  readonly code = "LOCK_LOST";
  constructor() {
    super("LOCK_LOST");
    this.name = "LockLostError";
  }
}

/** Throws unless every advisory lock the caller runs under still has its database session. */
export async function assertLocksHeld(timeoutMs = 5000): Promise<void> {
  for (const lock of locks.getStore() ?? []) {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(reject, timeoutMs, new LockLostError()); });
    try {
      if (lock.lost) throw new LockLostError();
      await Promise.race([lock.client.query("SELECT 1"), late]);
    } catch {
      throw new LockLostError();
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * A session advisory lock on its own connection, so waiting for it cannot starve the pool. Callers in this
 * process queue first, so one process opens at most one lock connection per name.
 */
export async function withAdvisoryLock<T>(pool: pg.Pool, name: string, fn: () => Promise<T>): Promise<T> {
  const key = `${pool.options.connectionString} ${name}`;
  const outer = locks.getStore() ?? [];
  const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const client = new pg.Client(pool.options);
    const lock: Lock = { client, lost: false };
    client.on("error", () => { lock.lost = true; });
    client.on("end", () => { lock.lost = true; });
    await client.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [name]);
      return await locks.run([...outer, lock], fn);
    } finally {
      await client.end(); // ending the session releases the lock
    }
  });
  const tail = run.catch(() => {});
  queues.set(key, tail);
  try {
    return await run;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/** How many such locks, and so extra database sessions, one process holds at once. */
export const MAX_HELD_IF_FREE = 4;
const heldIfFree = new Set<string>();

/** Ends the session, and drops the socket if the server does not answer the goodbye in time. */
async function endWithin(client: pg.Client, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([client.end().catch(() => {}), new Promise((done) => { timer = setTimeout(done, timeoutMs); })]);
  clearTimeout(timer);
  (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
}

/**
 * `fn` under a session advisory lock, only if it can be had without waiting. Otherwise `free` is false, no session is
 * kept, and `reason` says why: HELD, someone has this lock; SERVER, this process has no slot left or could not reach the
 * database. `timeoutMs` bounds connecting, taking the lock and letting it go, never `fn`, under which the lock is kept.
 * The lock is let go when `fn` ends, or when the process or its connection dies. Like the lane lock above, it needs a
 * database session of its own for as long as it is held: a transaction-mode pooler is not supported.
 */
export async function withAdvisoryLockIfFree<T>(pool: pg.Pool, name: string, fn: () => Promise<T>, timeoutMs = 5000): Promise<
  { free: true; value: T } | { free: false; reason: "HELD" | "SERVER" }
> {
  const key = `${pool.options.connectionString} ${name}`;
  if (heldIfFree.has(key)) return { free: false, reason: "HELD" };
  if (heldIfFree.size >= MAX_HELD_IF_FREE) return { free: false, reason: "SERVER" };
  heldIfFree.add(key);
  // The pool keeps the password where a spread does not copy it.
  const client = new pg.Client({
    ...pool.options, password: pool.options.password, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs,
    keepAlive: true, keepAliveInitialDelayMillis: 10_000,
  });
  const lock: Lock = { client, lost: false };
  client.on("error", () => { lock.lost = true; });
  client.on("end", () => { lock.lost = true; });
  try {
    let locked: boolean;
    try {
      await client.connect();
      locked = (await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked", [name])).rows[0]!.locked;
    } catch {
      return { free: false, reason: "SERVER" };
    }
    if (!locked) return { free: false, reason: "HELD" };
    return { free: true, value: await locks.run([...(locks.getStore() ?? []), lock], fn) };
  } finally {
    await endWithin(client, timeoutMs);
    heldIfFree.delete(key);
  }
}
