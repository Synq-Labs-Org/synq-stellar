import { scValToNative } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import type { ChainClient } from "./client.ts";

export interface ChainEvent {
  readonly eventId: string;
  readonly contract: string;
  readonly ledger: number;
  readonly txHash: string;
  /** First topic as text, the event name by convention. */
  readonly kind: string;
  /** Base64 XDR, so no integer precision is lost. */
  readonly body: { topics: string[]; value: string };
}

export interface EventCursor { readonly cursor: string; readonly ledger: number }

export interface EventPage {
  readonly events: ChainEvent[];
  /** null when a gap stopped ingestion: the caller keeps its old cursor. */
  readonly next: EventCursor | null;
  readonly gap: { readonly fromLedger: number; readonly oldestLedger: number } | null;
}

/** An event cursor is "<toid>-<index>"; the toid's high 32 bits are the ledger. */
export function cursorLedger(cursor: string): number {
  return Number(BigInt(cursor.split("-")[0]!) >> 32n);
}

/**
 * Reads one page after `cursor`, or from `startLedger`. If the RPC no longer retains that point the gap is
 * reported and nothing is returned; missing events are never skipped over silently.
 */
export async function pollEvents(client: ChainClient, input: { contracts: string[]; cursor?: EventCursor; startLedger?: number; limit?: number }): Promise<EventPage> {
  const server = await client.rpc();
  const health = await server.getHealth();
  const from = input.cursor?.ledger ?? input.startLedger;
  if (from === undefined) throw new Refusal("EVENT_START_REQUIRED");
  if (from < health.oldestLedger) return { events: [], next: null, gap: { fromLedger: from, oldestLedger: health.oldestLedger } };
  const filters = [{ type: "contract" as const, contractIds: input.contracts }];
  const limit = input.limit ?? 100;
  const response = await server.getEvents(input.cursor
    ? { filters, cursor: input.cursor.cursor, limit }
    : { filters, startLedger: input.startLedger!, limit });
  return {
    events: response.events.map((e) => ({
      eventId: e.id,
      contract: e.contractId!.toString(),
      ledger: e.ledger,
      txHash: e.txHash,
      kind: e.topic[0] ? String(scValToNative(e.topic[0])) : "",
      body: { topics: e.topic.map((t) => t.toXdr("base64")), value: e.value.toXdr("base64") },
    })),
    next: { cursor: response.cursor, ledger: cursorLedger(response.cursor) },
    gap: null,
  };
}
