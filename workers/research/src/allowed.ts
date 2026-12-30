/** What the worker may be started with and may offer. Written out here, so that nothing new slips in unnoticed. */
import { TOOL_LISTS, type ToolName, type TurnKind } from "@sync-stellar/assistant/shapes";

/** The cage gives the first; the Mac itself adds the second. Another name means a secret may be in reach. */
export const ALLOWED_ENVIRONMENT: readonly string[] = ["OPENSSL_CONF", "__CF_USER_TEXT_ENCODING"];
export const ALLOWED_TOOLS: readonly string[] = [
  "context", "whats_available", "explain", "group_money", "group_rules", "group_history", "group_chat", "market_facts",
  "my_money", "my_activity", "who_is", "preview", "work_out", "draft", "open_screen", "money_options",
  "coin_facts", "mood", "look_back", "pool_facts", "note_wishes",
];

export const mayStart = (environment: readonly string[]): boolean =>
  environment.every((name) => ALLOWED_ENVIRONMENT.includes(name))
  && Object.values(TOOL_LISTS).every((list) => (list as readonly string[]).every((name) => ALLOWED_TOOLS.includes(name)));

/** The card look-ups and the form the loop can carry out. Whether Claude is offered one is the API's own switch. */
const CARD_TOOLS: Partial<Record<TurnKind, readonly ToolName[]>> = {
  GROUP: ["money_options", "coin_facts", "mood", "look_back", "pool_facts", "draft", "note_wishes"], PRIVATE: ["money_options", "coin_facts", "mood", "look_back", "pool_facts", "draft", "note_wishes"],
};

/**
 * The frame does not say whether a private question is about the group, so a private one is offered both lists.
 * The API knows which it is and refuses the rest.
 */
export const toolNames = (kind: TurnKind): readonly ToolName[] => [
  ...(kind === "PRIVATE" ? new Set<ToolName>([...TOOL_LISTS.PRIVATE, ...TOOL_LISTS.PRIVATE_ABOUT_GROUP]) : TOOL_LISTS[kind]),
  ...(CARD_TOOLS[kind] ?? []),
];
