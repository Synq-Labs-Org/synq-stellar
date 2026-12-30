/** What a database holds, for comparing before and after a migration: columns, constraints, triggers and row digests. No values. */
import { createHash } from "node:crypto";
import type { Pool } from "../../packages/ledger/src/index.ts";

export interface Digest { readonly tables: Record<string, { rows: number; sha256: string; shape: string }> }

export async function digest(pool: Pool): Promise<Digest> {
  const names = (await pool.query<{ t: string }>(
    "SELECT table_schema || '.' || table_name AS t FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type = 'BASE TABLE' ORDER BY 1")).rows.map((r) => r.t);
  const tables: Digest["tables"] = {};
  for (const t of names) {
    // schema_migrations is what a migration is meant to write.
    if (t === "public.schema_migrations") continue;
    const id = t.split(".").map((p) => `"${p}"`).join(".");
    const rows = (await pool.query<{ row: string }>(`SELECT to_jsonb(x)::text AS row FROM ${id} x ORDER BY 1`)).rows;
    const shape = (await pool.query<{ s: string }>(
      `SELECT string_agg(s, E'\n' ORDER BY s) AS s FROM (
         SELECT format('column %s %s %s %s', attname, format_type(atttypid, atttypmod), attnotnull, pg_get_expr(adbin, adrelid)) AS s
           FROM pg_attribute LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
         UNION ALL SELECT 'constraint ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::regclass
         UNION ALL SELECT indexdef FROM pg_indexes WHERE format('%I.%I', schemaname, tablename)::regclass = $1::regclass
         UNION ALL SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal
       ) parts`, [id])).rows[0]!.s;
    tables[t] = { rows: rows.length, sha256: createHash("sha256").update(rows.map((r) => r.row).join("\n")).digest("hex"), shape };
  }
  return { tables };
}

/** Old tables whose rows or shape differ afterwards. Triggers added to a table are listed apart. */
export function changed(before: Digest, after: Digest) {
  const rows: string[] = [];
  const shape: string[] = [];
  const triggers: string[] = [];
  for (const [name, was] of Object.entries(before.tables)) {
    const now = after.tables[name];
    if (!now || now.rows !== was.rows || now.sha256 !== was.sha256) rows.push(name);
    const lines = new Set(now?.shape.split("\n") ?? []);
    const old = new Set(was.shape.split("\n"));
    if ([...old].some((l) => !lines.has(l))) shape.push(name);
    for (const line of lines) if (!old.has(line)) (line.startsWith("CREATE TRIGGER") ? triggers : shape).push(line.startsWith("CREATE TRIGGER") ? `${name}: ${line.split(" ")[2]}` : name);
  }
  return { rows, shape, triggers, created: Object.keys(after.tables).filter((n) => !(n in before.tables)) };
}
