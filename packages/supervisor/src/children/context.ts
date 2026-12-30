/**
 * All a research or risk child is handed. It is read-only by construction: the only operation is a charged read of a
 * source whose capability the child was granted. Files in this directory import nothing that can sign, submit or reach
 * a secret; test/isolation.test.ts walks their import graph.
 */
import { z } from "zod";
import type { Capability, ReadCapability } from "../capability.ts";
import type { Sourced } from "../provenance.ts";

export interface SourceRef { readonly id: string; readonly capability: ReadCapability; readonly pool?: string }

export interface ChildContext {
  readonly taskId: string;
  readonly capabilities: readonly Capability[];
  /** Sources this child may read. */
  readonly sources: readonly SourceRef[];
  read(id: string): Promise<Sourced>;
  readonly signal: AbortSignal;
}

export const FLAG_CODES = ["ORACLE_NOT_OK", "POOL_UNVERIFIED", "SOURCE_UNAVAILABLE"] as const;

/** Typed findings only. A flag can restrict planning, never widen it, and no free text leaves a child. */
export const FindingsSchema = z.strictObject({
  flags: z.array(z.strictObject({
    code: z.enum(FLAG_CODES), pool: z.string().regex(/^C[A-Z2-7]{55}$/).optional(),
  })).max(64),
});
export type Findings = z.infer<typeof FindingsSchema>;

export type ChildProgram = (context: ChildContext) => Promise<unknown>;
