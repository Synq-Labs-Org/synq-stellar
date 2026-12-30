/**
 * The two things a turn asks of the outside: Claude, and the tools. Tools are filled in by the code that reads money,
 * rules and help; until then every call is answered "not set up", which never states a fact.
 */
import {
  refused, type Card, type Coin, type LookRecord, type Lookups, type ToolCall, type ToolPlace, type ToolResult, type TurnKind,
} from "@sync-stellar/assistant/shapes";
import type { TurnNames } from "@sync-stellar/assistant/pack";
import type { Reads } from "@sync-stellar/assistant/postgres";
import type { AssistantDraft } from "@sync-stellar/schemas";
import type { Filled } from "./drafts/marks.ts";
import type { Opening } from "./drafts/open.ts";
import type { Reading } from "./options.ts";

export interface ToolTurn {
  readonly id: string;
  readonly kind: TurnKind;
  readonly place: ToolPlace;
  readonly groupId: string | null;
  readonly asker: string;
  /** The asker's own words as written. */
  readonly question: string;
  /** Every ref in a result must come from here. */
  readonly names: TurnNames;
  /** Every word of a person in a result goes through this. */
  readonly clean: (text: string) => string;
  readonly reads: Reads;
  /** Aborted when this call has taken its time. */
  readonly signal: AbortSignal;
  /** What was looked for, shown under the answer. */
  readonly searched: string[];
  /** The text of each help passage handed to Claude, by its ref, for showing it. */
  readonly passages: Map<string, { readonly title: string; readonly text: string }>;
  /** Look-ups actually run by our code in this turn, never from the model. */
  readonly looks?: LookRecord[];
  /** The cards made by this turn's look-ups, by their reference. Every one of them is shown, whatever the model writes. */
  readonly cards?: Map<string, Card>;
  /** What the operator has switched on; nothing when left out. */
  readonly lookups?: Lookups | undefined;
  /** Reads begun before any look-up asked for them. Kept with the turn, so no other turn or person ever sees them. */
  readonly ahead?: Map<string, Promise<unknown>>;
}

export interface ToolPort {
  run(turn: ToolTurn, call: ToolCall): Promise<ToolResult>;
  /** The same lookup for a ready-made answer: membership is checked, but there is no running turn and no switch. */
  look?(turn: ToolTurn, call: ToolCall): Promise<ToolResult>;
  /**
   * Begins the reads most questions about a group need, for this turn and its asker alone, into `turn.ahead`. A look-up
   * of the same turn takes them, after its own checks.
   */
  ahead?(turn: Omit<ToolTurn, "signal">): void;
  /** A group's figures for one coin as they are now, for this member: for the option they pressed. */
  options?(userId: string, groupId: string, coin: Coin, signal: AbortSignal): Promise<Reading>;
  /** A form filled by asking, opened by the person who asked (`drafts/open.ts`). */
  form?(userId: string, ref: string, opening: Opening): Promise<AssistantDraft>;
  /** A rules form from equal marks. `mayFill`: the operator has both switches on. */
  fill?(userId: string, groupId: string, coin: Coin, mayFill: boolean): Promise<Filled>;
}

export const noTools: ToolPort = { run: async () => refused("NOT_SET_UP") };
