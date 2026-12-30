/** Keeps every signed-transaction value a test database ever stored, because settled rows no longer hold theirs. */
import { readSignedBytes, signedBytesCipher, type Pool } from "../../../packages/ledger/src/index.ts";

export async function watchStoredBytes(pool: Pool): Promise<void> {
  await pool.query(`CREATE TABLE stored_bytes_seen (id text NOT NULL, tx_hash text NOT NULL, stored text NOT NULL);
    CREATE UNIQUE INDEX stored_bytes_seen_once ON stored_bytes_seen (id, md5(stored));
    CREATE FUNCTION keep_stored_bytes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO stored_bytes_seen VALUES (NEW.id, NEW.tx_hash, NEW.signed_xdr) ON CONFLICT DO NOTHING; RETURN NULL; END $$;
    CREATE TRIGGER keep_stored_bytes AFTER INSERT OR UPDATE ON executions
      FOR EACH ROW WHEN (NEW.signed_xdr IS NOT NULL) EXECUTE FUNCTION keep_stored_bytes()`);
}

/** Each value as it was stored, and the transaction it stands for, opened with this test run's key. */
export async function storedBytes(pool: Pool): Promise<{ executionId: string; stored: string; signedXdr: string }[]> {
  const cipher = signedBytesCipher();
  const { rows } = await pool.query<{ id: string; tx_hash: string; stored: string }>("SELECT id, tx_hash, stored FROM stored_bytes_seen");
  return rows.map((r) => ({ executionId: r.id, stored: r.stored, signedXdr: readSignedBytes(cipher, r.stored, r.id, r.tx_hash) }));
}
