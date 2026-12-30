/**
 * What the strategy screens draw. They fetch nothing: whoever mounts them passes these in.
 * Amounts are base-unit integer strings (USDC atoms unless a token is named). Times are unix seconds.
 */

/**
 * Where ready data came from. FIXTURE is example data and is always announced as such. SERVER is the server's own list,
 * in which each entry says what it was read from.
 */
export type Origin = "TESTNET" | "FIXTURE" | "SERVER";

export type Resource<T> =
  | { state: "loading" }
  | { state: "error"; message: string }
  /** The server cannot provide this at all. */
  | { state: "unavailable"; reason: string }
  | { state: "ready"; origin: Origin; readAt: number | null; data: T };

export interface Token { symbol: string; decimals: number }

export interface Holding {
  id: string;
  name: string;
  /** The strategy's venue or pool contract. */
  contract: string;
  /** FIXED pays a set rate only if held to maturity; SPOT is a token held, with no yield. */
  /** UNKNOWN: a contract whose code is not a released one, so nothing is claimed about it. */
  kind: "FIXED" | "VARIABLE" | "SPOT" | "UNKNOWN";
  /** Null when the strategy cannot be priced now. */
  valueAtoms: string | null;
  priceProblem?: string | undefined;
  /** Null when not known. Always an estimate. */
  rateBps: number | null;
  maturity: number | null;
  /** Null when the fees have not been read. */
  fees: { label: string; bps: number }[] | null;
  /** What could leave for USDC right now; null when not known. An estimate. */
  exitNowAtoms: string | null;
  exitNote: string;
  /** What an in-kind exit hands over; null for positions paid in USDC even then. */
  receipt: Token | null;
  developerLiquidity: boolean;
}

export interface Holdings {
  idleAtoms: string | null;
  /** The vault's own value of the group. Null when not known; absent in example data, where the rows are added up. */
  totalAtoms?: string | null;
  /** Owed, already taken off the total. */
  debtAtoms?: string | null;
  debts?: { contract: string; amountAtoms: string; otherAsset: boolean }[];
  /** The vault cannot value itself, so normal withdrawals are refused. */
  withdrawalsBlocked?: boolean;
  holdings: Holding[];
  /** One row per thing several strategies can depend on, each already counted once. */
  shared: { name: string; valueAtoms: string; through: string[] }[];
  unknownExposureAtoms: string | null;
}

export interface Outlook {
  fixedYieldAtoms: string;
  variableYieldAtoms: string;
  costAtoms: string;
  idleAtoms: string;
  stress: { scenario: string; lossAtoms: string; breaches: string[] }[];
}

export interface Proposal {
  moves: {
    action: "SUPPLY" | "WITHDRAW" | "SUPPLY_COLLATERAL" | "WITHDRAW_COLLATERAL" | "BORROW" | "REPAY" | "ENTER" | "EXIT";
    strategy: string; amountAtoms: string; developerLiquidity: boolean;
  }[];
  /** The comparison with doing nothing; all three absent when none was computed. */
  horizonDays?: number;
  nothing?: Outlook;
  proposed?: Outlook;
  /** Set once the move is queued and has no final answer: its execution state. */
  queued?: string;
  reasons: string[];
}

export interface Schedule {
  id: string;
  token: Token;
  amountPerSlotAtoms: string;
  budgetAtoms: string;
  spentAtoms: string;
  periodSecs: number;
  slots: number;
  status: "PROPOSED" | "ACTIVE" | "STOPPED" | "CANCELLED" | "COMPLETED" | "EXPIRED";
  reason: string | null;
  nextOpensAt: number | null;
  developerLiquidity: boolean;
  history: {
    slot: number;
    state: "CLAIMED" | "FILLED" | "FAILED" | "SKIPPED";
    receivedAtoms: string | null;
    reason: string | null;
    txHash: string | null;
  }[];
}

export interface Research {
  perCallAtoms: string;
  perPeriodAtoms: string;
  totalAtoms: string;
  spentAtoms: string;
  /** Reserved for payments without a final result. */
  heldAtoms: string;
  receipts: {
    requestKey: string;
    service: string;
    developerRun: boolean;
    state: "RESERVED" | "PAYING" | "UNCERTAIN" | "SETTLED" | "RELEASED";
    amountAtoms: string;
    delivery: "ACCEPTED" | "QUARANTINED" | "NONE";
    quarantineReason: string | null;
    txHash: string | null;
  }[];
}

/** The parts of a supervisor trace the screen shows: codes, ids and amounts, never model or source text. */
export interface AgentRun {
  taskId: string;
  /** When the server recorded the run; absent in example data without it. */
  at?: string | undefined;
  trigger: string;
  /** UNKNOWN: the server did not record what the run read. */
  dataOrigin: "LIVE" | "FIXTURE" | "UNKNOWN";
  planner: { label: string; kind: "DETERMINISTIC_RULES" | "MODEL_PROVIDER" } | null;
  tasks: { taskId: string; role: string; status: "RUNNING" | "DONE" | "FAILED" | "CANCELLED" | "TIMED_OUT"; reason: string | null }[];
  sources: { source: string; sourceClass: string; trust: "TYPED_READ" | "UNTRUSTED_TEXT"; origin: "LIVE" | "FIXTURE" }[];
  capabilities: { id: string; required: boolean; status: "AVAILABLE" | "DEGRADED" | "UNAVAILABLE"; reasons: string[] }[];
  outcome: { kind: "PLAN" | "HOLD" | "REFUSED"; reasons: string[]; move: { action: string; pool: string; amount: string } | null };
}
