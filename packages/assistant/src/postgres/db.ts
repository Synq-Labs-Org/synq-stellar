/**
 * The part of a Postgres pool the store uses (`pg.Pool` fits), and its one way to write. Every statement here gives up
 * on a lock quickly: chat shares the database, and a stuck AI table must not use up its connections.
 */
export interface Queryable {
  query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}
export interface Connection extends Queryable { release(destroy?: boolean): void }
export interface Database extends Queryable { connect(): Promise<Connection> }

/** Seals what only one person may read. `signedBytesCipher(AI_TEXT_KEYS)` of the ledger package is one. */
export interface TextCipher {
  seal(plain: string, rowId: string, boundTo: string): string;
  open(stored: string, rowId: string, boundTo: string): string;
}
export const boundTo = (table: "ai_turns" | "ai_wishes", person: string, groupId: string | null): string =>
  `${table}:${person}:${groupId ?? "private"}`;

/** `locks` names what two callers must not do at once; the lock lasts until the transaction ends. */
export async function write<T>(db: Database, work: (client: Connection) => Promise<T>,
  options: { readonly lock?: string; readonly waitMs?: number } = {}): Promise<T> {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', '10s', true)", [`${options.waitMs ?? 2_000}ms`]);
    if (options.lock !== undefined) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [options.lock]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { broken = true; });
    throw error;
  } finally {
    client.release(broken);
  }
}
