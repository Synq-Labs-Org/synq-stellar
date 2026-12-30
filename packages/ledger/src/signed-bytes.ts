/**
 * Signed transaction bytes at rest: AES-256-GCM, bound to the execution and its transaction hash.
 * SIGNED_BYTES_KEYS is `keyId:base64(32 bytes)[,keyId:base64...]`. The first key seals; all of them open.
 * Nothing here logs or reports a key or the bytes.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool } from "./db.ts";

export const SIGNED_BYTES_ENV = "SIGNED_BYTES_KEYS";
const PREFIX = "enc1:";

/** Not a Refusal: a refusal settles a row, and a process that cannot read one must leave it exactly as it is. */
export class SignedBytesError extends Error {
  readonly code: "SIGNED_BYTES_KEY_MISSING" | "SIGNED_BYTES_UNREADABLE";
  constructor(code: "SIGNED_BYTES_KEY_MISSING" | "SIGNED_BYTES_UNREADABLE", executionId: string) {
    super(`${code} execution ${executionId}`);
    this.code = code;
    this.name = "SignedBytesError";
  }
}

export interface SignedBytesCipher {
  seal(plain: string, executionId: string, txHash: string): string;
  open(stored: string, executionId: string, txHash: string): string;
}

/** Null when no key is configured; refused when what is configured is not usable. */
export function signedBytesCipher(text: string | undefined = process.env[SIGNED_BYTES_ENV]): SignedBytesCipher | null {
  if (!text) return null;
  const invalid = () => new Refusal("ENV_INVALID", { invalid: SIGNED_BYTES_ENV });
  const keys = new Map<string, Buffer>();
  for (const part of text.split(",")) {
    const [id, encoded, ...rest] = part.trim().split(":");
    const key = Buffer.from(encoded ?? "", "base64");
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id ?? "") || key.length !== 32 || rest.length || keys.has(id!)) throw invalid();
    keys.set(id!, key);
  }
  const [current] = keys.keys();
  const aad = (executionId: string, txHash: string) => Buffer.from(`${executionId}:${txHash}`);
  return {
    seal(plain, executionId, txHash) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keys.get(current!)!, nonce).setAAD(aad(executionId, txHash));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return `${PREFIX}${current}:${nonce.toString("base64")}:${body.toString("base64")}`;
    },
    open(stored, executionId, txHash) {
      try {
        const [id, nonce, body] = stored.slice(PREFIX.length).split(":");
        const bytes = Buffer.from(body!, "base64");
        const decipher = createDecipheriv("aes-256-gcm", keys.get(id!)!, Buffer.from(nonce!, "base64"), { authTagLength: 16 })
          .setAAD(aad(executionId, txHash)).setAuthTag(bytes.subarray(-16));
        return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8");
      } catch {
        throw new SignedBytesError("SIGNED_BYTES_UNREADABLE", executionId);
      }
    },
  };
}

/** A row from before encryption reads as it is, so it stays resolvable until it is sealed. */
export function readSignedBytes(cipher: SignedBytesCipher | null, stored: string, executionId: string, txHash: string): string {
  if (!stored.startsWith(PREFIX)) return stored;
  if (!cipher) throw new SignedBytesError("SIGNED_BYTES_KEY_MISSING", executionId);
  return cipher.open(stored, executionId, txHash);
}

/**
 * Rows whose bytes nothing will read again. An agent execution needs them until its effect has been checked, which one
 * confirmed only by its nonce still waits for.
 */
export const bytesAreSettled = (kind: string, state: string, denialCode: string | null | undefined): boolean =>
  state === "REJECTED" || state === "FAILED" || state === "RECONCILED"
  || (state === "CONFIRMED" && (kind !== "AGENT_EXECUTE" || (typeof denialCode === "string" && denialCode !== "CONFIRMED_BY_NONCE")));

/**
 * Run by every process that sends, before it does. Without a key, or with one that cannot open what is stored, it
 * throws. Rows still in plaintext are sealed and settled ones cleared. A database that cannot be reached is only logged.
 */
export async function prepareSignedBytes(pool: Pool, log: (line: string) => void = () => {}): Promise<void> {
  const cipher = signedBytesCipher();
  if (!cipher) throw new Refusal("ENV_INVALID", { invalid: SIGNED_BYTES_ENV });
  try {
    await withTransaction(pool, async (db) => {
      const { rows } = await db.query<{ id: string; kind: string; state: string; denial_code: string | null; tx_hash: string; signed_xdr: string }>(
        "SELECT id, kind, state, denial_code, tx_hash, signed_xdr FROM executions WHERE signed_xdr IS NOT NULL FOR UPDATE");
      for (const r of rows) {
        let next: string | null = null;
        if (!bytesAreSettled(r.kind, r.state, r.denial_code)) {
          if (r.signed_xdr.startsWith(PREFIX)) {
            cipher.open(r.signed_xdr, r.id, r.tx_hash);
            continue;
          }
          next = cipher.seal(r.signed_xdr, r.id, r.tx_hash);
        }
        await db.query("UPDATE executions SET signed_xdr = $2 WHERE id = $1", [r.id, next]);
      }
    });
  } catch (error) {
    if (error instanceof SignedBytesError) throw error;
    log("stored transactions not checked: the database did not answer");
  }
}
