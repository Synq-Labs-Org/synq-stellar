/**
 * The capability graph. The vocabulary is closed and holds no way to sign, submit, move funds or name a recipient, so
 * no grant and no content can produce one. A child's set is always a subset of its parent's and of its role's ceiling.
 */
import { Refusal } from "@sync-stellar/domain";

export const READ_CAPABILITIES = Object.freeze([
  "read:mandate", "read:vault", "read:market", "read:chat", "read:research",
] as const);
export const CAPABILITIES = Object.freeze([...READ_CAPABILITIES, "delegate", "plan:propose"] as const);
export type ReadCapability = (typeof READ_CAPABILITIES)[number];
export type Capability = (typeof CAPABILITIES)[number];

export type Role = "SUPERVISOR" | "RESEARCH" | "RISK" | "PLANNER";

export const ROLE_CEILING: Readonly<Record<Role, readonly Capability[]>> = Object.freeze({
  SUPERVISOR: CAPABILITIES,
  RESEARCH: Object.freeze([...READ_CAPABILITIES, "delegate"] as const),
  RISK: Object.freeze([...READ_CAPABILITIES, "delegate"] as const),
  /** The planner never reads chat or paid research: its inputs are typed facts only. */
  PLANNER: Object.freeze(["read:mandate", "read:vault", "read:market", "plan:propose"] as const),
});

export const isReadCapability = (c: string): c is ReadCapability => (READ_CAPABILITIES as readonly string[]).includes(c);

/** The narrowed set for a child, or a refusal. Nothing is silently dropped: asking for too much is an error. */
export function narrow(parent: readonly Capability[], role: Role, requested: readonly string[]): readonly Capability[] {
  if (role === "SUPERVISOR") throw new Refusal("CAPABILITY_ESCALATION", { role });
  const out = new Set<Capability>();
  for (const name of requested) {
    const c = name as Capability;
    if (!parent.includes(c) || !ROLE_CEILING[role].includes(c)) {
      throw new Refusal("CAPABILITY_ESCALATION", { role });
    }
    out.add(c);
  }
  return Object.freeze(CAPABILITIES.filter((c) => out.has(c)));
}
