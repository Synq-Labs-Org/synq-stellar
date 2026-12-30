import { Refusal } from "@sync-stellar/domain";
import { z } from "zod";

/** Names the variables that are wrong. Values are never read into the error. */
export class EnvError extends Refusal {
  constructor(missing: string[], invalid: string[]) {
    super("ENV_INVALID", { missing: missing.join(","), invalid: invalid.join(",") });
    this.message = `ENV_INVALID missing=[${missing.join(", ")}] invalid=[${invalid.join(", ")}]`;
  }
}

/** Validates `source` against the shape. Zod messages are discarded because they may echo input. */
export function loadEnv<T extends z.ZodRawShape>(shape: T, source: Record<string, string | undefined> = process.env): z.infer<z.ZodObject<T>> {
  const input: Record<string, string> = {};
  for (const name of Object.keys(shape)) {
    const value = source[name];
    if (value !== undefined && value !== "") input[name] = value;
  }
  const result = z.object(shape).safeParse(input);
  if (result.success) return result.data;
  const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
  throw new EnvError(names.filter((n) => !(n in input)), names.filter((n) => n in input));
}

export const chainEnvShape = { STELLAR_RPC_URL: z.url(), STELLAR_NETWORK_PASSPHRASE: z.string() };
export const databaseEnvShape = { DATABASE_URL: z.url() };
export const sponsorEnvShape = { SPONSOR_SECRET_KEY: z.string().regex(/^S[A-Z2-7]{55}$/) };
