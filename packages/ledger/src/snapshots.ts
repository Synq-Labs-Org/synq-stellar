import { Refusal } from "@sync-stellar/domain";
import type { Queryable } from "./db.ts";

export interface SnapshotRow { id: string; schemaVersion: number; ledgerFrom: number; ledgerTo: number; quality: string; body: unknown }

/** Snapshots are content-addressed and immutable: the same id with other content is refused. */
export async function putSnapshot(db: Queryable, s: SnapshotRow): Promise<void> {
  const body = JSON.stringify(s.body);
  const inserted = await db.query(
    "INSERT INTO snapshots (id, schema_version, ledger_from, ledger_to, quality, body) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
    [s.id, s.schemaVersion, s.ledgerFrom, s.ledgerTo, s.quality, body]);
  if (inserted.rowCount === 1) return;
  const same = await db.query(
    "SELECT 1 FROM snapshots WHERE id=$1 AND schema_version=$2 AND ledger_from=$3 AND ledger_to=$4 AND quality=$5 AND body=$6::jsonb",
    [s.id, s.schemaVersion, s.ledgerFrom, s.ledgerTo, s.quality, body]);
  if (same.rowCount !== 1) throw new Refusal("SNAPSHOT_CONFLICT", { id: s.id });
}

export async function getSnapshot(db: Queryable, id: string): Promise<SnapshotRow | null> {
  const { rows } = await db.query("SELECT * FROM snapshots WHERE id = $1", [id]);
  const r = rows[0];
  return r ? { id: r.id, schemaVersion: r.schema_version, ledgerFrom: Number(r.ledger_from), ledgerTo: Number(r.ledger_to), quality: r.quality, body: r.body } : null;
}
