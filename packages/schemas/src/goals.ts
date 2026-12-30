/**
 * Goals friends collect towards: every request and answer, and the routes. `:id` is the chat group for the first two
 * and the goal (64 hex) for the rest. Amounts are strings of atoms. A prepared answer is signed like any group
 * operation and sent to POST /v1/operations/:id/signature. Every POST needs an `idempotency-key`.
 *
 * A refusal from the goal contract carries its error name in `field` under REQUEST_INVALID (for example `OverTarget`,
 * `Committed`, `NotEnough`, `DeadlinePassed`).
 */
import { z } from "zod";
import { atomsSchema, hex32Schema, isPlainText, timestampSchema, uuidSchema } from "./common.ts";
import { preparedOperationSchema } from "./dto.ts";
import type { RouteDef } from "./routes.ts";

const address = z.string().regex(/^[GC][A-Z2-7]{55}$/);
const positive = atomsSchema.refine((s) => s !== "0", "must be positive");
const seconds = z.string().regex(/^\d{1,19}$/);
/** Held to the goal package's own list by the server and the browser, so that a new coin is added in one place. */
const coin = z.string().regex(/^[A-Z]{3,12}$/);

export const GOAL_OPERATION_KINDS = ["GOAL_CREATE", "GOAL_GIVE", "GOAL_GIVE_FROM_VAULT", "GOAL_TAKE_BACK", "GOAL_CANCEL"] as const;

export const goalTermsSchema = z.object({
  creator: address, members: z.array(address).min(1).max(16), token: address, payee: address, target: positive, deadline: seconds,
  noteHash: hex32Schema, salt: hex32Schema,
});

export const goalSchema = z.object({
  id: hex32Schema, groupId: uuidSchema, contract: address, title: z.string(), note: z.string(), creatorId: uuidSchema, asset: coin,
  terms: goalTermsSchema,
  members: z.array(z.object({ address, personId: uuidSchema.nullable() })),
  payeeId: uuidSchema.nullable(),
  state: z.enum(["OPEN", "PAID", "CANCELLED"]),
  raisedAtoms: atomsSchema,
  /** Unix seconds; "0" while the target is not reached. */
  fullAt: seconds,
  givers: z.array(z.object({ address, personId: uuidSchema.nullable(), atoms: atomsSchema })),
  myAddress: address.nullable(),
  /** False when the ledger could not be asked just now. */
  current: z.boolean(),
  fromVault: z.boolean(),
  createdTx: hex32Schema.nullable(),
  payment: z.object({ txHash: hex32Schema, at: timestampSchema }).nullable(),
  /** What the reader has sent for this goal and the ledger has not answered. No second one can be prepared meanwhile. */
  pending: z.array(z.enum(["in", "out", "cancel"])),
  declinedIds: z.array(uuidSchema),
  returned: z.array(z.object({ address, personId: uuidSchema.nullable(), atoms: atomsSchema })),
  blocked: z.object({ payee: z.boolean(), members: z.array(address) }),
  /** The member this pays has closed their account since: nothing more can be given to it. */
  payeeClosed: z.boolean().optional(),
});
export const goalListSchema = z.object({
  goals: z.array(goalSchema),
  /** A new goal of the reader's was sent and has no answer yet. */
  creating: z.boolean(),
});

/** A goal of a group the reader has left, with money of theirs still in it. */
export const goalHeldListSchema = z.object({
  goals: z.array(z.object({ id: hex32Schema, groupId: uuidSchema, title: z.string(), asset: coin, atoms: atomsSchema, checked: z.boolean() })),
});
export const createGoalRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(80).refine(isPlainText),
  note: z.string().max(500).refine(isPlainText),
  asset: coin,
  targetAtoms: positive,
  /** Unix seconds. */
  deadline: z.number().int().positive(),
  payee: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("PERSON"), personId: uuidSchema }),
    z.strictObject({ type: z.literal("ADDRESS"), address }),
  ]),
  fromVault: z.boolean().optional(),
});
export const goalAmountRequestSchema = z.strictObject({ amountAtoms: positive });
export const goalVaultGiftRequestSchema = z.strictObject({
  amountAtoms: positive, sharesAtoms: positive, minUsdcAtoms: atomsSchema, minXlmAtoms: atomsSchema,
});

export const goalOperationSchema = preparedOperationSchema.extend({
  kind: z.enum(GOAL_OPERATION_KINDS),
  goalId: hex32Schema,
  terms: goalTermsSchema,
  warnings: z.array(z.enum(["CANNOT_RECEIVE", "NO_SUCH_ADDRESS"])),
  signatureExpirationLedger: z.number().int().positive(),
});

export type Goal = z.infer<typeof goalSchema>;
export type GoalOperation = z.infer<typeof goalOperationSchema>;
export type CreateGoalRequest = z.infer<typeof createGoalRequestSchema>;

const params = z.strictObject({ id: z.string().min(1).max(64) });
const inGroup = { auth: "session", group: true, notFound: "GROUP_NOT_FOUND", params } as const;
/** Not a group route: someone who has left the chat still reads a goal their money is in, and takes it back. */
const ofGoal = { auth: "session", notFound: "RESOURCE_NOT_FOUND", params } as const;

export const goalRoutes = {
  goalsHeld: { auth: "session", method: "GET", path: "/v1/goals/held", summary: "Goals of groups the caller has left that still hold their money", response: goalHeldListSchema },
  goals: { ...inGroup, method: "GET", path: "/v1/groups/:id/goals", summary: "The group's goals", response: goalListSchema },
  createGoal: { ...inGroup, method: "POST", path: "/v1/groups/:id/goals", summary: "Prepare a new goal", bounded: true, body: createGoalRequestSchema, response: goalOperationSchema },
  goal: { ...ofGoal, method: "GET", path: "/v1/goals/:id", summary: "One goal, as the ledger has it", response: goalSchema },
  giveToGoal: { ...ofGoal, method: "POST", path: "/v1/goals/:id/gifts", summary: "Prepare putting money into a goal", body: goalAmountRequestSchema, response: goalOperationSchema },
  giveToGoalFromVault: { ...ofGoal, method: "POST", path: "/v1/goals/:id/vault-gifts", summary: "Prepare putting one's own share of the group vault into a goal", body: goalVaultGiftRequestSchema, response: goalOperationSchema },
  takeBackFromGoal: { ...ofGoal, method: "POST", path: "/v1/goals/:id/take-back", summary: "Prepare taking one's own money back", body: goalAmountRequestSchema, response: goalOperationSchema },
  declineGoal: { ...ofGoal, method: "POST", path: "/v1/goals/:id/decline", summary: "Say \"not me\" to a question to pay from the vault", body: z.strictObject({}), response: goalSchema },
  cancelGoal: { ...ofGoal, method: "POST", path: "/v1/goals/:id/cancel", summary: "Prepare cancelling a goal (its creator)", body: z.strictObject({}), response: goalOperationSchema },
} as const satisfies Record<string, RouteDef>;
