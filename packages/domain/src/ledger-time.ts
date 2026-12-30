/**
 * How long a ledger takes to close: the network's own target (ledger setting SCP_TIMING), read at run time by the server
 * and by the page, each from its node. A signature ends at a ledger, so this is what turns a wanted lifetime into a ledger
 * count. The bounds keep a wrong or lying node from stretching a signature's life far.
 */
export const DEFAULT_LEDGER_MS = 5_000;
export const MIN_LEDGER_MS = 2_000;
export const MAX_LEDGER_MS = 10_000;

/** What a node said, held to the bounds. Anything that is not a whole positive number is the default. */
export const boundedLedgerMs = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(MAX_LEDGER_MS, Math.max(MIN_LEDGER_MS, value)) : DEFAULT_LEDGER_MS;

/** The ledgers that close in this many seconds, rounded up. */
export const ledgersFor = (seconds: number, ledgerMs: number): number => Math.ceil((seconds * 1000) / ledgerMs);
