import { z } from "zod";

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/** The maxima here are hard ceilings no caller can raise. */
export const BudgetSchema = z.strictObject({
  /** Model turns. */
  maxSteps: int(1, 32),
  maxWallMs: int(1, 120_000),
  maxToolCalls: int(0, 64),
  /** Estimated from bytes, or the provider's figure when that is larger. */
  maxTokens: int(1, 1_000_000),
  /** Children running at the same time. */
  maxConcurrency: int(1, 4),
  /** Levels of delegation below this node. */
  maxDepth: int(0, 2),
});
export type Budget = Readonly<z.infer<typeof BudgetSchema>>;

export const DEFAULT_BUDGET: Budget = Object.freeze({
  maxSteps: 8, maxWallMs: 30_000, maxToolCalls: 8, maxTokens: 200_000, maxConcurrency: 4, maxDepth: 1,
});

export interface Usage { steps: number; toolCalls: number; tokens: number }

/** A deliberately coarse provider-neutral estimate: one token per four bytes. */
export const estimateTokens = (text: string): number => Math.ceil(Buffer.byteLength(text, "utf8") / 4);

/**
 * True when children with these budgets fit inside what the parent has left. Consumables are summed, because every
 * child's share is reserved before any of them is dispatched.
 */
export function childrenFit(parent: Budget, used: Usage, children: readonly Budget[]): boolean {
  const sum = (pick: (b: Budget) => number): number => children.reduce((a, b) => a + pick(b), 0);
  return sum((b) => b.maxSteps) <= parent.maxSteps - used.steps
    && sum((b) => b.maxToolCalls) <= parent.maxToolCalls - used.toolCalls
    && sum((b) => b.maxTokens) <= parent.maxTokens - used.tokens
    && children.every((c) => c.maxWallMs <= parent.maxWallMs && c.maxConcurrency <= parent.maxConcurrency
      && c.maxDepth < parent.maxDepth);
}
