/**
 * The record shown in the user's activity view. It is built only from codes, ids, hashes and typed values: no source
 * text, no model text or reasoning, no provider messages. The strict schema rejects anything else.
 */
import { z } from "zod";
import { CAPABILITIES, READ_CAPABILITIES } from "./capability.ts";

const id = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/i);
const code = z.string().regex(/^[A-Z]{1,16}(_[A-Z]{1,16}){0,5}$/);
const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const amount = z.string().regex(/^(0|[1-9][0-9]{0,38})$/);

export const TraceSchema = z.strictObject({
  traceVersion: z.literal(1),
  taskId: id,
  trigger: code,
  /** FIXTURE when any source was fixture data, which only a test configuration accepts. NONE when nothing was read. */
  dataOrigin: z.enum(["LIVE", "FIXTURE", "NONE"]),
  planner: z.strictObject({ id, kind: z.enum(["DETERMINISTIC_RULES", "MODEL_PROVIDER"]), label: z.string().max(100) }).nullable(),
  snapshotId: hex32.nullable(),
  tasks: z.array(z.strictObject({
    taskId: id, parentId: id.nullable(), role: z.enum(["SUPERVISOR", "RESEARCH", "RISK", "PLANNER"]),
    depth: z.number().int(), capabilities: z.array(z.enum(CAPABILITIES)),
    status: z.enum(["RUNNING", "DONE", "FAILED", "CANCELLED", "TIMED_OUT"]), reason: code.nullable(),
    toolCalls: z.number().int(), costUnits: z.number().int(), durationMs: z.number().int().nullable(),
  })),
  sources: z.array(z.strictObject({
    source: id, sourceClass: z.enum(["CHAIN", "PROVIDER", "MEMBER_CHAT", "PAID_RESEARCH"]),
    trust: z.enum(["TYPED_READ", "UNTRUSTED_TEXT"]), origin: z.enum(["LIVE", "FIXTURE"]), contentHash: hex32,
  })),
  capabilities: z.array(z.strictObject({
    id, capability: z.enum(READ_CAPABILITIES), required: z.boolean(),
    status: z.enum(["AVAILABLE", "DEGRADED", "UNAVAILABLE"]), reasons: z.array(code),
  })),
  outcome: z.strictObject({
    kind: z.enum(["PLAN", "HOLD", "REFUSED"]),
    reasons: z.array(code),
    move: z.strictObject({
      action: z.enum(["SUPPLY", "WITHDRAW", "SUPPLY_COLLATERAL", "WITHDRAW_COLLATERAL", "BORROW", "REPAY", "ENTER", "EXIT"]),
      pool: address, amount, deadline: amount,
    }).nullable(),
  }),
});
export type Trace = z.infer<typeof TraceSchema>;
