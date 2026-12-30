/**
 * Email addresses as this service keeps them: a keyed hash to find a member by, and sealed text to write to. Neither the
 * address nor a key is ever logged or put in an error.
 *
 * EMAIL_LOOKUP_KEY is base64(32 bytes) and never changes: with another one nobody would be found again. EMAIL_KEYS is
 * `keyId:base64(32 bytes)[,...]`, where the first seals and signs codes and all of them still open and check.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import type { PoolClient } from "pg";
import { Refusal } from "@sync-stellar/domain";
import { businessReceivingStepTarget, businessRolesStepTarget, type StepRequest } from "@sync-stellar/schemas";
import { stepTarget } from "./principals.ts";

export interface EmailAddress {
  /** As typed, for delivery. */
  readonly deliver: string;
  /** For comparing only. Dots and plus tags stay: whether they matter is the mail provider's affair. */
  readonly canonical: string;
}

/** One plain address with an ASCII name. Anything that could be read two ways is refused, never guessed at. */
export function parseEmail(text: string): EmailAddress {
  const typed = text.trim();
  const at = typed.lastIndexOf("@");
  const name = typed.slice(0, at);
  const domain = domainToASCII(typed.slice(at + 1)).toLowerCase();
  const label = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
  const labels = domain.split(".");
  if (at < 1 || typed.length > 254 || name.length > 64 || !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(name)
    || /[\s/\\?#:@%[\]]/.test(typed.slice(at + 1)) || domain.length > 253 || labels.length < 2 || !labels.every((l) => label.test(l)) || /^\d+$/.test(labels.at(-1)!)) {
    throw new Refusal("EMAIL_UNSUPPORTED");
  }
  return { deliver: `${name}@${domain}`, canonical: `${name.toLowerCase()}@${domain}` };
}

export interface EmailKeys {
  lookup(address: EmailAddress): string;
  /** `use` says what the text is, so that one kind of sealed text never opens as another. */
  seal(plain: string, use: string): string;
  open(sealed: string, use: string): string;
  /** A keyed hash under the current key, or under `keyId`. */
  sign(text: string, keyId?: string): { keyId: string; digest: string };
}
/** What `sealed_email` is sealed as. */
export const ADDRESS_USE = "address";
/** What `email_outbox.sealed` is sealed as, for the row with this id. */
export const outboxUse = (id: string): string => `outbox:${id}`;
export interface OutboxContent { readonly to: string; readonly code?: string }

/** Null when neither is set; refused when only one is, or either is not usable. */
export function emailKeys(env: { EMAIL_LOOKUP_KEY?: string | undefined; EMAIL_KEYS?: string | undefined }): EmailKeys | null {
  if (!env.EMAIL_LOOKUP_KEY && !env.EMAIL_KEYS) return null;
  const read = (encoded: string | undefined, invalid: string): Buffer => {
    const key = Buffer.from(encoded ?? "", "base64");
    if (key.length !== 32) throw new Refusal("ENV_INVALID", { invalid });
    return key;
  };
  const finder = read(env.EMAIL_LOOKUP_KEY, "EMAIL_LOOKUP_KEY");
  const keys = new Map<string, { seal: Buffer; sign: Buffer }>();
  for (const part of (env.EMAIL_KEYS ?? "").split(",")) {
    const [id = "", encoded, ...rest] = part.trim().split(":");
    const key = read(encoded, "EMAIL_KEYS");
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id) || rest.length || keys.has(id)) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_KEYS" });
    const derive = (use: string) => Buffer.from(hkdfSync("sha256", key, "", `sync email ${use}`, 32));
    keys.set(id, { seal: derive("seal"), sign: derive("sign") });
  }
  const current = [...keys.keys()][0]!;
  const unreadable = () => new Error("a stored email could not be opened");
  return {
    lookup: (address) => createHmac("sha256", finder).update(`email:${address.canonical}`).digest("hex"),
    seal(plain, use) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keys.get(current)!.seal, nonce).setAAD(Buffer.from(use));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return `${current}:${nonce.toString("base64")}:${body.toString("base64")}`;
    },
    open(sealed, use) {
      try {
        const [id, nonce, body] = sealed.split(":");
        const bytes = Buffer.from(body!, "base64");
        const decipher = createDecipheriv("aes-256-gcm", keys.get(id!)!.seal, Buffer.from(nonce!, "base64"), { authTagLength: 16 })
          .setAAD(Buffer.from(use)).setAuthTag(bytes.subarray(-16));
        return Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8");
      } catch {
        throw unreadable();
      }
    },
    sign(text, keyId = current) {
      const key = keys.get(keyId);
      if (!key) throw unreadable();
      return { keyId, digest: createHmac("sha256", key.sign).update(text).digest("hex") };
    },
  };
}

/** `a…@example.com`: enough for its owner to know it, not enough to write to. */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf("@");
  return `${address.slice(0, 1)}…${address.slice(at)}`;
}

const UUID_SHAPE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const BUSINESS_ROLE_SET = new Set(["BILLING", "OWNER", "VIEWER", "WALLET"]);

/** What a fresh proof is for, worked out here from what the member asked, never taken from them as a hash. */
export function canonicalStep(keys: EmailKeys | null, step: StepRequest): { action: StepRequest["action"]; target: string } {
  const { action, target } = step;
  if (action === "FIRST_PASSKEY") {
    if (target !== "") throw new Refusal("REQUEST_INVALID", { field: "target" });
    return { action, target: stepTarget(action, "") };
  }
  // The one thing chosen in the asking: what happens to their messages.
  if (action === "CLOSE_ACCOUNT") {
    if (target !== "ERASE" && target !== "KEEP") throw new Refusal("REQUEST_INVALID", { field: "target" });
    return { action, target: stepTarget(action, target) };
  }
  if (action === "PRIVATE_MEMBER") {
    const [groupId, address, more] = target.split(":");
    if (more !== undefined || !UUID_SHAPE.test(groupId!) || !/^G[A-Z2-7]{55}$/.test(address ?? "")) throw new Refusal("REQUEST_INVALID", { field: "target" });
    return { action, target: stepTarget(action, target) };
  }
  if (action === "BUSINESS_ROLES") {
    const parts = target.split(":");
    if (parts.length !== 3 || !UUID_SHAPE.test(parts[0]!) || !UUID_SHAPE.test(parts[1]!)) {
      throw new Refusal("REQUEST_INVALID", { field: "target" });
    }
    const roles = parts[2] === "" ? [] : parts[2]!.split(",");
    if (!roles.every((r) => BUSINESS_ROLE_SET.has(r))) throw new Refusal("REQUEST_INVALID", { field: "target" });
    return { action, target: stepTarget(action, businessRolesStepTarget(parts[0]!, parts[1]!, roles)) };
  }
  if (action === "BUSINESS_RECEIVING") {
    const parts = target.split(":");
    const kind = parts[1];
    const addr = parts[2];
    const validAddr = (kind === "CLASSIC_G" && /^G[A-Z2-7]{55}$/.test(addr ?? ""))
      || (kind === "CONTRACT_C" && /^C[A-Z2-7]{55}$/.test(addr ?? ""));
    if (parts.length !== 3 || !UUID_SHAPE.test(parts[0]!) || !validAddr) {
      throw new Refusal("REQUEST_INVALID", { field: "target" });
    }
    return { action, target: stepTarget(action, businessReceivingStepTarget(parts[0]!, kind, addr!)) };
  }
  if (action === "LINK_EMAIL" || action === "CHANGE_EMAIL") {
    if (!keys) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "sign_in.email" });
    return { action, target: stepTarget(action, keys.lookup(parseEmail(target))) };
  }
  const shape = action === "LINK_WALLET" ? /^G[A-Z2-7]{55}$/ : UUID_SHAPE;
  if (!shape.test(target)) throw new Refusal("REQUEST_INVALID", { field: "target" });
  return { action, target: stepTarget(action, target) };
}

/** Tells the member's own address that a way to sign in changed. Sent later by the email worker, a day late at most. */
export async function queueNotice(db: PoolClient, keys: EmailKeys, template: "METHOD_ADDED" | "METHOD_REMOVED" | "EMAIL_CHANGED", sealedEmail: string): Promise<void> {
  const id = randomUUID();
  const content: OutboxContent = { to: keys.open(sealedEmail, ADDRESS_USE) };
  await db.query("INSERT INTO email_outbox (id, template, sealed, state, expires_at) VALUES ($1,$2,$3,'PENDING', clock_timestamp() + interval '1 day')",
    [id, template, keys.seal(JSON.stringify(content), outboxUse(id))]);
}

/**
 * What a member is told about their passkeys. THIRD is the first step of replacing one, after which the account has three;
 * ADDED is any other addition. The advice differs, because what the account page can still do differs.
 */
export type PasskeyNotice = "PASSKEY_FIRST" | "PASSKEY_ADDED" | "PASSKEY_THIRD" | "PASSKEY_REMOVED";

/**
 * Far above what a member does in a day. A passkey rule can be added and taken away again without this server, by whoever
 * holds a passkey, and that must not fill the member's inbox. Codes are counted apart and can never use these up.
 */
export const PASSKEY_NOTICES_PER_DAY = 10;

/**
 * Tells the address confirmed on the member's profile now, if there is one. Call it in the transaction that records the
 * change, so that there is one notice exactly when the change is kept. The address stays sealed as the profile keeps it,
 * so a process without the email keys can write this; the email worker opens it.
 */
export async function queuePasskeyNotice(db: PoolClient, userId: string, template: PasskeyNotice): Promise<void> {
  const email = (await db.query<{ sealed_email: string }>(
    "SELECT sealed_email FROM login_methods WHERE user_id = $1 AND kind = 'EMAIL' AND removed_at IS NULL", [userId])).rows[0];
  if (!email) return;
  const subject = createHash("sha256").update(`passkey-notice:${userId}`).digest("hex");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`passkey_notice:${subject}`]);
  const counted = await db.query(
    `INSERT INTO login_usage (bucket, subject) SELECT 'passkey_notice', $1::text
      WHERE (SELECT count(*) FROM login_usage WHERE bucket = 'passkey_notice' AND subject = $1::text AND at > clock_timestamp() - interval '1 day') < $2`,
    [subject, PASSKEY_NOTICES_PER_DAY]);
  if (!counted.rowCount) return;
  await db.query("INSERT INTO email_outbox (id, template, sealed, state, expires_at) VALUES ($1,$2,$3,'PENDING', clock_timestamp() + interval '1 day')",
    [randomUUID(), template, email.sealed_email]);
}

/** For `signInWith`: at most so many new members from one address in a UTC day, counted only when one is made. */
export const admitFrom = (ipHash: string, perDay: number) => async (db: PoolClient): Promise<void> => {
  const taken = await db.query(
    `INSERT INTO registration_usage AS u (ip_hash, day, registrations) VALUES ($1, (now() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (ip_hash, day) DO UPDATE SET registrations = u.registrations + 1 WHERE u.registrations < $2 RETURNING 1`, [ipHash, perDay]);
  if (!taken.rowCount) throw new Refusal("RATE_LIMITED");
};
