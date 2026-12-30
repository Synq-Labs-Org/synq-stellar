import { createHash } from "node:crypto";
import type { ExecutionRecord, ExecutionStore } from "./states.ts";

/**
 * Actions a member's request makes under a key of its own. A member told that one failed asks again under a new key, so
 * its signed bytes must not stay sendable. Workers' actions keep one key and resume the same bytes instead.
 */
const REQUEST_KINDS: readonly string[] = ["SPONSORED", "ACCOUNT_DEPLOY", "CONTRACT_DEPLOY", "PAYMENT", "RESTORE"];

export const isRequestKind = (record: ExecutionRecord): boolean => REQUEST_KINDS.includes(record.kind);

/**
 * A closed row keeps its transaction hash, which is unique. A creation has nothing random in it, so asked again within
 * the same second it would be byte for byte the same: each row therefore opens its time bound up to 255 s earlier.
 */
export const minTimeOf = (record: ExecutionRecord, now: number): number =>
  isRequestKind(record) ? now - createHash("sha256").update(record.id).digest()[0]! : now;

/** For a row still SIGNED_PERSISTED, which was therefore never sent. After this its bytes cannot be. */
export const closeUnsent = (store: ExecutionStore, record: ExecutionRecord): Promise<ExecutionRecord> =>
  store.transition(record.id, record.version, "FAILED", { denialCode: "NEVER_SENT" });

/**
 * The steps between storing signed bytes and marking them sent. If one fails for a request's action, the row is closed
 * before the error is passed on. If it cannot be closed, the error says the outcome is not known, whatever it was.
 */
export async function beforeSend<T>(store: ExecutionStore, record: ExecutionRecord, steps: () => Promise<T>): Promise<T> {
  try {
    return await steps();
  } catch (error) {
    if (!isRequestKind(record)) throw error;
    await closeUnsent(store, record).catch(() => {
      throw new Error("outcome unknown: a signed transaction could not be closed", { cause: error });
    });
    throw error;
  }
}
