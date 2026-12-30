/**
 * Kinds of turns, their tool lists and their limits. Made by the API from the session and the page; the model and
 * the caged process never choose a kind.
 */
import { z } from "zod";

/** GROUP is seen by the group. PRIVATE ("only to me") and CATCH_UP only by the asker. UNDERSTAND reads wishes. */
export const TURN_KINDS = ["GROUP", "PRIVATE", "CATCH_UP", "UNDERSTAND"] as const;
export type TurnKind = (typeof TURN_KINDS)[number];
export const turnKindSchema = z.enum(TURN_KINDS);

export const CATCH_UP_WINDOWS = ["SINCE_YESTERDAY", "LAST_WEEK", "LAST_200"] as const;

export const turnSchema = z.union([
  z.strictObject({ kind: z.literal("GROUP") }),
  z.strictObject({ kind: z.literal("PRIVATE"), aboutGroup: z.boolean() }),
  z.strictObject({ kind: z.literal("CATCH_UP"), window: z.enum(CATCH_UP_WINDOWS) }),
  z.strictObject({ kind: z.literal("UNDERSTAND") }),
]);
export type Turn = z.infer<typeof turnSchema>;

export const TOOL_NAMES = [
  "context", "whats_available", "explain", "group_money", "group_rules", "group_history", "group_chat", "market_facts",
  "my_money", "my_activity", "who_is", "preview", "work_out", "draft", "open_screen",
  /** A card look-up: offered only where the operator has switched it on (`offeredTools`), in no list below. */
  "money_options",
  "coin_facts", "mood", "look_back", "pool_facts",
  /** Pointing at wishes in messages already read: offered only with `AI_WISHES`. */
  "note_wishes",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
/** `context` is a call our code writes into the list of messages; a model that calls it is refused. */
export const CODE_ONLY_TOOLS = ["context"] as const satisfies readonly ToolName[];

const GROUP_TOOLS = [
  "context", "whats_available", "explain", "group_money", "group_rules", "group_history", "group_chat", "market_facts",
  "who_is", "preview", "work_out", "open_screen",
] as const satisfies readonly ToolName[];

/** One fixed list per place, so the cached beginning of a request never changes. */
export const TOOL_LISTS = {
  GROUP: GROUP_TOOLS,
  /** A private question about a group reads what a group question reads. Only the audience differs. */
  PRIVATE_ABOUT_GROUP: GROUP_TOOLS,
  PRIVATE: [
    "context", "whats_available", "explain", "market_facts", "my_money", "my_activity", "who_is", "preview", "work_out", "open_screen",
  ],
  CATCH_UP: ["context", "group_money", "group_rules", "group_history"],
  UNDERSTAND: [],
} as const satisfies Record<string, readonly ToolName[]>;
export type ToolPlace = keyof typeof TOOL_LISTS;
export type ToolNameFor<P extends ToolPlace> = (typeof TOOL_LISTS)[P][number];

export const toolPlace = (turn: Turn): ToolPlace => (turn.kind === "PRIVATE" && turn.aboutGroup ? "PRIVATE_ABOUT_GROUP" : turn.kind);
export const toolsFor = (turn: Turn): readonly ToolName[] => TOOL_LISTS[toolPlace(turn)];
export const mayUse = (turn: Turn, name: string): name is ToolName => (toolsFor(turn) as readonly string[]).includes(name);
