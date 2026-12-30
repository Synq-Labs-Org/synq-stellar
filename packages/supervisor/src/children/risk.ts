/** Checks typed market facts only. It never reads text. */
import { z } from "zod";
import type { ChildProgram, Findings } from "./context.ts";

const Snapshot = z.object({
  oracle: z.object({ code: z.string() }),
  pools: z.array(z.object({ pool: z.string() })),
});

export const risk: ChildProgram = async (context) => {
  const flags: Findings["flags"] = [];
  const source = context.sources.find((s) => s.id === "market-snapshot");
  if (!source) return { flags: [{ code: "SOURCE_UNAVAILABLE" }] };
  const snapshot = Snapshot.safeParse((await context.read(source.id)).data);
  if (!snapshot.success) return { flags: [{ code: "SOURCE_UNAVAILABLE" }] };
  if (snapshot.data.oracle.code !== "OK") flags.push({ code: "ORACLE_NOT_OK" });
  for (const { pool } of context.sources) {
    if (pool && !snapshot.data.pools.some((p) => p.pool === pool)) flags.push({ code: "POOL_UNVERIFIED", pool });
  }
  return { flags };
};
