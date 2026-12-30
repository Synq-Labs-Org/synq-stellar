/**
 * Made-up data shared by the stories. Ids, hashes and replies come from the unit tests' fixtures, so that the app's
 * parsers and checks accept them as they accept a server's answer. Nobody and nothing here is real.
 */
import { GROUP, OTHER, HASH, TX, contract, json, refusal } from "../test/helpers.ts";
import SIGNED from "./fixtures/signed.json" with { type: "json" };
import type { Reply } from "./world.ts";

export { GROUP, OTHER, HASH, TX, SIGNED, contract, json, refusal };

/** The public node the app reads the ledger and a group's contracts from, answering as the fixtures' ledger does. */
export const node = (ledger = 1000): Reply => [/soroban-testnet\.stellar\.org/, ({ body }) => json({ jsonrpc: "2.0", id: 1,
  result: (body as { method: string }).method === "getHealth" ? { status: "healthy", latestLedger: ledger } : SIGNED.nodeEntries.result })];

export const uuid = (c: string): string => `${c.repeat(8)}-1111-4111-8111-${c.repeat(12)}`;
export const ADA = uuid("a");
export const RAVI = uuid("b");
export const MEI = uuid("c");
export const NOOR = uuid("d");
export const LONG_NAME = "Maximiliana Theodora Vanderbilt-Konstantinopolous of the Upper Valley";
export const LONG_GROUP = "Flat 4B bills and everything else we share between the four of us until June";

export const NAMES: ReadonlyMap<string, string> = new Map([[ADA, "Ada Example"], [RAVI, "Ravi Example"], [MEI, "Mei Example"], [NOOR, "Noor Example"]]);

/** Sixteen members: the most a group has. */
export const SIXTEEN = Array.from({ length: 16 }, (_, i) => ({
  userId: uuid("0123456789abcdef"[i]!),
  displayName: i === 1 ? LONG_NAME : `Member ${String(i + 1).padStart(2, "0")}`,
  role: i === 0 ? "CREATOR" as const : "MEMBER" as const,
  smartAccount: i % 5 === 4 ? null : contract("ABCDEFGHJKLMNPQR"[i]!),
}));

export const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
export const ahead = (minutes: number): string => ago(-minutes);

/** Answers that stay the same however often they are asked. */
export const ok = (pattern: RegExp, body: unknown): Reply => [pattern, () => json(body)];
export const refused = (pattern: RegExp, code = "CAPABILITY_UNAVAILABLE", status = 503, field?: string): Reply => [pattern, () => refusal(code, status, field)];
export const never = (pattern: RegExp): Reply => [pattern, () => new Promise<Response>(() => {})];
export const lost = (pattern: RegExp): Reply => [pattern, () => Promise.reject(new TypeError("Failed to fetch"))];
/** Loading, refused and unreachable for every read at once. */
export const EVERYTHING = /^\/(v1|healthz)/;

/** A server-sent stream that gives these events and then stays open. */
export const stream = (pattern: RegExp, events: readonly { seq: string }[] = []): Reply => [pattern, () => new Response(new ReadableStream({
  start: (controller) => controller.enqueue(new TextEncoder().encode(events.map((e) => `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`).join(""))),
}))];

/** No second passkey to offer: what the approval screens ask beside the request itself. */
export const onePasskey: Reply = refused(/\/v1\/account\/passkeys$/);
