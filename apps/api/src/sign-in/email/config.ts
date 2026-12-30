/**
 * Environment configuration for email sign-in.
 * Off unless EMAIL_LOGIN=1. Half-set settings refuse to start with ENV_INVALID naming the variable.
 * Secret values are deleted from process.env after reading.
 */
import { Refusal } from "@sync-stellar/domain";
import { emailKeys, parseEmail, type EmailKeys } from "@sync-stellar/identity";
import { assertLocalMailboxAllowed, DEFAULT_LOCAL_MAILBOX_PORT } from "./local-mailbox.ts";

export type EmailConfig =
  | {
    readonly mode: "resend";
    readonly keys: EmailKeys;
    readonly apiKey: string;
    readonly from: string;
    /** Without it no delivery report is taken in. Only a server on http://localhost, which the provider cannot reach, may lack it. */
    readonly webhookSecret?: string;
    /** The only addresses anything is sent to, when set. Left out when anyone may be sent a code. */
    readonly onlyTo?: readonly string[];
  }
  | {
    readonly mode: "local";
    readonly keys: EmailKeys;
    readonly localPort: number;
  };

const SECRET_VARS = ["EMAIL_LOOKUP_KEY", "EMAIL_KEYS", "RESEND_API_KEY", "RESEND_WEBHOOK_SECRET"] as const;

function parseSvixSecret(raw: string): Buffer | null {
  if (!raw.startsWith("whsec_")) return null;
  const encoded = raw.slice("whsec_".length);
  if (!encoded || !/^[A-Za-z0-9+/]+=*$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64");
  return bytes.length >= 16 ? bytes : null;
}

export function isValidSvixSecret(raw: string): boolean {
  return parseSvixSecret(raw) !== null;
}

export function decodeSvixSecret(raw: string): Buffer {
  const bytes = parseSvixSecret(raw);
  if (!bytes) throw new Refusal("ENV_INVALID", { invalid: "RESEND_WEBHOOK_SECRET" });
  return bytes;
}

function isValidFrom(value: string): boolean {
  return value.length >= 3 && value.length <= 254 && value.includes("@") && !/[\r\n\0]/.test(value);
}

const onLocalhost = (env: NodeJS.ProcessEnv): boolean => {
  try { assertLocalMailboxAllowed(env); return true; } catch { return false; }
};

/** `*` on its own is the owner saying that anyone may be sent a code; the sending limits still hold. */
function parseOnlyTo(raw: string | undefined): readonly string[] | "anyone" | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (raw.trim() === "*") return "anyone";
  try {
    return raw.split(",").map((one) => parseEmail(one.trim()).canonical);
  } catch {
    throw new Refusal("ENV_INVALID", { invalid: "EMAIL_ONLY_TO" });
  }
}

/**
 * Reads email sign-in configuration and deletes secrets from `env`.
 * Returns null when EMAIL_LOGIN is not "1" and no email provider variable is set.
 */
export function emailConfigFromEnv(env: NodeJS.ProcessEnv): EmailConfig | null {
  const enabled = env.EMAIL_LOGIN === "1";
  const lookupKey = env.EMAIL_LOOKUP_KEY;
  const keysRaw = env.EMAIL_KEYS;
  const apiKey = env.RESEND_API_KEY;
  const from = env.EMAIL_FROM;
  const webhookSecret = env.RESEND_WEBHOOK_SECRET;
  const localMailbox = env.EMAIL_LOCAL_MAILBOX;

  for (const name of SECRET_VARS) delete env[name];

  const anyProvider = Boolean(apiKey || from || webhookSecret || localMailbox);
  if (!enabled) {
    if (anyProvider) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_LOGIN" });
    if (lookupKey || keysRaw) {
      // Validate half-set key configuration even when the feature flag is off.
      emailKeys({ EMAIL_LOOKUP_KEY: lookupKey, EMAIL_KEYS: keysRaw });
    }
    return null;
  }

  const keys = emailKeys({ EMAIL_LOOKUP_KEY: lookupKey, EMAIL_KEYS: keysRaw });
  if (!keys) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_LOOKUP_KEY" });

  const hasResend = Boolean(apiKey || from || webhookSecret);
  const useLocal = localMailbox === "1";
  if (localMailbox !== undefined && localMailbox !== "" && localMailbox !== "0" && localMailbox !== "1") {
    throw new Refusal("ENV_INVALID", { invalid: "EMAIL_LOCAL_MAILBOX" });
  }
  if (hasResend && useLocal) {
    throw new Refusal("ENV_INVALID", { invalid: "EMAIL_LOCAL_MAILBOX" });
  }

  if (useLocal) {
    try {
      assertLocalMailboxAllowed(env);
    } catch {
      throw new Refusal("ENV_INVALID", { invalid: env.NODE_ENV === "production" ? "NODE_ENV" : "PUBLIC_ORIGIN" });
    }
    const rawPort = env.EMAIL_LOCAL_MAILBOX_PORT;
    let localPort = DEFAULT_LOCAL_MAILBOX_PORT;
    if (rawPort !== undefined && rawPort !== "") {
      if (!/^\d+$/.test(rawPort)) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_LOCAL_MAILBOX_PORT" });
      localPort = Number(rawPort);
      if (localPort < 1 || localPort > 65535) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_LOCAL_MAILBOX_PORT" });
    }
    return { mode: "local", keys, localPort };
  }

  if (!hasResend) throw new Refusal("ENV_INVALID", { invalid: "RESEND_API_KEY" });
  if (!apiKey) throw new Refusal("ENV_INVALID", { invalid: "RESEND_API_KEY" });
  if (!from || !isValidFrom(from)) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_FROM" });
  const local = onLocalhost(env);
  if (webhookSecret ? !isValidSvixSecret(webhookSecret) : !local) throw new Refusal("ENV_INVALID", { invalid: "RESEND_WEBHOOK_SECRET" });
  // A trial on somebody's own computer sends real mail only where its owner has said: to named inboxes, or to anyone.
  const onlyTo = parseOnlyTo(env.EMAIL_ONLY_TO);
  if (local && !onlyTo) throw new Refusal("ENV_INVALID", { invalid: "EMAIL_ONLY_TO" });

  return { mode: "resend", keys, apiKey, from, ...(webhookSecret ? { webhookSecret } : {}), ...(onlyTo && onlyTo !== "anyone" ? { onlyTo } : {}) };
}
